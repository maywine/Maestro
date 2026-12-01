import type { Requests, DesktopApi } from './api.ts';
const { contextBridge, ipcRenderer } = require('electron') as typeof import('electron');
const call = <K extends keyof Requests>(method: K) => (...args: Parameters<Requests[K]>): ReturnType<Requests[K]> =>
  ipcRenderer.invoke('maestro:' + method, ...args) as ReturnType<Requests[K]>;
contextBridge.exposeInMainWorld('maestro', {
  acknowledge: call('acknowledge'),
  distributions: call('distributions'),
  hostStatus: call('hostStatus'),
  viewHostSession: call('viewHostSession'),
  addHost: call('addHost'),
  installHost: call('installHost'),
  startHost: call('startHost'),
  createTreeSession: call('createTreeSession'),
  reviewFiles: call('reviewFiles'),
  reviewDiff: call('reviewDiff'),
  enqueue: call('enqueue'),
  withdraw: call('withdraw'),
  resumeQueue: call('resumeQueue'),
  endChoice: call('endChoice'),
  index: call('index'),
  editProject: call('editProject'),
  openHistory: call('openHistory'),
  listHistory: call('listHistory'),
  readCodexStatus: call('readCodexStatus'),
  readQuestionChoices: call('readQuestionChoices'),
  cachedCommands: call('cachedCommands'),
  refreshCommands: call('refreshCommands'),
  cachedModels: call('cachedModels'),
  refreshModels: call('refreshModels'),
  selectModel: call('selectModel'),
  listDirectories: call('listDirectories'),
  addProject: call('addProject'),
  probe: call('probe'),
  createSession: call('createSession'),
  renameSession: call('renameSession'),
  deleteSession: call('deleteSession'),
  clearedDrafts: call('clearedDrafts'),
  send: call('send'),
  stop: call('stop'),
  answer: call('answer'),
  history: call('history'),
  image: call('image'),
  onChange(callback) {
    const listener = (_event: Electron.IpcRendererEvent, change: Parameters<typeof callback>[0]) => callback(change);
    ipcRenderer.on('maestro:change', listener);
    return () => ipcRenderer.removeListener('maestro:change', listener);
  },
} satisfies DesktopApi);
