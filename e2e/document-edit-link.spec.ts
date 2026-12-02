import { expect, test, type Page } from './fixtures';
import { createDocument, createDriveProfile, documentBody, prepareFreshSession, typeInDocument, expectSaved } from './documents.helpers';

async function copiedLink(page: Page): Promise<string> {
  await page.getByTestId('general-access-link').click();
  const link = new URL(await page.evaluate(() => navigator.clipboard.readText()));
  expect(link.origin).toBe('https://drive.iris.to');
  return new URL(link.pathname + link.search + link.hash, page.url()).href;
}

test.describe('document edit links', () => {
  test.setTimeout(240_000);
  test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

  test('two visitors can contribute while the owner is away and the owner can override their keys', async ({ page, browser, relayUrl }, testInfo) => {
    await prepareFreshSession(page, relayUrl);
    await createDriveProfile(page, 'Document owner');
    await createDocument(page, 'Garden notes');
    await typeInDocument(page, 'Planting list.');
    await expectSaved(page);
    const original = page.url();
    await page.getByTestId('document-share').click();
    const mode = page.getByRole('combobox', { name: 'General access', exact: true });
    await mode.selectOption('link');
    await expect(mode).toHaveValue('link');
    const viewLink = await copiedLink(page);
    await mode.selectOption('edit');
    const accessError = page.getByTestId('general-access-error');
    await expect.poll(async () => await accessError.isVisible() ? accessError.innerText() : mode.inputValue(), {
      message: 'The owner can copy a confirmed edit link', timeout: 45_000,
    }).toBe('edit');
    const editLink = await copiedLink(page);
    expect(new URL(editLink).search).toBe('?app=docs');
    await page.screenshot({ path: testInfo.outputPath('document-edit-link.png'), mask: [page.getByTestId('general-access-link')] });
    const [guestContext, memberContext] = await Promise.all([browser.newContext(), browser.newContext()]);
    try {
      const guest = await guestContext.newPage();
      const member = await memberContext.newPage();
      await prepareFreshSession(guest, relayUrl);
      await prepareFreshSession(member, relayUrl);
      await createDriveProfile(member, 'Another editor');
      await guest.goto(viewLink);
      await expect(documentBody(guest)).toContainText('Planting list.', { timeout: 60_000 });
      await expect(documentBody(guest)).toHaveAttribute('contenteditable', 'false');
      // Stop the owner page and its worker's network before either visitor writes.
      await page.goto('about:blank');
      await page.context().setOffline(true);
      await Promise.all([guest.goto(editLink), member.goto(editLink)]);
      for (const visitor of [guest, member]) {
        await expect(documentBody(visitor)).toHaveAttribute('contenteditable', 'true', { timeout: 60_000 });
        await expect(visitor.getByTestId('document-delete')).toHaveCount(0);
      }
      await Promise.all([typeInDocument(guest, ' Mint.'), typeInDocument(member, ' Sage.')]);
      for (const visitor of [guest, member]) {
        await expect(documentBody(visitor)).toContainText('Mint.', { timeout: 60_000 });
        await expect(documentBody(visitor)).toContainText('Sage.', { timeout: 60_000 });
      }
      await guest.reload();
      await expect(documentBody(guest)).toContainText('Sage.', { timeout: 60_000 });
      await page.context().setOffline(false);
      await page.goto(original);
      await expect(documentBody(page)).toContainText('Mint.', { timeout: 60_000 });
      await expect(documentBody(page)).toContainText('Sage.', { timeout: 60_000 });
      await page.getByTestId('document-share').click();
      await page.getByText('Link editors (2)', { exact: true }).click();
      const memberKey = await member.evaluate(() => (window as Window & { __nostrStore?: { getState(): { pubkey: string } } }).__nostrStore!.getState().pubkey);
      await page.getByRole('combobox', { name: 'Permission for editor ' + memberKey.slice(0, 8) }).selectOption('view');
      await expect(documentBody(member)).toHaveAttribute('contenteditable', 'false', { timeout: 45_000 });
      await expect(documentBody(guest)).toHaveAttribute('contenteditable', 'true');
      await mode.selectOption('link');
      await expect(mode).toHaveValue('link');
      await expect(documentBody(guest)).toHaveAttribute('contenteditable', 'false', { timeout: 45_000 });
      await member.goto(editLink);
      await expect(documentBody(member)).toContainText('Mint.', { timeout: 60_000 });
      await expect(documentBody(member)).toHaveAttribute('contenteditable', 'false');
      await page.keyboard.press('Escape');
      await page.reload();
      await expect(documentBody(page)).toContainText('Mint.', { timeout: 60_000 });
      await expect(documentBody(page)).toContainText('Sage.');
    } finally {
      await page.context().setOffline(false);
      await Promise.all([guestContext.close(), memberContext.close()]);
    }
  });
});
