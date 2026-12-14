'use strict';

const { contextBridge, ipcRenderer } = require('electron');

if (process.isMainFrame && globalThis.location?.href === 'tweakloom-shell://linux/linux.html') {
  contextBridge.exposeInMainWorld('tweakloomLinux', Object.freeze({
    list: () => ipcRenderer.invoke('tweakloom:linux:list'),
    addGame: name => ipcRenderer.invoke('tweakloom:linux:addGame', name),
    importMod: gameId => ipcRenderer.invoke('tweakloom:linux:importMod', gameId),
    openFolder: gameId => ipcRenderer.invoke('tweakloom:linux:openFolder', gameId),
    launchMod: (gameId, modId) => ipcRenderer.invoke('tweakloom:linux:launchMod', gameId, modId),
  }));
}
