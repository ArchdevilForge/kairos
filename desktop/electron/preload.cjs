'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('kairosDesktop', {
  getConfig: () => ipcRenderer.invoke('kairos:get-config'),
  getDaemonStatus: () => ipcRenderer.invoke('kairos:get-daemon-status'),
  restartDaemon: () => ipcRenderer.invoke('kairos:restart-daemon'),
  getDiagnostics: (extraContext) =>
    ipcRenderer.invoke('kairos:get-diagnostics', extraContext),
  openExternal: (url) => ipcRenderer.invoke('kairos:open-external', url),
  syncNow: () => ipcRenderer.invoke('kairos:sync-now'),
  notify: (payload) => ipcRenderer.send('kairos:notify', payload),
  setZoomFactor: (factor) => ipcRenderer.send('kairos:set-zoom', factor),
  onTriggerSync: (cb) => {
    const handler = () => cb();
    ipcRenderer.on('kairos:trigger-sync', handler);
    return () => ipcRenderer.removeListener('kairos:trigger-sync', handler);
  },
  onFocusSymbol: (cb) => {
    const handler = (_evt, symbol) => cb(symbol);
    ipcRenderer.on('kairos:focus-symbol', handler);
    return () => ipcRenderer.removeListener('kairos:focus-symbol', handler);
  },
  onDaemonStatus: (cb) => {
    const handler = (_evt, payload) => cb(payload);
    ipcRenderer.on('kairos:daemon-status', handler);
    return () => ipcRenderer.removeListener('kairos:daemon-status', handler);
  },
});
