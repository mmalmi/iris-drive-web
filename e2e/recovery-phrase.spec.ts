// A recovery phrase, as a person meets it: Backup says there is none and
// leads to Settings, where 12 words are shown once, two of them are typed back
// and only then is the phrase added. A fresh browser then signs in with those
// words through Sign in > Recovery phrase and finds the Drive's files.
import { expect, test, type Page } from './fixtures';
import { createDriveProfile, prepareFreshSession } from './documents.helpers';
import { expectFolderEditable, fileRow, openRowMenu } from './test-utils';
import WebSocket from 'ws';
import { getPublicKey } from 'nostr-tools';
import { privateKeyFromSeedWords } from 'nostr-tools/nip06';

const PHONE = { width: 390, height: 844 };
const JARGON = [/npub/i, /nsec/i, /relay/i, /nostr/i, /facet/i, /epoch/i, /mnemonic/i, /bip-?39/i];

async function uploadFile(page: Page, name: string): Promise<void> {
  await expectFolderEditable(page);
  await page.getByTestId('upload-files-input').setInputFiles([{
    name,
    mimeType: 'text/plain',
    buffer: Buffer.from(`kept safe ${Date.now()}`),
  }]);
  await expect(fileRow(page, name)).toBeVisible({ timeout: 60_000 });
}

/** Makes a recovery phrase in Settings and returns its words. */
async function createRecoveryPhrase(page: Page, screenshot?: (name: string) => Promise<void>, waitForSaved = true, waitForAdded = true): Promise<string[]> {
  const section = page.getByTestId('recovery-phrase-settings');
  await section.getByTestId('create-recovery-phrase').click();
  const words = await section.getByTestId('recovery-phrase-word').allTextContents();
  expect(words).toHaveLength(12);
  await screenshot?.('words');
  await section.getByTestId('recovery-phrase-written').click();

  const add = section.getByTestId('add-recovery-phrase');
  await screenshot?.('check');
  const inputs = section.getByTestId('recovery-phrase-check');
  await expect(inputs).toHaveCount(2);
  const positions: number[] = [];
  for (const label of await section.locator('label > span').allTextContents()) {
    positions.push(Number(label.replace('Word ', '')) - 1);
  }
  // A wrong word keeps the phrase from being added.
  await inputs.nth(0).fill(words[positions[0]] === 'zoo' ? 'abandon' : 'zoo');
  await inputs.nth(1).fill(words[positions[1]]);
  await expect(add).toBeDisabled();
  await inputs.nth(0).fill(` ${words[positions[0]].toUpperCase()} `);
  await expect(add).toBeEnabled();
  await add.click();
  if (!waitForAdded) return words;
  await expect(section.getByTestId('recovery-phrase-status')).toContainText('Recovery phrase added on', { timeout: 30_000 });
  // The page asks us to stay until the recovery record and wrapped files are saved.
  if (waitForSaved) {
    try {
      await expect(section.getByTestId('recovery-phrase-saved')).toBeVisible({ timeout: 60_000 });
    } catch (error) {
      // Keep metadata only: the phrase and decryption keys never enter the diagnostic.
      const recoveryPubkey = getPublicKey(privateKeyFromSeedWords(words.join(' ')));
      const diagnostic = await page.evaluate(async (recovery) => {
        const { getCurrentNostrIdentitySession } = await import('/src/nostr/auth.ts');
        const { treeRootRegistry } = await import('/src/TreeRootRegistry.ts');
        const { profileDriveProjection } = await import('/src/drive/profileDriveProjection.ts');
        const { getWorkerAdapter } = await import('/src/workerAdapter.ts');
        const { getNostrRelayUrls } = await import('/src/nostr/client.ts');
        const session = getCurrentNostrIdentitySession()!;
        const hex = (bytes?: Uint8Array) => bytes && Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
        const roots = Object.fromEntries(['main', 'trash'].map(drive => {
          const root = treeRootRegistry.get(session.profileId, drive);
          return [drive, { local: root && { hash: hex(root.hash), source: root.source, dirty: root.dirty },
            contribution: hex(profileDriveProjection.contributionRoot(session.profileId, drive, session.appKeyPubkey)?.hash),
            versions: profileDriveProjection.heldVersions(session.profileId, drive, new Set([session.appKeyPubkey])) }];
        }));
        const relays = getNostrRelayUrls();
        const result = await getWorkerAdapter()!.queryEvents!([
          { authors: [recovery] }, { authors: [session.appKeyPubkey], kinds: [30078] },
        ], { cache: 'network-only', localEcho: false, sources: [], relays, deadline: Date.now() + 5000 });
        return { roots, relays, events: result.events.map(event => ({ id: event.id, authorIsRecovery: event.pubkey === recovery,
          kind: event.kind, tags: event.tags, wrappedForRecovery: (() => { try {
            return Object.hasOwn(JSON.parse(event.content).root_key_wraps ?? {}, recovery);
          } catch { return false; } })() })) };
      }, recoveryPubkey).catch(diagnosticError => ({ diagnosticError: String(diagnosticError) }));
      await test.info().attach('recovery-confirmation.json', { body: JSON.stringify(diagnostic, null, 2), contentType: 'application/json' });
      console.log('Recovery confirmation diagnostic:', JSON.stringify(diagnostic));
      throw error;
    }
  }
  await expect(section.getByTestId('recovery-phrase-word')).toHaveCount(0);
  return words;
}

