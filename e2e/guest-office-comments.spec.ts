import { expect, test, type Page } from './fixtures';
import { createDocument, createDriveProfile, documentBody, expectSaved, prepareFreshSession, typeInDocument } from './documents.helpers';
import { clickCell, createSpreadsheet } from './sheets.helpers';
import { createPresentation } from './slides.helpers';

test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

async function issue(page: Page, role: string): Promise<string> {
  const group = page.getByRole('group', { name: role, exact: true });
  await group.getByRole('button', { name: 'Create link' }).click();
  await group.getByRole('button', { name: 'Copy link' }).click({ timeout: 45_000 });
  const href = await page.evaluate(() => navigator.clipboard.readText());
  return new URL(new URL(href).hash, page.url()).href;
}

for (const [kind, toggle] of [
  ['Document', 'document-comments-toggle'],
  ['Spreadsheet', 'sheet-comments'],
  ['Presentation', 'slides-comments'],
] as const) {
  test(`${kind} comment link works with the owner offline and preserves comments after removal`, async ({ page, browser, relayUrl }, testInfo) => {
    test.setTimeout(180_000);
    await prepareFreshSession(page, relayUrl);
    await createDriveProfile(page, 'Owner');
    if (kind === 'Document') {
      await createDocument(page, 'Review');
      await typeInDocument(page, 'Garden notes');
    } else if (kind === 'Spreadsheet') {
      await createSpreadsheet(page, 'Review');
    } else {
      await createPresentation(page, 'Review');
    }
    await expectSaved(page);
    await page.getByTestId('document-share').click();
    const view = await issue(page, 'Can view');
    const comment = await issue(page, 'Can comment');
    await page.screenshot({ path: testInfo.outputPath('share-permissions.png') });
    await page.keyboard.press('Escape');
    const original = page.url();
    await page.goto('about:blank');
    await page.context().setOffline(true);
    const reviewerContext = await browser.newContext();
    const viewerContext = await browser.newContext();
    try {
      const reviewer = await reviewerContext.newPage();
      await prepareFreshSession(reviewer, relayUrl);
      await reviewer.goto(comment);
      await reviewer.getByTestId('share-join-guest').click();
      if (kind === 'Document') {
        await expect(documentBody(reviewer)).toHaveAttribute('contenteditable', 'false');
        await documentBody(reviewer).getByText('Garden notes').dblclick();
      } else if (kind === 'Spreadsheet') {
        await expect(reviewer.getByTestId('sheet-grid')).toBeVisible();
        await clickCell(reviewer, 'B2');
        await expect(reviewer.getByTestId('sheet-insert')).toHaveCount(0);
      } else {
        await expect(reviewer.getByTestId('slides-toolbar')).toHaveCount(0);
      }
      await expect(reviewer.getByTestId('document-view-only')).toHaveText('Can comment');
      await reviewer.getByTestId(toggle).click();
      await reviewer.getByTestId('share-comment-text').fill('Can we clarify this?');
      await reviewer.getByTestId('share-comment-post').click();
      await expect(reviewer.getByTestId('share-comment-message')).toContainText('Can we clarify this?');
      await reviewer.screenshot({ path: testInfo.outputPath('comment-only.png') });
      await reviewerContext.close();
      await page.context().setOffline(false);
      await page.goto(original);
      await page.getByTestId(toggle).click();
      await expect(page.getByTestId('share-comment-message')).toContainText('Can we clarify this?');
      await page.getByTestId('share-comment-reply').click();
      await page.getByTestId('share-comment-text').fill('Updated in review.');
      await page.getByTestId('share-comment-post').click();
      await expect(page.getByTestId('share-comment-message')).toHaveCount(2);
      if (kind === 'Presentation') await page.getByTestId('side-panel-close').click();
      await page.getByTestId('document-share').click();
      const commenter = page.getByRole('group', { name: 'Can comment', exact: true });
      await commenter.getByRole('button', { name: 'Remove link' }).click();
      await expect(commenter.getByRole('button', { name: 'Create link' })).toBeVisible({ timeout: 45_000 });
      const viewer = await viewerContext.newPage();
      await prepareFreshSession(viewer, relayUrl);
      await viewer.goto(view);
      await viewer.getByTestId('share-join-guest').click();
      await viewer.getByTestId(toggle).click();
      await expect(viewer.getByTestId('share-comment-message')).toHaveCount(2, { timeout: 45_000 });
      await expect(viewer.getByTestId('share-comment-text')).toHaveCount(0);
      await viewer.goto(comment);
      await expect(viewer.getByTestId('share-join-error')).toContainText('no longer available');
    } finally {
      await page.context().setOffline(false);
      await Promise.all([reviewerContext.close(), viewerContext.close()]);
    }
  });
}
