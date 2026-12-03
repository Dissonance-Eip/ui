/**
 * Builds and parses the WAV fixtures of the E2E suite, so no audio is
 * committed to the repository. buildWav() writes a PCM WAV (16 or 24-bit)
 * holding a tone plus a little noise, with optional LIST/INFO tags;
 * parseWav() reads back what a test needs to check an output file.
 */

// Tag field (the app's data-tag name) → RIFF INFO chunk id.
export const INFO_IDS = {
  title: 'INAM',
  artist: 'IART',
  date: 'ICRD',
  genre: 'IGNR',
  comment: 'ICMT',
  copyright: 'ICOP',
  software: 'ISFT',
};
const FIELD_BY_ID = Object.fromEntries(Object.entries(INFO_IDS).map(([k, v]) => [v, k]));

const PCM = 1;
const IEEE_FLOAT = 3;
const EXTENSIBLE = 0xfffe;
// KSDATAFORMAT_SUBTYPE_* GUIDs share this tail; the first two bytes are the format tag.
const SUBFORMAT_GUID_TAIL = Buffer.from('000000001000800000aa00389b71', 'hex');
const TONE_HZ = 440;
const AMPLITUDE = 0.4;
const NOISE = 0.02;

function chunk(id, body) {
  const header = Buffer.alloc(8);
  header.write(id, 0, 'ascii');
  header.writeUInt32LE(body.length, 4);
  // RIFF chunks are word-aligned: an odd body gets one pad byte.
  return Buffer.concat([header, body, Buffer.alloc(body.length % 2)]);
}

function infoList(tags) {
  const entries = Object.entries(tags).filter(([, value]) => value);
  if (entries.length === 0) return Buffer.alloc(0);
  const subChunks = entries.map(([field, value]) =>
    chunk(INFO_IDS[field], Buffer.from(`${value}\0`, 'utf8'))
  );
  return chunk('LIST', Buffer.concat([Buffer.from('INFO', 'ascii'), ...subChunks]));
}

function sampleWriter(isFloat, bitsPerSample) {
  const bytes = bitsPerSample / 8;
  if (isFloat && bitsPerSample === 32) return (buf, v, at) => buf.writeFloatLE(v, at);
  if (isFloat && bitsPerSample === 64) return (buf, v, at) => buf.writeDoubleLE(v, at);
  if (isFloat) throw new Error(`No ${bitsPerSample}-bit float WAV`);
  const max = 2 ** (bitsPerSample - 1) - 1;
  return (buf, v, at) => buf.writeIntLE(Math.round(v * max), at, bytes);
}

function samples({ sampleRate, channels, bitsPerSample, seconds, isFloat }) {
  const bytesPerSample = bitsPerSample / 8;
  const frames = Math.round(sampleRate * seconds);
  const write = sampleWriter(isFloat, bitsPerSample);
  const data = Buffer.alloc(frames * channels * bytesPerSample);
  // A fixed-seed LCG keeps the "noise" identical from run to run.
  let seed = 12345;
  const noise = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff - 0.5;
  };
  let offset = 0;
  for (let i = 0; i < frames; i++) {
    const tone = AMPLITUDE * Math.sin((2 * Math.PI * TONE_HZ * i) / sampleRate);
    for (let c = 0; c < channels; c++) {
      write(data, tone + NOISE * noise(), offset);
      offset += bytesPerSample;
    }
  }
  return data;
}

function fmtChunk({ sampleRate, channels, bitsPerSample, formatTag, extensible }) {
  const blockAlign = channels * (bitsPerSample / 8);
  const fmt = Buffer.alloc(extensible ? 40 : 16);
  fmt.writeUInt16LE(extensible ? EXTENSIBLE : formatTag, 0);
  fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(sampleRate, 4);
  fmt.writeUInt32LE(sampleRate * blockAlign, 8);
  fmt.writeUInt16LE(blockAlign, 12);
  fmt.writeUInt16LE(bitsPerSample, 14);
  if (extensible) {
    fmt.writeUInt16LE(22, 16); // cbSize
    fmt.writeUInt16LE(bitsPerSample, 18); // valid bits
    fmt.writeUInt32LE(channels === 2 ? 0x3 : 0, 20); // FL | FR
    fmt.writeUInt16LE(formatTag, 24);
    SUBFORMAT_GUID_TAIL.copy(fmt, 26);
  }
  return fmt;
}

/**
 * @param {{ sampleRate?: number, channels?: number, bitsPerSample?: number,
 *   float?: boolean, extensible?: boolean, seconds?: number,
 *   tags?: Record<string, string> }} [opts]
 * @returns {Buffer} a complete WAV file
 */
export function buildWav({
  sampleRate = 44100,
  channels = 2,
  bitsPerSample = 16,
  float = false,
  extensible = false,
  seconds = 2,
  tags = {},
} = {}) {
  const formatTag = float ? IEEE_FLOAT : PCM;
  const fmt = fmtChunk({ sampleRate, channels, bitsPerSample, formatTag, extensible });
  const data = samples({ sampleRate, channels, bitsPerSample, seconds, isFloat: float });
  const body = Buffer.concat([
    Buffer.from('WAVE', 'ascii'),
    chunk('fmt ', fmt),
    infoList(tags),
    chunk('data', data),
  ]);
  return chunk('RIFF', body);
}

/**
 * Reads a WAV's format, audio data and INFO tags. Throws when the file is
 * not a RIFF/WAVE file or has no fmt / data chunk.
 * @param {Buffer} buf
 */
export function parseWav(buf) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Not a RIFF/WAVE file');
  }
  let fmt = null;
  let data = null;
  const tags = {};
  for (let offset = 12; offset + 8 <= buf.length;) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = buf.subarray(offset + 8, offset + 8 + size);
    if (id === 'fmt ') fmt = body;
    if (id === 'data') data = body;
    if (id === 'LIST' && body.toString('ascii', 0, 4) === 'INFO')
      Object.assign(tags, readInfo(body));
    offset += 8 + size + (size % 2);
  }
  if (!fmt || !data) throw new Error('Missing fmt or data chunk');

  const channels = fmt.readUInt16LE(2);
  const sampleRate = fmt.readUInt32LE(4);
  const blockAlign = fmt.readUInt16LE(12);
  const frames = data.length / blockAlign;
  const audioFormat = fmt.readUInt16LE(0);
  return {
    audioFormat,
    // The real sample format: an extensible header carries it in its SubFormat GUID.
    sampleFormat:
      audioFormat === EXTENSIBLE && fmt.length >= 26 ? fmt.readUInt16LE(24) : audioFormat,
    channels,
    sampleRate,
    bitsPerSample: fmt.readUInt16LE(14),
    frames,
    durationSec: frames / sampleRate,
    data,
    tags,
  };
}

function readInfo(list) {
  const tags = {};
  for (let offset = 4; offset + 8 <= list.length;) {
    const id = list.toString('ascii', offset, offset + 4);
    const size = list.readUInt32LE(offset + 4);
    const value = list
      .toString('utf8', offset + 8, offset + 8 + size)
      .replace(/\0+$/, '')
      .trim();
    if (FIELD_BY_ID[id]) tags[FIELD_BY_ID[id]] = value;
    offset += 8 + size + (size % 2);
  }
  return tags;
}
