import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CoreIpcHandlers } from '../ipcHandlers/core/CoreIpcHandlers.js';
import { TempFileManager } from '../ipcHandlers/core/TempFileManager.js';
import { SafeFileWriter } from '../ipcHandlers/core/SafeFileWriter.js';
import { makeHandlingIpc, makeWebContents } from './helpers/fakeElectron.js';

const EXPORT_CHANNEL = 'core:export';
const PROCESS_CHANNEL = 'core:process';
const STATUS_CHANNEL = 'core:status';
const PROCESSED_AUDIO = 'processed audio bytes';
const SECRET = 'private key material';

let workDir;
let rootDir;
let outsideDir;
let secretPath;

beforeEach(async () => {
  workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dissonance-export-test-'));
  rootDir = path.join(workDir, 'temp-root');
  outsideDir = path.join(workDir, 'user');
  await fs.mkdir(rootDir);
  await fs.mkdir(outsideDir);
  secretPath = path.join(outsideDir, 'secret.txt');
  await fs.writeFile(secretPath, SECRET);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(workDir, { recursive: true, force: true });
});

/** A core that writes its output where it was told to, like the real addon. */
const writingCore = () => ({
  process: vi.fn(async (_input, { outputPath }) => {
    await fs.writeFile(outputPath, PROCESSED_AUDIO);
    return { processedPath: outputPath };
  }),
});

function setup({
  savePath = path.join(outsideDir, 'exported.wav'),
  canceled = false,
  coreAddon = {},
} = {}) {
  const ipc = makeHandlingIpc();
  const dialog = { showSaveDialog: vi.fn(async () => ({ canceled, filePath: savePath })) };
  const tempFileManager = new TempFileManager({ rootDir });
  const handlers = new CoreIpcHandlers({
    coreAddon,
    tempFileManager,
    fileLock: { runExclusive: (_filePath, fn) => fn() },
    tagWriteCoordinator: {},
    fileWriter: new SafeFileWriter({ journalDir: path.join(workDir, 'pending-writes') }),
    ipc,
    dialog,
  });
  handlers.register();

  const sender = makeWebContents();
  const exportFile = (payload) => ipc.handlers.get(EXPORT_CHANNEL)({ sender }, payload);
  const processFile = (payload) => ipc.handlers.get(PROCESS_CHANNEL)({ sender }, payload);
  return { ipc, dialog, handlers, tempFileManager, sender, exportFile, processFile, savePath };
}

/** A processed temp file the app created itself, the way core:process does. */
async function makeTrackedTempFile(tempFileManager, senderId) {
  const processedPath = tempFileManager.makeTempProcessedPath('/music/song.wav');
  await fs.writeFile(processedPath, PROCESSED_AUDIO);
  tempFileManager.registerForSender(senderId, processedPath);
  return processedPath;
}

