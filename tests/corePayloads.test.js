import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  checkFilePath,
  checkProcessOptions,
  checkTags,
  INVALID_FILE_PATH,
  UNSUPPORTED_FILE_PATH,
  INVALID_OPTIONS,
  INVALID_TAGS,
  MAX_TAG_LENGTH,
  TAG_KEYS,
} from '../ipcHandlers/core/corePayloads.js';

describe('checkFilePath', () => {
  it.each([undefined, null, '', 42, {}, ['/a.wav'], { filePath: '/a.wav' }])(
    'rejects %j',
    (value) => expect(checkFilePath(value)).toBe(INVALID_FILE_PATH)
  );

  it.each(['/music/a.wav', '/music/A.WAV', path.resolve('a.wav')])('accepts %j', (value) =>
    expect(checkFilePath(value)).toBeNull()
  );

  it.each(['a.wav', '../music/a.wav', '/music/a.mp3', '/music/a.wav.txt', '/music/a\0.wav'])(
    'refuses %j: not an absolute .wav path',
    (value) => expect(checkFilePath(value)).toBe(UNSUPPORTED_FILE_PATH)
  );
});

describe('checkProcessOptions', () => {
  it.each([undefined, null, {}, { modes: ['shield'], perturbation: 0.8 }, { extra: 1 }])(
    'accepts %j',
    (value) => expect(checkProcessOptions(value)).toBeNull()
  );

  it.each([
    'fast',
    42,
    ['shield'],
    { modes: 'shield' },
    { modes: ['shield', 3] },
    { perturbation: '0.8' },
    { perturbation: Number.NaN },
  ])('rejects %j', (value) => expect(checkProcessOptions(value)).toBe(INVALID_OPTIONS));
});

describe('checkTags', () => {
  it.each([undefined, null, {}, { title: 'Song', artist: '' }])('accepts %j', (value) =>
    expect(checkTags(value)).toBeNull()
  );

  it('accepts every tag the core writes, and only those', () => {
    const all = Object.fromEntries(TAG_KEYS.map((key) => [key, 'x']));

    expect(TAG_KEYS).toEqual([
      'title',
      'artist',
      'date',
      'genre',
      'comment',
      'copyright',
      'software',
    ]);
    expect(checkTags(all)).toBeNull();
  });

  it.each([{ album: 'x' }, { Title: 'x' }, JSON.parse('{"__proto__": "x"}')])(
    'refuses the unknown key in %j',
    (value) => expect(checkTags(value)).toMatch(/^Invalid tags: unknown tag/)
  );

  it('accepts a value at the length cap and refuses one over it', () => {
    expect(checkTags({ comment: 'a'.repeat(MAX_TAG_LENGTH) })).toBeNull();
    expect(checkTags({ comment: 'a'.repeat(MAX_TAG_LENGTH + 1) })).toMatch(
      /^Invalid tags: "comment" is longer than/
    );
  });

  it.each(['Café — 日本語 🎵', 'tab\there', 'two\nlines', 'cr\rlf'])(
    'accepts the text %j',
    (value) => expect(checkTags({ title: value })).toBeNull()
  );

  it.each(['nul\0byte', 'bell\u0007', 'escape\u001b[31m', 'del\u007f', 'c1\u0085'])(
    'refuses the control character in %j',
    (value) =>
      expect(checkTags({ title: value })).toMatch(/^Invalid tags: "title" has a control character/)
  );

  it.each(['title', 42, ['Song'], { title: 42 }, { title: { nested: 'x' } }, { title: null }])(
    'rejects %j',
    (value) => expect(checkTags(value)).toBe(INVALID_TAGS)
  );
});

describe('the tag form', () => {
  it('caps every tag input at the length main accepts', () => {
    const html = fs.readFileSync(path.join(import.meta.dirname, '..', 'index.html'), 'utf8');
    const inputs = html.match(/<input[^>]*data-tag="[^"]+"[^>]*>/g);

    expect(inputs.map((input) => input.match(/data-tag="([^"]+)"/)[1])).toEqual(TAG_KEYS);
    for (const input of inputs) expect(input).toContain(`maxlength="${MAX_TAG_LENGTH}"`);
  });
});
