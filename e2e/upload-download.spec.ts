import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from './fixtures';
import { createDriveProfile, prepareFreshSession } from './documents.helpers';
import { createFolder, fileRow, openListedFile, uploadAndOpen, uploadIntoFolder } from './test-utils';

const VIDEO = path.join(process.cwd(), 'e2e', 'fixtures', 'Big_Buck_Bunny_360_10s.webm');
const sha256 = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');

/** Silent mono PCM. Let the browser decode, stream and seek real files. */
function recording(name: string, seconds: number) {
  const rate = 8000;
  const bytes = rate * seconds;
  const buffer = Buffer.alloc(44 + bytes, 128);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + bytes, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24);
  buffer.writeUInt32LE(rate, 28);
  buffer.writeUInt16LE(1, 32);
  buffer.writeUInt16LE(8, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(bytes, 40);
  return { name, mimeType: 'audio/wav', buffer };
}

test('play audio in the list, switch to grid and keep listening across folders', async ({ page, relayUrl }, testInfo) => {
  test.setTimeout(120_000);
  await prepareFreshSession(page, relayUrl);
  await createDriveProfile(page, 'Recordings');
  await createFolder(page, 'Archive.mp3');
  const first = recording('01 Field notes.WAV', 60);
  const last = recording('03 Interview.wav', 45);
  await uploadIntoFolder(page, [last, { name: '02 Notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Notes') }, first]);
  const folder = page.url();
  const player = page.getByRole('region', { name: 'Audio player' });
  const audio = player.locator('audio');
  const row = fileRow(page, first.name);
  await expect(page.getByTestId('file-list').getByRole('button', { name: /^Play / })).toHaveCount(2);
  await expect(player).toHaveCount(0);
  await row.getByRole('button', { name: 'Play ' + first.name }).click();
  await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.currentTime)).toBeGreaterThan(0);
  expect(await audio.evaluate((el: HTMLAudioElement) => el.currentSrc.startsWith(location.origin + '/htree/nhash1'))).toBe(true);
  await expect(page).toHaveURL(folder);
  await expect(row.getByRole('checkbox')).not.toBeChecked();
  const volume = player.getByRole('slider', { name: 'Volume' });
  await volume.fill('35');
  await expect(audio).toHaveJSProperty('volume', 0.35);
  await volume.fill('0');
  await expect(audio).toHaveJSProperty('muted', true);
  await player.getByRole('button', { name: 'Unmute' }).click();
  await expect(audio).toHaveJSProperty('muted', false);
  await expect(volume).toHaveValue('35');
  await page.screenshot({ path: testInfo.outputPath('audio-list.png') });
  await player.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(audio).toHaveJSProperty('paused', true);
  const seek = player.getByRole('slider', { name: 'Seek' });
  await seek.press('Home');
  await expect(seek).toHaveValue('0');
  await seek.press('ArrowRight');
  await expect(seek).toHaveValue('1');
  await expect(audio).toHaveJSProperty('currentTime', 1);
  // Preview a new time without starting a stream for every point dragged over.
  const bar = (await seek.boundingBox())!;
  await page.mouse.move(bar.x + bar.width / 4, bar.y + bar.height / 2);
  await page.mouse.down();
  await page.mouse.move(bar.x + bar.width / 2, bar.y + bar.height / 2);
  await expect(player.getByText('0:30', { exact: true })).toBeVisible();
  await expect(audio).toHaveJSProperty('currentTime', 1);
  await page.mouse.up();
  await expect(audio).toHaveJSProperty('currentTime', 30);
  await page.getByRole('button', { name: 'Grid view' }).click();
  const tile = await row.boundingBox();
  const notes = await fileRow(page, '02 Notes.txt').boundingBox();
  expect(tile!.height).toBeCloseTo(notes!.height, 0);
  await row.getByRole('button', { name: 'Play ' + first.name }).press('Space');
  await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.currentTime)).toBeGreaterThan(30);
  await expect(row.getByRole('checkbox')).not.toBeChecked();
  await fileRow(page, 'Archive.mp3').getByRole('link').dblclick();
  await expect(page.getByTestId('empty-folder')).toBeVisible();
  await expect(audio).toHaveJSProperty('paused', false);
  await player.getByRole('button', { name: 'Next track' }).click();
  await expect(player).toContainText(last.name);
  await expect(audio).toHaveJSProperty('duration', 45);
  await player.getByRole('button', { name: 'Previous track' }).click();
  await expect(audio).toHaveJSProperty('duration', 60);
  await audio.evaluate((el: HTMLAudioElement) => { el.currentTime = el.duration - 0.1; });
  await expect(player).toContainText(last.name);
  await page.goBack();
  await expect(fileRow(page, last.name).getByRole('button', { name: 'Pause ' + last.name })).toBeVisible();
  await audio.evaluate((el: HTMLAudioElement) => { el.currentTime = el.duration - 0.1; });
  await expect(audio).toHaveJSProperty('ended', true);
  await expect(fileRow(page, last.name).getByRole('button', { name: 'Play ' + last.name })).toBeVisible();
  await player.getByRole('button', { name: 'Play', exact: true }).click();
  await expect(audio).toHaveJSProperty('paused', false);
  await openListedFile(page, first.name);
  await expect(player).toHaveCount(0);
  await expect(page.locator('audio')).toHaveCount(1);
});

