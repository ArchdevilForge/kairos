'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('kairosDesktop', {
  getConfig: () => ipcRenderer.invoke('kairos:get-config'),
  getDaemonHealth: () => ipcRenderer.invoke('kairos:get-daemon-health'),
  restartDaemon: () => ipcRenderer.invoke('kairos:restart-daemon'),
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
  onDaemonHealthChange: (cb) => {
    const handler = (_evt, health) => cb(health);
    ipcRenderer.on('kairos:daemon-health', handler);
    return () => ipcRenderer.removeListener('kairos:daemon-health', handler);
  },
});
