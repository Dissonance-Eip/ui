/**
 * Verification branch only (not for merge): F19 with the player holding the
 * file. A tag edit made while the file plays is held, then saved on pause by
 * renaming a temp copy over the file the <audio> element has open (ui#100).
 */
import fs from 'node:fs';
import { test, expect, writeFixture, importViaPicker, waitForMetadata } from './helpers/app.js';
import { parseWav } from './helpers/wav.js';

/** The title tag, or null while a save is still rewriting the file. */
function titleOf(filePath) {
  try {
    return parseWav(fs.readFileSync(filePath)).tags.title ?? null;
  } catch {
    return null;
  }
}

// The player keeps its <audio> out of the DOM: record every Audio it creates.
const recordAudioElements = (page) =>
  page.evaluate(() => {
    const NativeAudio = window.Audio;
    window.e2eAudios = [];
    window.Audio = class extends NativeAudio {
      constructor(...args) {
        super(...args);
        window.e2eAudios.push(this);
      }
    };
  });

const audioState = (page) =>
  page.evaluate(() => {
    const audio = window.e2eAudios.at(-1);
    if (!audio) return null;
    return {
      src: audio.src,
      paused: audio.paused,
      currentTime: audio.currentTime,
      error: audio.error?.code ?? null,
    };
  });

test('a tag edit made while the file plays is saved on pause, over the file the player holds (F19)', async ({
  launched,
  workDir,
}) => {
  const { app, page } = launched;
  await recordAudioElements(page);
  const file = writeFixture(workDir, 'playing.wav', { seconds: 20, tags: { title: 'Old title' } });
  const before = parseWav(fs.readFileSync(file));
  await importViaPicker(app, page, file);
  await waitForMetadata(page);

  const playButton = page.locator('#analyzeWaveform .waveform-btn');
  await expect.poll(async () => (await audioState(page))?.src ?? '').toMatch(/^file:/);
  await page.evaluate(() => {
    window.e2eAudios.at(-1).muted = true;
  });
  await playButton.click();
  await expect.poll(async () => (await audioState(page)).currentTime).toBeGreaterThan(0.2);

  await page.locator('[data-tag="title"]').fill('New title');
  await page.locator('#analyzeSelectedFile').click();
  // Held while playing (F19): give a save time to happen, then check it did not.
  await page.waitForTimeout(1500);
  expect(await audioState(page)).toMatchObject({ paused: false, error: null });
  expect(titleOf(file)).toBe('Old title');

  // Pause: the held edit is saved through the temp copy and the rename.
  await playButton.click();
  await expect.poll(async () => (await audioState(page)).paused).toBe(true);
  await expect.poll(() => titleOf(file), { timeout: 10_000 }).toBe('New title');
  const after = parseWav(fs.readFileSync(file));
  expect(after.data.equals(before.data)).toBe(true);
  expect(fs.readdirSync(workDir).filter((name) => name.endsWith('.dissonance-tmp'))).toEqual([]);

  // The player still plays the replaced file.
  await playButton.click();
  const resumedAt = (await audioState(page)).currentTime;
  await expect
    .poll(async () => (await audioState(page)).currentTime)
    .toBeGreaterThan(resumedAt + 0.2);
  expect((await audioState(page)).error).toBeNull();
});
