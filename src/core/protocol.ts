import type { Shipment, Efficiency, Evaluation } from './automation.ts';
import type { FixBatch, FixBatchBase, FixBatchReport } from './fixBatches.ts';
import type { CauseHistory } from './causes.ts';
import type {
  Agent,
  AgentProject,
  GitLabVersion, ReplayBatch, ReplayCase, ReplayResult, ReplaySource,
  DirectorySession,
  DeletedSession,
  AgentStatus,
  QuotaBucket,
  AgentRequest,
  CodexStatus,
  Command,
  Entry,
  HistoryPage,
  ImageData,
  Model,
  ModelPreference,
  Option,
  Probe,
  Question,
  QuestionHistory,
  SyncPage, FixRun, FixSummary, Routine, RoutineRun, TreeInspection,
} from './types.ts';
import type { Rpc, NotificationHandler, RequestHandler } from './rpc.ts';

export interface GoalCheckpoint {
  checked?: boolean;
  legacyKeys?: boolean;
  nativeId: string;
  turnId: string;
  after: boolean;
}

export interface Job {
  snapshots?: {id:string;scope:string;fingerprint:string}[];
  goalAction?: 'status' | 'pause' | 'resume' | 'clear' | 'edit' | 'start';
  goalResumeOnly?: boolean;
  goalNeedsResume?: boolean;
  goalCheckpoint?: GoalCheckpoint;
  id?: string;
  tree?: { replay?: ReplaySource; gitlab?: GitLabVersion; base: string; head?: string; baseHead?: string; expectedFingerprint?: string };
  measureUsage?: boolean;
  literalPrompt?: boolean;
  ship?: {jenkins:string;commit:string;jenkinsQueueId?:number;jenkinsBuild?:number};
  joint?:import('./types.ts').JointPlan;
  mode: 'jointCheck' | 'projectCapabilities' | 'preventionScan' | 'releasePreview' | 'releaseCommit' | 'releaseOrigin' | 'releaseTarget' | 'releaseValidate' | 'releasePush' | 'releasePoll' | 'releaseReply' | 'releaseTrigger' | 'releasePreflight' | 'releaseJenkins' | 'fixBatchDeliver' | 'fixDeliveryVerify' | 'fixBatchCheck' | 'fixBatchBase' | 'causeCommits' | 'replayCommits' | 'replayResolve' | 'fixInspect' | 'treeClean' | 'treeInspect' | 'send' | 'probe' | 'diagnostics' | 'models' | 'commands' | 'list' | 'inspect' | 'read' | 'recover' | 'codexStatus' | 'agyStatus' | 'agyQuota' | 'questionHistory' | 'goalStatus';
  agent: Agent;
  project: AgentProject;
  message: { text: string; images: ImageData[] };
  nativeId?: string;
  nativeTurn?: string;
  turn: string;
  cursor?: string | null;
  model?: string;
  effort?: string;
  serviceTier?: string;
  inspectNative?: boolean;
  codexStatus?: CodexStatus;
  agyStatus?: AgentStatus;
}
export type Steer = (turn: string, operation: string, message: Job['message']) => Promise<void>;
export type LiveCommand = (input: Job['message'] | {nativeTurn: string; preference: ModelPreference}) => Promise<string>;
export interface AgentContext {
  measureUsage?: boolean;
  literalPrompt?: boolean;
  project: AgentProject;
  session: Pick<Job, 'goalAction' | 'goalCheckpoint' | 'goalNeedsResume' | 'goalResumeOnly' | 'nativeId' | 'model' | 'effort' | 'serviceTier'>;
  message: Job['message'];
  previousStatus?: CodexStatus;
  previousAgyStatus?: AgentStatus;
  agyStatus(status: AgentStatus): void;
  ask(id: number | string | null, view: Omit<AgentRequest, 'key'>): Promise<string | null>;
  connect(notify: NotificationHandler, request: RequestHandler): Promise<{rpc: Rpc; version?: string}>;
  entry(entry: Entry): void;
  codexStatus(status: CodexStatus): void;
  setModel(model: string): void;
  setServiceTier(tier: string): void;
  setCommand(fn: LiveCommand): void;
  checkpoint(value: GoalCheckpoint): Promise<void>;
  syncBeforeNewTurn(): Promise<void>;
  restoreGoalHistory(beforeLiveTurn: () => string | undefined): Promise<void>;
  ready(id: string): Promise<void>;
  started(id: string): void;
  setSteer(fn: Steer): void;
  setInterrupt(fn: () => unknown): void;
}

