export const localMac = 'local:mac';
export const hostLabel = (target: string) => target === localMac ? '这台 Mac' : target;

export type Agent = 'codex' | 'agy';
export type SessionState =
  'idle' | 'connecting' | 'running' | 'waiting' | 'stopping' | 'recovering' | 'unknown';

export interface ProjectInput {
  name: string;
  target: string;
  cwd: string;
  codexBin?: string;
  agyBin?: string;
}
export type AgentProject = Required<ProjectInput>;
export const usesDefaultMacCodex = (project: AgentProject, agent: Agent) =>
  project.target === localMac && agent === 'codex' && project.codexBin === 'codex';
export interface Project extends AgentProject {
  id: string;
}
export interface ImageData {
  name: string;
  mime: string;
  data: string;
}
export interface SavedImage {
  id: string;
  name: string;
  mime: string;
}
export interface MessageInput {
  text?: string;
  images?: ImageData[];
}
export interface Option {
  id: string;
  label: string;
  description?: string;
}
export interface Model extends Option {
  efforts: string[];
  defaultEffort?: string | null;
  isDefault?: boolean;
}
export interface Command {
  name: string;
  description?: string;
  shortDescription?: string;
  path?: string;
}
export interface ModelPreference {
  model: string;
  effort: string;
}
export interface Question {
  title: string;
  options?: string[];
}
export interface AgentRequest {
  key: string;
  title: string;
  options: Option[];
  picker?: boolean;
  freeText?: boolean;
  goalEdit?: boolean;
  details?: string;
}
export interface AgentStatus {
  model?: string;
  effort?: string;
  cwd?: string;
  branch?: string;
  version?: string;
  context?: { tokens: number; window?: number };
}
export interface QuotaBucket { group: string; window: string; remaining: number; resetsAt?: string }
export interface CodexStatus extends AgentStatus {
  totalTokens?: number;
  serviceTier?: string;
  weekly?: { remaining: number; resetsAt?: number };
}
export interface StoredSession {
  id: string;
  projectId: string;
  agent: Agent;
  title: string;
  nativeId: string | null;
  updatedAt: number;
  sidebarPosition: number;
  busy: number;
}
export interface TreeInspection {
  root: string;
  base: string;
  head: string;
  baseHead: string;
  merged: 'merged' | 'unmerged' | 'unknown';
  changes: string[];
  missing: boolean;
}
export interface GitLabVersion {
  url: string;
  base: string;
  head: string;
}
export type WorkKind = 'fix' | 'diagnose' | 'review' | 'regression';
export interface PlanningOptions {
  kind: WorkKind | 'auto';
  delivery?: 'mr';
  environment?: string;
  history?: boolean;
  autoRun?: boolean;
}
export interface JointInput {
  environment?:string;
  name:string; command:string; issue?:string;requirements?:string;
  members:{projectId:string;alias:string;references:string[];fixId?:string}[];
}
export interface JointPlan {
  environment?:string;lab?:LabProfile;
  name:string;issue?:string;command:string;requirements?:string;
  members:{project:Omit<AgentProject,'target'>;alias:string;refs:GitLabVersion[]|null;fixId?:string;phase?:FixPhase;head?:string;tree?:string}[];
}
export interface JointRun extends JointPlan {
  id:string;state:'team'|'running'|'passed'|'failed'|'interrupted';
  started:number;ended?:number;detail?:string;exitCode?:number;
}
export interface LabProfile {
  name:string;
  nodes:string;
  description:string;
  restore:string;
  revision:string;
}
export interface LabSlot {
  id:string;
  name:string;
  starts:number;
  ends:number;
  task:string;
  mine:boolean;
}
export interface LabUsage {
  name:string;
  owner:string;
  state:'ready'|'running'|'recovery';
  detail:string;
  updated:number;
}
export interface LabCatalog {profiles:LabProfile[];slots:LabSlot[];usage:LabUsage[]}
export type LabPermit=Pick<LabProfile,'revision'|'restore'>&{planId?:string};
export interface LabPlan {
  id:string; target:string; revision:string; candidate:string; restore:string; compareParent?:boolean; metrics?:string;
  steps:{name:string;kind:'inspect'|'deploy'|'restart'|'inject'|'verify';command:string;impact:string;proof:string}[];
}
export interface LabResult {
  name:string;kind:string;parent:boolean;check?:CheckEvidence;error?:string;started:number;ended:number;
}
export type LabOperation = {action:'list'} | {action:'save'}&LabProfile |
  {action:'recover';name:string;owner:string;note:string} |
  {name:string;revision:string}&({action:'delete'} | {action:'reserve';slot:Pick<LabSlot,'starts'|'ends'|'task'>} | {action:'cancel';slot:{id:string}});
