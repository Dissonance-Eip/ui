/**
 * IPC handlers for everything that touches the dissonance_core addon.
 *
 *   core:process          → run the audio pipeline on a WAV, output to temp
 *   core:readMetadata     → header + LIST/INFO tag parse (no audio decode)
 *   core:writeTags        → write LIST/INFO tags into an existing WAV
 *   core:export           → copy a tracked temp file to a path picked in the save dialog,
 *                           through a temp file and a rename (SafeFileWriter)
 *   core:cleanupProcessed → unlink a tracked temp file
 *   core:engineStatus     → whether the addon loaded with all three functions, so the UI can say so at startup
 *
 * One method per channel. Constructed once by coreSetup.js with the loaded
 * addon (or null plus the loader's error), a shared TempFileManager, the
 * per-file lock and the TagWriteCoordinator injected, and registered once
 * for all windows. Status events ("processing", "processed", "error",
 * "exported") go back on `core:status` to the window that made the request
 * (`event.sender`), never to a fixed window.
 *
 * Every payload is type-checked first (corePayloads.js; core:export uses
 * exportPaths.js). When the engine is unavailable, the addon-backed channels reply with
 * `code: ENGINE_UNAVAILABLE` and the loader's `reason`, so the UI can say so.
 */
const electron = require('electron');
const { constants, createReadStream, createWriteStream } = require('fs');
const fs = require('fs').promises;
const path = require('path');
const { pipeline } = require('stream/promises');
const { senderOf, sendToRenderer } = require('../rendererMessaging');
const { IpcChannels } = require('../ipcChannels');
const { logger: mainLogger } = require('../../main/logger');
const { checkExportSource, checkExportDestination } = require('./exportPaths');
const { buildExportFilename } = require('./exportFilename');
const {
  checkFilePath,
  checkProcessedPath,
  checkProcessOptions,
  checkTags,
} = require('./corePayloads');

const STATUS_CHANNEL = IpcChannels.CORE_STATUS;
const ENGINE_UNAVAILABLE = 'ENGINE_UNAVAILABLE';
const ADDON_FUNCTIONS = ['process', 'readMetadata', 'writeTags'];

/**
 * Strength 0 means "change nothing" (F27). Core v0.2.0-rc.1 and later pass the
 * audio through unchanged at 0 (core#101); older cores ran their FFT/masking
 * stages anyway, so the input is still copied here as a guard. Streamed
 * into a new file rather than fs.copyFile, which would carry over a read-only
 * mode and break the tag write that follows.
 */
const isPassThrough = (options) => options?.perturbation === 0;

async function copyUnchanged(inputPath, outputPath) {
  await pipeline(createReadStream(inputPath), createWriteStream(outputPath));
  return { processedPath: outputPath };
}

/** The first failed check's `{ ok: false, error }` reply, or null when all pass. */
function firstInvalid(...errors) {
  const error = errors.find(Boolean);
  return error ? { ok: false, error } : null;
}

class CoreIpcHandlers {
  /**
   * @param {object} opts
   * @param {object|null} opts.coreAddon       the loaded addon, or null
   * @param {Error|null} [opts.coreLoadError]   why the loader found no addon
   * @param {import('./TempFileManager').TempFileManager} opts.tempFileManager
   * @param {import('./FileLock').FileLock} opts.fileLock
   * @param {import('./TagWriteCoordinator').TagWriteCoordinator} opts.tagWriteCoordinator
   * @param {import('./SafeFileWriter').SafeFileWriter} opts.fileWriter  writes the export
   * @param {{handle: Function}} [opts.ipc]  defaults to Electron's ipcMain; tests pass a double
   * @param {object} [opts.dialog]          defaults to Electron's dialog
   */
  constructor({
    coreAddon,
    coreLoadError = null,
    tempFileManager,
    fileLock,
    tagWriteCoordinator,
    fileWriter,
    ipc = electron.ipcMain,
    dialog = electron.dialog,
    logger = mainLogger,
  }) {
    this.coreAddon = coreAddon;
    this.coreLoadError = coreLoadError;
    this.tempFileManager = tempFileManager;
    this.fileLock = fileLock;
    this.tagWriteCoordinator = tagWriteCoordinator;
    this.fileWriter = fileWriter;
    this.ipc = ipc;
    this.dialog = dialog;
    this.logger = logger;
    // processedPath → the name the export dialog suggests, built from the
    // options the core actually ran with (see exportFilename.js).
    this.exportNames = new Map();
  }