async function exists(filePath) {
  try {
    await fs.lstat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function expectRejectedWithoutSideEffects({ result, dialog, savePath }) {
  expect(result.ok).toBe(false);
  expect(dialog.showSaveDialog).not.toHaveBeenCalled();
  expect(await exists(savePath)).toBe(false);
  expect(await fs.readFile(secretPath, 'utf8')).toBe(SECRET);
}

describe('core:export source', () => {
  it('copies a temp file the app created to the path picked in the save dialog', async () => {
    const { dialog, tempFileManager, sender, exportFile, savePath } = setup();
    const processedPath = await makeTrackedTempFile(tempFileManager, sender.id);

    const result = await exportFile(processedPath);

    expect(result).toEqual({ ok: true, exportedPath: savePath });
    expect(dialog.showSaveDialog).toHaveBeenCalledOnce();
    expect(await fs.readFile(savePath, 'utf8')).toBe(PROCESSED_AUDIO);
    expect(await exists(processedPath)).toBe(false);
    expect(sender.send).toHaveBeenCalledWith(
      STATUS_CHANNEL,
      expect.objectContaining({ status: 'exported', exportedPath: savePath })
    );
  });

  it('offers only WAV in the save dialog, the format the core writes', async () => {
    const { dialog, tempFileManager, sender, exportFile } = setup();
    const processedPath = await makeTrackedTempFile(tempFileManager, sender.id);

    await exportFile(processedPath);

    expect(dialog.showSaveDialog.mock.calls[0][0].filters).toEqual([
      { name: 'WAV audio', extensions: ['wav'] },
    ]);
  });

  it('still reports success when the temp file cannot be deleted afterwards', async () => {
    const { tempFileManager, sender, exportFile, savePath } = setup();
    const processedPath = await makeTrackedTempFile(tempFileManager, sender.id);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const unlink = fs.unlink.bind(fs);
    vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
      if (target !== processedPath) return unlink(target);
      throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    });

    const result = await exportFile(processedPath);

    expect(result).toEqual({ ok: true, exportedPath: savePath });
    expect(await fs.readFile(savePath, 'utf8')).toBe(PROCESSED_AUDIO);
    expect(tempFileManager.isTracked(processedPath)).toBe(true);
    expect(console.error).toHaveBeenCalledWith(
      '[handled]',
      'Could not delete a processed temp file',
      expect.objectContaining({ code: 'EPERM' })
    );
  });

  it('rejects a tracked path that lies outside the temp root', async () => {
    const { dialog, tempFileManager, sender, exportFile, savePath } = setup();
    tempFileManager.registerForSender(sender.id, secretPath);

    const result = await exportFile(secretPath);

    await expectRejectedWithoutSideEffects({ result, dialog, savePath });
  });

  it('rejects a file the app never created', async () => {
    const { dialog, exportFile, savePath } = setup();

    const result = await exportFile(secretPath);

    await expectRejectedWithoutSideEffects({ result, dialog, savePath });
  });

  it('rejects an untracked file placed under the temp root', async () => {
    const { dialog, exportFile, savePath } = setup();
    const planted = path.join(rootDir, 'planted.wav');
    await fs.writeFile(planted, SECRET);

    const result = await exportFile(planted);

    await expectRejectedWithoutSideEffects({ result, dialog, savePath });
  });

  it('rejects a temp file once it has been exported and cleaned up', async () => {
    const { tempFileManager, sender, exportFile, dialog } = setup();
    const processedPath = await makeTrackedTempFile(tempFileManager, sender.id);
    await exportFile(processedPath);
    dialog.showSaveDialog.mockClear();

    const result = await exportFile(processedPath);

    expect(result.ok).toBe(false);
    expect(dialog.showSaveDialog).not.toHaveBeenCalled();
  });

  it.each([
    ['climbs out of the temp root', () => path.join(rootDir, '..', 'user', 'secret.txt')],
    [
      'climbs out from a tracked file',
      (tracked) => path.join(tracked, '..', '..', 'user', 'secret.txt'),
    ],
    [
      'spells a tracked file with ..',
      (tracked) =>
        `${rootDir}${path.sep}..${path.sep}temp-root${path.sep}${path.basename(tracked)}`,
    ],
    ['is relative', (tracked) => path.relative(process.cwd(), tracked)],
  ])('rejects a path that %s', async (_label, makePath) => {
    const { dialog, tempFileManager, sender, exportFile, savePath } = setup();
    const tracked = await makeTrackedTempFile(tempFileManager, sender.id);

    const result = await exportFile(makePath(tracked));

    await expectRejectedWithoutSideEffects({ result, dialog, savePath });
  });

  it('rejects an untracked symlink under the temp root that points at a user file', async () => {
    const { dialog, exportFile, savePath } = setup();
    const link = path.join(rootDir, 'link.wav');
    await fs.symlink(secretPath, link);

    const result = await exportFile(link);

    await expectRejectedWithoutSideEffects({ result, dialog, savePath });
  });

  it('rejects a tracked temp file that was swapped for a symlink to a user file', async () => {
    const { dialog, tempFileManager, sender, exportFile, savePath } = setup();
    const tracked = await makeTrackedTempFile(tempFileManager, sender.id);
    await fs.unlink(tracked);
    await fs.symlink(secretPath, tracked);

    const result = await exportFile(tracked);

    await expectRejectedWithoutSideEffects({ result, dialog, savePath });
  });

  it('rejects a tracked path that is a directory', async () => {
    const { dialog, tempFileManager, sender, exportFile, savePath } = setup();
    const tracked = tempFileManager.makeTempProcessedPath('/music/song.wav');
    await fs.mkdir(tracked);
    tempFileManager.registerForSender(sender.id, tracked);

    const result = await exportFile(tracked);

    await expectRejectedWithoutSideEffects({ result, dialog, savePath });
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['an empty string', ''],
    ['a number', 42],
    ['an array', ['/tmp/a.wav']],
  ])('rejects a payload that is %s', async (_label, payload) => {
    const { dialog, exportFile, savePath } = setup();

    const result = await exportFile(payload);

    await expectRejectedWithoutSideEffects({ result, dialog, savePath });
  });
});

