export type CellState =
  | 'idle'
  | 'stale'
  | 'pending'
  | 'streaming'
  | 'ready'
  | 'pinned'
  | 'conflict'
  | 'frozen'
  | 'error';

export type ExecutionMode = 'auto' | 'debounce' | 'manual' | 'frozen';
export type ConcurrencyPolicy = 'switch' | 'exhaust' | 'concat';
export type ConflictResolution = 'keepPinned' | 'acceptCandidate' | 'mergeCandidate';

export interface CacheEntry {
  hash: string;
  resolvedPrompt: string;
  configKey: string;
  text: string;
  estTokens: number;
  backend: string;
  createdAt: number;
  hitCount: number;
}

export interface CellSnapshot {
  id: string;
  label: string;
  template: string;
  deps: string[];
  mode: ExecutionMode;
  policy: ConcurrencyPolicy;
  debounceMs: number;
  model: string;
  systemPrompt: string;
  state: CellState;
  output: string;
  streamingText: string;
  outputHash: string;
  pendingPrompt: string;
  pendingHash: string;
  pendingInputTokens: number;
  lastBackend: string;
  estTokens: number;
  cacheStatus: 'none' | 'hit' | 'miss';
  pinned: boolean;
  pinnedValue: string;
  baseHash: string;
  candidateValue: string;
  candidateStreamingText: string;
  candidateHash: string;
  candidateTokens: number;
  frozen: boolean;
  upstreamDrifted: boolean;
  blockedInvalidations: number;
  runCount: number;
  error: string;
  isBusy: boolean;
  queuedCount: number;
}

export interface RowState {
  id: string;
  fields: Record<string, string>;
  hash: string;
  output: string;
  estTokens: number;
  status: 'idle' | 'pending' | 'recomputed' | 'cached' | 'error';
  computeCount: number;
}

export interface RollupState {
  computeCount: number;
  rowCount: number;
  totalEstTokens: number;
  summaryText: string;
  rollupHash: string;
  lastChangedRowId: string | null;
}

export interface GraphSnapshot {
  inputs: Record<string, string>;
  cells: Record<string, CellSnapshot>;
  collection: { rows: RowState[]; rollup: RollupState } | null;
  metrics: {
    runnerCalls: number;
    cacheHits: number;
    abortedRuns: number;
    droppedRuns: number;
    frozenBlocks: number;
    conflictsTriggered: number;
    totalEstTokens: number;
  };
  cacheSize: number;
  hasCycle: boolean;
  cycles: string[][];
}

export interface GraphEvent {
  seq: number;
  ts: string;
  type: string;
  cellId: string;
  prevState: string;
  nextState: string;
  hash: string;
  estTokens: number;
  detail: string;
  snapshot: GraphSnapshot;
}

export type CellRunner = (ctx: {
  cellId: string;
  prompt: string;
  hash: string;
  cell: CellSnapshot;
  signal: AbortSignal;
  onChunk: (chunk: string, isCumulative?: boolean) => void;
}) => Promise<{ text: string; estTokens?: number; backend?: string }>;

export function fnv1a64(input: string): string;
export function sha256Hex(input: string): Promise<string>;
export function canonicalizeConfig(config?: Record<string, unknown>): string;
export function hashPromptConfig(resolvedPrompt: string, config?: Record<string, unknown>): string;
export function estimateTokens(text: string): number;
export function resolvePromptTemplate(template: string, values: Record<string, string>): string;
export function mergePinnedAndCandidate(pinnedValue: string, candidateValue: string): string;
export function runRaceBaselineComparator(options: {
  revisions: Array<{ rev: number; text: string; delayMs: number }>;
  dispatchSpacingMs?: number;
  onProgress?: (event: {
    side: 'naive' | 'controlled';
    kind: 'start' | 'write' | 'stale-write' | 'abort';
    rev: number;
    text?: string;
  }) => void;
  executeStep: (ctx: {
    side: 'naive' | 'controlled';
    rev: number;
    text: string;
    delayMs: number;
    signal?: AbortSignal;
  }) => Promise<string>;
}): Promise<{
  naive: {
    finalText: string;
    finalRev: number;
    requestsStarted: number;
    staleWrites: number;
    timeline: Array<{ rev: number; kind: 'write' | 'stale-write'; text: string }>;
  };
  controlled: {
    finalText: string;
    finalRev: number;
    requestsStarted: number;
    abortsIssued: number;
    staleWrites: number;
    staleWritesAvoided: number;
    timeline: Array<{ rev: number; kind: 'write' | 'abort'; text: string }>;
  };
}>;

