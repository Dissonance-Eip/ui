import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { createCoreSetup } from '../ipcHandlers/core/coreSetup.js';
import { IpcChannels } from '../ipcHandlers/ipcChannels.js';
import { SafeFileWriter } from '../ipcHandlers/core/SafeFileWriter.js';
import {
  PAUSE_FILE_REQUEST_CHANNEL,
  PAUSE_FILE_DONE_CHANNEL,
  TAGS_WRITTEN_ELSEWHERE_CHANNEL,
} from '../ipcHandlers/core/OtherWindowsNotifier.js';
import { makeHandlingIpc, makeAnsweringWebContents } from './helpers/fakeElectron.js';

const SONG = '/music/song.wav';
const CORE_CHANNELS = [
  IpcChannels.CORE_CLEANUP_PROCESSED,
  IpcChannels.CORE_PROCESS,
  IpcChannels.CORE_READ_METADATA,
  IpcChannels.CORE_WRITE_TAGS,
  IpcChannels.CORE_EXPORT,
  IpcChannels.CORE_ENGINE_STATUS,
];

function makeAddon(tags = { title: 'Old' }) {
  return {
    readMetadata: vi.fn(async () => ({ ok: true, tags: { ...tags } })),
    writeTags: vi.fn(async () => ({ ok: true })),
  };
}

/** Writes in place, so the fake paths below need no file on disk. */
const inPlaceWriter = () => ({
  editCopy: (filePath, editTemp) => editTemp(filePath),
  cleanupLeftovers: vi.fn(async () => {}),
});

/** A window whose renderer answers every pause request at once. */
function makeWindow(ipc) {
  return {
    webContents: makeAnsweringWebContents(ipc, {
      requestChannel: PAUSE_FILE_REQUEST_CHANNEL,
      doneChannel: PAUSE_FILE_DONE_CHANNEL,
    }),
  };
}

/** Core wiring over doubles; `invoke(channel, sender, payload)` calls a registered handler. */
function makeCore({ addon = makeAddon(), loadError = null, windows = [] } = {}) {
  const ipc = makeHandlingIpc();
  const tempFileManager = { cleanupAll: vi.fn(async () => {}) };
  const addonLoader = { load: vi.fn(() => ({ addon, error: loadError })) };
  const core = createCoreSetup({
    ipc,
    getWindows: () => windows,
    tempFileManager,
    addonLoader,
    fileWriter: inPlaceWriter(),
  });
  core.registerCoreHandlers();
  const invoke = (channel, sender, payload) => ipc.handlers.get(channel)({ sender }, payload);
  return { core, ipc, addon, addonLoader, tempFileManager, invoke };
}

