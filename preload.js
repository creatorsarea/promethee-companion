'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('studio', {
  init: () => ipcRenderer.invoke('studio:init'),
  tierImage: (tier) => ipcRenderer.invoke('studio:tierImage', tier),
  saveConfig: (patch) => ipcRenderer.invoke('studio:saveConfig', patch),
  publish: (payload) => ipcRenderer.invoke('studio:publish', payload),
  followState: () => ipcRenderer.invoke('studio:followState'),
  follow: () => ipcRenderer.invoke('studio:follow'),
  updateInfo: () => ipcRenderer.invoke('studio:updateInfo'),
  openUpdate: () => ipcRenderer.invoke('studio:openUpdate'),
  restart: () => ipcRenderer.invoke('studio:restart'),
  live: () => ipcRenderer.invoke('studio:live'),
  sessions: () => ipcRenderer.invoke('studio:sessions'),
  frDelta: opts => ipcRenderer.invoke('studio:frDelta', opts),
  stats: () => ipcRenderer.invoke('studio:stats'),
  compare: (mode, force) => ipcRenderer.invoke('studio:compare', { mode, force }),
  sceneBegin: (data) => ipcRenderer.invoke('studio:sceneBegin', data),
  sceneFrame: (i) => ipcRenderer.invoke('studio:sceneFrame', i),
  sceneEnd: () => ipcRenderer.invoke('studio:sceneEnd'),
});
