import { expect, test, type Page } from './fixtures';
import { createDocument, createDriveProfile, documentBody, expectSaved, prepareFreshSession, typeInDocument } from './documents.helpers';
import { chooseFileAction, chooseNew, flushPendingPublishes, openListedFile } from './test-utils';

test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

async function createLink(page: Page, label: string) {
  const row = page.getByRole('group', { name: label, exact: true });
  await row.getByRole('button', { name: 'Create link' }).click();
  await expect.poll(async () => await page.getByTestId('share-people-error').textContent({timeout: 100}).catch(() => '') ||
    (await row.getByRole('button', { name: 'Copy link' }).isVisible() ? 'ready' : 'waiting'), { timeout: 45_000 }).toBe('ready');
  await row.getByRole('button', { name: 'Copy link' }).click();
  const href = await page.evaluate(() => navigator.clipboard.readText());
  expect(href).toContain('#/share-join/');
  return new URL(new URL(href).hash, page.url()).href;
}

test('two new document editors and a viewer open independent links after the owner leaves', async ({ page, browser, relayUrl }) => {
  test.setTimeout(180_000);
  await prepareFreshSession(page, relayUrl);
  await createDriveProfile(page, 'Owner');
  await createDocument(page, 'Field notes');
  await typeInDocument(page, 'Start here.');
  await expectSaved(page);
  await page.getByTestId('document-share').click();
  const viewerLink = await createLink(page, 'Can view');
  const editorLink = await createLink(page, 'Can edit');
  expect(viewerLink).not.toBe(editorLink);
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(/\/main\/Field%20notes\.irisdoc$/);
  const original = page.url();
  await page.goto('about:blank');
  await page.context().setOffline(true);
  const contexts = await Promise.all([browser.newContext(), browser.newContext(), browser.newContext()]);
  try {
    const [first, second, viewer] = await Promise.all(contexts.map(async context => {
      const guest = await context.newPage();
      await prepareFreshSession(guest, relayUrl);
      return guest;
    }));
    for (const [guest, link] of [[first, editorLink], [second, editorLink], [viewer, viewerLink]] as const) {
      await guest.goto(link);
      await guest.getByTestId('share-join-guest').click();
      await expect(documentBody(guest)).toContainText('Start here.', { timeout: 40_000 });
    }
    await expect(documentBody(viewer)).toHaveAttribute('contenteditable', 'false');
    await expect(viewer.getByTestId('access-badge')).toHaveAttribute('title', /You can view/);
    await expect(first.getByTestId('access-badge')).toHaveAttribute('title', /You can edit/);
    await typeInDocument(first, ' First edit.');
    await expectSaved(first);
    await expect(documentBody(second)).toContainText('First edit.', { timeout: 45_000 });
    await typeInDocument(second, ' Second edit.');
    await expectSaved(second);
    await expect(documentBody(first)).toContainText('Second edit.', { timeout: 45_000 });
    await Promise.all([flushPendingPublishes(first), flushPendingPublishes(second)]);
    await Promise.all(contexts.slice(0, 2).map(context => context.close()));
    await viewer.reload();
    await expect(documentBody(viewer)).toContainText('Second edit.', { timeout: 45_000 });
    await expect(documentBody(viewer)).toContainText('First edit.');
    await page.context().setOffline(false);
    await page.goto(original);
    await expect(documentBody(page)).toContainText('Second edit.', { timeout: 45_000 });
    await expect(documentBody(page)).toContainText('First edit.');
    await page.getByTestId('document-share').click();
    await page.getByTestId('web-publishing').locator('summary').click();
    await page.getByTestId('general-access-select').selectOption('public');
    await page.getByRole('button', { name: 'Make public', exact: true }).click();
    await expect(page.getByTestId('general-access-select')).toHaveValue('public');
    await expect(viewer.getByTestId('access-badge')).toHaveAttribute('data-access', 'public', { timeout: 30_000 });
    await expect(viewer.getByTestId('access-badge')).toHaveAttribute('title', /You can view/);
  } finally {
    await page.context().setOffline(false);
    await Promise.all(contexts.map(context => context.close()));
  }
});

