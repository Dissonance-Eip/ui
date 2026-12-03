/**
 * Sample formats (ui#110): since core#105 the output keeps the input format,
 * so a 64-bit float WAV in gives a 64-bit float WAV out. For each format,
 * import, process and export, and check that the info row, the waveform
 * and the <audio> player work for both the original and the processed file.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  test,
  expect,
  screens,
  writeFixture,
  importViaPicker,
  waitForMetadata,
  processWith,
  drawnPixels,
  stubSaveDialog,
} from './helpers/app.js';
import { parseWav } from './helpers/wav.js';

const PCM = 1;
const IEEE_FLOAT = 3;

const FORMATS = [
  { name: '24-bit PCM', bitsPerSample: 24, sampleFormat: PCM },
  { name: '32-bit float', bitsPerSample: 32, float: true, sampleFormat: IEEE_FLOAT },
  {
    name: '32-bit float, extensible header',
    bitsPerSample: 32,
    float: true,
    extensible: true,
    sampleFormat: IEEE_FLOAT,
  },
  { name: '64-bit float', bitsPerSample: 64, float: true, sampleFormat: IEEE_FLOAT },
  {
    name: '64-bit float, extensible header',
    bitsPerSample: 64,
    float: true,
    extensible: true,
    sampleFormat: IEEE_FLOAT,
  },
];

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
      // Remember the file each element was given: a 64-bit float file then
      // plays from a blob: URL holding its 32-bit stand-in.
      set src(url) {
        if (url.startsWith('file:')) this.e2eFileName = decodeURIComponent(url).split('/').pop();
        super.src = url;
      }
      get src() {
        return super.src;
      }
    };
  });

/**
 * Plays the player's audio for `fileName` from the start and reports what
 * the <audio> element saw: it must have decoded the file and moved forward.
 */
const playAudio = (page, fileName) =>
  page.evaluate(async (name) => {
    // The last match: an earlier screen's player may still hold the same file.
    const audio = window.e2eAudios.findLast((a) => a.e2eFileName === name);
    if (!audio) return { found: false };
    audio.muted = true;
    audio.currentTime = 0;
    await audio.play();
    await new Promise((resolve) => setTimeout(resolve, 500));
    const state = {
      found: true,
      error: audio.error?.code ?? null,
      readyState: audio.readyState,
      duration: audio.duration,
      currentTime: audio.currentTime,
    };
    audio.pause();
    return state;
  }, fileName);

const HAVE_CURRENT_DATA = 2;

async function expectPlays(page, fileName, seconds) {
  const state = await playAudio(page, fileName);
  expect(state).toMatchObject({ found: true, error: null });
  expect(state.readyState).toBeGreaterThanOrEqual(HAVE_CURRENT_DATA);
  expect(state.duration).toBeCloseTo(seconds, 1);
  expect(state.currentTime).toBeGreaterThan(0);
}

for (const { name, sampleFormat, ...wavOptions } of FORMATS) {
  test(`${name}: import, waveform, play, process, compare and export keep the format (#110)`, async ({
    launched,
    workDir,
  }) => {
    const { app, page, tempRoot } = launched;
    // The player draws a random placeholder when it can't decode the file,
    // so a drawn canvas alone does not prove the waveform is the real one.
    // (A 64-bit float file first fails to load, then plays from its 32-bit stand-in.)
    const placeholders = [];
    page.on('console', (msg) => {
      if (msg.text().includes('Using placeholder waveform')) placeholders.push(msg.text());
    });
    await recordAudioElements(page);

    const seconds = 2;
    const file = writeFixture(workDir, 'input.wav', { ...wavOptions, seconds });
    const original = parseWav(fs.readFileSync(file));
    expect(original.sampleFormat).toBe(sampleFormat);

    await importViaPicker(app, page, file);
    await waitForMetadata(page);
    await expect(page.locator('#analyzeMetaDuration')).toHaveText('0:02');
    await expect(page.locator('#analyzeMetaSampleRate')).toHaveText('44100 Hz');
    await expect(page.locator('#analyzeMetaChannels')).toHaveText('2');
    await expect.poll(() => drawnPixels(page, '#analyzeWaveform')).toBeGreaterThan(0);
    await expectPlays(page, 'input.wav', seconds);

    await processWith(page, ['White Noise']);
    const [processedName] = fs.readdirSync(tempRoot);
    for (const field of ['Duration', 'SampleRate', 'Channels']) {
      await expect(page.locator(`#compareProc${field}`)).toHaveText(
        (await page.locator(`#compareOrig${field}`).textContent()).trim()
      );
    }
    await expect.poll(() => drawnPixels(page, '#compareOrigWaveform')).toBeGreaterThan(0);
    await expect.poll(() => drawnPixels(page, '#compareProcWaveform')).toBeGreaterThan(0);
    await expectPlays(page, 'input.wav', seconds);
    await expectPlays(page, processedName, seconds);
    expect(placeholders).toEqual([]);

    const exported = path.join(workDir, 'exported.wav');
    await stubSaveDialog(app, exported);
    await page.locator('#compareExportBtn').click();
    await expect(page.locator(screens.upload)).toBeVisible();
    const output = parseWav(fs.readFileSync(exported));
    expect(output.sampleFormat).toBe(sampleFormat);
    expect(output.bitsPerSample).toBe(original.bitsPerSample);
    expect(output.sampleRate).toBe(original.sampleRate);
    expect(output.channels).toBe(original.channels);
    expect(output.frames).toBe(original.frames);
    expect(output.data.equals(original.data)).toBe(false);
  });
}