  register() {
    const handlers = {
      [IpcChannels.CORE_CLEANUP_PROCESSED]: this.cleanupProcessed,
      [IpcChannels.CORE_PROCESS]: this.process,
      [IpcChannels.CORE_READ_METADATA]: this.readMetadata,
      [IpcChannels.CORE_WRITE_TAGS]: this.writeTags,
      [IpcChannels.CORE_EXPORT]: this.export,
      [IpcChannels.CORE_ENGINE_STATUS]: this.engineStatus,
    };
    Object.entries(handlers).forEach(([channel, handler]) =>
      this.ipc.handle(channel, handler.bind(this))
    );
  }

  async cleanupProcessed(_event, processedPath) {
    const invalid = firstInvalid(checkProcessedPath(processedPath));
    if (invalid) return invalid;

    const error = await this._deleteTempFile(() =>
      this.tempFileManager.cleanupTempFile(processedPath)
    );
    this.exportNames.delete(processedPath);
    return error ? { ok: false, error: String(error) } : { ok: true };
  }

  /** `{ ok: true }`, or the ENGINE_UNAVAILABLE reply when the addon lacks any of its functions. */
  engineStatus() {
    const missing = ADDON_FUNCTIONS.map((name) =>
      this._requireAddonFn(name, 'Core addon not available')
    ).find(Boolean);
    return missing ?? { ok: true };
  }

  async process(event, payload) {
    const filePath = payload?.filePath ?? null;
    const userOptions = payload?.options ?? {};
    const { sender, senderId } = senderOf(event);

    const invalid = firstInvalid(checkFilePath(filePath), checkProcessOptions(userOptions));
    if (invalid) return invalid;
    const unavailable = this._requireAddonFn('process', 'Core addon not available');
    if (unavailable) return unavailable;

    // A leftover that can't be deleted must not block a new run.
    if (senderId) await this._deleteTempFile(() => this.tempFileManager.cleanupForSender(senderId));

    sendToRenderer(sender, STATUS_CHANNEL, {
      status: 'processing',
      message: 'Processing started',
    });

    try {
      // Generate a temp output path so processed files don't land next to
      // the user's input (which would also surprise-delete them on cleanup).
      // userOptions can carry caller-supplied perturbation etc.; outputPath is
      // forced here so the renderer can't redirect output to arbitrary paths.
      // Inside the try: a temp folder that can't be made fails like any run.
      await this.tempFileManager.ensureRootDir();
      const outputPath = this.tempFileManager.makeTempProcessedPath(filePath);
      const addonOptions = { ...userOptions, outputPath };
      // Under the file lock so another window can't rewrite the input's tags mid-read.
      const result = await this.fileLock.runExclusive(filePath, () =>
        isPassThrough(userOptions)
          ? copyUnchanged(filePath, outputPath)
          : this.coreAddon.process(filePath, addonOptions)
      );
      const processedPath = result?.processedPath ?? outputPath;
      this.tempFileManager.registerForSender(senderId, processedPath);
      this._rememberExportName(processedPath, buildExportFilename(filePath, userOptions));

      sendToRenderer(sender, STATUS_CHANNEL, {
        status: 'processed',
        message: 'Processing complete',
        processedPath,
      });
      return { ok: true, processedPath };
    } catch (err) {
      this.logger.error('Core addon processing error', err);
      sendToRenderer(sender, STATUS_CHANNEL, {
        status: 'error',
        message: 'Processing failed',
        error: String(err),
      });
      return { ok: false, error: String(err) };
    }
  }

