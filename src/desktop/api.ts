import type { TerminalMode, TerminalBounds } from '../core/terminalLayout.ts';
import type { Workspace } from '../core/workspace.ts';
import type { Store } from '../core/store.ts';
import type { UpdateProxy } from '../core/updateProxy.ts';

export const workspaceMethods = [
  'replayCommits', 'replayResolve', 'replaySave', 'replayArchive', 'replayCatalog', 'replayStart', 'replayResults', 'replayCancel', 'replayModels',
  'shipList', 'shipPreview', 'shipStart', 'shipControl', 'efficiency', 'effortSave', 'evaluationList', 'evaluationSave', 'preventionScan', 'preventionWatch', 'collectLessons', 'collectionSetting',
  'causeHistory', 'causeAnalyze', 'lessonLibrary', 'saveLesson', 'manageLessons', 'lessonOptions',
  'fixBatchBase', 'fixBatchStart', 'fixBatches', 'fixBatchReport', 'fixBatchChange', 'fixBatchCheck', 'fixBatchSkipCheck', 'fixBatchDeliver', 'fixDeliveryVerify',
  'jointList','jointFix','jointPreview','jointStart', 'manageLabs', 'projectCapabilities', 'fixStart', 'fixList', 'fixReport', 'fixDecision',
  'inspectTree', 'archiveTree', 'cleanTree', 'workflows','startWorkflow','routineList', 'routineSave', 'routineDelete', 'routineHistory', 'routineRun', 'createCommitReview',
  'queuedText', 'editQueued', 'promoteQueued', 'createHandoff', 'handoffDraft',
  'pullRequest', 'jenkinsBuild', 'projectConfig','importCommands','projectActions', 'saveAction', 'deleteAction', 'runAction', 'actionResult',
  'acknowledge','distributions','hostStatus','viewHostSession','addHost','installHost','startHost','createTreeSession','reviewFiles','reviewDiff','enqueue','withdraw','resumeQueue','endChoice',
  'index', 'editProject', 'deleteProject', 'moveProject', 'openHistory', 'listHistory', 'readCodexStatus', 'readAgyStatus', 'agyQuota', 'readQuestionChoices',
  'dismissQuestion', 'setMessageBookmark', 'cachedCommands', 'refreshCommands', 'cachedModels', 'refreshModels', 'selectModel',
  'listDirectories', 'createDirectory', 'addProject', 'probe', 'createSession', 'renameSession', 'deleteSession', 'moveSession',
  'clearedDrafts', 'send', 'stop', 'answer',
] as const satisfies readonly (keyof Workspace)[];

export interface DesktopDownload {
  version: string;
  received: number;
  total: number;
}

export interface DesktopUpdateAction {
  version: string;
  proxy: UpdateProxy;
  openProxy: boolean;
  canCheck: boolean;
  download?: DesktopDownload;
}

type Handlers = Pick<Workspace, typeof workspaceMethods[number]> & Pick<Store, 'history' | 'historyPage' | 'searchHistory' | 'promptBefore' | 'quoteSources' | 'image'> & {
  desktopUpdateAction(): DesktopUpdateAction;
  checkDesktopUpdate(): Promise<void>;
  saveDesktopUpdateProxy(proxy: UpdateProxy): void;
  preview(address:string):Promise<string>;
  terminalMode(id: string): TerminalMode;
  toggleTerminal(id: string): void;
  positionTerminal(id: string, bounds: TerminalBounds | null): void;
  uploadFiles(id: string): ReturnType<Workspace['uploadFiles']>;
};
export type Requests = {
  [K in keyof Handlers]: (...args: Parameters<Handlers[K]>) => Promise<Awaited<ReturnType<Handlers[K]>>>
};
export interface RequestTarget { projectId: string; sessionId: string; anchor: string }
export interface DesktopApi extends Requests {
  supportsWsl: boolean;
  supportsLocalMac: boolean;
  onTerminalChange(callback: (id: string, error: string) => void): () => void;
  onDesktopUpdate(callback: () => void): () => void;
  onOpenRequest(callback: (target: RequestTarget) => void): () => void;
  onChange(callback: (change: {index: boolean; sessions: string[]}) => void): () => void;
}
declare global {
  interface Window { maestro: DesktopApi }
}
