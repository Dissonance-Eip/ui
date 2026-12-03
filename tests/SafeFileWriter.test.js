/**
 * SafeFileWriter (ui#100, ATP F59): a write that fails or is killed at any
 * step leaves the destination byte-for-byte as it was, and the temp file it
 * leaves behind is found and deleted at the next launch.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SafeFileWriter, isTempPath } from '../ipcHandlers/core/SafeFileWriter.js';

const WRITER_MODULE = fileURLToPath(
  new URL('../ipcHandlers/core/SafeFileWriter.js', import.meta.url)
);
const ORIGINAL = Buffer.from('RIFF original audio and tags');
const UPDATED = Buffer.from('RIFF original audio and NEW tags');
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

let workDir;
let musicDir;
let journalDir;
let song;

const quietLogger = () => ({ warn: vi.fn(), error: vi.fn() });
const makeWriter = (options = {}) =>
  new SafeFileWriter({ journalDir, logger: quietLogger(), ...options });
const errorWithCode = (code) => Object.assign(new Error(code), { code });

/** Every file in a folder, so a test can assert no temp file is left. */
const listDir = (dir) => fs.readdir(dir).catch(() => []);

beforeEach(async () => {
  // realpath: on macOS the temp folder is a symlink, and the writer resolves symlinks.
  workDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dissonance-safe-write-')));
  musicDir = path.join(workDir, 'music');
  journalDir = path.join(workDir, 'pending-writes');
  await fs.mkdir(musicDir);
  song = path.join(musicDir, 'song.wav');
  await fs.writeFile(song, ORIGINAL);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.chmod(song, 0o644).catch(() => {});
  await fs.rm(workDir, { recursive: true, force: true });
});

/** The destination is untouched and neither a temp file nor a marker is left. */
async function expectUntouched() {
  expect((await fs.readFile(song)).equals(ORIGINAL)).toBe(true);
  expect(await listDir(musicDir)).toEqual(['song.wav']);
  expect(await listDir(journalDir)).toEqual([]);
}

describe('SafeFileWriter.editCopy — a successful save', () => {
  it('edits a copy next to the file and renames it over the original', async () => {
    const writer = makeWriter();
    const seen = [];

    const result = await writer.editCopy(song, async (tempPath) => {
      seen.push(tempPath, await fs.readFile(tempPath));
      await fs.writeFile(tempPath, UPDATED);
      return { ok: true };
    });

    expect(result).toEqual({ ok: true });
    expect(path.dirname(seen[0])).toBe(musicDir);
    expect(isTempPath(seen[0])).toBe(true);
    expect(seen[1].equals(ORIGINAL)).toBe(true);
    expect((await fs.readFile(song)).equals(UPDATED)).toBe(true);
    expect(await listDir(musicDir)).toEqual(['song.wav']);
    expect(await listDir(journalDir)).toEqual([]);
  });

  it('never opens the original for writing', async () => {
    const writer = makeWriter();
    const open = vi.spyOn(fs, 'open');

    await writer.editCopy(song, (tempPath) => fs.writeFile(tempPath, UPDATED));

    const opensOfOriginal = open.mock.calls.filter(([target]) => target === song);
    expect(opensOfOriginal).toEqual([]);
  });

  it('keeps a symlink and saves into the file it points to', async () => {
    const link = path.join(workDir, 'link.wav');
    await fs.symlink(song, link);

    await makeWriter().editCopy(link, (tempPath) => fs.writeFile(tempPath, UPDATED));

    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    expect((await fs.readFile(song)).equals(UPDATED)).toBe(true);
    expect(await listDir(musicDir)).toEqual(['song.wav']);
  });

  it('resolves a journal folder given as a function on first use', async () => {
    const journal = vi.fn(() => journalDir);
    const writer = new SafeFileWriter({ journalDir: journal, logger: quietLogger() });

    await writer.editCopy(song, (tempPath) => fs.writeFile(tempPath, UPDATED));

    expect(journal).toHaveBeenCalled();
    expect((await fs.readFile(song)).equals(UPDATED)).toBe(true);
  });
});