export class PromptCache {
  store: Map<string, CacheEntry>;
  get(hash: string): CacheEntry | null;
  has(hash: string): boolean;
  set(hash: string, entry: { resolvedPrompt: string; configKey: string; text: string; estTokens: number; backend?: string }): void;
  clear(): void;
  entries(): CacheEntry[];
}

export class KeyedCollectionIVM {
  id: string;
  cache: PromptCache;
  rows: RowState[];
  rollup: RollupState;
  constructor(options?: {
    id?: string;
    cache?: PromptCache;
    rowRunner?: (ctx: {
      rowId: string;
      prompt: string;
      row: { id: string; fields: Record<string, string> };
      sharedContext: Record<string, string>;
      hash: string;
      signal: AbortSignal;
    }) => Promise<{ text: string; estTokens?: number; backend?: string }>;
  });
  computeRowSignature(fields: Record<string, string>, sharedContext?: Record<string, string>): { prompt: string; hash: string };
  initialize(initialRows: Array<{ id: string; fields: Record<string, string> }>, sharedContext?: Record<string, string>): Promise<{ rows: RowState[]; rollup: RollupState }>;
  reconcileAll(sharedContext?: Record<string, string>): Promise<{ rows: RowState[]; rollup: RollupState }>;
  addRow(input: { id?: string; fields: Record<string, string> }, sharedContext?: Record<string, string>): Promise<{ row: RowState; rollup: RollupState }>;
  updateRow(rowId: string, patch: Record<string, string>, sharedContext?: Record<string, string>): Promise<{ row: RowState; rollup: RollupState; recomputed: boolean }>;
  removeRow(rowId: string): boolean;
  snapshot(): { rows: RowState[]; rollup: RollupState };
}

export class CellGraphEngine {
  runner: CellRunner;
  cache: PromptCache;
  eventLog: GraphEvent[];
  metrics: GraphSnapshot['metrics'];
  collection: KeyedCollectionIVM | null;
  constructor(options?: { runner?: CellRunner; cache?: PromptCache; maxEvents?: number });
  attachCollection(collection: KeyedCollectionIVM): void;
  subscribe(listener: (event: any) => void): () => void;
  getSubscriberCount(): number;
  registerCell(def: {
    id: string;
    label?: string;
    template: string;
    deps?: string[];
    mode?: ExecutionMode;
    policy?: ConcurrencyPolicy;
    debounceMs?: number;
    model?: string;
    systemPrompt?: string;
    initialOutput?: string;
  }): any;
  unregisterCell(cellId: string): boolean;
  getCell(cellId: string): CellSnapshot | null;
  setInput(inputId: string, value: string): Promise<void>;
  inputs: Map<string, string>;
  detectCycles(): { hasCycle: boolean; cycles: string[][]; cyclicCellIds: string[] };
  evaluateAll(): Promise<void>;
  setCellMode(cellId: string, mode: ExecutionMode): Promise<void>;
  setFrozen(cellId: string, frozen?: boolean): Promise<void>;
  setCellPolicy(cellId: string, policy: ConcurrencyPolicy): void;
  pinOutput(cellId: string, editedText: string): Promise<void>;
  unpinCell(cellId: string): Promise<void>;
  resolveConflict(cellId: string, action: ConflictResolution, mergedText?: string): Promise<CellSnapshot | null>;
  runCell(cellId: string, options?: { force?: boolean }): Promise<any>;
  abortCell(cellId: string, reason?: string): boolean;
  whenIdle(): Promise<void>;
  getSnapshotAt(seqIndex: number): GraphSnapshot;
  snapshot(): GraphSnapshot;
}
