/** @fileoverview Hardened Electron preload bridge exposing desktop metadata and window controls. */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld(
  'matrixDesktop',
  Object.freeze({
    isElectron: true,
    platform: process.platform,
    minimizeWindow: () => ipcRenderer.invoke('window:minimize'),
    toggleMaximizeWindow: () => ipcRenderer.invoke('window:toggleMaximize'),
    isWindowMaximized: () => ipcRenderer.invoke('window:isMaximized'),
    closeWindow: () => ipcRenderer.invoke('window:close'),
    getSessionToken: () => ipcRenderer.invoke('daemon:getSessionToken'),
    openPopoutWindow: (opts = {}) => ipcRenderer.invoke('window:openPopout', opts),
    quitDaemon: () => ipcRenderer.invoke('daemon:quit'),
    onMaximizedChange: (cb) => {
      if (typeof cb !== 'function') return () => {};
      const fn = (_ev, val) => cb(Boolean(val));
      ipcRenderer.on('window:maximized', fn);
      return () => ipcRenderer.removeListener('window:maximized', fn);
    },
  }),
);