describe('SafeFileWriter — a failed save leaves the original byte-identical', () => {
  it('when the edit throws after writing half the file', async () => {
    const writer = makeWriter();

    const write = writer.editCopy(song, async (tempPath) => {
      await fs.writeFile(tempPath, UPDATED.subarray(0, 6));
      throw errorWithCode('ENOSPC');
    });

    await expect(write).rejects.toThrow('ENOSPC');
    await expectUntouched();
  });

  it('when the edit reports { ok: false } instead of throwing', async () => {
    const writer = makeWriter();

    const result = await writer.editCopy(song, async (tempPath) => {
      await fs.writeFile(tempPath, 'half');
      return { ok: false, error: 'disk full' };
    });

    expect(result).toEqual({ ok: false, error: 'disk full' });
    await expectUntouched();
  });

  it.each(['EXDEV', 'EPERM', 'EBUSY'])(
    'when the rename fails with %s, without falling back to an in-place write',
    async (code) => {
      vi.spyOn(fs, 'rename').mockRejectedValueOnce(errorWithCode(code));

      const write = makeWriter().editCopy(song, (tempPath) => fs.writeFile(tempPath, UPDATED));

      await expect(write).rejects.toMatchObject({ code });
      await expectUntouched();
    }
  );

  it('when flushing the temp file to disk fails', async () => {
    const open = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (target, flags) => {
      const handle = await open(target, flags);
      if (isTempPath(target)) handle.sync = async () => Promise.reject(errorWithCode('EIO'));
      return handle;
    });

    const write = makeWriter().editCopy(song, (tempPath) => fs.writeFile(tempPath, UPDATED));

    await expect(write).rejects.toMatchObject({ code: 'EIO' });
    await expectUntouched();
  });

  it.skipIf(isRoot)('when the original is read-only, as an in-place write would', async () => {
    await fs.chmod(song, 0o444);

    const write = makeWriter().editCopy(song, (tempPath) => fs.writeFile(tempPath, UPDATED));

    await expect(write).rejects.toMatchObject({ code: 'EACCES' });
    await expectUntouched();
  });

  it('when the journal cannot be written, before any temp file exists', async () => {
    await fs.writeFile(journalDir, 'a file where the folder should be');

    const write = makeWriter().editCopy(song, (tempPath) => fs.writeFile(tempPath, UPDATED));

    await expect(write).rejects.toThrow();
    expect((await fs.readFile(song)).equals(ORIGINAL)).toBe(true);
    expect(await listDir(musicDir)).toEqual(['song.wav']);
  });

  it('keeps the marker when the temp file cannot be deleted, so the next launch retries', async () => {
    const writer = makeWriter();
    const unlink = fs.unlink.bind(fs);
    vi.spyOn(fs, 'unlink').mockImplementation(async (target) =>
      isTempPath(target) ? Promise.reject(errorWithCode('EBUSY')) : unlink(target)
    );

    const result = await writer.editCopy(song, async (tempPath) => {
      await fs.writeFile(tempPath, 'half');
      return { ok: false };
    });
    vi.mocked(fs.unlink).mockRestore();
    await writer.cleanupLeftovers();

    expect(result).toEqual({ ok: false });
    expect(writer.logger.error).toHaveBeenCalled();
    await expectUntouched();
  });
});

describe('SafeFileWriter — a busy rename on Windows', () => {
  const onWindows = () => makeWriter({ platform: 'win32', renameRetryMs: [1, 1, 1] });

  it('retries until antivirus lets go of the file, then saves', async () => {
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename')
      .mockRejectedValueOnce(errorWithCode('EPERM'))
      .mockRejectedValueOnce(errorWithCode('EBUSY'))
      .mockImplementation(rename);

    await onWindows().editCopy(song, (tempPath) => fs.writeFile(tempPath, UPDATED));

    expect(fs.rename).toHaveBeenCalledTimes(3);
    expect((await fs.readFile(song)).equals(UPDATED)).toBe(true);
  });

  it('gives up after the last retry and leaves the original byte-identical', async () => {
    vi.spyOn(fs, 'rename').mockRejectedValue(errorWithCode('EACCES'));

    const write = onWindows().editCopy(song, (tempPath) => fs.writeFile(tempPath, UPDATED));

    await expect(write).rejects.toMatchObject({ code: 'EACCES' });
    expect(fs.rename).toHaveBeenCalledTimes(4);
    await expectUntouched();
  });

  it('does not retry an error that waiting cannot fix', async () => {
    vi.spyOn(fs, 'rename').mockRejectedValue(errorWithCode('EXDEV'));

    await expect(
      onWindows().editCopy(song, (tempPath) => fs.writeFile(tempPath, UPDATED))
    ).rejects.toMatchObject({ code: 'EXDEV' });
    expect(fs.rename).toHaveBeenCalledTimes(1);
  });

  it('does not retry on other platforms', async () => {
    vi.spyOn(fs, 'rename').mockRejectedValue(errorWithCode('EPERM'));

    await expect(
      makeWriter({ platform: 'linux', renameRetryMs: [1] }).editCopy(song, (tempPath) =>
        fs.writeFile(tempPath, UPDATED)
      )
    ).rejects.toMatchObject({ code: 'EPERM' });
    expect(fs.rename).toHaveBeenCalledTimes(1);
  });
});

