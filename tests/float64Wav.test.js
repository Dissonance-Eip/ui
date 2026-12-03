import { describe, it, expect } from 'vitest';
import { float64WavToFloat32 } from '../renderer/utils/float64Wav.js';
import { buildWav, parseWav } from './e2e/helpers/wav.js';

const IEEE_FLOAT = 3;
const SECONDS = 0.01;

const arrayBufferOf = (buf) => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length);
const convert = (opts) =>
  float64WavToFloat32(arrayBufferOf(buildWav({ seconds: SECONDS, ...opts })));

describe('float64WavToFloat32', () => {
  it.each([
    ['a plain header', {}],
    ['an extensible header', { extensible: true }],
    // The LIST chunk puts the data chunk off an 8-byte boundary.
    ['tags before the audio', { tags: { title: 'Odd' } }],
  ])('converts a 64-bit float WAV with %s to the same audio as 32-bit float', (_, opts) => {
    const input = parseWav(buildWav({ bitsPerSample: 64, float: true, seconds: SECONDS, ...opts }));

    const output = parseWav(Buffer.from(convert({ bitsPerSample: 64, float: true, ...opts })));

    expect(output).toMatchObject({
      audioFormat: IEEE_FLOAT,
      bitsPerSample: 32,
      channels: input.channels,
      sampleRate: input.sampleRate,
      frames: input.frames,
    });
    for (let i = 0; i < input.frames * input.channels; i++) {
      expect(output.data.readFloatLE(i * 4)).toBeCloseTo(input.data.readDoubleLE(i * 8), 6);
    }
  });

  it.each([
    ['24-bit PCM', { bitsPerSample: 24 }],
    ['32-bit float', { bitsPerSample: 32, float: true }],
    ['32-bit float, extensible', { bitsPerSample: 32, float: true, extensible: true }],
  ])('leaves %s alone', (_, opts) => {
    expect(convert(opts)).toBeNull();
  });

  it('returns null for a file that is not a WAV', () => {
    expect(float64WavToFloat32(new TextEncoder().encode('not a wav file').buffer)).toBeNull();
  });

  it('returns null for a WAV with no data chunk', () => {
    const wav = buildWav({ bitsPerSample: 64, float: true, seconds: SECONDS });
    const header = Buffer.from(wav.subarray(0, 36)); // RIFF + fmt only
    expect(float64WavToFloat32(arrayBufferOf(header))).toBeNull();
  });
});