test('editing one shared text file leaves the private files of both profiles separate', async ({ page, browser, relayUrl }) => {
  test.setTimeout(150_000);
  await prepareFreshSession(page, relayUrl);
  const owner = await createDriveProfile(page, 'Owner');
  const upload = (target: Page, name: string, value: string) => target.getByTestId('upload-files-input').setInputFiles({
    name, mimeType: 'text/plain', buffer: Buffer.from(value),
  });
  await upload(page, 'owner-private.txt', 'Private');
  await upload(page, 'shared.txt', 'Original');
  await openListedFile(page, 'shared.txt');
  await page.getByTestId('viewer-share').click();
  const viewLink = await createLink(page, 'Can view');
  const editLink = await createLink(page, 'Can edit');
  await page.keyboard.press('Escape');
  await page.goto('about:blank');
  await page.context().setOffline(true);
  const editorContext = await browser.newContext();
  const viewerContext = await browser.newContext();
  try {
    const editor = await editorContext.newPage();
    await prepareFreshSession(editor, relayUrl);
    const editorProfile = await createDriveProfile(editor, 'Editor');
    await upload(editor, 'editor-private.txt', 'Personal');
    await expect(editor.getByRole('link', {name: /^editor-private.txt/})).toBeVisible();
    await editor.goto(editLink);
    await expect(editor.getByText('Original', {exact: true})).toBeVisible();
    await expect(editor).toHaveURL(/\/main\/shared\.txt$/);
    await editor.getByTestId('viewer-menu-btn').click();
    await editor.getByTestId('viewer-edit').click();
    await editor.locator('textarea').fill('Revised');
    await editor.locator('textarea').press('ControlOrMeta+s');
    await editor.getByRole('button', {name:'Done'}).click();
    await expect(editor.getByText('Revised', {exact:true})).toBeVisible();
    await flushPendingPublishes(editor);
    const viewer = await viewerContext.newPage();
    await prepareFreshSession(viewer, relayUrl);
    await viewer.goto(viewLink);
    await viewer.getByTestId('share-join-guest').click();
    await expect(viewer.getByText('Revised', {exact:true})).toBeVisible({timeout:40000});
    await viewer.getByTestId('viewer-menu-btn').click();
    await expect(viewer.getByTestId('viewer-edit')).toHaveCount(0);
    await viewer.keyboard.press('Escape');
    await viewer.getByTestId('viewer-back').click();
    await expect(viewer.getByRole('link', {name:/^shared.txt/})).toBeVisible();
    await expect(viewer.getByRole('link', {name:/private\.txt/})).toHaveCount(0);
    await editor.goto('/#/' + editorProfile.profileId + '/main');
    await expect(editor.getByRole('link', {name:/^editor-private.txt/})).toBeVisible();
    await expect(editor.getByRole('link', {name:/^shared.txt/})).toHaveCount(0);
    await page.context().setOffline(false);
    await page.goto('/#/' + owner.profileId + '/main');
    await expect(page.getByRole('link', {name:/^owner-private.txt/})).toBeVisible();
    await expect(page.getByRole('link', {name:/^editor-private.txt/})).toHaveCount(0);
    await openListedFile(page,'shared.txt');
    await expect(page.getByText('Revised', {exact:true})).toBeVisible({timeout:40000});
  } finally {
    await page.context().setOffline(false);
    await Promise.all([editorContext.close(), viewerContext.close()]);
  }
});

test('a guest restores their own folder upload from private Trash without the owner', async ({ page, browser, relayUrl }) => {
  test.setTimeout(120_000);
  await prepareFreshSession(page, relayUrl);
  await createDriveProfile(page, 'Owner');
  await chooseNew(page, 'Folder');
  await page.getByPlaceholder('Folder name...').fill('Shared folder');
  await page.getByPlaceholder('Folder name...').press('Enter');
  await openListedFile(page, 'Shared folder');
  await page.locator('button[title="Share"]').filter({ visible: true }).first().click();
  const link = await createLink(page, 'Can edit');
  await page.goto('about:blank');
  await page.context().setOffline(true);
  const context = await browser.newContext();
  try {
    const guest = await context.newPage();
    await prepareFreshSession(guest, relayUrl);
    const profile = await createDriveProfile(guest, 'Uploader');
    await guest.goto(link);
    const file = 'Guest upload.txt';
    const contents = 'Recover this exact file';
    await guest.getByTestId('upload-files-input').setInputFiles({ name: file, mimeType: 'text/plain', buffer: Buffer.from(contents) });
    await openListedFile(guest, file);
    await expect(guest.getByText(contents, { exact: true })).toBeVisible();
    await chooseFileAction(guest, 'viewer-delete');
    await expect(guest.getByText(/Removal requested/)).toBeVisible();
    await expect(guest.getByRole('link', { name: /^Guest upload\.txt/ })).toHaveCount(0, {timeout: 45_000});
    await guest.goto('/#/trash');
    const restore = guest.getByRole('button', { name: 'Restore ' + file });
    await expect(restore).toBeVisible({ timeout: 45_000 });
    await restore.click();
    await expect(restore).toHaveCount(0);
    await guest.goto('/#/' + profile.profileId + '/main');
    await openListedFile(guest, file);
    await expect(guest.getByText(contents, { exact: true })).toBeVisible();
  } finally {
    await page.context().setOffline(false);
    await context.close();
  }
});