test.describe('phone audio controls', () => {
  test.use({ viewport: { width: 360, height: 740 }, hasTouch: true });

  test('play from a tile, recover from an unplayable file and close the player', async ({ page, relayUrl }, testInfo) => {
    await prepareFreshSession(page, relayUrl);
    await createDriveProfile(page, 'Voice notes');
    const track = recording('A long recording with a very long file name.wav', 30);
    await uploadIntoFolder(page, [track, { name: 'Broken.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('invalid') }]);
    await page.getByRole('button', { name: 'Grid view' }).tap();
    const player = page.getByRole('region', { name: 'Audio player' });
    await page.getByRole('button', { name: 'Play Broken.mp3' }).tap();
    await expect(player.getByRole('alert')).toBeVisible();
    const row = fileRow(page, track.name);
    await row.getByRole('button', { name: 'Play ' + track.name }).tap();
    const audio = player.locator('audio');
    await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.currentTime)).toBeGreaterThan(0);
    await expect(player.getByRole('alert')).toHaveCount(0);
    await expect(page.getByTestId('file-list')).toBeVisible();
    await expect(player).toBeInViewport({ ratio: 1 });
    const newButton = page.getByRole('button', { name: 'New', exact: true }).filter({ visible: true });
    await newButton.tap({ trial: true });
    const add = await newButton.boundingBox();
    expect(add!.y + add!.height).toBeLessThan((await player.boundingBox())!.y);
    await page.screenshot({ path: testInfo.outputPath('audio-grid-phone.png') });
    await row.getByRole('button', { name: 'Pause ' + track.name }).tap();
    await expect(audio).toHaveJSProperty('paused', true);
    await player.getByRole('button', { name: 'Play', exact: true }).tap();
    await expect(audio).toHaveJSProperty('paused', false);
    const element = await audio.elementHandle();
    await player.getByRole('button', { name: 'Close player' }).tap();
    await expect(player).toHaveCount(0);
    expect(await element!.evaluate((el: HTMLAudioElement) => el.paused && !el.hasAttribute('src'))).toBe(true);
  });
});

test('a video added to My Drive plays at its full length and downloads byte for byte', async ({ page, relayUrl }) => {
  test.setTimeout(120_000);
  await prepareFreshSession(page, relayUrl);
  await createDriveProfile(page, 'Video Test');
  await uploadAndOpen(page, { name: path.basename(VIDEO), mimeType: 'video/webm', buffer: fs.readFileSync(VIDEO) });
  const video = page.locator('video');
  await expect(video).toBeVisible({ timeout: 30_000 });
  await video.evaluate((element: HTMLVideoElement) => {
    element.muted = true;
    void element.play().catch(() => {});
  });
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState), { timeout: 60_000 }).toBeGreaterThanOrEqual(1);
  const shown = await video.evaluate((element: HTMLVideoElement) => ({
    duration: element.duration,
    width: element.videoWidth,
    height: element.videoHeight,
  }));
  expect(shown.duration).toBeGreaterThan(9);
  expect(shown.duration).toBeLessThan(11);
  expect([shown.width, shown.height]).toEqual([640, 360]);

  // Without the file picker the browser downloads it.
  await page.evaluate(() => { delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker; });
  const pending = page.waitForEvent('download');
  await page.getByTestId('viewer-download').click();
  const downloaded = fs.readFileSync((await (await pending).path())!);
  expect(downloaded.length).toBe(fs.statSync(VIDEO).size);
  expect(sha256(downloaded)).toBe(sha256(fs.readFileSync(VIDEO)));
});
