import type { Requests, DesktopApi } from './api.ts';
const { contextBridge, ipcRenderer } = require('electron') as typeof import('electron');
const call = <K extends keyof Requests>(method: K) => (...args: Parameters<Requests[K]>): ReturnType<Requests[K]> =>
  ipcRenderer.invoke('maestro:' + method, ...args) as ReturnType<Requests[K]>;
contextBridge.exposeInMainWorld('maestro', {
  supportsLocalMac: process.platform === 'darwin',
  desktopUpdateAction: call('desktopUpdateAction'),
  checkDesktopUpdate: call('checkDesktopUpdate'),
  saveDesktopUpdateProxy: call('saveDesktopUpdateProxy'),
  onDesktopUpdate(callback) {
    const listener = () => callback();
    ipcRenderer.on('maestro:desktop-update', listener);
    return () => { ipcRenderer.off('maestro:desktop-update', listener); };
  },
  uploadFiles: call('uploadFiles'),
  supportsWsl: process.platform === 'win32',
  inspectTree: call('inspectTree'),
  archiveTree: call('archiveTree'),
  cleanTree: call('cleanTree'),
  replayCommits: call('replayCommits'),
  replayResolve: call('replayResolve'),
  replaySave: call('replaySave'),
  replayArchive: call('replayArchive'),
  replayCatalog: call('replayCatalog'),
  replayStart: call('replayStart'),
  replayResults: call('replayResults'),
  replayCancel: call('replayCancel'),
  replayModels: call('replayModels'),
  causeHistory: call('causeHistory'),
  causeAnalyze: call('causeAnalyze'),
  lessonLibrary: call('lessonLibrary'),
  saveLesson: call('saveLesson'),
  manageLessons: call('manageLessons'),
  lessonOptions: call('lessonOptions'),
  fixStart: call('fixStart'),
  fixList: call('fixList'),
  fixReport: call('fixReport'),
  fixDecision: call('fixDecision'),
  routineList: call('routineList'),
  routineSave: call('routineSave'),
  routineDelete: call('routineDelete'),
  routineHistory: call('routineHistory'),
  routineRun: call('routineRun'),
  createCommitReview: call('createCommitReview'),
  queuedText: call('queuedText'),
  editQueued: call('editQueued'),
  promoteQueued: call('promoteQueued'),
  createHandoff: call('createHandoff'),
  handoffDraft: call('handoffDraft'),
  pullRequest: call('pullRequest'),
  jenkinsBuild: call('jenkinsBuild'),
  projectActions: call('projectActions'),
  saveAction: call('saveAction'),
  deleteAction: call('deleteAction'),
  runAction: call('runAction'),
  actionResult: call('actionResult'),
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
  deleteProject: call('deleteProject'),
  moveProject: call('moveProject'),
  openHistory: call('openHistory'),
  listHistory: call('listHistory'),
  readCodexStatus: call('readCodexStatus'),
  readAgyStatus: call('readAgyStatus'),
  agyQuota: call('agyQuota'),
  readQuestionChoices: call('readQuestionChoices'),
  dismissQuestion: call('dismissQuestion'),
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
  moveSession: call('moveSession'),
  deleteSession: call('deleteSession'),
  clearedDrafts: call('clearedDrafts'),
  send: call('send'),
  stop: call('stop'),
  answer: call('answer'),
  history: call('history'),
  historyPage: call('historyPage'),
  promptBefore: call('promptBefore'),
  quoteSources: call('quoteSources'),
  image: call('image'),
  onOpenRequest(callback) {
    let subscribed = true;
    const read = async () => {
      const target = await ipcRenderer.invoke('maestro:open-request');
      if (target && subscribed) callback(target);
    };
    ipcRenderer.on('maestro:request-ready', read);
    void read();
    return () => { subscribed = false; ipcRenderer.off('maestro:request-ready', read); };
  },
  onChange(callback) {
    const listener = (_event: Electron.IpcRendererEvent, change: Parameters<typeof callback>[0]) => callback(change);
    ipcRenderer.on('maestro:change', listener);
    return () => ipcRenderer.removeListener('maestro:change', listener);
  },
} satisfies DesktopApi);
