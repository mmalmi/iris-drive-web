import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import * as Y from 'yjs';
import { expect, test, type Page } from './fixtures';
import { configureNativeRelay, idriveBin, irisDriveAvailable, nativeEnvironment, runIdriveJson } from './native-idrive';
import { chooseNew, getTestBlossomUrl } from './test-utils';
import { createDocument, createDriveProfile, documentBody, prepareFreshSession, typeInDocument } from './documents.helpers';

function nativeProfile(root: string, name: string, relayUrl: string): string {
  const dir = path.join(root, name);
  configureNativeRelay(dir, relayUrl);
  runIdriveJson(dir, ['blossom-servers', 'remove', 'https://upload.iris.to']);
  runIdriveJson(dir, ['blossom-servers', 'add', getTestBlossomUrl()]);
  runIdriveJson(dir, ['init', '--label', name]);
  runIdriveJson(dir, ['publish', '--relay', relayUrl, '--timeout', '2']);
  return dir;
}

function onThisOrigin(page: Page, link: string): string {
  return `${new URL(page.url()).origin}/#${link.split('#')[1]}`;
}

function linkPayload(url: string): { v: number; key: string; share_id: string; role: string } {
  return JSON.parse(Buffer.from(new URL(url).hash.split('/').at(-1)!, 'base64url').toString('utf8'));
}

function listsFile(dir: string, file: string): boolean {
  return runIdriveJson(dir, ['provider', 'list']).entries.some((entry: { path: string }) => entry.path === file);
}

/** One sync pass at a time, until `done` holds: what the app does whenever it is open. */
async function syncUntil(dir: string, relayUrl: string, done: () => boolean): Promise<void> {
  await expect.poll(() => {
    runIdriveJson(dir, ['sync', '--relay', relayUrl, '--timeout', '2']);
    return done();
  }, { timeout: 90_000, intervals: [500, 1000, 2000] }).toBe(true);
}

