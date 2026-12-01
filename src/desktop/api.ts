import type { Workspace } from '../core/workspace.ts';
import type { Store } from '../core/store.ts';

export const workspaceMethods = [
  'acknowledge','distributions','hostStatus','viewHostSession','addHost','installHost','startHost','createTreeSession','reviewFiles','reviewDiff','enqueue','withdraw','resumeQueue','endChoice',
  'index', 'editProject', 'openHistory', 'listHistory', 'readCodexStatus', 'readQuestionChoices',
  'cachedCommands', 'refreshCommands', 'cachedModels', 'refreshModels', 'selectModel',
  'listDirectories', 'addProject', 'probe', 'createSession', 'renameSession', 'deleteSession',
  'clearedDrafts', 'send', 'stop', 'answer',
] as const satisfies readonly (keyof Workspace)[];

type Handlers = Pick<Workspace, typeof workspaceMethods[number]> & Pick<Store, 'history' | 'image'>;
export type Requests = {
  [K in keyof Handlers]: (...args: Parameters<Handlers[K]>) => Promise<Awaited<ReturnType<Handlers[K]>>>
};
export interface DesktopApi extends Requests {
  onChange(callback: (change: {index: boolean; sessions: string[]}) => void): () => void;
}
declare global {
  interface Window { maestro: DesktopApi }
}
