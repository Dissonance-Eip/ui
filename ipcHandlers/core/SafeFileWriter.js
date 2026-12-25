/**
 * Replaces a file on disk all at once, so a crash, power loss or full disk
 * mid-write leaves either the old file or the new one, never a half-written
 * one (ui#100, ATP F59).
 *
 *   replace(dest, writeTemp)  – writeTemp fills a temp file next to dest; it is
 *                               flushed to disk, then renamed over dest
 *   editCopy(dest, editTemp)  – the same, starting from a copy of dest: dest
 *                               itself is only read, never opened for writing
 *   cleanupLeftovers()        – at launch, delete temp files a crash left behind
 *
 * The temp file sits in dest's own folder: a rename is only atomic within one
 * filesystem. Before it is created, a marker naming it is written to
 * `journalDir`, and removed once the temp file is renamed or deleted, so a
 * temp file orphaned by a crash can still be found next launch.
 *
 * Nothing ever falls back to writing dest in place: when a step fails the
 * temp file is deleted, dest is left as it was and the error is passed on.
 */
const fs = require('fs').promises;
const { constants } = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { logger: mainLogger } = require('../../main/logger');

const UNIQUE_SUFFIX_LENGTH = 8;
const TEMP_SUFFIX = '.dissonance-tmp';
// `.<name>.<8 hex>.dissonance-tmp`: the only names cleanupLeftovers() deletes.
const TEMP_NAME = /^\..+\.[0-9a-f]{8}\.dissonance-tmp$/;

// Windows refuses a rename while antivirus or the indexer briefly holds the
// file just written; these waits (about 1.5 s in all) let it let go.
const WINDOWS_RENAME_RETRY_MS = Object.freeze([50, 100, 200, 400, 800]);
const RENAME_BUSY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isTempPath = (filePath) =>
  typeof filePath === 'string' &&
  path.isAbsolute(filePath) &&
  TEMP_NAME.test(path.basename(filePath));

function siblingTempPath(target) {
  const unique = randomUUID().slice(0, UNIQUE_SUFFIX_LENGTH);
  return path.join(path.dirname(target), `.${path.basename(target)}.${unique}${TEMP_SUFFIX}`);
}

/** The file a symlink points to (renaming over the link would replace it), or dest when new. */
async function resolveTarget(destPath) {
  try {
    return await fs.realpath(destPath);
  } catch (err) {
    if (err.code === 'ENOENT') return path.resolve(destPath);
    throw err;
  }
}

/** 'r+' because Windows needs write access to flush a file. */
async function syncFile(filePath) {
  const handle = await fs.open(filePath, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Deletes filePath; already gone is fine. @returns {Promise<boolean>} true once it is gone */
async function removeFile(filePath, logger) {
  try {
    await fs.unlink(filePath);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return true;
    logger.error(`Could not delete ${filePath}`, err);
    return false;
  }
}

class SafeFileWriter {
  /**
   * @param {object} opts
   * @param {string|(() => string)} opts.journalDir  where markers go; a function is
   *        resolved on first use (Electron's userData path, for one)
   * @param {string} [opts.platform]
   * @param {number[]} [opts.renameRetryMs]  waits between rename attempts on Windows
   */
  constructor({
    journalDir,
    platform = process.platform,
    renameRetryMs = WINDOWS_RENAME_RETRY_MS,
    logger = mainLogger,
  }) {
    this._journalDir = journalDir;
    this.platform = platform;
    this.renameRetryMs = platform === 'win32' ? renameRetryMs : [];
    this.logger = logger;
  }

  /**
   * @template T
   * @param {string} destPath
   * @param {(tempPath: string, target: string) => Promise<T>} writeTemp  fills tempPath;
   *        a resolved `{ ok: false }` cancels the write like a throw, and is returned
   * @returns {Promise<T>} what writeTemp returned
   */
  async replace(destPath, writeTemp) {
    const target = await resolveTarget(destPath);
    const tempPath = siblingTempPath(target);
    const marker = await this._mark(tempPath);
    let tempGone;
    try {
      const result = await writeTemp(tempPath, target);
      if (result && result.ok === false) {
        tempGone = await removeFile(tempPath, this.logger);
        return result;
      }
      await syncFile(tempPath);
      await this._rename(tempPath, target);
      tempGone = true;
      await this._syncDir(path.dirname(target));
      return result;
    } catch (err) {
      tempGone = await removeFile(tempPath, this.logger);
      throw err;
    } finally {
      // A temp file that could not be deleted keeps its marker for the next launch.
      if (tempGone) await removeFile(marker, this.logger);
    }
  }

  /**
   * Copies dest (keeping its mode, so a read-only file stays unwritable) and
   * lets editTemp change the copy before it replaces dest.
   */
  editCopy(destPath, editTemp) {
    return this.replace(destPath, async (tempPath, target) => {
      await fs.copyFile(target, tempPath, constants.COPYFILE_EXCL);
      return editTemp(tempPath);
    });
  }

  /** Deletes the temp files of writes a crash interrupted. Never throws. */
  async cleanupLeftovers() {
    let dir;
    let names;
    try {
      dir = this._resolveJournalDir();
      names = await fs.readdir(dir);
    } catch (err) {
      if (err.code !== 'ENOENT') this.logger.error('Could not read the pending-write markers', err);
      return;
    }
    await Promise.all(names.map((name) => this._cleanupMarker(path.join(dir, name))));
  }

  async _cleanupMarker(marker) {
    try {
      const tempPath = await fs.readFile(marker, 'utf8');
      if (!isTempPath(tempPath)) {
        this.logger.warn(`Ignoring a pending-write marker that names ${tempPath}`);
      } else if (!(await removeFile(tempPath, this.logger))) {
        return;
      }
      await removeFile(marker, this.logger);
    } catch (err) {
      this.logger.error(`Could not clean up after ${marker}`, err);
    }
  }

  async _mark(tempPath) {
    const dir = this._resolveJournalDir();
    await fs.mkdir(dir, { recursive: true });
    const marker = path.join(dir, randomUUID());
    await fs.writeFile(marker, tempPath);
    return marker;
  }

  async _rename(from, to) {
    for (const waitMs of this.renameRetryMs) {
      try {
        return await fs.rename(from, to);
      } catch (err) {
        if (!RENAME_BUSY_CODES.has(err.code)) throw err;
        await delay(waitMs);
      }
    }
    return fs.rename(from, to);
  }

  /** Makes the rename itself durable. Windows cannot open a folder to flush it. */
  async _syncDir(dir) {
    if (this.platform === 'win32') return;
    try {
      const handle = await fs.open(dir, 'r');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (err) {
      this.logger.warn(`Could not flush folder ${dir}; the file is saved`, err);
    }
  }

  _resolveJournalDir() {
    return typeof this._journalDir === 'function' ? this._journalDir() : this._journalDir;
  }
}

module.exports = { SafeFileWriter, isTempPath };