export interface ProjectCapabilities {
  head:string;
  scanned:number;
  items:{category:'test'|'static'|'database'|'lab'|'ci';label:string;source:string;command:string}[];
  tools:string[];
}
export interface CheckComparison {
  failures: {case:string; reason:string; category:'new'|'existing'|'changed'|'absent'}[];
  metrics: {name:string;unit:string;before:number;after:number;direction:'lower'|'higher';tolerance:number;regressed:boolean}[];
}
export interface VerificationStage {
  name:string;
  command:string;
  mode:'compare'|'candidate';
  metrics?:string;
}
export interface StageRun {
  name:string;
  parent?:CheckEvidence;
  baseline?:CheckEvidence;
  candidate?:CheckEvidence;
  analysis?:CheckComparison;
  mrComparison?:CheckComparison;
}
export interface VerificationPlan {
  mr?:import('./automation.ts').MRMetadata;
  stages?: VerificationStage[];
  metrics?:string;
  kind: WorkKind;
  repository: string;
  reproduce: string;
  acceptance: string;
  command: string;
  scope: string;
  failure?: string;
  tests?: string;
  external?: string;
}
export interface CheckEvidence {
  command: string;
  output: string;
  exitCode: number;
  fingerprint: string;
}
export interface FixInput {
  planning?: PlanningOptions;
  aiAcceptance?: boolean;
  extra?:string;
  retryInfra?:boolean;
  regression?:boolean;
  testPath?:string;
  gitlab?: GitLabVersion;
  issue: string;
  acceptance: string;
  scope: string;
  agent: Agent;
  command: string;
  limit: number;
}
export interface ReplaySource {
  before: string;
  fixed: string;
  tests: string;
  expected: number;
}
export interface ReplayCase extends ReplaySource, Pick<FixInput,'issue' | 'acceptance' | 'scope' | 'command'> {
  id: string;
  archived?: boolean;
}
export interface ReplayVariant {
  solo?:boolean;
  attempts?:number;
  agent: Agent;
  model: string;
  effort: string;
}
export interface ReplayPlan {
  cases: string[];
  variants: ReplayVariant[];
  limit: number;
}
export interface ReplayBatch {
  id: string;
  started: number;
  plan: ReplayPlan;
}
export type ReplayOutcome = 'invalid' | 'failed' | 'passed';
export interface ReplayResult extends FixSummary {
  caseId: string;
  slot: number;
  reworks: number;
  outcome?: ReplayOutcome;
  model?: string;
  effort?: string;
  tokens?: number;
}
export type FixPhase = 'labPlanning' | 'parent' | 'planning' | 'baseline' | 'lab' | 'queued' | 'reproducing' | 'reference' | 'preparing' | 'implementing' | 'evidence' | 'checking' | 'reviewing' | 'verifying' | 'blocked' | 'decision' | 'resuming' | 'closed' | 'passed';
export interface VerificationMethod {
  source:'codex'|'maestro';topics?:string[];matches?:string[];command?:string;procedure?:string[];passed:number;failed:number;caught:number;
}
export interface CriterionResult {
  index:number;criterion:string;state:'passed'|'failed'|'not_run'|'unverified';evidence:string;
}
export interface FixRun extends FixInput {
  reproduction?:string;
  coverage?:CriterionResult[];
  autoShip?:import('./automation.ts').ShipPolicy;
  destination?:import('./automation.ts').ShipPolicy;
  deliveryProblem?:string;
  team?:string;
  capabilities?:ProjectCapabilities;
  request?: FixInput;
  plan?: VerificationPlan;
  approved?: boolean;
  awaitingLab?: boolean;
  stageRuns?:StageRun[];
  parentCheck?:CheckEvidence;
  mrComparison?:CheckComparison;
  analysis?:CheckComparison;
  baseline?: CheckEvidence;
  localCheck?: CheckEvidence;
  labCheck?: CheckEvidence;
  labProfile?:LabProfile;
  labPlan?:LabPlan;
  labResults?:LabResult[];
  labAnalysis?:CheckComparison;
  restoreCheck?:CheckEvidence;
  historyHints?: string[];
  methods?:VerificationMethod[];
  paths?: string[];
  batch?: string;
  guidance?: string;
  replay?: ReplaySource & {caseId: string; batch: string; slot: number; model: string; effort: string};
  evaluation?: ReplayOutcome;
  reportedModel?: string;
  reportedEffort?: string;
  tokens?: number;
  id: string;
  phase: FixPhase;
  steps: {phase: FixPhase; stage?:string; started: number; ended?: number; detail?: string; exitCode?: number; fingerprint?: string}[];
  interventions: number;
  stopping: boolean;
  reworks: number;
  baseHead?: string;
  tree?: Omit<Worktree,'projectId'>;
  main?: string;
  reviewer?: string;
}
export interface FixSummary extends Pick<FixRun,'id' | 'batch' | 'issue' | 'phase' | 'stopping' | 'interventions'> {
  started: number;
  ended?: number;
  firstPass: boolean;
}
export interface RoutineInput {
  id: string;
  name: string;
  prompt: string;
  agent: Agent;
  minutes: number;
}
export interface Routine extends RoutineInput {
  next: number;
}
export interface RoutineRun {
  id: string;
  started: number;
  state: SessionState;
  outcome: string;
}
export interface Worktree {
  base?: string | null;
  status?: 'open' | 'archived' | 'cleaned';
  id: string;
  projectId: string;
  cwd: string;
  branch: string;
}
export interface FileChange {
  path: string;
  diff?: string;
  oldText?: string;
  newText?: string;
}
export interface InboxItem {
  projectId?: string;
  sessionId: string;
  anchor: string;
  title: string;
  questionKey?: string;
  askedAt?: number;
  hasFollowUp?: boolean;
}
export interface HostActivity {
  id: string;
  agent: string;
  cwd: string;
  state: string;
  request: string;
  queued: number;
}
export interface TurnState {
  deliveryId?: string;
  fixId?: string;
  fixMain?: boolean;
  fixPhase?: FixPhase;
  contextStart?: number;
  contextTitle?: string;
  queue?: {id: string; text: string; images: number}[];
  queuePaused?: boolean;
  queueReason?: string;
  goalNeedsResume?: boolean;
  state: SessionState;
  outcome?: string;
  turn?: string;
  nativeTurn?: string;
  compacting?: boolean;
  requests: AgentRequest[];
  imported?: boolean;
  serviceTier?: string;
  codexStatus?: CodexStatus;
  agyStatus?: AgentStatus;
  model?: string;
  effort?: string;
}
export interface Session extends StoredSession, TurnState {
  handoff?: { sourceId: string | null };
  worktree?: Worktree;
  pending: boolean;
  modelPending: boolean;
  offline: string;
  deletionBlock: string;
}
export interface WorkspaceIndex {
  hosts: string[];
  reconnects: {target: string; retryAt: number}[];
  inbox: InboxItem[];
  worktrees: Worktree[];
  projects: Project[];
  sessions: Session[];
  deletedDrafts: string[];
}
export interface SessionLocation {
  projectId: string;
  id: string;
}
export interface HistoryItem {
  agent: Agent;
  nativeId: string;
  title: string;
  updatedAt?: number | null;
}
export interface HistoryPage {
  sessions: HistoryItem[];
  cursor: string | null;
}
export interface DirectoryListing {
  path: string;
  parent: string;
  directories: string[];
}
export type Probe = Record<Agent, boolean>;
export type ProjectProbe = Probe & { details?: Record<Agent, string> };

