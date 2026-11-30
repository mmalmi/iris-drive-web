// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import { generateSecretKey, getPublicKey } from 'nostr-tools';
import * as Y from 'yjs';
import { hardenHtreeResponseHeaders } from '../src/lib/swResponseHeaders';
import { boundedUnzipSync, sanitizeArchivePath } from '../src/lib/boundedUnzip';
import { extractArchive, getArchiveFileList } from '../src/utils/compression';
import { renderMarkdownHtml } from '../src/lib/markdown';
import { getStableThumbnailCandidateUrls } from '../src/lib/mediaUrl';
import { sanitizeCellStyle } from '../src/lib/sheets/model';
import { cellCss, copySelection, copiedHtml, exportCsv } from '../src/lib/sheets/commands';
import { SheetController } from '../src/lib/sheets/controller.svelte';
import { wildcardMatcher, wildcardSearch } from '../src/lib/sheets/formula/helpers';
import { evaluateFormula, parseFormula } from '../src/lib/sheets/formula';
import { responsesCsv } from '../src/lib/forms/responses';
import { readForm } from '../src/lib/forms/model';
import { readBorder } from '../src/lib/sheets/borders';
import { isLocalAppMediaUrl, isPermittedPictureFetchUrl } from '../src/lib/pictures';
import { joinRequestNeedsApproval, parseShareJoinLink } from '../src/drive/shareJoinLink';
import { partitionRosterOpsByBootstrap } from '../src/nostr/driveRosterRefresh';
import { signNostrIdentityRosterOp, type SharedFolder } from '../src/drive/protocol';