export interface CodexItem {
  exitCode?: number | null;
  kind?: string;
  prompt?: string | null;
  agentThreadId?: string;
  agentPath?: string;
  receiverThreadIds?: string[];
  newThreadId?: string;
  receiverThreadId?: string;
  agentStatus?: string;
  agentsStates?: Record<string,{status: string; message?: string | null}>;
  id: string;
  type: string;
  status?: string;
  startedAtMs?: number;
  command?: string;
  aggregatedOutput?: string;
  tool?: string;
  server?: string;
  query?: string;
  changes?: { path: string; diff: string }[];
  text?: string;
  questions?: Question[];
  content?: { type: string; text?: string; url?: string; path?: string }[];
}
export interface CodexTurn {
  id: string;
  status: string;
  completedAt?: number | null;
  error?: { message: string };
  items: CodexItem[];
}
export interface ThreadInfo {
  id: string;
  cwd: string;
  model?: string;
  reasoningEffort?: string;
  gitInfo?: { branch?: string };
  status?: { type: string };
  turns: CodexTurn[];
  historyMode?: string;
}
export interface ThreadGoal {
  createdAt?: number;
  objective: string;
  status: 'active' | 'paused' | 'blocked' | 'complete' | 'usageLimited' | 'budgetLimited';
  tokensUsed: number;
  tokenBudget: number | null;
}
export interface GoalResult {
  goalStatus: ThreadGoal['status'] | 'cleared' | 'unknown';
  note: string;
  failed?: boolean;
}
export interface ThreadResponse {
  serviceTier?: string | null;
  thread: ThreadInfo;
  model?: string;
  cwd?: string;
  reasoningEffort?: string;
}
export interface RateLimits {
  limitId?: string;
  primary?: RateWindow | null;
  secondary?: RateWindow | null;
}
interface RateWindow {
  windowDurationMins: number;
  usedPercent: number;
  resetsAt?: number;
}
export interface TokenUsage {
  total?: {totalTokens: number};
  last?: { totalTokens: number };
  modelContextWindow?: number;
}
export interface Skill extends Command {
  enabled: boolean;
  path: string;
}
export interface AgyCapabilities {
  loadSession?: boolean;
  sessionCapabilities?: { resume?: object; list?: object };
  promptCapabilities?: { image?: boolean };
}
export interface AgyModel {
  modelId: string;
  name: string;
  description?: string;
}
interface AgyOption {
  value: string;
  name: string;
  description?: string;
}
export interface AgySession {
  sessionId: string;
  configOptions?: {
    type: string;
    category?: string;
    id: string;
    currentValue?: string;
    options: ((AgyOption & { options?: undefined }) | { options: AgyOption[] })[];
  }[];
  models?: { currentModelId: string; availableModels: AgyModel[] };
}
export interface AgyTool {
  kind?: string;
  title?: string;
  status?: string;
  content?: { type: string; path?: string; oldText?: string; newText?: string; content?: { type: string; text?: string } }[];
  locations?: { path: string }[];
  rawInput?: unknown;
}
type AgyUpdate =
  | { sessionUpdate: 'usage_update'; used: number; size: number }
  | { sessionUpdate: 'config_option_update'; configOptions: NonNullable<AgySession['configOptions']> }
  | { sessionUpdate: 'available_commands_update'; availableCommands: Command[] }
  | {
      sessionUpdate: 'agent_message_chunk' | 'user_message_chunk';
      messageId?: string;
      content: { type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string };
    }
  | ({ sessionUpdate: 'tool_call' | 'tool_call_update'; toolCallId: string } & AgyTool)
  | { sessionUpdate: 'plan'; entries?: { status: string; content: string }[] };

