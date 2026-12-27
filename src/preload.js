// The only bridge between the UI and the filesystem. Everything the renderer
// can do to a user's disk is enumerated here.

const { contextBridge, ipcRenderer, webUtils } = require('electron');

// The tool's version, put on argv by main (a sandboxed preload cannot read
// package.json), for the start screen and the footer.
const version = (process.argv.find((a) => a.startsWith('--app-version=')) || '').slice('--app-version='.length);

contextBridge.exposeInMainWorld('ponder', {
  version,
  info: () => ipcRenderer.invoke('app:info'),

  pickInput: () => ipcRenderer.invoke('dialog:pickInput'),
  // Folders alone, where the file picker cannot take them (Windows, Linux).
  pickFolder: () => ipcRenderer.invoke('dialog:pickFolder'),
  folderButton: process.platform !== 'darwin',
  pickOutput: () => ipcRenderer.invoke('dialog:pickOutput'),

  scan: (paths) => ipcRenderer.invoke('fs:scan', paths),
  leftOut: (paths) => ipcRenderer.invoke('fs:leftOut', paths),
  read: (filePath) => ipcRenderer.invoke('fs:read', filePath),
  startRun: (sourcePaths, settings) => ipcRenderer.invoke('fs:startRun', sourcePaths, settings),
  plan: (options) => ipcRenderer.invoke('fs:plan', options),
  copy: (options) => ipcRenderer.invoke('fs:copy', options),
  write: (options) => ipcRenderer.invoke('fs:write', options),

  licenses: () => ipcRenderer.invoke('app:licenses'),
  skill: () => ipcRenderer.invoke('app:skill'),
  reveal: (target) => ipcRenderer.invoke('shell:reveal', target),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),

  // The window's language (the kit's, kit/lang.cjs): telling main which one
  // the page is in, so its pickers, menu and messages follow, and opening the
  // tool's own issue page for a wrong translation. Neither takes a URL: main
  // builds the one address it opens.
  language: (code) => ipcRenderer.invoke('kit:language', code),
  translationMistake: (code) => ipcRenderer.invoke('kit:translation-mistake', code),
  reloadWindow: () => ipcRenderer.invoke('kit:reload'),
  // A sibling tool's page, by its id only: main opens ponderdev.com/<id> for a family id, nothing else.
  openSibling: (id) => ipcRenderer.invoke('kit:open-sibling', id),

  // Your turn in a flow (the kit's, kit/turn.cjs): the flow this window was opened for, and the answer.
  turn: {
    current: () => ipcRenderer.invoke('kit:turn-current'),
    answer: (a) => ipcRenderer.invoke('kit:turn-answer', a),
    onTurn: (cb) => {
      const handler = (_e, info) => cb(info);
      ipcRenderer.on('kit:turn', handler);
      return () => ipcRenderer.removeListener('kit:turn', handler);
    },
  },

  // Electron dropped File.path, so dragged files resolve to real paths here.
  pathForFile: (file) => {
    try { return webUtils.getPathForFile(file); } catch { return null; }
  },
});
