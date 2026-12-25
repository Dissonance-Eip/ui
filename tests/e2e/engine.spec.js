/**
 * The audio engine (native core addon) failed to load (ATP F3, F61, ui#148):
 * the user is told on Upload, and Process and the tag fields stay locked
 * (#89), since the engine is what reads and writes the tags.
 */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, APP_ROOT, launchApp, writeFixture, importViaPicker } from './helpers/app.js';

// Not copied: the addon builds (so no load strategy finds one), and what the app never loads.
const SKIPPED = new Set([
  'Build',
  'build',
  'node_modules',
  'tests',
  'coverage',
  'test-results',
  '.git',
]);

/** A copy of the app with no addon build; node_modules is linked, not copied. */
function copyAppWithoutAddon(workDir) {
  const root = path.join(workDir, 'app');
  // Entry by entry, not one cpSync with a filter: on Windows cpSync hands the
  // filter \\?\-prefixed paths, so a filter comparing with APP_ROOT never matches.
  for (const name of fs.readdirSync(APP_ROOT)) {
    if (!SKIPPED.has(name)) {
      fs.cpSync(path.join(APP_ROOT, name), path.join(root, name), { recursive: true });
    }
  }
  // A junction on Windows needs no admin rights; other systems ignore the type.
  fs.symlinkSync(path.join(APP_ROOT, 'node_modules'), path.join(root, 'node_modules'), 'junction');
  return root;
}

test('no audio engine: Upload says so, Process and tags stay disabled (F3, F61, #89)', async ({
  workDir,
}) => {
  const { app, page } = await launchApp(workDir, copyAppWithoutAddon(workDir));
  try {
    await expect(page.locator('#engineError')).toBeVisible();
    await expect(page.locator('#engineError')).toHaveAttribute('role', 'alert');
    await expect(page.locator('#engineError')).toContainText('audio engine could not be loaded');

    await importViaPicker(app, page, writeFixture(workDir, 'song.wav'));
    await expect(page.locator('#processBtn')).toBeDisabled();
    await expect(page.locator('input[data-tag]')).toHaveCount(7);
    for (const input of await page.locator('input[data-tag]').all()) {
      await expect(input).toBeDisabled();
    }
  } finally {
    await app.close().catch(() => {});
  }
});