  async readMetadata(event, filePath) {
    const invalid = firstInvalid(checkFilePath(filePath));
    if (invalid) return invalid;
    const unavailable = this._requireAddonFn('readMetadata');
    if (unavailable) return unavailable;
    try {
      return await this.tagWriteCoordinator.readMetadata(senderOf(event).senderId, filePath);
    } catch (err) {
      this.logger.error('core:readMetadata error', err);
      return { ok: false, error: String(err) };
    }
  }

  async writeTags(event, payload) {
    const filePath = payload && payload.filePath ? payload.filePath : null;
    const tags = payload && payload.tags ? payload.tags : {};

    const invalid = firstInvalid(checkFilePath(filePath), checkTags(tags));
    if (invalid) return invalid;
    const unavailable = this._requireAddonFn('writeTags');
    if (unavailable) return unavailable;

    try {
      return await this.tagWriteCoordinator.writeTags(senderOf(event).senderId, filePath, tags);
    } catch (err) {
      this.logger.error('core:writeTags error', err);
      return { ok: false, error: String(err) };
    }
  }

  async export(event, processedPath) {
    // The source must be a temp file this app created; checked before any dialog opens.
    const sourceError = await checkExportSource(this.tempFileManager, processedPath);
    if (sourceError) return { ok: false, error: sourceError };
    const { sender } = senderOf(event);

    try {
      // The destination only ever comes from the save dialog, never the renderer.
      const { canceled, filePath } = await this.dialog.showSaveDialog({
        title: 'Export processed file',
        defaultPath: this.exportNames.get(processedPath) ?? path.basename(processedPath),
        filters: [{ name: 'WAV audio', extensions: ['wav'] }],
      });
      if (canceled || !filePath) return { ok: false, error: 'Export canceled' };

      const destinationError = checkExportDestination(this.tempFileManager, filePath);
      if (destinationError) return { ok: false, error: destinationError };

      // Locked: exporting over a file another window is saving tags into.
      await this.fileLock.runExclusive(filePath, () =>
        this.fileWriter.replace(filePath, (tempPath) =>
          fs.copyFile(processedPath, tempPath, constants.COPYFILE_EXCL)
        )
      );

      // The export succeeded; a temp file that can't be deleted is only logged.
      await this._deleteTempFile(() => this.tempFileManager.cleanupTempFile(processedPath));
      this.exportNames.delete(processedPath);

      sendToRenderer(sender, STATUS_CHANNEL, {
        status: 'exported',
        message: `Exported to ${filePath}`,
        exportedPath: filePath,
      });

      return { ok: true, exportedPath: filePath };
    } catch (err) {
      this.logger.error('Export error', err);
      sendToRenderer(sender, STATUS_CHANNEL, {
        status: 'error',
        message: 'Export failed',
        error: String(err),
      });
      return { ok: false, error: String(err) };
    }
  }

  /** Also drops names of temp files no longer tracked (e.g. replaced by a new run). */
  _rememberExportName(processedPath, name) {
    for (const p of this.exportNames.keys()) {
      if (!this.tempFileManager.isTracked(p)) this.exportNames.delete(p);
    }
    this.exportNames.set(processedPath, name);
  }

  /**
   * Runs a temp-file cleanup. A failure (EPERM, EBUSY, ...) is logged and
   * returned instead of thrown, so it never aborts the flow around it.
   * @returns {Promise<Error|null>}
   */
  async _deleteTempFile(cleanup) {
    try {
      await cleanup();
      return null;
    } catch (err) {
      this.logger.error('Could not delete a processed temp file', err);
      return err;
    }
  }

  /**
   * @param {string} name     the addon function the channel needs
   * @param {string} [error]  the reply's error text (kept as the renderer knows it)
   * @returns {object|null}   null when `coreAddon[name]` is callable, else the
   *                          `{ ok: false, code: ENGINE_UNAVAILABLE }` reply
   */
  _requireAddonFn(name, error = `Core addon ${name} not available`) {
    if (this.coreAddon && typeof this.coreAddon[name] === 'function') return null;
    return {
      ok: false,
      error,
      code: ENGINE_UNAVAILABLE,
      reason: this.coreLoadError ? this.coreLoadError.message : null,
    };
  }
}

module.exports = { CoreIpcHandlers, ENGINE_UNAVAILABLE };
