// Two browsers linked to one account each show, under Storage, both devices:
// whether they are in sync and how much of the Drive each holds, from the
// reports the devices send each other. The second browser has the Drive's
// folders but has not opened the file, so it does not hold all of it; once
// it has, opened afresh on Storage it measures again and holds all of it.
import { expect, test, type Page } from './fixtures';
import { createDriveProfile, prepareFreshSession } from './documents.helpers';
import { expectFolderEditable, fileRow, openRowMenu } from './test-utils';

const FILE = { name: 'trip-notes.txt', line: 'Notes from the trip, written on the first device. ' };

async function requestLink(page: Page): Promise<string> {
  await page.goto(`${new URL(page.url()).origin}/#/users`);
  await page.getByTestId('add-existing-profile').click();
  await expect(page.getByTestId('device-approval-qr')).toBeVisible({ timeout: 30_000 });
  return page.evaluate(() => {
    const stored = JSON.parse(localStorage.getItem('iris:drive:pending-device-approval') ?? 'null') as { url?: string } | null;
    return stored?.url ?? '';
  });
}

async function openStorage(page: Page): Promise<void> {
  await page.goto(`${new URL(page.url()).origin}/#/settings/storage`);
  await expect(page.getByTestId('device-storage')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('device-storage-row')).toHaveCount(2, { timeout: 60_000 });
}

function row(page: Page, current: boolean) {
  return page.getByTestId('device-storage-row').filter(current ? { hasText: 'This device' } : { hasNotText: 'This device' });
}

async function expectStableStorageRows(page: Page) {
  const states = await page.evaluate(async () => {
    const { deviceStorage } = await import('/src/lib/deviceStorage.ts');
    const original = (() => {
      let snapshot!: Parameters<typeof deviceStorage.set>[0];
      deviceStorage.subscribe((state) => { snapshot = state; })();
      return snapshot;
    })();
    const measure = async (state: typeof original) => {
      deviceStorage.set(state);
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const rows = [...document.querySelectorAll('[data-testid="device-storage-row"], [data-testid="backup-settings"]')];
      const bounds = rows.map((element) => {
        const { top, height } = element.getBoundingClientRect();
        return { top, height };
      });
      return {
        bounds,
        status: document.querySelector('[data-testid="device-storage-sync"]')?.textContent?.trim() ?? null,
      };
    };
    const remote = Object.keys(original.reports).find((key) => key !== original.device)!;
    const version = { seq: 1, publishedAt: 1 };
    try {
      return {
        unreported: await measure({ ...original, reports: {} }),
        behind: await measure({
          ...original,
          reports: { ...original.reports, [remote]: { ...original.reports[remote], seen: {} } },
          versions: { [original.device!]: version },
        }),
        synced: await measure({
          ...original,
          reports: { ...original.reports, [remote]: { ...original.reports[remote], seen: { [original.device!]: 1 } } },
          versions: { [original.device!]: version },
        }),
      };
    } finally {
      deviceStorage.set(original);
    }
  });
  expect(states.behind.status).toBe('Missing recent changes');
  expect(states.synced.status).toBe('In sync');
  expect(states.unreported.bounds).toEqual(states.synced.bounds);
  expect(states.behind.bounds).toEqual(states.synced.bounds);
}

test('Storage measures a profile that becomes active while the page is open', async ({ page, relayUrl }) => {
  await prepareFreshSession(page, relayUrl);
  await page.goto(`${new URL(page.url()).origin}/#/settings/storage`);
  await expect(page.getByTestId('storage-settings')).toBeVisible();
  await page.evaluate(async () => {
    const { createDriveProfile } = await import('/src/nostr');
    await createDriveProfile({ name: 'Late profile' });
  });
  await expect(page.getByTestId('device-storage-row')).toHaveCount(1);
  await expect(page.getByTestId('device-storage-summary')).toContainText('0 files', { timeout: 20_000 });
  await expect(row(page, true).getByTestId('device-storage-held')).toHaveText('Drive is empty');
  await expect(page.getByText(/measuring/i)).toHaveCount(0);
});