describe('createCoreSetup', () => {
  it('loads the addon once and registers every core channel', () => {
    const { ipc, addonLoader } = makeCore();

    expect(addonLoader.load).toHaveBeenCalledTimes(1);
    expect([...ipc.handlers.keys()].sort()).toEqual([...CORE_CHANNELS].sort());
  });

  it('answers with the load error when the addon could not be loaded', async () => {
    const { invoke } = makeCore({ addon: null, loadError: new Error('no binary') });

    const reply = await invoke(IpcChannels.CORE_READ_METADATA, { id: 1 }, SONG);

    expect(reply).toMatchObject({ ok: false, code: 'ENGINE_UNAVAILABLE', reason: 'no binary' });
  });

  it('tells the other open windows, not the writer, when tags are rewritten', async () => {
    const ipc = makeHandlingIpc();
    const writer = makeWindow(ipc);
    const other = makeWindow(ipc);
    const addon = makeAddon();
    const core = createCoreSetup({
      ipc,
      getWindows: () => [writer, other],
      tempFileManager: { cleanupAll: vi.fn() },
      addonLoader: { load: () => ({ addon, error: null }) },
      fileWriter: inPlaceWriter(),
    });
    core.registerCoreHandlers();
    const writeTags = ipc.handlers.get(IpcChannels.CORE_WRITE_TAGS);

    await writeTags({ sender: writer.webContents }, { filePath: SONG, tags: { title: 'New' } });

    expect(other.webContents.send).toHaveBeenCalledWith(TAGS_WRITTEN_ELSEWHERE_CHANNEL, {
      filePath: SONG,
    });
    expect(writer.webContents.send).not.toHaveBeenCalled();
  });

  it("forgets a released window's tags, so the same form is written again", async () => {
    const { core, addon, invoke } = makeCore();
    const sender = { id: 7 };
    await invoke(IpcChannels.CORE_READ_METADATA, sender, SONG);
    const unchanged = await invoke(IpcChannels.CORE_WRITE_TAGS, sender, {
      filePath: SONG,
      tags: { title: 'Old' },
    });

    core.releaseCoreWindow(sender.id);
    await invoke(IpcChannels.CORE_WRITE_TAGS, sender, { filePath: SONG, tags: { title: 'Old' } });

    expect(unchanged).toEqual({ ok: true, skipped: true });
    expect(addon.writeTags).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an unknown tag', { filePath: SONG, tags: { album: 'x' } }],
    ['a NUL in a value', { filePath: SONG, tags: { title: 'a\0b' } }],
    ['a relative path', { filePath: 'song.wav', tags: { title: 'New' } }],
  ])('refuses %s before the addon sees it (#89)', async (_case, payload) => {
    const { addon, invoke } = makeCore();

    const reply = await invoke(IpcChannels.CORE_WRITE_TAGS, { id: 1 }, payload);

    expect(reply).toMatchObject({ ok: false, error: expect.any(String) });
    expect(addon.readMetadata).not.toHaveBeenCalled();
    expect(addon.writeTags).not.toHaveBeenCalled();
  });

  it('deletes every temp file on cleanup', async () => {
    const { core, tempFileManager } = makeCore();

    await core.cleanupAllTempFiles();

    expect(tempFileManager.cleanupAll).toHaveBeenCalledTimes(1);
  });

  it('has the addon tag a copy of the file, which then replaces it (ui#100)', async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dissonance-setup-')));
    const song = path.join(dir, 'song.wav');
    await fs.writeFile(song, 'original');
    const addon = makeAddon();
    addon.writeTags.mockImplementation(async (filePath) => {
      await fs.appendFile(filePath, ' tagged');
      return { ok: true };
    });
    const ipc = makeHandlingIpc();
    createCoreSetup({
      ipc,
      getWindows: () => [],
      tempFileManager: { cleanupAll: vi.fn() },
      addonLoader: { load: () => ({ addon, error: null }) },
      fileWriter: new SafeFileWriter({ journalDir: path.join(dir, 'journal') }),
    }).registerCoreHandlers();

    const reply = await ipc.handlers.get(IpcChannels.CORE_WRITE_TAGS)(
      { sender: { id: 1 } },
      { filePath: song, tags: { title: 'New' } }
    );

    expect(reply).toEqual({ ok: true });
    expect(addon.writeTags.mock.calls[0][0]).not.toBe(song);
    expect(await fs.readFile(song, 'utf8')).toBe('original tagged');
    expect(await fs.readdir(dir)).toEqual(['journal', 'song.wav']);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('deletes both kinds of leftovers at launch, and only logs a failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fileWriter = { cleanupLeftovers: vi.fn(async () => {}) };
    const tempFileManager = {
      removeLeftovers: vi.fn(async () => Promise.reject(new Error('EBUSY'))),
    };
    const core = createCoreSetup({
      ipc: makeHandlingIpc(),
      getWindows: () => [],
      tempFileManager,
      addonLoader: { load: () => ({ addon: null, error: null }) },
      fileWriter,
    });

    await expect(core.cleanupLeftovers()).resolves.toBeUndefined();
    expect(fileWriter.cleanupLeftovers).toHaveBeenCalledTimes(1);
    expect(tempFileManager.removeLeftovers).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalled();
    vi.mocked(console.error).mockRestore();
  });
});
