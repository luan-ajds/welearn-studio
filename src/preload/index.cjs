const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('studio', {
  snapshot: account => ipcRenderer.invoke('studio:snapshot', account),
  saveAccount: form => ipcRenderer.invoke('studio:account', form),
  archive: id => ipcRenderer.invoke('studio:archive', id),
  signIn: id => ipcRenderer.invoke('studio:sign-in', id),
  signOut: id => ipcRenderer.invoke('studio:sign-out', id),
  savePlan: (id, plan) => ipcRenderer.invoke('studio:plan', id, plan),
  scan: id => ipcRenderer.invoke('studio:scan', id),
  start: (id, confirmation) => ipcRenderer.invoke('studio:run', id, confirmation),
  stop: id => ipcRenderer.invoke('studio:stop', id),
  ops: (target, action) => ipcRenderer.invoke('studio:ops', target, action),
  onChange: callback => {
    const listener = () => callback();
    ipcRenderer.on('studio:change', listener);
    return () => ipcRenderer.removeListener('studio:change', listener);
  }
});