test('each device sees how much of the Drive the other holds, and that they are in sync', async ({ page, browser, relayUrl }, testInfo) => {
  test.setTimeout(300_000);
  await prepareFreshSession(page, relayUrl);
  const { profileId } = await createDriveProfile(page, 'Storage Devices');
  await expectFolderEditable(page);
  // A name never used before, so the file server has no copy from an earlier run.
  await page.getByTestId('upload-files-input').setInputFiles([{
    name: FILE.name,
    mimeType: 'text/plain',
    buffer: Buffer.from(`${Date.now()}\n${FILE.line.repeat(4000)}`),
  }]);
  await expect(fileRow(page, FILE.name)).toBeVisible({ timeout: 60_000 });

  const secondContext = await browser.newContext();
  try {
    const second = await secondContext.newPage();
    for (const [name, at] of [['first', page], ['second', second]] as const) {
      at.on('console', (message) => {
        if (message.text().includes('deviceStorage')) console.log(`${name}:`, message.text().slice(0, 300));
      });
    }
    await prepareFreshSession(second, relayUrl);
    const approvalUrl = await requestLink(second);
    await page.goto(`${new URL(page.url()).origin}/#/settings/user`);
    await page.getByTestId('device-approval-input').fill(approvalUrl);
    await page.getByTestId('approve-device-request').click();
    await expect(page.getByTestId('user-key-row')).toHaveCount(2, { timeout: 60_000 });
    await expect.poll(() => second.evaluate(() => JSON.parse(localStorage.getItem('iris:identity:session') ?? 'null')?.profileId ?? null), { timeout: 60_000 })
      .toBe(profileId);
    // The second browser shows the Drive, so it has its folders, but never opens the file.
    await second.goto(`${new URL(second.url()).origin}/#/`);
    await expect(fileRow(second, FILE.name)).toBeVisible({ timeout: 90_000 });

    await openStorage(page);
    await openStorage(second);

    // The first browser added the file: it holds all of the Drive.
    await expect(row(page, true).getByTestId('device-storage-held')).toHaveText('Available offline', { timeout: 60_000 });
    await expect(page.getByTestId('device-storage-summary')).toContainText('1 full copy');
    // The second has said how much it holds: not the file it never opened.
    const other = row(page, false);
    await expect(other.getByTestId('device-storage-held')).not.toHaveText('No report yet', { timeout: 90_000 });
    await expect(other.getByTestId('device-storage-held')).not.toHaveText('Available offline');
    await expect(other).toHaveCSS('border-top-style', 'solid');
    await expect(other).toHaveCSS('border-top-width', '1px');
    await expect(other.getByTestId('device-storage-space')).toBeHidden();
    await expect(other.getByTestId('device-storage-sync')).toHaveText('In sync', { timeout: 90_000 });
    await expect(other.getByTestId('device-storage-connection')).toBeVisible();
    await expect(row(page, true).getByTestId('device-storage-own-sync')).toHaveText('Up to date');
    await page.mouse.move(0, 0);
    await page.getByTestId('device-storage').screenshot({ path: testInfo.outputPath('devices-collapsed.png'), animations: 'disabled' });
    await other.getByRole('button').click();
    await expect(other.getByTestId('device-storage-space')).toContainText(/Uses .+ of .+ allowed/);

    // On Profile > Devices too, each device shows connection, sync status, and expandable details.
    await page.goto(`${new URL(page.url()).origin}/#/settings/user`);
    await expect(page.getByTestId('user-key-row')).toHaveCount(2, { timeout: 30_000 });
    await expect(page.getByTestId('user-devices-summary')).toContainText(/of 2 connected/);
    const profileSelf = page.getByTestId('user-key-row').nth(0);
    const profileOther = page.getByTestId('user-key-row').nth(1);
    await expect(profileSelf.getByTestId('user-key-sync')).toHaveText('Up to date');
    await expect(profileOther.getByTestId('user-key-connection')).toBeVisible();
    await expect(profileOther.getByTestId('user-key-sync')).toHaveText('In sync', { timeout: 30_000 });
    await profileOther.getByTestId('user-key-expand').click();
    await expect(profileOther.getByTestId('user-key-details')).toContainText(/Uses .+ of .+ allowed/);
    await page.getByTestId('user-settings-panel').screenshot({ path: testInfo.outputPath('profile-devices.png'), animations: 'disabled' });
    await openStorage(page);

    // On the second, the first holds all of it; the row opens to the folders.
    const first = row(second, false);
    await expect(first.getByTestId('device-storage-held')).toHaveText('Available offline', { timeout: 90_000 });
    await expect(row(second, true).getByTestId('device-storage-held')).not.toHaveText('Available offline');
    await first.getByRole('button').first().click();
    await expect(first.getByTestId('device-storage-sync')).toHaveText('In sync', { timeout: 90_000 });
    await expect(first.getByTestId('device-storage-folders')).toContainText('1 file not in a folder');
    await page.screenshot({ path: testInfo.outputPath('first-device.png'), fullPage: true });
    await second.screenshot({ path: testInfo.outputPath('second-device.png'), fullPage: true });

    // The second opens the file, then the app afresh on Storage: it now holds all of it.
    await second.goto(`${new URL(second.url()).origin}/#/`);
    await fileRow(second, FILE.name).dblclick();
    await expect(second.getByText(FILE.line.trim()).first()).toBeVisible({ timeout: 60_000 });
    await second.getByTestId('viewer-back').click();
    await second.goto(`${new URL(second.url()).origin}/#/settings/storage`);
    await second.reload();
    await expect(row(second, true).getByTestId('device-storage-held')).toHaveText('Available offline', { timeout: 60_000 });
    await expect(second.getByTestId('device-storage-summary')).toContainText('2 full copies');
    await expect(row(page, false).getByTestId('device-storage-held')).toHaveText('Available offline', { timeout: 90_000 });
    await expectStableStorageRows(second);

    // In the dark and at phone width, with a row open.
    await second.emulateMedia({ colorScheme: 'dark' });
    await second.setViewportSize({ width: 390, height: 844 });
    await expectStableStorageRows(second);
    await row(second, false).getByRole('button').first().click();
    await expect(row(second, false).getByTestId('device-storage-folders')).toBeVisible();
    await second.getByTestId('device-storage').scrollIntoViewIfNeeded();
    await second.getByTestId('device-storage').screenshot({ path: testInfo.outputPath('second-dark-phone.png'), animations: 'disabled' });
  } finally {
    await secondContext.close();
  }
});