interface Notifications {
  'thread/goal/updated': { goal: ThreadGoal };
  'thread/goal/cleared': {};
  'session/update': { sessionId: string; update: AgyUpdate };
  'account/rateLimits/updated': { rateLimits: RateLimits };
  'turn/plan/updated': { plan: {status: string; step: string}[] };
  'turn/diff/updated': {diff: string};
  'turn/started': { turn: CodexTurn };
  'turn/completed': { turn: CodexTurn };
  'thread/tokenUsage/updated': { turnId: string; tokenUsage: TokenUsage };
  'thread/settings/updated': { threadSettings: Pick<CodexStatus, 'model' | 'effort' | 'cwd' | 'serviceTier'> };
  'model/rerouted': { toModel: string };
  error: { willRetry?: boolean; error?: { message: string } };
  'item/agentMessage/delta': { itemId: string; delta: string };
  'item/plan/delta': { itemId: string; delta: string };
  'item/commandExecution/outputDelta': { itemId: string; delta: string };
  'item/started': { item: CodexItem };
  'item/completed': { item: CodexItem };
}
type Approval = {
  itemId: string;
  command?: string;
  cwd?: string;
  grantRoot?: string;
  reason?: string;
  permissions?: object;
};
interface ServerRequests {
  'item/commandExecution/requestApproval': Approval;
  'item/fileChange/requestApproval': Approval;
  'item/permissions/requestApproval': Approval;
  'item/tool/requestUserInput': {
    questions: { id: string; header?: string; question: string; isOther?: boolean; options?: Option[] }[];
  };
  'session/request_permission': {
    sessionId: string;
    toolCall?: AgyTool;
    options?: { optionId: string; name: string }[];
  };
}
export type Notification = {
  [M in keyof Notifications]: [method: M, params: Notifications[M] & { threadId?: string; turnId?: string }];
}[keyof Notifications];
export type ServerRequest = {
  [M in keyof ServerRequests]: [
    method: M,
    params: ServerRequests[M] & { threadId?: string },
    id: string | number,
  ];
}[keyof ServerRequests];