describe('SafeFileWriter.replace — export', () => {
  it('creates a destination that does not exist yet', async () => {
    const exported = path.join(musicDir, 'export.wav');

    await makeWriter().replace(exported, (tempPath) => fs.writeFile(tempPath, UPDATED));

    expect((await fs.readFile(exported)).equals(UPDATED)).toBe(true);
    expect((await listDir(musicDir)).sort()).toEqual(['export.wav', 'song.wav']);
  });

  it('logs, but still reports success, when the folder cannot be flushed', async () => {
    const open = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (target, flags) =>
      target === musicDir ? Promise.reject(errorWithCode('EISDIR')) : open(target, flags)
    );
    const writer = makeWriter();

    await writer.replace(song, (tempPath) => fs.writeFile(tempPath, UPDATED));

    expect((await fs.readFile(song)).equals(UPDATED)).toBe(true);
    expect(writer.logger.warn).toHaveBeenCalled();
  });

  it('does not try to open the folder on Windows', async () => {
    const open = vi.spyOn(fs, 'open');

    await makeWriter({ platform: 'win32' }).replace(song, (tempPath) =>
      fs.writeFile(tempPath, UPDATED)
    );

    expect(open.mock.calls.some(([target]) => target === musicDir)).toBe(false);
  });
});

describe('SafeFileWriter.cleanupLeftovers', () => {
  async function leaveMarker(name, tempPath) {
    await fs.mkdir(journalDir, { recursive: true });
    await fs.writeFile(path.join(journalDir, name), tempPath);
  }

  it('deletes a leftover temp file and its marker', async () => {
    const leftover = path.join(musicDir, '.song.wav.0123abcd.dissonance-tmp');
    await fs.writeFile(leftover, 'half');
    await leaveMarker('a', leftover);

    await makeWriter().cleanupLeftovers();

    await expectUntouched();
  });

  it('never deletes a file whose name is not a temp file name', async () => {
    await leaveMarker('a', song);
    const writer = makeWriter();

    await writer.cleanupLeftovers();

    await expectUntouched();
    expect(writer.logger.warn).toHaveBeenCalled();
  });

  it('drops a marker whose temp file is already gone', async () => {
    await leaveMarker('a', path.join(musicDir, '.song.wav.0123abcd.dissonance-tmp'));

    await makeWriter().cleanupLeftovers();

    await expectUntouched();
  });

  it('does nothing when no write was ever interrupted', async () => {
    await expect(makeWriter().cleanupLeftovers()).resolves.toBeUndefined();
  });

  it('logs and never throws when the journal cannot be read', async () => {
    const writer = new SafeFileWriter({
      journalDir: () => {
        throw new Error('no userData yet');
      },
      logger: quietLogger(),
    });

    await expect(writer.cleanupLeftovers()).resolves.toBeUndefined();
    expect(writer.logger.error).toHaveBeenCalled();
  });

  it('logs a marker it cannot read and carries on', async () => {
    await fs.mkdir(path.join(journalDir, 'not-a-marker'), { recursive: true });
    const writer = makeWriter();

    await writer.cleanupLeftovers();

    expect(writer.logger.error).toHaveBeenCalled();
  });
});

/**
 * Runs a save in a child process that kills itself (SIGKILL, so no cleanup
 * code runs) after writing half of the edited copy, like an app crash.
 */
function crashMidWrite() {
  const script = `
    const fs = require('fs');
    const { SafeFileWriter } = require(${JSON.stringify(WRITER_MODULE)});
    new SafeFileWriter({ journalDir: ${JSON.stringify(journalDir)} })
      .editCopy(${JSON.stringify(song)}, (tempPath) => {
        fs.writeFileSync(tempPath, 'RIFF half');
        process.kill(process.pid, 'SIGKILL');
      });
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], { stdio: 'ignore' });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve(signal));
  });
}

describe('SafeFileWriter — the app is killed in the middle of a tag edit', () => {
  it.skipIf(process.platform === 'win32')(
    'leaves the original byte-identical, and the next launch deletes the leftover',
    async () => {
      const signal = await crashMidWrite();

      expect(signal).toBe('SIGKILL');
      expect((await fs.readFile(song)).equals(ORIGINAL)).toBe(true);
      const leftovers = (await listDir(musicDir)).filter((name) => name !== 'song.wav');
      expect(leftovers).toHaveLength(1);
      expect(await listDir(journalDir)).toHaveLength(1);

      await makeWriter().cleanupLeftovers();

      await expectUntouched();
    }
  );
});
