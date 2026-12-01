const { contextBridge, ipcRenderer } = require('electron');
const call = method => (...args) => ipcRenderer.invoke('maestro:' + method, ...args);
contextBridge.exposeInMainWorld('maestro', {
  index: call('index'), history: call('history'), image: call('image'),
  readCodexStatus: call('readCodexStatus'),
  readQuestionChoices: call('readQuestionChoices'),
  cachedModels: call('cachedModels'), refreshModels: call('refreshModels'), selectModel: call('selectModel'),
  cachedCommands: call('cachedCommands'), refreshCommands: call('refreshCommands'),
  listDirectories: call('listDirectories'), editProject: call('editProject'), listHistory: call('listHistory'), openHistory: call('openHistory'),
  addProject: call('addProject'), probe: call('probe'), createSession: call('createSession'),
  deleteSession: call('deleteSession'), clearedDrafts: call('clearedDrafts'),
  renameSession: call('renameSession'), send: call('send'), stop: call('stop'), answer: call('answer'),
  onChange(callback) {
    const listener = (_event, change) => callback(change);
    ipcRenderer.on('maestro:change', listener);
    return () => ipcRenderer.removeListener('maestro:change', listener);
  },
});