interface HistoryTitle {
  cwd: string;
  name?: string;
  title?: string;
  preview?: string;
}
export interface RpcResults {
  'control.v1.workflows': import('./workflows.ts').Workflow[];
  'control.v1.run': import('./workflows.ts').Workflow[];
  jointPreview:import('./types.ts').JointPlan;
  jointList:import('./types.ts').JointRun[];
  jointStart:string;
  jointFix:string;
  manageLabs:import('./types.ts').LabCatalog;
  projectCapabilities:import('./types.ts').ProjectCapabilities;
  shipList: Shipment[];
  shipPreview: Shipment;
  shipStart: string;
  shipControl: boolean;
  efficiency: Efficiency[];
  effortSave: boolean;
  preventionScan: {keyword:string;path:string}[];
  evaluationList: Evaluation;
  evaluationSave: boolean;
  fixStartAdvanced: string;
  fixPlanStart: string;
  fixBatchPlanStart: string;
  fixStartAI: string;
  replayCompare: string;
  sessionDirectory: { revision: number; sessions: DirectorySession[] | null; deleted?: DeletedSession[]; blockedFixes?: {id:string;cwd:string;issue:string}[] };
  deleteSession: boolean;
  treeClean: TreeInspection;
  treeInspect: TreeInspection;
  replayCommits: {hash:string; subject:string}[];
  replayResolve: {fixed: string; before: string; subject: string};
  replaySave: string;
  replayArchive: boolean;
  replayCatalog: {cases: ReplayCase[]; batches: ReplayBatch[]};
  replayStart: string;
  replayResults: ReplayResult[];
  replayCancel: boolean;
  fixBatchBase: FixBatchBase;
  fixBatches: FixBatch[];
  solutionStart: string;
  fixBatchStart: string;
  fixBatchStartAI: string;
  fixBatchAutoStart: string;
  fixBatchDeliveryStart: string;
  fixBatchDeliver: string;
  fixDeliveryVerify: boolean;
  fixBatchCheck: string;
  fixBatchSkipCheck: boolean;
  fixBatchReport: FixBatchReport;
  fixBatchChange: boolean;
  causeHistory: CauseHistory;
  causeAnalyze: string;
  fixStartWithGuidance: string;
  fixStart: string;
  fixStartFromMR: string;
  fixList: FixSummary[];
  fixReport: FixRun;
  fixDecision: string;
  routineList: Routine[];
  routineSave: boolean;
  routineDelete: boolean;
  routineRun: string;
  routineHistory: RoutineRun[];
  hello: string;
  version: string;
  agentDiagnostics: {user: string; home: string; codex: string; agy: string};
  diagnostics: RpcResults['agentDiagnostics'];
  enqueue: unknown;
  editQueued: unknown;
  queuedText: string;
  promoteQueued: unknown;
  acknowledge: unknown;
  withdraw: unknown;
  resumeQueue: unknown;
  sync: (SyncPage & { missing?: false }) | { missing: true; deleted?: boolean };
  probe: Probe;
  list: HistoryPage;
  open: string;
  readCodexStatus: unknown;
  readAgyStatus: unknown;
  agyQuota: QuotaBucket[];
  questionHistory: QuestionHistory[];
  models: Model[];
  commands: { commands?: Command[]; nativeId?: string; error?: string };
  operation: { id?: string; method?: string; error?: string };
  send: unknown;
  clear: boolean;
  steer: unknown;
  stop: unknown;
  answer: unknown;
  initialize: { agentInfo?: {version?: string}; userAgent?: string; protocolVersion?: number; agentCapabilities?: AgyCapabilities };
  'thread/read': ThreadResponse;
  'thread/resume': ThreadResponse;
  'thread/start': ThreadResponse;
  'thread/list': { data: (HistoryTitle & { id: string; updatedAt: number })[]; nextCursor?: string };
  'thread/turns/list': { data: CodexTurn[]; nextCursor?: string };
  'thread/compact/start': unknown;
  'thread/goal/get': { goal: ThreadGoal | null };
  'thread/goal/set': { goal: ThreadGoal };
  'thread/goal/clear': { cleared: boolean };
  'thread/settings/update': unknown;
  'turn/settings/update': {status: 'applied' | 'targetUnavailable'};
  'config/read': { config: { model?: string; service_tier?: string | null; features?: { fast_mode?: boolean } } };
  agyGoal: boolean;
  answerQuestion: unknown;
  codexCommand: unknown;
  switchModel: boolean;
  'account/rateLimits/read': { rateLimits?: RateLimits; rateLimitsByLimitId?: { codex?: RateLimits } };
  'turn/start': { turn: CodexTurn };
  'turn/interrupt': unknown;
  'turn/steer': { turnId: string };
  'model/list': {
    data: {
      model: string;
      displayName?: string;
      hidden?: boolean;
      serviceTiers?: { id: string; name: string }[];
      additionalSpeedTiers?: string[];
      defaultServiceTier?: string | null;
      isDefault?: boolean;
      supportedReasoningEfforts?: { reasoningEffort: string }[];
      defaultReasoningEffort?: string;
    }[];
    nextCursor?: string;
  };
  'skills/list': { data: { cwd: string; skills: Skill[] }[] };
  'session/list': {
    sessions: (HistoryTitle & { sessionId: string; updatedAt: string })[];
    nextCursor?: string;
  };
  'session/new': AgySession;
  'session/resume': AgySession;
  'session/load': AgySession;
  'session/prompt': { stopReason?: string };
  'session/set_model': unknown;
  'session/set_config_option': Pick<AgySession, 'configOptions'>;
}