test('deleting a folder on a sparse browser publishes without pulling untouched remote files', async ({ page, browser, relayUrl }) => {
  test.setTimeout(180_000);
  await prepareFreshSession(page, relayUrl);
  const { profileId } = await createDriveProfile(page, 'Sparse Delete');
  await expectFolderEditable(page);

  // Create two folders on the first browser: one untouched, one to delete on the second browser.
  const untouchedHash = await page.evaluate(async () => {
    const { getTree, LinkType } = await import('/src/store.ts');
    const { getCurrentRootCid } = await import('/src/actions/route.ts');
    const { autosaveIfOwn } = await import('/src/nostr');
    const { flushPendingPublishes } = await import('/src/treeRootCache.ts');
    const { toHex } = await import('/src/lib/nhash.ts');
    const tree = getTree();
    const root = getCurrentRootCid()!;
    const keptFile = await tree.putFile(new TextEncoder().encode('large untouched file content '.repeat(120)));
    const keptDir = await tree.putDirectory([
      { name: 'remote-only.txt', cid: keptFile.cid, size: keptFile.size, type: LinkType.Blob },
    ]);
    const deletedFile = await tree.putFile(new TextEncoder().encode('remove this folder'));
    const deletedDir = await tree.putDirectory([
      { name: 'draft.txt', cid: deletedFile.cid, size: deletedFile.size, type: LinkType.Blob },
    ]);
    let next = await tree.setEntry(root, [], 'Keep', keptDir.cid, 0, LinkType.Dir);
    next = await tree.setEntry(next, [], 'Multiplayer', deletedDir.cid, 0, LinkType.Dir);
    autosaveIfOwn(next);
    await flushPendingPublishes();
    return toHex(keptFile.cid.hash);
  });
  await expect(fileRow(page, 'Keep')).toBeVisible({ timeout: 30_000 });
  await expect(fileRow(page, 'Multiplayer')).toBeVisible({ timeout: 30_000 });

  const secondContext = await browser.newContext();
  try {
    let fetchedUntouched = false;
    await secondContext.route(`**/${untouchedHash}*`, async (route) => {
      fetchedUntouched = true;
      await route.fulfill({ status: 404, body: 'unavailable' });
    });

    const second = await secondContext.newPage();
    await prepareFreshSession(second, relayUrl);
    const approvalUrl = await requestLink(second);
    await page.goto(`${new URL(page.url()).origin}/#/settings/user`);
    await page.getByTestId('device-approval-input').fill(approvalUrl);
    await page.getByTestId('approve-device-request').click();
    await expect(page.getByTestId('user-key-row')).toHaveCount(2, { timeout: 60_000 });
    await expect.poll(() => second.evaluate(() => JSON.parse(localStorage.getItem('iris:identity:session') ?? 'null')?.profileId ?? null), { timeout: 60_000 })
      .toBe(profileId);

    // Second browser opens My Drive without ever opening `Keep/`, then deletes `Multiplayer/`.
    await second.goto(`${new URL(second.url()).origin}/#/`);
    await expect(fileRow(second, 'Keep')).toBeVisible({ timeout: 60_000 });
    await expect(fileRow(second, 'Multiplayer')).toBeVisible({ timeout: 60_000 });
    await openRowMenu(second, 'Multiplayer');
    await second.getByRole('menuitem', { name: 'Delete' }).click();
    await expect(fileRow(second, 'Multiplayer')).toHaveCount(0, { timeout: 30_000 });

    // The deletion publishes without ever pulling the untouched remote file, and propagates to the first browser.
    await page.goto(`${new URL(page.url()).origin}/#/`);
    await expect(fileRow(page, 'Keep')).toBeVisible({ timeout: 30_000 });
    await expect(fileRow(page, 'Multiplayer')).toHaveCount(0, { timeout: 60_000 });
    expect(fetchedUntouched).toBe(false);

    await openStorage(second);
    await expect(row(second, true).getByTestId('device-storage-own-sync')).toHaveText('Up to date');
  } finally {
    await secondContext.close();
  }
});