test.describe('sharing by link between the app and the browser', () => {
  test.setTimeout(240_000);
  test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

  test('a native owner can leave before web viewers and editors open their links', async ({ page, browser, relayUrl }, testInfo) => {
    test.skip(!irisDriveAvailable() && !process.env.IRIS_DRIVE_BIN, 'Native Drive is required for this cross-app journey');
    const root = testInfo.outputPath('profiles');
    fs.mkdirSync(root, { recursive: true });
    const alice = nativeProfile(root, 'alice', relayUrl);
    const source = path.join(root, 'source');
    fs.mkdirSync(path.join(source, 'Picnic'), { recursive: true });
    fs.writeFileSync(path.join(source, 'Picnic', 'Plan.txt'), 'Meet at noon.');
    fs.writeFileSync(path.join(source, 'Private.txt'), 'Not shared.');
    runIdriveJson(alice, ['import', source]);
    const { share } = runIdriveJson(alice, ['shares', 'create', 'Picnic']);
    const { link: view } = runIdriveJson(alice, ['shares', 'link', share.share_id, '--role', 'reader']);
    const { link: edit } = runIdriveJson(alice, ['shares', 'link', share.share_id, '--role', 'editor']);
    for (const [link, role] of [[view, 'reader'], [edit, 'editor']]) {
      const payload = linkPayload(link);
      expect([payload.v, payload.role, payload.share_id]).toEqual([2, role, share.share_id]);
    }
    expect(linkPayload(view).key === linkPayload(edit).key).toBe(false);

    await prepareFreshSession(page, relayUrl);
    await page.goto(onThisOrigin(page, view));
    await page.getByTestId('share-join-guest').click();
    await expect(page.getByRole('link', { name: /^Plan\.txt\b/ })).toBeVisible({ timeout: 90_000 });
    await expect(page.getByTestId('upload-files-input')).toHaveCount(0);
    await expect(page.getByText('Private.txt', { exact: true })).toHaveCount(0);
    await page.getByRole('link', { name: /^Plan\.txt\b/ }).dblclick();
    await expect(page.getByText('Meet at noon.', { exact: true })).toBeVisible({ timeout: 60_000 });
    await page.screenshot({ path: testInfo.outputPath('visitor-reads-native-share.png') });
    await page.getByRole('link', { name: 'Back to folder' }).click();

    const context = await browser.newContext();
    try {
      const editor = await context.newPage();
      await prepareFreshSession(editor, relayUrl);
      await editor.goto(onThisOrigin(editor, edit));
      await editor.getByTestId('share-join-guest').click();
      await expect(editor.getByRole('link', { name: /^Plan\.txt\b/ })).toBeVisible({ timeout: 60_000 });
      await editor.getByTestId('upload-files-input').setInputFiles({
        name: 'Menu.txt', mimeType: 'text/plain', buffer: Buffer.from('Peaches'),
      });
      await expect(page.getByRole('link', { name: /^Menu\.txt\b/ })).toBeVisible({ timeout: 90_000 });
      // The native owner is started again only after both web guests have synced.
      await syncUntil(alice, relayUrl, () => listsFile(alice, 'Picnic/Menu.txt'));
      const exported = path.join(root, 'exported.txt');
      runIdriveJson(alice, ['provider', 'read', 'Picnic/Menu.txt', exported]);
      expect(fs.readFileSync(exported, 'utf8')).toBe('Peaches');
    } finally {
      await context.close();
    }
  });

  test('a native owner can remove the comment link and preserve web reviews for a fresh viewer', async ({ page, browser, relayUrl }, testInfo) => {
    test.skip(!irisDriveAvailable() && !process.env.IRIS_DRIVE_BIN, 'Native Drive is required for this cross-app journey');
    const root = testInfo.outputPath('profiles');
    fs.mkdirSync(root, { recursive: true });
    const owner = nativeProfile(root, 'owner', relayUrl);
    const source = path.join(root, 'source');
    const changes = path.join(source, 'Review.irisdoc', 'updates', 'initial');
    fs.mkdirSync(changes, { recursive: true });
    const doc = new Y.Doc();
    const paragraph = new Y.XmlElement('paragraph');
    const text = new Y.XmlText();
    text.insert(0, 'Draft agenda.');
    paragraph.insert(0, [text]);
    doc.getXmlFragment('default').insert(0, [paragraph]);
    fs.writeFileSync(path.join(changes, 'base'), Y.encodeStateAsUpdate(doc));
    doc.destroy();
    runIdriveJson(owner, ['import', source]);
    const { share } = runIdriveJson(owner, ['shares', 'create', 'Review.irisdoc']);
    const { link: view } = runIdriveJson(owner, ['shares', 'link', share.share_id, '--role', 'reader']);
    const { link: comment } = runIdriveJson(owner, ['shares', 'link', share.share_id, '--role', 'commenter']);
    await prepareFreshSession(page, relayUrl);
    await page.goto(onThisOrigin(page, comment));
    await page.getByTestId('share-join-guest').click();
    await expect(page.getByTestId('document-content')).toContainText('Draft agenda.', { timeout: 45_000 });
    await page.getByTestId('document-comments-toggle').click();
    await page.getByTestId('share-comment-text').fill('Include a break.');
    await page.getByTestId('share-comment-post').click();
    await expect(page.getByTestId('share-comment-message')).toContainText('Include a break.');
    await page.goto('about:blank');
    runIdriveJson(owner, ['shares', 'link', share.share_id, '--role', 'commenter', '--remove']);
    const context = await browser.newContext();
    try {
      const guest = await context.newPage();
      await prepareFreshSession(guest, relayUrl);
      await guest.goto(onThisOrigin(guest, view));
      await guest.getByTestId('share-join-guest').click();
      await guest.getByTestId('document-comments-toggle').click();
      await expect(guest.getByTestId('share-comment-message')).toContainText('Include a break.', { timeout: 45_000 });
      await expect(guest.getByTestId('share-comment-text')).toHaveCount(0);
      await guest.goto(onThisOrigin(guest, comment));
      await expect(guest.getByTestId('share-join-error')).toContainText('no longer available');
    } finally { await context.close(); }
  });

  test('native viewers and editors exchange a file with the web owner offline', async ({ page, relayUrl }, testInfo) => {
    test.skip(!irisDriveAvailable() && !process.env.IRIS_DRIVE_BIN, 'Native Drive is required for this cross-app journey');
    const root = testInfo.outputPath('profiles');
    fs.mkdirSync(root, { recursive: true });

    await prepareFreshSession(page, relayUrl);
    await createDriveProfile(page, 'Owner');
    await chooseNew(page, 'Folder');
    await page.getByPlaceholder('Folder name...').fill('Trip');
    await page.getByPlaceholder('Folder name...').press('Enter');
    await page.getByRole('link', { name: /^Trip\b/ }).first().dblclick();
    await expect(page).toHaveURL(/\/main\/Trip$/, { timeout: 30_000 });
    await createDocument(page, 'Packing');
    await typeInDocument(page, 'Tent and maps.');
    await expect(documentBody(page)).toContainText('Tent and maps.');
    await page.getByRole('link', { name: 'Back to folder' }).click();
    await page.locator('button[title="Share"]').filter({ visible: true }).first().click();
    if (await page.getByTestId('share-people').count() === 0) await page.getByTestId('share-tab-people').click();
    const permission = page.getByRole('group', { name: 'Can view', exact: true });
    const create = permission.getByRole('button', { name: 'Create link' });
    const copy = permission.getByRole('button', { name: 'Copy link' });
    await expect(create.or(copy)).toBeVisible({ timeout: 30_000 });
    if (await create.isVisible()) await create.click();
    await copy.click({ timeout: 60_000 });
    const viewLink = await page.evaluate(() => navigator.clipboard.readText());
    const editing = page.getByRole('group', { name: 'Can edit', exact: true });
    await editing.getByRole('button', { name: 'Create link' }).click();
    await editing.getByRole('button', { name: 'Copy link' }).click({ timeout: 60_000 });
    const editLink = await page.evaluate(() => navigator.clipboard.readText());
    expect(linkPayload(editLink).key === linkPayload(viewLink).key).toBe(false);
    await page.keyboard.press('Escape');
    const ownerAddress = page.url();
    await page.goto('about:blank');
    await page.context().setOffline(true);
    const bob = nativeProfile(root, 'bob', relayUrl);
    const cara = nativeProfile(root, 'cara', relayUrl);
    runIdriveJson(bob, ['shares', 'accept', viewLink]);
    runIdriveJson(cara, ['shares', 'accept', editLink]);
    for (const dir of [bob, cara]) await syncUntil(dir, relayUrl, () => listsFile(dir, 'Trip/Packing.irisdoc'));
    const input = path.join(root, 'list.txt');
    fs.writeFileSync(input, 'Water bottles');
    const daemons = [bob, cara].map(config => {
      const log = fs.openSync(path.join(config, 'test-daemon.log'), 'w');
      const process = spawn(idriveBin(), ['daemon', '--relay', relayUrl, '--no-gateway'], {
        env: nativeEnvironment(config), stdio: ['ignore', log, log],
      });
      fs.closeSync(log);
      return process;
    });
    try {
      for (const [index, dir] of [bob, cara].entries()) {
        await expect.poll(() => fs.existsSync(path.join(dir, 'daemon.lock'))
          && Number(fs.readFileSync(path.join(dir, 'daemon.lock'), 'utf8')) === daemons[index].pid).toBe(true);
      }
      expect(() => runIdriveJson(bob, ['provider', 'write', 'Trip/Forbidden.txt', input])).toThrow(/read.only|cannot write|cannot edit|edit access|not authorized/i);
      runIdriveJson(cara, ['provider', 'write', 'Trip/List.txt', input]);
      await expect.poll(() => listsFile(bob, 'Trip/List.txt'), { timeout: 60_000 }).toBe(true);
      const output = path.join(root, 'received.txt');
      runIdriveJson(bob, ['provider', 'read', 'Trip/List.txt', output]);
      expect(fs.readFileSync(output, 'utf8')).toBe('Water bottles');
    } finally {
      await Promise.all(daemons.map(async daemon => {
        if (daemon.exitCode !== null || daemon.signalCode !== null) return;
        const exited = once(daemon, 'exit');
        daemon.kill('SIGTERM');
        const timeout = setTimeout(() => daemon.kill('SIGKILL'), 5000);
        await exited;
        clearTimeout(timeout);
      }));
    }
    await page.context().setOffline(false);
    await page.goto(ownerAddress);
    await expect(page.getByRole('link', { name: /^List\.txt\b/ })).toBeVisible({ timeout: 90_000 });
  });

  test('verified link contributors interoperate across web and native when removing an edit link', async ({ page, browser, relayUrl }, testInfo) => {
    test.skip(!irisDriveAvailable() && !process.env.IRIS_DRIVE_BIN, 'Native Drive is required for this cross-app journey');
    const root = testInfo.outputPath('profiles');
    fs.mkdirSync(root, { recursive: true });

    // Direction 1 (Web -> Native): Web Bob edits via native Alice's edit link; native Alice promotes Bob when removing the link.
    const alice = nativeProfile(root, 'alice', relayUrl);
    const source = path.join(root, 'source');
    fs.mkdirSync(path.join(source, 'Field'), { recursive: true });
    fs.writeFileSync(path.join(source, 'Field', 'Seed.txt'), 'Seed');
    runIdriveJson(alice, ['import', source]);
    const { share } = runIdriveJson(alice, ['shares', 'create', 'Field']);
    const { link: nativeEdit } = runIdriveJson(alice, ['shares', 'link', share.share_id, '--role', 'editor']);

    const bobContext = await browser.newContext();
    try {
      const bobPage = await bobContext.newPage();
      await prepareFreshSession(bobPage, relayUrl);
      const bobProfile = await createDriveProfile(bobPage, 'Bob');
      await bobPage.goto(onThisOrigin(bobPage, nativeEdit));
      await expect(bobPage.getByRole('link', { name: /^Seed\.txt\b/ })).toBeVisible({ timeout: 90_000 });
      await bobPage.getByTestId('upload-files-input').setInputFiles({
        name: 'FromWeb.txt', mimeType: 'text/plain', buffer: Buffer.from('Hello from web'),
      });
      await expect(bobPage.getByRole('link', { name: /^FromWeb\.txt\b/ })).toBeVisible({ timeout: 30_000 });

      await syncUntil(alice, relayUrl, () => listsFile(alice, 'Field/FromWeb.txt'));
      const listed = runIdriveJson(alice, ['shares', 'list']).shares.find((s: { share_id: string }) => s.share_id === share.share_id);
      expect(listed.link_contributors).toEqual(expect.arrayContaining([
        expect.objectContaining({ profile_id: bobProfile.profileId, display_name: 'Bob' }),
      ]));

      runIdriveJson(alice, ['shares', 'link', share.share_id, '--role', 'editor', '--remove', '--keep-editors']);
      const afterRemove = runIdriveJson(alice, ['shares', 'list']).shares.find((s: { share_id: string }) => s.share_id === share.share_id);
      expect(afterRemove.link_contributors ?? []).toHaveLength(0);
      expect(afterRemove.members).toEqual(expect.arrayContaining([
        expect.objectContaining({ profile_id: bobProfile.profileId, role: 'editor', status: 'active' }),
      ]));

      await bobPage.reload();
      await expect(bobPage.getByTestId('upload-files-input')).toBeAttached({ timeout: 60_000 });
      await bobPage.getByTestId('upload-files-input').setInputFiles({
        name: 'AfterKeep.txt', mimeType: 'text/plain', buffer: Buffer.from('Still an editor'),
      });
      await syncUntil(alice, relayUrl, () => listsFile(alice, 'Field/AfterKeep.txt'));
      const exported = path.join(root, 'after-keep.txt');
      runIdriveJson(alice, ['provider', 'read', 'Field/AfterKeep.txt', exported]);
      expect(fs.readFileSync(exported, 'utf8')).toBe('Still an editor');
    } finally {
      await bobContext.close();
    }

    // Direction 2 (Native -> Web): Native Cara edits via web Owner's edit link; web Owner promotes Cara when removing the link.
    await prepareFreshSession(page, relayUrl);
    await createDriveProfile(page, 'Owner');
    await chooseNew(page, 'Folder');
    await page.getByPlaceholder('Folder name...').fill('Cabin');
    await page.getByPlaceholder('Folder name...').press('Enter');
    await page.getByTestId('file-list').getByRole('link', { name: /^Cabin\b/ }).first().dblclick();
    await expect(page).toHaveURL(/\/main\/Cabin$/, { timeout: 30_000 });
    await page.getByTestId('upload-files-input').setInputFiles({
      name: 'Base.txt', mimeType: 'text/plain', buffer: Buffer.from('Base'),
    });
    await expect(page.getByRole('link', { name: /^Base\.txt\b/ })).toBeVisible({ timeout: 30_000 });

    const openShare = page.locator('button[title="Share"]').filter({ visible: true }).first();
    await openShare.click();
    if (await page.getByTestId('share-people').count() === 0) await page.getByTestId('share-tab-people').click();
    const editing = page.getByRole('group', { name: 'Can edit', exact: true });
    await editing.getByRole('button', { name: 'Create link' }).click();
    await editing.getByRole('button', { name: 'Copy link' }).click({ timeout: 60_000 });
    const webEdit = await page.evaluate(() => navigator.clipboard.readText());
    await page.keyboard.press('Escape');

    const cara = nativeProfile(root, 'Cara', relayUrl);
    runIdriveJson(cara, ['shares', 'accept', webEdit]);
    await syncUntil(cara, relayUrl, () => listsFile(cara, 'Cabin/Base.txt'));
    const caraLog = fs.openSync(path.join(cara, 'test-daemon.log'), 'w');
    const caraDaemon = spawn(idriveBin(), ['daemon', '--relay', relayUrl, '--no-gateway'], {
      env: nativeEnvironment(cara), stdio: ['ignore', caraLog, caraLog],
    });
    fs.closeSync(caraLog);
    try {
      await expect.poll(() => fs.existsSync(path.join(cara, 'daemon.lock'))
        && Number(fs.readFileSync(path.join(cara, 'daemon.lock'), 'utf8')) === caraDaemon.pid).toBe(true);
      const caraFile = path.join(root, 'cara-edit.txt');
      fs.writeFileSync(caraFile, 'From native Cara');
      runIdriveJson(cara, ['provider', 'write', 'Cabin/FromCara.txt', caraFile]);
      await expect(page.getByRole('link', { name: /^FromCara\.txt\b/ })).toBeVisible({ timeout: 90_000 });

      await openShare.click();
      await expect(page.getByTestId('share-link-contributor')).toContainText('Cara', { timeout: 30_000 });
      await editing.getByRole('button', { name: 'Remove link' }).click();
      await expect(page.getByTestId('share-remove-edit-link-confirm')).toBeVisible();
      await page.getByTestId('share-remove-edit-link-keep').click();
      await expect(editing.getByRole('button', { name: 'Create link' })).toBeVisible({ timeout: 60_000 });
      await expect(page.getByTestId('share-people-member').filter({ hasText: 'Cara' })).toBeVisible({ timeout: 30_000 });
      await page.keyboard.press('Escape');

      // Cara's daemon picks up her promotion, writes directly as a permanent editor, and web Owner receives it.
      await expect.poll(() => {
        const shares = runIdriveJson(cara, ['shares', 'list']).shares as Array<{ display_name: string; members: Array<{ role: string; status: string }> }>;
        const cabin = shares.find((s) => s.display_name === 'Cabin');
        return !!cabin?.members.some((m) => m.role === 'editor' && m.status === 'active');
      }, { timeout: 60_000, intervals: [500, 1000] }).toBe(true);
      const caraAfter = path.join(root, 'cara-after.txt');
      fs.writeFileSync(caraAfter, 'Direct native edit');
      runIdriveJson(cara, ['provider', 'write', 'Cabin/CaraDirect.txt', caraAfter]);
      await expect(page.getByRole('link', { name: /^CaraDirect\.txt\b/ })).toBeVisible({ timeout: 90_000 });
    } finally {
      if (caraDaemon.exitCode === null && caraDaemon.signalCode === null) {
        const exited = once(caraDaemon, 'exit');
        caraDaemon.kill('SIGTERM');
        const timeout = setTimeout(() => caraDaemon.kill('SIGKILL'), 5000);
        await exited;
        clearTimeout(timeout);
      }
    }
  });
});
