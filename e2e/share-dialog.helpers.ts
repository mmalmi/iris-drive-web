import { expect, type Page } from './fixtures';

/** Opens the website publishing controls in the Manage access tab. */
export async function openWebPublishing(page: Page): Promise<void> {
  const panel = page.getByTestId('web-publishing');
  await expect(panel).toBeAttached();
  if (await panel.getAttribute('open') === null) await panel.locator(':scope > summary').click();
}
