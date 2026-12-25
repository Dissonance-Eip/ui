/**
 * Type checks for the payloads the renderer sends on `core:*` channels.
 * Everything here comes from the renderer, so nothing is trusted: each check
 * returns `null` when the value is acceptable, or the error message the
 * handler replies with (same shape as exportPaths.js, which checks
 * core:export).
 *
 *   checkFilePath()       – an absolute path to a `.wav` file, without NUL
 *   checkProcessOptions() – absent, or a plain object whose known fields
 *                           (`modes`, `perturbation`) have the right types
 *   checkTags()           – absent, or a plain object mapping some of TAG_KEYS
 *                           to strings of at most MAX_TAG_LENGTH characters,
 *                           with no control character except tab, CR and LF
 */
const path = require('path');

const INVALID_FILE_PATH = 'No file path provided';
const UNSUPPORTED_FILE_PATH = 'Not an absolute path to a .wav file';
const INVALID_PROCESSED_PATH = 'No processed file path';
const INVALID_OPTIONS = 'Invalid processing options';
const INVALID_TAGS = 'Invalid tags';

/** The tags the core reads and writes (core ListTags.hpp kListTagFields; TAG_FIELDS in AnalyzeView.js). */
const TAG_KEYS = Object.freeze([
  'title',
  'artist',
  'date',
  'genre',
  'comment',
  'copyright',
  'software',
]);
/** Also the `maxlength` of the tag inputs in index.html, so the form never sends more. */
const MAX_TAG_LENGTH = 4096;
// NUL would cut the core's zero-terminated INFO string short; the others are not text.
const CONTROL_CHARACTER = /(?![\t\n\r])\p{Cc}/u;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const isNonEmptyString = (value) => typeof value === 'string' && value.length > 0;
const isStringArray = (value) => Array.isArray(value) && value.every((v) => typeof v === 'string');

/** @param {unknown} filePath @returns {string|null} */
function checkFilePath(filePath) {
  if (!isNonEmptyString(filePath)) return INVALID_FILE_PATH;
  const isWav = path.isAbsolute(filePath) && /\.wav$/i.test(filePath);
  return isWav && !filePath.includes('\0') ? null : UNSUPPORTED_FILE_PATH;
}

/** @param {unknown} processedPath @returns {string|null} */
function checkProcessedPath(processedPath) {
  return isNonEmptyString(processedPath) ? null : INVALID_PROCESSED_PATH;
}

/** @param {unknown} options @returns {string|null} */
function checkProcessOptions(options) {
  if (options == null) return null;
  if (!isPlainObject(options)) return INVALID_OPTIONS;
  if ('modes' in options && !isStringArray(options.modes)) return INVALID_OPTIONS;
  if ('perturbation' in options && !Number.isFinite(options.perturbation)) return INVALID_OPTIONS;
  return null;
}

/** @param {unknown} tags @returns {string|null} */
function checkTags(tags) {
  if (tags == null) return null;
  if (!isPlainObject(tags)) return INVALID_TAGS;
  for (const [key, value] of Object.entries(tags)) {
    const error = checkTag(key, value);
    if (error) return error;
  }
  return null;
}

function checkTag(key, value) {
  if (!TAG_KEYS.includes(key)) return `${INVALID_TAGS}: unknown tag "${key}"`;
  if (typeof value !== 'string') return INVALID_TAGS;
  if (value.length > MAX_TAG_LENGTH) {
    return `${INVALID_TAGS}: "${key}" is longer than ${MAX_TAG_LENGTH} characters`;
  }
  return CONTROL_CHARACTER.test(value) ? `${INVALID_TAGS}: "${key}" has a control character` : null;
}

module.exports = {
  INVALID_FILE_PATH,
  UNSUPPORTED_FILE_PATH,
  INVALID_PROCESSED_PATH,
  INVALID_OPTIONS,
  INVALID_TAGS,
  TAG_KEYS,
  MAX_TAG_LENGTH,
  checkFilePath,
  checkProcessedPath,
  checkProcessOptions,
  checkTags,
};
