const { contextBridge, ipcRenderer } = require('electron');

const calls = ['status', 'resume', 'login', 'cancelLogin', 'logout', 'lists', 'listFromLink', 'start', 'stop', 'history', 'undo', 'open', 'copy'];
const api = {};
for (const name of calls) {
  api[name] = async (...args) => {
    const { value, error } = await ipcRenderer.invoke(name, ...args);
    // Returned rather than thrown: errors crossing the bridge keep only their message.
    return error ? { error } : { value };
  };
}
api.onProgress = (fn) => ipcRenderer.on('progress', (_e, data) => fn(data));
api.onUndoing = (fn) => ipcRenderer.on('undoing', (_e, data) => fn(data));
api.onWaiting = (fn) => ipcRenderer.on('waiting', (_e, data) => fn(data));
contextBridge.exposeInMainWorld('api', api);
