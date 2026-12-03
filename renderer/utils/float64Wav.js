/**
 * Chromium's media stack can neither play nor decode a 64-bit float WAV
 * (`<audio>`: "FFmpegDemuxer: no supported streams"; decodeAudioData:
 * EncodingError), and since core#105 the engine writes one whenever the input
 * is one (ui#110). The waveform preview converts such a file to 32-bit float
 * for listening only; the file on disk and the export stay 64-bit.
 */

const IEEE_FLOAT = 3;
const EXTENSIBLE = 0xfffe;
const FLOAT64_BITS = 64;
const FLOAT32_BITS = 32;
const CANONICAL_HEADER_BYTES = 44;
const RIFF_HEADER_BYTES = 12;
const CHUNK_HEADER_BYTES = 8;
const EXTENSIBLE_SUBFORMAT_OFFSET = 24;

function readId(view, offset) {
  let id = '';
  for (let i = 0; i < 4; i++) id += String.fromCharCode(view.getUint8(offset + i));
  return id;
}

/** The fmt and data chunks of a RIFF/WAVE buffer, or null when it is not one. */
function findChunks(view) {
  if (view.byteLength < RIFF_HEADER_BYTES) return null;
  if (readId(view, 0) !== 'RIFF' || readId(view, 8) !== 'WAVE') return null;
  const chunks = {};
  for (let offset = RIFF_HEADER_BYTES; offset + CHUNK_HEADER_BYTES <= view.byteLength;) {
    const id = readId(view, offset);
    const size = view.getUint32(offset + 4, true);
    const start = offset + CHUNK_HEADER_BYTES;
    // A truncated last chunk keeps what is actually there.
    chunks[id.trim()] ??= { start, size: Math.min(size, view.byteLength - start) };
    offset = start + size + (size % 2);
  }
  return chunks.fmt && chunks.data ? chunks : null;
}

function isFloat64(view, fmt) {
  const tag = view.getUint16(fmt.start, true);
  const sampleFormat =
    tag === EXTENSIBLE && fmt.size >= EXTENSIBLE_SUBFORMAT_OFFSET + 2
      ? view.getUint16(fmt.start + EXTENSIBLE_SUBFORMAT_OFFSET, true)
      : tag;
  return sampleFormat === IEEE_FLOAT && view.getUint16(fmt.start + 14, true) === FLOAT64_BITS;
}

/**
 * @param {ArrayBuffer} wav a complete WAV file
 * @returns {ArrayBuffer | null} the same audio as a canonical 32-bit float
 *   WAV, or null when `wav` is not a 64-bit float WAV (nothing to convert)
 */
export function float64WavToFloat32(wav) {
  const view = new DataView(wav);
  const chunks = findChunks(view);
  if (!chunks || !isFloat64(view, chunks.fmt)) return null;

  const channels = view.getUint16(chunks.fmt.start + 2, true);
  const sampleRate = view.getUint32(chunks.fmt.start + 4, true);
  const samples = Math.floor(chunks.data.size / 8);
  const dataBytes = samples * 4;
  const out = new DataView(new ArrayBuffer(CANONICAL_HEADER_BYTES + dataBytes));
  const writeId = (offset, id) =>
    [...id].forEach((c, i) => out.setUint8(offset + i, c.charCodeAt(0)));

  writeId(0, 'RIFF');
  out.setUint32(4, CANONICAL_HEADER_BYTES - 8 + dataBytes, true);
  writeId(8, 'WAVE');
  writeId(12, 'fmt ');
  out.setUint32(16, 16, true);
  out.setUint16(20, IEEE_FLOAT, true);
  out.setUint16(22, channels, true);
  out.setUint32(24, sampleRate, true);
  out.setUint32(28, sampleRate * channels * 4, true);
  out.setUint16(32, channels * 4, true);
  out.setUint16(34, FLOAT32_BITS, true);
  writeId(36, 'data');
  out.setUint32(40, dataBytes, true);
  // DataView, not Float64Array: the data chunk is not 8-byte aligned after a LIST chunk.
  for (let i = 0; i < samples; i++) {
    out.setFloat32(
      CANONICAL_HEADER_BYTES + i * 4,
      view.getFloat64(chunks.data.start + i * 8, true),
      true
    );
  }
  return out.buffer;
}
