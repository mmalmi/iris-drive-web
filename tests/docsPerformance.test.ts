// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { HashTree, LinkType, MemoryStore, type CID, type Store } from '@hashtree/core';
import { generateSecretKey, getPublicKey, nip44, type Event } from 'nostr-tools';
import * as Y from 'yjs';
import { DocumentSession, type DocumentChange } from '../src/lib/yjs/documentStore';
import { setEntriesForDriveRoute } from '../src/drive/profileDriveRouteEntry';
import { setProfileDriveEntries } from '../src/drive/profileDriveMutation';
import { listStoredFiles, placeBases, versionTimeline, type DocumentUpdateFile, type StoredFile } from '../src/lib/yjs/versionHistory';
import { createCommentsStore } from '../src/lib/comments/commentsStore';
import { createYjsTiptapEditor } from '../src/lib/yjs/tiptapEditor';
import { LiveChannel, type LiveTransport } from '../src/lib/yjs/liveChannel';
import { accountLiveAccess, driveLiveAccess, hasLiveAudience, shareLiveAccess } from '../src/lib/yjs/liveAccess';
import { LivePresence, presenceColor } from '../src/lib/yjs/presence.svelte';
import { addShareRecipients, createSharedFolder } from '../src/drive/shareAdmin';
import { signNostrIdentityRosterOp } from '../src/drive/protocol';

class MeteredStore implements Store {
  readonly inner = new MemoryStore();
  gets = 0;
  puts = 0;
  async get(hash: Uint8Array) {
    this.gets += 1;
    return this.inner.get(hash);
  }
  put(hash: Uint8Array, data: Uint8Array) {
    this.puts += 1;
    return this.inner.put(hash, data);
  }
  has(hash: Uint8Array) { return this.inner.has(hash); }
  delete(hash: Uint8Array) { return this.inner.delete(hash); }
  reset() { this.gets = 0; this.puts = 0; }
}