export type MessageKind = 'user' | 'assistant' | 'tool' | 'error' | 'notice';
export interface ProgressItem {
  title: string;
  state: 'running' | 'pending' | 'completed' | 'failed' | 'interrupted' | 'unknown';
  detail?: string;
}
export interface Entry {
  execution?: {outputBytes: number; failed: boolean};
  progress?: ProgressItem[];
  nativeTurn?: string;
  key?: string;
  kind: MessageKind | 'state';
  body?: string;
  label?: string;
  time?: number;
  append?: boolean;
  images?: ImageData[];
  questions?: Question[];
  fileChanges?: FileChange[];
}
export interface Message {
  progress?: ProgressItem[];
  id: number;
  kind: MessageKind;
  body: string;
  label: string;
  time: number;
  images: SavedImage[];
  itemId?: string;
  questions?: Question[];
  questionKey?: string;
  questionsClosed?: boolean;
  fileChanges?: FileChange[];
  originTurn?: string;
  originNativeTurn?: string;
}
export interface SyncPage {
  directoryTitle?: string;
  directoryRevision?: number;
  session: TurnState & { seq: number; nativeId?: string; project?: Omit<AgentProject, 'target'>; agent?: Agent };
  events: { seq: number; entry: Entry & { key: string; body: string; time: number } }[];
}
export interface QuestionHistory {
  nativeTurn?: string;
  itemId: string;
  questions: Question[];
}
export interface SendInput extends MessageInput {
  id: string;
  confirmed?: boolean;
  steerTurn?: string;
  expectedNativeTurn?: string;
  expectedTurn?: string;
}

export interface DeletedSession {
  id: string;
  agent: Agent;
  cwd: string;
  nativeId?: string;
}

export interface DirectorySession {
  id: string;
  agent: Agent;
  project: Omit<AgentProject, 'target'>;
  tree?: Omit<Worktree, 'projectId'>;
  title: string;
  claimed?: boolean;
  owner?: boolean;
  rename?: string;
  existingOnly?: boolean;
  cursor?: number;
}