describe('security hardening regressions', () => {
  describe('Service Worker /htree response header hardening', () => {
    it('strips wildcard CORS, enforces CORP/nosniff, sandboxes HTML/SVG, and sanitizes Content-Disposition', () => {
      const htmlHeaders = new Headers({
        'Content-Type': 'text/html; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
      });
      hardenHtreeResponseHeaders(htmlHeaders);
      expect(htmlHeaders.get('Access-Control-Allow-Origin')).toBeNull();
      expect(htmlHeaders.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
      expect(htmlHeaders.get('X-Content-Type-Options')).toBe('nosniff');
      expect(htmlHeaders.get('Content-Security-Policy')).toContain('sandbox');
      expect(htmlHeaders.get('Content-Disposition')).toBe('attachment');

      const svgHeaders = new Headers({
        'Content-Type': 'image/svg+xml',
      });
      hardenHtreeResponseHeaders(svgHeaders);
      expect(svgHeaders.get('Content-Security-Policy')).toContain('sandbox');
      expect(svgHeaders.get('Content-Disposition')).toBeNull();

      const pdfHeaders = new Headers({
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'attachment; filename="evil"../bad\\doc.pdf"',
      });
      hardenHtreeResponseHeaders(pdfHeaders);
      expect(pdfHeaders.get('Content-Security-Policy')).toBe("script-src 'none'; frame-ancestors 'self'");
      expect(pdfHeaders.get('Content-Disposition')).toBe('attachment; filename="evil_.._bad_doc.pdf"');
    });
  });

  describe('Auth, sharing, and roster isolation', () => {
    it('rejects share join links where share_id collides with owner_profile_id', () => {
      const ownerId = '123e4567-e89b-42d3-a456-426614174201';
      const admin = 'a'.repeat(64);
      const token = btoa(JSON.stringify({
        v: 1,
        share_id: ownerId,
        owner_profile_id: ownerId,
        admin,
        role: 'editor',
        name: 'Spoofed',
      })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      expect(() => parseShareJoinLink(token)).toThrow(/not valid/i);
    });

    it('blocks role escalation and unanchored device injection in joinRequestNeedsApproval', () => {
      const ownerId = '123e4567-e89b-42d3-a456-426614174201';
      const editorId = '123e4567-e89b-42d3-a456-426614174202';
      const shareId = '123e4567-e89b-42d3-a456-426614174299';
      const existingDevice = '1'.repeat(64);
      const attackerDevice = '2'.repeat(64);
      const legitimateNewDevice = '3'.repeat(64);

      const folder: SharedFolder = {
        share_id: shareId,
        display_name: 'Team',
        owner_profile_id: ownerId,
        roster_ops: [],
        member_roster_ops: [],
        access: {
          version: 1,
          resource_id: shareId,
          owner_profile_id: ownerId,
          updated_at: 100,
          grants: [
            { target: { type: 'id', id: ownerId }, role: 'admin', status: 'active' },
            { target: { type: 'id', id: editorId }, role: 'editor', status: 'active' },
          ],
          devices: {
            [existingDevice]: { pubkey: existingDevice, profile_id: editorId, label: 'Laptop' },
          },
          tombstones: {},
          key_epochs: {},
        },
      };

      // Reject claiming owner_profile_id
      expect(joinRequestNeedsApproval(folder, ownerId, attackerDevice, {
        linkRole: 'reader',
        knownPubkeys: new Set([attackerDevice]),
      })).toBe(false);

      // Reject reader link attaching device to existing editor (role escalation)
      expect(joinRequestNeedsApproval(folder, editorId, legitimateNewDevice, {
        linkRole: 'reader',
        knownPubkeys: new Set([existingDevice, legitimateNewDevice]),
      })).toBe(false);

      // Reject attacker roster that shares no known device pubkey with existing member
      expect(joinRequestNeedsApproval(folder, editorId, attackerDevice, {
        linkRole: 'editor',
        knownPubkeys: new Set([attackerDevice]),
      })).toBe(false);

      // Allow legitimate second device whose roster includes existing device pubkey
      expect(joinRequestNeedsApproval(folder, editorId, legitimateNewDevice, {
        linkRole: 'editor',
        knownPubkeys: new Set([existingDevice, legitimateNewDevice]),
      })).toBe(true);
    });

    it('partitions roster ops by causal bootstrap so a backdated fake bootstrap cannot hijack a profile', () => {
      const realSk = generateSecretKey();
      const realPk = getPublicKey(realSk);
      const realDevice2Sk = generateSecretKey();
      const realDevice2Pk = getPublicKey(realDevice2Sk);
      const fakeSk = generateSecretKey();
      const fakePk = getPublicKey(fakeSk);

      const profileId = '123e4567-e89b-42d3-a456-426614174210';
      const realBoot = signNostrIdentityRosterOp({
        profileId,
        signerSecretKey: realSk,
        createdAt: 1_700_000_000,
        op: {
          op: 'add_facet',
          facet: {
            pubkey: realPk,
            purposes: ['app_key'],
            capabilities: {
              can_admin_profile: true,
              can_write_roots: true,
              can_receive_secret_wraps: true,
              can_decrypt_secret_epochs: true,
            },
            added_at: 1_700_000_000,
          },
        },
      });
      const realAdd = signNostrIdentityRosterOp({
        profileId,
        signerSecretKey: realSk,
        parents: [realBoot.op_id],
        createdAt: 1_700_000_010,
        op: {
          op: 'add_facet',
          facet: {
            pubkey: realDevice2Pk,
            purposes: ['app_key'],
            capabilities: {
              can_admin_profile: false,
              can_write_roots: true,
              can_receive_secret_wraps: true,
            },
            added_at: 1_700_000_010,
          },
        },
      });
      const attackerBackdatedBoot = signNostrIdentityRosterOp({
        profileId,
        signerSecretKey: fakeSk,
        createdAt: 1,
        op: {
          op: 'add_facet',
          facet: {
            pubkey: fakePk,
            purposes: ['app_key'],
            capabilities: {
              can_admin_profile: true,
              can_write_roots: true,
              can_receive_secret_wraps: true,
              can_decrypt_secret_epochs: true,
            },
            added_at: 1,
          },
        },
      });

      const components = partitionRosterOpsByBootstrap(profileId, [
        attackerBackdatedBoot,
        realBoot,
        realAdd,
      ]);
      expect(components).toHaveLength(2);
      const realComponent = components.find((ops) => ops.some((op) => op.op_id === realBoot.op_id));
      expect(realComponent?.map((op) => op.op_id)).toEqual([realBoot.op_id, realAdd.op_id]);
      const fakeComponent = components.find((ops) => ops.some((op) => op.op_id === attackerBackdatedBoot.op_id));
      expect(fakeComponent?.map((op) => op.op_id)).toEqual([attackerBackdatedBoot.op_id]);
    });
  });

  describe('Markdown and media URL validation', () => {
    it('blocks external /htree lookalikes, protocol-relative URLs, and srcset/poster leaks', async () => {
      const html = await renderMarkdownHtml(
        '<img src="https://evil.example/htree/nhash1abc/x.png" srcset="https://evil.example/a.png 2x"><img src="//evil.example/leak.png"><video poster="https://evil.example/p.png" src="https://evil.example/v.mp4"><source src="https://evil.example/s.mp4"></video>',
        { proxyRemoteImages: true, imgproxyConfig: { url: 'https://imgproxy.iris.to', key: 'aa', salt: 'bb', enabled: true } },
      );
      expect(html).not.toContain('src="https://evil.example/htree/');
      expect(html).not.toContain('src="//evil.example');
      expect(html).not.toContain('srcset=');
      expect(html).not.toContain('poster=');
      expect(html).not.toContain('<source');
    });

    it('rejects attacker-controlled URLs containing /htree/ substring in explicit thumbnails', () => {
      const badHttp = getStableThumbnailCandidateUrls({
        thumbnailUrl: 'https://evil.example/htree/nhash1abc/thumb.png',
        npub: null,
        treeName: null,
        rootCid: null,
      });
      expect(badHttp).not.toContain('https://evil.example/htree/nhash1abc/thumb.png');

      const badJs = getStableThumbnailCandidateUrls({
        thumbnailUrl: 'javascript://foo/htree/thumb.png',
        npub: null,
        treeName: null,
        rootCid: null,
      });
      expect(badJs).not.toContain('javascript://foo/htree/thumb.png');

      const goodLocal = getStableThumbnailCandidateUrls({
        thumbnailUrl: '/htree/nhash1abc/thumb.png',
        npub: null,
        treeName: null,
        rootCid: null,
      });
      expect(goodLocal).toContain('/htree/nhash1abc/thumb.png');
    });

    it('restricts local app media and blocks cross-port loopback fetches', () => {
      expect(isLocalAppMediaUrl('https://evil.example/htree/x.png')).toBe(false);
      expect(isLocalAppMediaUrl('blob:https://drive.iris.to/123')).toBe(true);
      expect(isPermittedPictureFetchUrl('http://127.0.0.1:9999/secret.png')).toBe(false);
      expect(isPermittedPictureFetchUrl('http://localhost:8080/secret.png')).toBe(false);
      expect(isPermittedPictureFetchUrl('data:image/png;base64,iVBORw0KGgo=')).toBe(true);
    });
  });

  describe('ZIP path traversal and zip bomb protection', () => {
    it('rejects Zip Slip traversal, absolute paths, drive letters, and control chars', () => {
      expect(sanitizeArchivePath('folder/file.txt')).toBe('folder/file.txt');
      expect(sanitizeArchivePath('.gitignore')).toBe('.gitignore');
      expect(sanitizeArchivePath('../evil.txt')).toBeNull();
      expect(sanitizeArchivePath('a/../../evil.txt')).toBeNull();
      expect(sanitizeArchivePath('..\\evil.txt')).toBeNull();
      expect(sanitizeArchivePath('/etc/passwd')).toBeNull();
      expect(sanitizeArchivePath('C:\\Windows\\win.ini')).toBeNull();
      expect(sanitizeArchivePath('bad\x00name.txt')).toBeNull();
    });

    it('drops traversal entries when listing or extracting ZIP archives', () => {
      const archive = zipSync({
        '../escape.txt': strToU8('bad'),
        'safe/ok.txt': strToU8('good'),
        '/abs.txt': strToU8('nope'),
      });
      const list = getArchiveFileList(archive);
      expect(list.files.map((f) => f.name)).toEqual(['safe/ok.txt']);
      const extracted = extractArchive(archive, 'bundle.zip');
      expect(extracted.map((f) => f.name)).toEqual(['safe/ok.txt']);
    });

    it('rejects archives exceeding total uncompressed byte limits', () => {
      const payload = new Uint8Array(1024 * 1024);
      const archive = zipSync({ 'big.bin': payload }, { level: 9 });
      expect(() => boundedUnzipSync(archive, { maxTotalBytes: 64 * 1024 })).toThrow(/exceeds maximum/i);
    });
  });

  describe('Sheets style, CSV, and formula hardening', () => {
    it('sanitizes malicious style/border properties and escapes clipboard CSS and CSV formulas', () => {
      const dirty = sanitizeCellStyle({
        c: '#112233; background: url(https://evil.example)',
        bg: 'red" onclick="alert(1)',
        fs: 12,
        b: 1,
        bt: 's#112233" onmouseover="alert(1)',
      });
      expect(dirty.c).toBeUndefined();
      expect(dirty.bg).toBeUndefined();
      expect(dirty.bt).toBeUndefined();
      expect(dirty.fs).toBe(12);
      expect(dirty.b).toBe(1);
      expect(readBorder('s#123456;color:red')?.color).toBe('');

      const css = cellCss({ c: '#ff0000" onmouseover="alert(1)' });
      expect(css).toBe('');

      const ctl = new SheetController(new Y.Doc());
      ctl.start(true);
      ctl.sheet.setRaw(0, 0, '\'=HYPERLINK("http://evil.example")');
      ctl.sheet.styles.set(`${ctl.sheet.rows.ids[0]}:${ctl.sheet.cols.ids[0]}`, { c: '#ff0000" onload="alert(1)' });
      copySelection(ctl);
      const html = copiedHtml(ctl);
      expect(html).not.toContain('onload=');
      const csv = exportCsv(ctl);
      expect(csv.trim()).toBe(`"'=HYPERLINK(""http://evil.example"")"`);
    });

    it('matches wildcards in polynomial time without ReDoS and rejects out-of-range dates/depth', () => {
      const start = Date.now();
      const matcher = wildcardMatcher('a*a*a*a*a*a*a*a*a*a*b');
      expect(matcher('a'.repeat(5_000))).toBe(false);
      expect(wildcardSearch('a*a*a*a*a*a*a*a*a*a*b', 'a'.repeat(5_000))).toBe(-1);
      expect(Date.now() - start).toBeLessThan(1000);

      expect(wildcardMatcher('h?llo*world')('Hello big World')).toBe(true);
      expect(wildcardSearch('a?c*e', 'xxabcyyezz')).toBe(2);
      expect(wildcardSearch('*world', 'hello world')).toBe(0);

      const host = {
        resolve: () => ({ sheetId: 's', rect: { r1: 0, c1: 0, r2: 0, c2: 0 } }),
        cell: () => null,
        now: () => new Date(2026, 0, 1),
        random: () => 0.5,
      };
      const dateResult = evaluateFormula(parseFormula('=NETWORKDAYS(1e20, 1e20)', 'a1'), host, { sheetId: 's', row: 0, col: 0 });
      expect(dateResult).toMatchObject({ code: '#NUM!' });

      expect(() => parseFormula(`=${'('.repeat(200)}1${')'.repeat(200)}`, 'a1')).toThrow(/nested too deeply/i);
    });
  });

  describe('Forms CSV and question ID hardening', () => {
    it('neutralizes formula cells in exported form response CSV and rejects unsafe question IDs', () => {
      const csv = responsesCsv(
        [{ id: 'abc123', type: 'short', title: '=EvilHeader', required: false }],
        [
          {
            id: 'r1',
            from: '0'.repeat(64),
            at: 1_700_000_000,
            answers: { abc123: '=CMD|" /C calc"!A0' },
          },
        ],
        true,
        () => '+Attacker',
      );
      expect(csv).toContain("'=EvilHeader");
      expect(csv).toContain("'+Attacker");
      expect(csv).toContain(`"'=CMD|"" /C calc""!A0"`);

      const ydoc = new Y.Doc();
      const questions = ydoc.getArray<Y.Map<unknown>>('questions');
      const badQ = new Y.Map<unknown>();
      badQ.set('id', 'abc" /><script>');
      badQ.set('type', 'short');
      badQ.set('title', 'Bad');
      const goodQ = new Y.Map<unknown>();
      goodQ.set('id', 'deadbeef');
      goodQ.set('type', 'short');
      goodQ.set('title', 'Good');
      questions.push([badQ, goodQ]);
      const form = readForm(ydoc);
      expect(form.questions.map((q) => q.id)).toEqual(['deadbeef']);
    });
  });
});
