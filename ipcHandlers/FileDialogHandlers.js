/**
 * `dialog:openFile` IPC — shows the native OS file picker filtered to WAV
 * (the only format the core reads), returns the absolute path or `null` if the user canceled.
 * The renderer may pass the last imported file path; the dialog then opens
 * in that file's folder. If the dialog throws, the error is logged and the
 * reply is `null`, as for a cancel.
 */
const { ipcMain, dialog: electronDialog } = require('electron');
const path = require('path');
const { IpcChannels } = require('./ipcChannels');
const { logger: mainLogger } = require('../main/logger');

class FileDialogHandlers {
  /**
   * @param {{ipc?: {handle: Function}, dialog?: {showOpenDialog: Function}, logger?: object}} [opts]
   *   ipc defaults to ipcMain, dialog to Electron's dialog and logger to main's; tests pass doubles
   */
  constructor({ ipc = ipcMain, dialog = electronDialog, logger = mainLogger } = {}) {
    this.ipc = ipc;
    this.dialog = dialog;
    this.logger = logger;
  }

  register() {
    this.ipc.handle(IpcChannels.DIALOG_OPEN_FILE, async (_event, lastFilePath) => {
      try {
        return await this._pickFile(lastFilePath);
      } catch (err) {
        this.logger.error('dialog:openFile failed', err);
        return null;
      }
    });
  }

  async _pickFile(lastFilePath) {
    const { canceled, filePaths } = await this.dialog.showOpenDialog({
      properties: ['openFile'],
      defaultPath:
        typeof lastFilePath === 'string' && lastFilePath ? path.dirname(lastFilePath) : undefined,
      filters: [{ name: 'WAV audio', extensions: ['wav'] }],
    });
    if (canceled || !filePaths || filePaths.length === 0) return null;
    return filePaths[0];
  }
}

module.exports = { FileDialogHandlers };
