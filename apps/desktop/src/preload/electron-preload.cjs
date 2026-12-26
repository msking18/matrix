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
    isWindowFocused: () => ipcRenderer.invoke('window:isFocused'),
    showOsNotification: (payload = {}) => ipcRenderer.invoke('notification:show', payload),
    onNotificationClick: (cb) => {
      if (typeof cb !== 'function') return () => {};
      const fn = (_ev, payload) => cb(payload);
      ipcRenderer.on('notification:clicked', fn);
      return () => ipcRenderer.removeListener('notification:clicked', fn);
    },
    closeWindow: () => ipcRenderer.invoke('window:close'),
    openExternalUrl: (url) => ipcRenderer.invoke('shell:openExternal', url),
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