describe('Docs performance regressions', () => {
  it('saves nested documents in one ancestor pass and skips re-reading own written batches on reload', async () => {
    const store = new MeteredStore();
    const tree = new HashTree({ store });
    const empty = (await tree.putDirectory([])).cid;
    const docPath = ['Work', 'Q4', 'Specs', 'Plan.irisdoc'];
    const route = { npub: 'npub1test', treeName: 'main' };
    const state = { isLoggedIn: true, pubkey: 'a'.repeat(64) };
    let root = await setProfileDriveEntries(tree, empty, [
      { path: docPath, entry: { cid: empty, size: 0, type: LinkType.Dir }, ensureDir: true },
    ]);

    const ydoc = new Y.Doc();
    const session = new DocumentSession({
      ydoc,
      tree,
      writerId: 'aaaaaaaaaaaa',
      commit: async (change: DocumentChange) => {
        const files = await Promise.all(change.writes.map(async w => ({ path: w.path, ...(await tree.putFile(w.data)) })));
        root = await setEntriesForDriveRoute(
          tree,
          root,
          files.map(f => ({
            parentPath: [...docPath, ...f.path.slice(0, -1)],
            name: f.path.at(-1)!,
            entry: { cid: f.cid, size: f.size, type: LinkType.Blob },
          })),
          route,
          state,
          { touchDirs: [docPath] },
        );
        return files.map(f => f.cid);
      },
    });

    try {
      ydoc.getText('body').insert(0, 'Opening line.');
      await session.save();
      const firstFolder = (await tree.resolvePath(root, docPath))!;
      expect(await session.load(await tree.listDirectory(firstFolder.cid))).toBe(0);

      // Next save should refresh `Plan.irisdoc` modified_at in the same splice
      // (single ancestor rewrite) and reload 0 already-known written files.
      store.reset();
      ydoc.getText('body').insert(13, ' Next edit.');
      await session.save();
      const putsForSave = store.puts;
      // 1 blob + 7 directory nodes (writer-0, updates, Plan.irisdoc, Specs, Q4, Work, root) = 8 puts (was 12 with second pass)
      expect(putsForSave).toBeLessThanOrEqual(8);

      const parent = (await tree.resolvePath(root, docPath.slice(0, -1)))!;
      const docEntry = (await tree.listDirectory(parent.cid)).find(entry => entry.name === 'Plan.irisdoc');
      expect(typeof docEntry?.meta?.modified_at).toBe('number');

      const reloaded = await session.load(await tree.listDirectory(docEntry!.cid));
      expect(reloaded).toBe(0);
    } finally {
      session.destroy();
      ydoc.destroy();
    }
  });

  it('caches unchanged writer folders when listing version history and computes placeBases linearly', async () => {
    const store = new MemoryStore();
    const tree = new HashTree({ store });
    const makeBatch = async (text: string) => {
      const doc = new Y.Doc();
      doc.getText('body').insert(0, text);
      const put = await tree.putFile(Y.encodeStateAsUpdate(doc));
      doc.destroy();
      return put;
    };

    const a1 = await makeBatch('a1');
    const b1 = await makeBatch('b1');
    const b2 = await makeBatch('b2');
    const dirA = await tree.putDirectory([{ name: '000000100-1abcd', cid: a1.cid, size: a1.size, type: LinkType.Blob }]);
    const dirB1 = await tree.putDirectory([{ name: '000000200-1abcd', cid: b1.cid, size: b1.size, type: LinkType.Blob }]);
    const updates1 = await tree.putDirectory([
      { name: 'aaaa-0', cid: dirA.cid, size: 0, type: LinkType.Dir },
      { name: 'bbbb-0', cid: dirB1.cid, size: 0, type: LinkType.Dir },
    ]);
    const folder1 = (await tree.putDirectory([{ name: 'updates', cid: updates1.cid, size: 0, type: LinkType.Dir }])).cid;

    const dirB2 = await tree.putDirectory([
      { name: '000000200-1abcd', cid: b1.cid, size: b1.size, type: LinkType.Blob },
      { name: '000000300-2abcd', cid: b2.cid, size: b2.size, type: LinkType.Blob },
    ]);
    const updates2 = await tree.putDirectory([
      { name: 'aaaa-0', cid: dirA.cid, size: 0, type: LinkType.Dir },
      { name: 'bbbb-0', cid: dirB2.cid, size: 0, type: LinkType.Dir },
    ]);
    const folder2 = (await tree.putDirectory([{ name: 'updates', cid: updates2.cid, size: 0, type: LinkType.Dir }])).cid;

    let listCalls = 0;
    const countedTree = {
      listDirectory: (cid: CID, signal?: AbortSignal) => {
        listCalls += 1;
        return tree.listDirectory(cid, signal);
      },
    };
    const folderCache = new Map<string, DocumentUpdateFile[]>();
    const first = await listStoredFiles(countedTree, folder1, folderCache);
    expect(first).toHaveLength(2);
    expect(listCalls).toBe(4); // folder + updates + aaaa-0 + bbbb-0

    listCalls = 0;
    const second = await listStoredFiles(countedTree, folder2, folderCache);
    expect(second).toHaveLength(3);
    // Unchanged `aaaa-0` is served from folderCache; only folder + updates + `bbbb-0` are listed.
    expect(listCalls).toBe(3);

    // Multi-generation placeBases produces valid timeline with base placed before next save.
    const dummyCid = { hash: new Uint8Array(32) } as CID;
    const synthetic: StoredFile[] = [
      { cid: dummyCid, writer: 'w', generation: 0, base: false, time: 1000 },
      { cid: dummyCid, writer: 'w', generation: 0, base: false, time: 2000 },
      { cid: dummyCid, writer: 'w', generation: 1, base: true, time: null },
      { cid: dummyCid, writer: 'w', generation: 2, base: true, time: null },
    ];
    const placed = placeBases(synthetic);
    expect(placed.find(f => f.generation === 1)?.time).toBe(2001);
    expect(placed.find(f => f.generation === 2)?.time).toBe(2002);
    expect(versionTimeline(placed)).toHaveLength(1);
  });

  it('batches CommentsStore writes into one Yjs transaction and one observer notification per action', () => {
    const ydoc = new Y.Doc();
    let yUpdates = 0;
    let notifications = 0;
    ydoc.on('update', () => { yUpdates += 1; });
    const comments = createCommentsStore(ydoc);
    comments.subscribe(() => { notifications += 1; });

    yUpdates = 0;
    notifications = 0;
    const id = comments.createThread('quoted', 'first comment', 'npub1a');
    expect(yUpdates).toBe(1);
    expect(notifications).toBe(1);
    expect(comments.getState().activeThreadId).toBe(id);
    expect(comments.getState().panelOpen).toBe(true);

    yUpdates = 0;
    notifications = 0;
    comments.addReply(id, 'a reply', 'npub1b');
    expect(yUpdates).toBe(1);
    expect(notifications).toBe(1);

    yUpdates = 0;
    notifications = 0;
    comments.resolveThread(id);
    expect(yUpdates).toBe(1);
    expect(notifications).toBe(1);

    yUpdates = 0;
    notifications = 0;
    comments.unresolveThread(id);
    expect(yUpdates).toBe(1);
    expect(notifications).toBe(1);

    yUpdates = 0;
    notifications = 0;
    comments.deleteThread(id);
    expect(yUpdates).toBe(1);
    expect(notifications).toBe(1);
    expect(comments.getState().activeThreadId).toBeNull();

    comments.destroy();
    ydoc.destroy();
  });

  it('skips live channel timers and traffic when a single-device document has no remote audience', async () => {
    vi.useFakeTimers();
    try {
      const deviceSecret = generateSecretKey();
      const deviceKey = getPublicKey(deviceSecret);
      const profileId = '123e4567-e89b-42d3-a456-426614174299';
      const capabilities = { can_write_roots: true, can_admin_profile: true, can_receive_secret_wraps: true, can_decrypt_secret_epochs: true };
      const add1 = signNostrIdentityRosterOp({
        signerSecretKey: deviceSecret, profileId, createdAt: 5,
        op: { op: 'add_facet', facet: { pubkey: deviceKey, purposes: ['app_key'], capabilities, added_at: 5 } },
      });
      const rotate = signNostrIdentityRosterOp({
        signerSecretKey: deviceSecret, profileId, createdAt: 6, parents: [add1.op_id],
        op: { op: 'rotate_secret_epoch', epoch: 1, wrapped_secrets: { [deviceKey]: nip44.v2.encrypt('secret-32-bytes', nip44.v2.utils.getConversationKey(deviceSecret, deviceKey)) } },
      });
      const soloDrive = driveLiveAccess(profileId, [add1, rotate], deviceKey, deviceSecret, { name: 'Me', npub: null });
      expect(hasLiveAudience(soloDrive, deviceKey)).toBe(false);
      expect(hasLiveAudience(accountLiveAccess(deviceSecret, { name: 'Me', npub: null }), deviceKey)).toBe(false);

      // Linking a second device activates the live audience.
      const secondKey = getPublicKey(generateSecretKey());
      const add2 = signNostrIdentityRosterOp({
        signerSecretKey: deviceSecret, profileId, createdAt: 7, parents: [rotate.op_id],
        op: { op: 'add_facet', facet: { pubkey: secondKey, purposes: ['app_key'], capabilities, added_at: 7 } },
      });
      const twoDeviceDrive = driveLiveAccess(profileId, [add1, rotate, add2], deviceKey, deviceSecret, { name: 'Me', npub: null });
      expect(hasLiveAudience(twoDeviceDrive, deviceKey)).toBe(true);

      // A shared folder with a second member has a live audience.
      const guestSecret = generateSecretKey();
      const folder = addShareRecipients(createSharedFolder({
        signerSecretKey: deviceSecret, ownerProfileId: profileId, ownerDevices: [{ pubkey: deviceKey }],
        sourcePath: 'Notes', displayName: 'Notes', ownerName: 'Owner', createdAt: 100,
      }), deviceSecret, [{
        profile_id: '123e4567-e89b-42d3-a456-426614174202',
        app_pubkey: getPublicKey(guestSecret),
        role: 'editor',
        display_name: 'Guest',
      }], 110);
      expect(hasLiveAudience(shareLiveAccess(folder, deviceKey, deviceSecret), deviceKey)).toBe(true);

      // With empty keys, LiveChannel sends zero events and schedules zero intervals.
      const ydoc = new Y.Doc();
      const presence = new LivePresence(ydoc, { name: 'Me', color: presenceColor(deviceKey), key: deviceKey, id: profileId });
      const sent: Event[] = [];
      const transport: LiveTransport = { listen: () => () => {}, send: (ev) => { sent.push(ev); } };
      const beforeTimers = vi.getTimerCount();
      const channel = new LiveChannel({
        ydoc, presence, transports: [transport], deviceSecretKey: deviceSecret,
        canEdit: () => true, identify: () => null,
      });
      channel.setKeys([]);
      expect(vi.getTimerCount()).toBe(beforeTimers);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sent).toHaveLength(0);
      channel.destroy();
      presence.destroy();
      ydoc.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves document images via NodeView without touching foreign URLs or scanning text edits', () => {
    const ydoc = new Y.Doc();
    const element = document.createElement('div');
    document.body.append(element);
    const urls = new Map<string, string>();
    let resolveCalls = 0;
    const { editor, commentsStore, resolveImages } = createYjsTiptapEditor({
      element,
      ydoc,
      canEdit: true,
      handleImageUpload: () => {},
      resolveImageSrc: (img) => {
        resolveCalls += 1;
        const filename = img.dataset.attachment;
        const url = filename ? urls.get(filename) : undefined;
        if (url && img.getAttribute('src') !== url) img.src = url;
      },
      attachmentUrl: (name) => urls.get(name),
      storeImage: () => Promise.reject(new Error('unused')),
      onNotice: () => {},
      onCommentsState: () => {},
      onLinkShortcut: () => {},
    });

    try {
      editor.commands.setContent('<p>Hello</p><img src="https://evil.example/track.png"><img src="attachments:photo.png" alt="Photo"><p>Tail</p>');
      const imgs = element.querySelectorAll('img');
      expect(imgs).toHaveLength(2);
      // Foreign image never receives a DOM src attribute.
      expect(imgs[0]!.hasAttribute('src')).toBe(false);
      // Attachment image remembers its dataset name and resolves when its URL arrives.
      expect(imgs[1]!.dataset.attachment).toBe('photo.png');
      expect(imgs[1]!.hasAttribute('src')).toBe(false);

      resolveCalls = 0;
      editor.commands.setTextSelection(1);
      editor.commands.insertContent('More words ');
      // Text edits never trigger image resolution scans.
      expect(resolveCalls).toBe(0);

      urls.set('photo.png', 'blob:resolved-photo');
      resolveImages();
      expect(element.querySelectorAll('img')[1]!.getAttribute('src')).toBe('blob:resolved-photo');
    } finally {
      commentsStore.destroy();
      editor.destroy();
      ydoc.destroy();
      element.remove();
    }
  });
});