/** The Drive roots the relay holds from `author`: who each one's key is wrapped for. */
function rootWraps(relayUrl: string, author: string, d?: string): Promise<string[][]> {
  return new Promise((resolve) => {
    const ws = new WebSocket(relayUrl);
    const found: string[][] = [];
    ws.on('open', () => ws.send(JSON.stringify(['REQ', 'roots', { kinds: [30078], authors: [author], ...(d ? { '#d': [d] } : {}) }])));
    ws.on('message', (raw) => {
      const message = JSON.parse(String(raw));
      if (message[0] === 'EVENT') {
        try {
          found.push(Object.keys(JSON.parse(message[2].content).root_key_wraps ?? {}));
        } catch {
          // Not a Drive root.
        }
      }
      if (message[0] === 'EOSE') {
        ws.close();
        resolve(found);
      }
    });
  });
}

test.describe('recovery phrase', () => {
  test('waits for the first pending files before saying the phrase is saved', async ({ page, browser, relayUrl }) => {
    test.setTimeout(240_000);
    await prepareFreshSession(page, relayUrl);
    await page.evaluate(async () => {
      const { getWorkerAdapter } = await import('/src/workerAdapter.ts');
      const adapter = getWorkerAdapter()!;
      const state = window as unknown as {
        releaseRecoveryUpload: () => void;
        recoveryReads: Array<{ authors: string[]; events: number }>;
      };
      const held = new Promise<void>(resolve => { state.releaseRecoveryUpload = resolve; });
      const upload = adapter.pushToBlossom.bind(adapter);
      adapter.pushToBlossom = async (...args) => { await held; return upload(...args); };
      state.recoveryReads = [];
      const query = adapter.queryEvents!.bind(adapter);
      adapter.queryEvents = async (filters, options) => {
        const result = await query(filters, options);
        state.recoveryReads.push({ authors: filters.flatMap(filter => filter.authors ?? []), events: result.events.length });
        return result;
      };
    });
    const { profileId } = await createDriveProfile(page, 'Pending Recovery');
    await uploadFile(page, 'first-upload.txt');
    await page.goto(`${new URL(page.url()).origin}/#/settings/account/recovery`);
    await expect(page.getByText('Uploaded first-upload.txt')).toHaveCount(0, { timeout: 10_000 });
    const phrase = (await createRecoveryPhrase(page, undefined, false)).join(' ');
    const recoveryKey = getPublicKey(privateKeyFromSeedWords(phrase));
    // A real relay has answered the phrase's query, while its files are held.
    await expect.poll(() => page.evaluate(key => (window as unknown as {
      recoveryReads: Array<{ authors: string[]; events: number }>;
    }).recoveryReads.some(read => read.authors.includes(key) && read.events > 0), recoveryKey), { timeout: 30_000 }).toBe(true);
    await expect(page.getByTestId('recovery-phrase-saved')).toHaveCount(0);
    await page.evaluate(() => (window as unknown as { releaseRecoveryUpload: () => void }).releaseRecoveryUpload());
    await expect(page.getByTestId('recovery-phrase-saved')).toBeVisible({ timeout: 90_000 });
    await page.close();
    const fresh = await browser.newContext();
    try {
      const other = await fresh.newPage();
      await prepareFreshSession(other, relayUrl);
      await other.goto(`${new URL(other.url()).origin}/#/users/existing`);
      await expect(other.getByTestId('identity-recovery-section')).toBeVisible();
      await other.getByRole('button', { name: 'Recovery phrase' }).click();
      await other.getByLabel('Recovery phrase').fill(phrase);
      await other.getByRole('button', { name: 'Continue' }).click();
      await expect(other).toHaveURL(new RegExp(`#/${profileId}/main`), { timeout: 60_000 });
      await expect(fileRow(other, 'first-upload.txt')).toBeVisible({ timeout: 90_000 });
    } finally { await fresh.close(); }
  });

  test('waits for pending private Trash before saying the recovery phrase is saved', async ({ page, browser, relayUrl }) => {
    test.setTimeout(240_000);
    await prepareFreshSession(page, relayUrl);
    const { profileId } = await createDriveProfile(page, 'Pending Trash Recovery');
    await uploadFile(page, 'restore-pending.txt');
    await page.evaluate(async () => {
      const { getWorkerAdapter } = await import('/src/workerAdapter.ts');
      const adapter = getWorkerAdapter()!;
      const state = window as unknown as { releaseRecoveryTrash: () => void; recoveryTrashUploads: number };
      state.recoveryTrashUploads = 0;
      const held = new Promise<void>(resolve => { state.releaseRecoveryTrash = resolve; });
      const push = adapter.pushToBlossom.bind(adapter);
      adapter.pushToBlossom = async (...args) => {
        if (args[2] === 'trash') { state.recoveryTrashUploads += 1; await held; }
        return push(...args);
      };
    });
    await (await openRowMenu(page, 'restore-pending.txt')).getByRole('menuitem', { name: 'Delete' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Deleted “restore-pending.txt”' })).toBeVisible();
    await expect.poll(() => page.evaluate(() => (window as unknown as { recoveryTrashUploads: number }).recoveryTrashUploads)).toBeGreaterThan(0);
    await page.goto(`${new URL(page.url()).origin}/#/settings/account/recovery`);
    let words: string[] = [];
    try {
      words = await createRecoveryPhrase(page, undefined, false, false);
      // Keep only the Trash upload held. This bounded negative-observation window
      // lets the local relay acknowledge the phrase/main while Trash is unavailable.
      const until = Date.now() + 5_000;
      await expect.poll(() => Date.now(), { intervals: [250], timeout: 8_000 }).toBeGreaterThan(until);
      await expect(page.getByTestId('recovery-phrase-saved')).toHaveCount(0, { timeout: 1_000 });
    } finally {
      await page.evaluate(() => (window as unknown as { releaseRecoveryTrash: () => void }).releaseRecoveryTrash());
    }
    await expect(page.getByTestId('recovery-phrase-saved')).toBeVisible({ timeout: 90_000 });
    await page.close();
    const fresh = await browser.newContext();
    try {
      const other = await fresh.newPage();
      await prepareFreshSession(other, relayUrl);
      await other.goto(`${new URL(other.url()).origin}/#/users/existing`);
      await other.getByRole('button', { name: 'Recovery phrase' }).click();
      await other.getByLabel('Recovery phrase').fill(words.join(' '));
      await other.getByRole('button', { name: 'Continue', exact: true }).click();
      await expect(other).toHaveURL(new RegExp(`#/${profileId}/main`), { timeout: 60_000 });
      await other.evaluate(() => { location.hash = '/trash'; });
      const restore = other.getByRole('button', { name: 'Restore restore-pending.txt', exact: true });
      await expect(restore).toBeVisible({ timeout: 60_000 });
      await restore.click();
      await expect(restore).toHaveCount(0);
      await other.evaluate(id => { location.hash = '/' + id + '/main'; }, profileId);
      await expect(fileRow(other, 'restore-pending.txt')).toBeVisible();
      await fileRow(other, 'restore-pending.txt').getByRole('link').dblclick();
      await expect(other.locator('pre')).toContainText('kept safe ');
    } finally { await fresh.close(); }
  });

  test('made in Settings, it signs a fresh browser in to the same Drive', async ({ page, browser, relayUrl }, testInfo) => {
    test.setTimeout(300_000);
    await prepareFreshSession(page, relayUrl);
    const { profileId } = await createDriveProfile(page, 'Recovery Test');
    await uploadFile(page, 'kept.txt');

    // Backup says there is no phrase yet and leads to making one.
    await page.goto(`${new URL(page.url()).origin}/#/settings/backup`);
    const restore = page.getByTestId('backup-restore');
    await expect(restore.getByTestId('backup-recovery-phrase')).toContainText('no recovery phrase', { timeout: 30_000 });
    await restore.getByRole('link', { name: 'Create recovery phrase' }).click();
    await expect(page).toHaveURL(/#\/settings\/account\/recovery$/);
    const section = page.getByTestId('recovery-phrase-settings');
    await expect(section).toContainText('brings your files back');
    await expect(section.getByTestId('recovery-phrase-status')).toHaveText('You have no recovery phrase yet.');
    await expect(page.getByText('Uploaded kept.txt')).toHaveCount(0, { timeout: 10_000 });
    await section.screenshot({ path: testInfo.outputPath('desktop-light-section-before.png') });

    const words = await createRecoveryPhrase(page, (name) => section.screenshot({ path: testInfo.outputPath(`desktop-light-${name}.png`) }));
    await section.screenshot({ path: testInfo.outputPath('desktop-light-section-after.png') });
    for (const word of JARGON) await expect(section).not.toContainText(word);

    // A phrase is not a device, and the words are not kept anywhere.
    await expect(page.getByTestId('user-key-row')).toHaveCount(1);
    const phrase = words.join(' ');
    expect(await page.evaluate((secret) => Object.values(localStorage).some((value) => value.includes(secret)), phrase)).toBe(false);

    await page.goto(`${new URL(page.url()).origin}/#/settings/backup`);
    await expect(restore.getByTestId('backup-recovery-phrase')).toHaveText('Your recovery phrase is set up.');

    const fresh = await browser.newContext();
    try {
      const other = await fresh.newPage();
      await prepareFreshSession(other, relayUrl);
      await other.goto(`${new URL(other.url()).origin}/#/users/existing`);
      await expect(other.getByTestId('identity-recovery-section')).toBeVisible({ timeout: 30_000 });
      await other.getByRole('button', { name: 'Recovery phrase' }).click();
      await other.getByLabel('Recovery phrase').fill(phrase);
      await other.getByRole('button', { name: 'Continue' }).click();
      await expect(other).toHaveURL(new RegExp(`#/${profileId}/main`), { timeout: 60_000 });
      await expect(fileRow(other, 'kept.txt')).toBeVisible({ timeout: 90_000 });

      // The device let in by the phrase can manage the account, as in native.
      await other.goto(`${new URL(other.url()).origin}/#/settings/account`);
      const otherSection = other.getByTestId('recovery-phrase-settings');
      await expect(otherSection.getByTestId('recovery-phrase-status')).toContainText('Recovery phrase added on', { timeout: 30_000 });
      await expect(otherSection.getByTestId('create-recovery-phrase')).toHaveText('Create a new recovery phrase');
      await expect(other.getByTestId('user-key-row')).toHaveCount(2, { timeout: 30_000 });
    } finally {
      await fresh.close();
    }
  });

  test('brings the files back when every other device is gone', async ({ page, browser, relayUrl }) => {
    test.setTimeout(300_000);
    await prepareFreshSession(page, relayUrl);
    const { profileId } = await createDriveProfile(page, 'Lost Devices');
    await uploadFile(page, 'only-here.txt');
    await uploadFile(page, 'restore-this.txt');
    await (await openRowMenu(page, 'restore-this.txt')).getByRole('menuitem', { name: 'Delete' }).click();
    await expect(fileRow(page, 'restore-this.txt')).toHaveCount(0);
    const device = await page.evaluate(() => (window as unknown as { __nostrStore: { getState: () => { pubkey: string } } }).__nostrStore.getState().pubkey);

    await page.goto(`${new URL(page.url()).origin}/#/settings/account/recovery`);
    const recoveryStarted = Date.now();
    const phrase = (await createRecoveryPhrase(page)).join(' ');
    const phraseSavedMs = Date.now() - recoveryStarted;
    const recoveryKey = getPublicKey(privateKeyFromSeedWords(phrase));

    // The page says when the phrase is safe; the relays then hold this device's
    // Drive wrapped for the phrase too. Then the device is gone.
    await expect(page.getByTestId('recovery-phrase-saved')).toBeVisible({ timeout: 60_000 });
    expect((await rootWraps(relayUrl, device)).some((wraps) => wraps.includes(recoveryKey))).toBe(true);
    const trashTag = `iris-drive/${profileId}/trash/root`;
    await expect.poll(async () => (await rootWraps(relayUrl, device, trashTag)).some(wraps => wraps.includes(recoveryKey))).toBe(true);
    await page.close();

    const coldStarted = Date.now();
    const fresh = await browser.newContext();
    try {
      const other = await fresh.newPage();
      await prepareFreshSession(other, relayUrl);
      await other.goto(`${new URL(other.url()).origin}/#/users/existing`);
      await expect(other.getByTestId('identity-recovery-section')).toBeVisible({ timeout: 30_000 });
      await other.getByRole('button', { name: 'Recovery phrase' }).click();
      await other.getByLabel('Recovery phrase').fill(phrase);
      await other.getByRole('button', { name: 'Continue' }).click();
      await expect(other).toHaveURL(new RegExp(`#/${profileId}/main`), { timeout: 60_000 });
      await expect(fileRow(other, 'only-here.txt')).toBeVisible({ timeout: 90_000 });

      // After a reload, without the phrase, the files are still there: the device published them for itself.
      await expect.poll(async () => (await rootWraps(relayUrl, await other.evaluate(() => (window as unknown as { __nostrStore: { getState: () => { pubkey: string } } }).__nostrStore.getState().pubkey))).length, { timeout: 60_000 }).toBeGreaterThan(0);
      await other.reload();
      await expect(fileRow(other, 'only-here.txt')).toBeVisible({ timeout: 90_000 });
      await other.evaluate(() => { location.hash = '/trash'; });
      const restore = other.getByRole('button', { name: 'Restore restore-this.txt' });
      await expect(restore).toBeVisible({ timeout: 30000 });
      await restore.click();
      await expect(restore).toHaveCount(0);
      await other.evaluate(id => { location.hash = '/' + id + '/main'; }, profileId);
      await expect(fileRow(other, 'restore-this.txt')).toBeVisible();
      if (process.env.DRIVE_RECOVERY_METRICS) {
        const { appendFileSync } = await import('node:fs');
        appendFileSync(process.env.DRIVE_RECOVERY_METRICS, JSON.stringify({
          label: process.env.DRIVE_RECOVERY_LABEL, phraseSavedMs,
          coldFilesAndTrashRestoreMs: Date.now() - coldStarted,
        }) + '\n');
      }
    } finally {
      await fresh.close();
    }
  });

  test('fits a phone in dark mode', async ({ page, relayUrl }, testInfo) => {
    test.setTimeout(180_000);
    await page.setViewportSize(PHONE);
    await page.emulateMedia({ colorScheme: 'dark' });
    await prepareFreshSession(page, relayUrl);
    await createDriveProfile(page, 'Phone Recovery');

    await page.goto(`${new URL(page.url()).origin}/#/settings/backup`);
    const restore = page.getByTestId('backup-restore');
    await expect(restore.getByTestId('backup-recovery-phrase')).toContainText('no recovery phrase', { timeout: 30_000 });
    await restore.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath('phone-dark-backup.png') });

    await page.goto(`${new URL(page.url()).origin}/#/settings/account/recovery`);
    const section = page.getByTestId('recovery-phrase-settings');
    await expect(section).toBeVisible({ timeout: 30_000 });
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    await section.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath('phone-dark-section-before.png') });

    await createRecoveryPhrase(page, async (name) => {
      expect(await fits()).toBe(true);
      await section.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`phone-dark-${name}.png`) });
    });
    expect(await fits()).toBe(true);
    await section.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath('phone-dark-section-after.png') });
  });
});
