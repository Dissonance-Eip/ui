/**
 * Singleton wiring for the core addon side of the app.
 * Loads the native addon (or keeps why it couldn't), creates the shared TempFileManager, the per-file
 * lock and the TagWriteCoordinator, and constructs the CoreIpcHandlers
 * instance — all at module-load time.
 * Exposes `registerCoreHandlers()` (once per app, shared by every window),
 * `releaseCoreWindow(id)` for a closed window, `cleanupLeftovers()` for
 * launch and `cleanupAllTempFiles()` for the will-quit hook.
 * Tag writes go through a SafeFileWriter: the addon edits a copy of the
 * file, which then replaces it in one rename (ui#100).
 * `createCoreSetup()` builds the same wiring from injected parts; the
 * module-level instance uses the real ones.
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const { logger } = require('../../main/logger');
const { CoreAddonLoader } = require('./CoreAddonLoader');
const { TempFileManager } = require('./TempFileManager');
const { CoreIpcHandlers } = require('./CoreIpcHandlers');
const { FileLock } = require('./FileLock');
const { TagWriteCoordinator } = require('./TagWriteCoordinator');
const { createOtherWindowsNotifier } = require('./OtherWindowsNotifier');
const { SafeFileWriter } = require('./SafeFileWriter');

/** Markers of in-flight writes; resolved on first use, once Electron's app is up. */
const pendingWritesDir = () => path.join(app.getPath('userData'), 'pending-writes');

/** The addon as the TagWriteCoordinator sees it: writeTags never opens the file itself. */
function withSafeTagWrites(coreAddon, fileWriter) {
  if (!coreAddon) return coreAddon;
  return {
    readMetadata: (filePath) => coreAddon.readMetadata(filePath),
    writeTags: (filePath, tags) =>
      fileWriter.editCopy(filePath, (tempPath) => coreAddon.writeTags(tempPath, tags)),
  };
}

/**
 * @param {object} [deps] injectable for tests; defaults are the real ones
 * @param {object} [deps.ipc]                  defaults to Electron's ipcMain
 * @param {() => object[]} [deps.getWindows]   every open BrowserWindow
 * @param {object} [deps.dialog]               defaults to Electron's dialog
 * @param {TempFileManager} [deps.tempFileManager]
 * @param {{load: Function}} [deps.addonLoader]
 * @param {SafeFileWriter} [deps.fileWriter]
 */
function createCoreSetup({
  ipc = ipcMain,
  getWindows = () => BrowserWindow.getAllWindows(),
  dialog,
  tempFileManager = new TempFileManager(),
  addonLoader = new CoreAddonLoader(),
  fileWriter = new SafeFileWriter({ journalDir: pendingWritesDir }),
} = {}) {
  const { addon: coreAddon, error: coreLoadError } = addonLoader.load();
  const fileLock = new FileLock();
  const tagWriteCoordinator = new TagWriteCoordinator({
    coreAddon: withSafeTagWrites(coreAddon, fileWriter),
    fileLock,
    notifier: createOtherWindowsNotifier({
      ipc,
      listWebContents: () => getWindows().map((win) => win.webContents),
    }),
  });
  const coreIpcHandlers = new CoreIpcHandlers({
    coreAddon,
    coreLoadError,
    tempFileManager,
    fileLock,
    tagWriteCoordinator,
    fileWriter,
    ipc,
    dialog,
  });

  return {
    registerCoreHandlers() {
      coreIpcHandlers.register();
    },

    /** Forget what a closed window had read; its webContents id is never reused. */
    releaseCoreWindow(webContentsId) {
      tagWriteCoordinator.forgetSender(webContentsId);
    },

    /** Run at launch, before any window can write. Never throws. */
    async cleanupLeftovers() {
      await Promise.all([
        fileWriter.cleanupLeftovers(),
        tempFileManager
          .removeLeftovers()
          .catch((err) => logger.error('Could not delete leftover temp files', err)),
      ]);
    },

    async cleanupAllTempFiles() {
      await tempFileManager.cleanupAll();
    },
  };
}

const { registerCoreHandlers, releaseCoreWindow, cleanupLeftovers, cleanupAllTempFiles } =
  createCoreSetup();

module.exports = {
  createCoreSetup,
  registerCoreHandlers,
  releaseCoreWindow,
  cleanupLeftovers,
  cleanupAllTempFiles,
};
