/**
 * Tests for the third-party notices in NOTICE.
 *
 * The compiled core addon includes KISS FFT, whose licence asks for its
 * copyright notice and text to come with binary copies. NOTICE is packed in
 * the app.
 */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const notice = readFileSync(new URL('../NOTICE', import.meta.url), 'utf8');

it.each([
  'Copyright (c) 2003-2010 Mark Borgerding . All rights reserved.',
  '2. Redistributions in binary form must reproduce the above copyright notice,',
  'THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"',
])('NOTICE contains the KISS FFT licence line: %s', (line) => {
  expect(notice).toContain(line);
});
