import type { Workspace } from '../core/workspace.ts';
import type { Store } from '../core/store.ts';

export const workspaceMethods = [
  'inspectTree', 'archiveTree', 'cleanTree', 'routineList', 'routineSave', 'routineDelete', 'routineHistory', 'routineRun', 'createCommitReview',
  'queuedText', 'editQueued', 'promoteQueued', 'createHandoff', 'handoffDraft',
  'pullRequest', 'projectActions', 'saveAction', 'deleteAction', 'runAction', 'actionResult',
  'acknowledge','distributions','hostStatus','viewHostSession','addHost','installHost','startHost','createTreeSession','reviewFiles','reviewDiff','enqueue','withdraw','resumeQueue','endChoice',
  'index', 'editProject', 'deleteProject', 'openHistory', 'listHistory', 'readCodexStatus', 'readAgyStatus', 'agyQuota', 'readQuestionChoices',
  'dismissQuestion', 'cachedCommands', 'refreshCommands', 'cachedModels', 'refreshModels', 'selectModel',
  'listDirectories', 'addProject', 'probe', 'createSession', 'renameSession', 'deleteSession', 'moveSession',
  'clearedDrafts', 'send', 'stop', 'answer',
] as const satisfies readonly (keyof Workspace)[];

type Handlers = Pick<Workspace, typeof workspaceMethods[number]> & Pick<Store, 'history' | 'historyPage' | 'promptBefore' | 'quoteSources' | 'image'> & {
  uploadFiles(id: string): ReturnType<Workspace['uploadFiles']>;
};
export type Requests = {
  [K in keyof Handlers]: (...args: Parameters<Handlers[K]>) => Promise<Awaited<ReturnType<Handlers[K]>>>
};
export interface RequestTarget { projectId: string; sessionId: string; anchor: string }
export interface DesktopApi extends Requests {
  supportsWsl: boolean;
  supportsLocalMac: boolean;
  onOpenRequest(callback: (target: RequestTarget) => void): () => void;
  onChange(callback: (change: {index: boolean; sessions: string[]}) => void): () => void;
}
declare global {
  interface Window { maestro: DesktopApi }
}