describe('core:export destination', () => {
  it('ignores a destination sent by the renderer and never writes there', async () => {
    const { dialog, tempFileManager, sender, exportFile, savePath } = setup();
    const tracked = await makeTrackedTempFile(tempFileManager, sender.id);
    const rendererDest = path.join(outsideDir, 'chosen-by-renderer.wav');

    const result = await exportFile({ processedPath: tracked, destPath: rendererDest });

    expect(result.ok).toBe(false);
    expect(dialog.showSaveDialog).not.toHaveBeenCalled();
    expect(await exists(rendererDest)).toBe(false);
    expect(await exists(savePath)).toBe(false);
    expect(await exists(tracked)).toBe(true);
  });

  it('does nothing when the save dialog is canceled', async () => {
    const { tempFileManager, sender, exportFile, savePath } = setup({ canceled: true });
    const tracked = await makeTrackedTempFile(tempFileManager, sender.id);

    const result = await exportFile(tracked);

    expect(result).toEqual({ ok: false, error: 'Export canceled' });
    expect(await exists(savePath)).toBe(false);
    expect(await exists(tracked)).toBe(true);
  });

  it.each([
    ['is relative', () => 'exported.wav'],
    ['is not a string', () => 42],
    ['is inside the temp root', () => path.join(rootDir, 'exported.wav')],
  ])('rejects a save-dialog path that %s', async (_label, makeSavePath) => {
    const savePath = makeSavePath();
    const { tempFileManager, sender, exportFile } = setup({ savePath });
    const tracked = await makeTrackedTempFile(tempFileManager, sender.id);

    const result = await exportFile(tracked);

    expect(result.ok).toBe(false);
    expect(await exists(tracked)).toBe(true);
    if (typeof savePath === 'string' && path.isAbsolute(savePath)) {
      expect(await exists(savePath)).toBe(false);
    }
  });

  it('keeps the processed file for a retry and reports an error when the copy fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const savePath = path.join(outsideDir, 'missing-folder', 'exported.wav');
    const { tempFileManager, sender, exportFile } = setup({ savePath });
    const tracked = await makeTrackedTempFile(tempFileManager, sender.id);

    const result = await exportFile(tracked);

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/ENOENT/);
    expect(await exists(tracked)).toBe(true);
    expect(tempFileManager.isTracked(tracked)).toBe(true);
    const statuses = sender.send.mock.calls.filter(([channel]) => channel === STATUS_CHANNEL);
    expect(statuses.at(-1)[1]).toEqual({
      status: 'error',
      message: 'Export failed',
      error: result.error,
    });
  });

  it('lets the user export over an existing file they picked, such as the original', async () => {
    const original = path.join(outsideDir, 'song.wav');
    await fs.writeFile(original, 'original audio');
    const { tempFileManager, sender, exportFile } = setup({ savePath: original });
    const tracked = await makeTrackedTempFile(tempFileManager, sender.id);

    const result = await exportFile(tracked);

    expect(result).toEqual({ ok: true, exportedPath: original });
    expect(await fs.readFile(original, 'utf8')).toBe(PROCESSED_AUDIO);
  });
});

describe('core:export default name', () => {
  const defaultPathOf = (dialog) => dialog.showSaveDialog.mock.calls[0][0].defaultPath;

  it('suggests the input name tagged with the modes and intensity it was processed with', async () => {
    const { dialog, processFile, exportFile } = setup({ coreAddon: writingCore() });
    const options = { modes: ['white_noise', 'pink_noise'], perturbation: 0.8 };
    const { processedPath } = await processFile({ filePath: '/music/song.wav', options });

    await exportFile(processedPath);

    expect(defaultPathOf(dialog)).toBe('song_white-noise+pink-noise_0.8.wav');
  });

  it('forgets the suggested name once the processed file is cleaned up', async () => {
    const { ipc, dialog, tempFileManager, sender, processFile, exportFile } = setup({
      coreAddon: writingCore(),
    });
    const options = { modes: ['white_noise'], perturbation: 0.8 };
    const { processedPath } = await processFile({ filePath: '/music/song.wav', options });
    await ipc.handlers.get('core:cleanupProcessed')({ sender }, processedPath);
    // Same path tracked again, as if minted anew, to see which name export picks.
    await fs.writeFile(processedPath, PROCESSED_AUDIO);
    tempFileManager.registerForSender(sender.id, processedPath);

    await exportFile(processedPath);

    expect(defaultPathOf(dialog)).toBe(path.basename(processedPath));
  });

  it('drops the name of an output a new run on the same window replaced', async () => {
    const { handlers, processFile } = setup({ coreAddon: writingCore() });
    const first = await processFile({ filePath: '/music/song.wav', options: { modes: ['a'] } });

    const second = await processFile({ filePath: '/music/song.wav', options: { modes: ['b'] } });

    expect([...handlers.exportNames]).toEqual([[second.processedPath, 'song_b.wav']]);
    expect(first.processedPath).not.toBe(second.processedPath);
  });

  it('falls back to the temp file name when it was not processed here', async () => {
    const { dialog, tempFileManager, sender, exportFile } = setup();
    const processedPath = await makeTrackedTempFile(tempFileManager, sender.id);

    await exportFile(processedPath);

    expect(defaultPathOf(dialog)).toBe(path.basename(processedPath));
  });
});

describe('TempFileManager.isTracked', () => {
  it('only knows paths registered with it, spelled exactly', () => {
    const manager = new TempFileManager({ rootDir: '/tmp/dissonance-test' });
    const registered = manager.makeTempProcessedPath('/music/song.wav');
    manager.registerForSender(1, registered);

    expect(manager.isTracked(registered)).toBe(true);
    expect(manager.isTracked(path.join('/tmp/dissonance-test', 'other.wav'))).toBe(false);
    expect(
      manager.isTracked(`/tmp/dissonance-test/../dissonance-test/${path.basename(registered)}`)
    ).toBe(false);
    expect(manager.isTracked(undefined)).toBe(false);
    expect(manager.isTracked(42)).toBe(false);
  });

  it('forgets a path once it is cleaned up', async () => {
    const manager = new TempFileManager({ rootDir });
    const registered = manager.makeTempProcessedPath('/music/song.wav');
    manager.registerForSender(1, registered);

    await manager.cleanupTempFile(registered);

    expect(manager.isTracked(registered)).toBe(false);
  });
});
