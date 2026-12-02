/**
 * Pure ESM reactive prompt cell graph engine.
 * Provides content-addressed memoization, explicit execution policies,
 * human pinning with conflict preservation, keyed Collection IVM,
 * and append-only time-travel event snapshots.
 */

/** @typedef {'idle' | 'stale' | 'pending' | 'streaming' | 'ready' | 'pinned' | 'conflict' | 'frozen' | 'error'} CellState */
/** @typedef {'auto' | 'debounce' | 'manual' | 'frozen'} ExecutionMode */
/** @typedef {'switch' | 'exhaust' | 'concat'} ConcurrencyPolicy */
/** @typedef {'keepPinned' | 'acceptCandidate' | 'mergeCandidate'} ConflictResolution */

/**
 * Deterministic 64-bit FNV-1a digest encoded as `fnv64:<16-hex>`.
 * Synchronous so cache lookups occur before scheduling async model calls.
 * @param {string} input
 * @returns {string}
 */
export function fnv1a64(input) {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return `fnv64:${hash.toString(16).padStart(16, '0')}`;
}

/**
 * Compute async SHA-256 hex digest using Web Crypto when available.
 * Falls back to dual-pass FNV-1a if SubtleCrypto is absent.
 * @param {string} input
 * @returns {Promise<string>}
 */
export async function sha256Hex(input) {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (subtle && typeof TextEncoder !== 'undefined') {
    const bytes = new TextEncoder().encode(input);
    const digest = await subtle.digest('SHA-256', bytes);
    const arr = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < arr.length; i++) {
      hex += arr[i].toString(16).padStart(2, '0');
    }
    return `sha256:${hex.slice(0, 16)}`;
  }
  return fnv1a64(`sha-fallback:${input}`);
}

/**
 * Canonicalize config object so key ordering never alters cache keys.
 * @param {Record<string, unknown>} [config]
 * @returns {string}
 */
export function canonicalizeConfig(config = {}) {
  /** @type {Record<string, unknown>} */
  const sorted = {};
  const keys = Object.keys(config).sort();
  for (const key of keys) {
    const val = config[key];
    if (val !== undefined) {
      sorted[key] = val;
    }
  }
  return JSON.stringify(sorted);
}

/**
 * Content-addressed cache key for a resolved prompt and execution config.
 * @param {string} resolvedPrompt
 * @param {Record<string, unknown>} [config]
 * @returns {string}
 */
export function hashPromptConfig(resolvedPrompt, config = {}) {
  const payload = `${resolvedPrompt}\n---\n${canonicalizeConfig(config)}`;
  return fnv1a64(payload);
}

/**
 * Estimate token count using ~4 chars/token heuristic.
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  if (!text) return 0;
  const trimmed = String(text).trim();
  if (!trimmed) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

/**
 * Interpolate `{{token}}` placeholders against an input/cell lookup map.
 * @param {string} template
 * @param {Record<string, string>} values
 * @returns {string}
 */
export function resolvePromptTemplate(template, values) {
  return String(template || '').replace(/\{\{\s*([a-zA-Z0-9_.:#-]+)\s*\}\}/g, (_match, rawKey) => {
    const key = rawKey.startsWith('#') ? rawKey.slice(1) : rawKey;
    return key in values ? String(values[key] ?? '') : '';
  });
}

/**
 * Merge a human-pinned value with a newly generated candidate without data loss.
 * @param {string} pinnedValue
 * @param {string} candidateValue
 * @returns {string}
 */
export function mergePinnedAndCandidate(pinnedValue, candidateValue) {
  const left = (pinnedValue || '').trim();
  const right = (candidateValue || '').trim();
  if (!left) return right;
  if (!right) return left;
  if (left === right) return left;
  return `${left}\n\n[Merged upstream update]\n${right}`;
}

/**
 * Content-addressed memoization store keyed by `hash(resolvedPrompt, config)`.
 */
export class PromptCache {
  constructor() {
    /** @type {Map<string, { hash: string, resolvedPrompt: string, configKey: string, text: string, estTokens: number, backend: string, createdAt: number, hitCount: number }>} */
    this.store = new Map();
  }

  /**
   * @param {string} hash
   */
  get(hash) {
    const entry = this.store.get(hash);
    if (!entry) return null;
    entry.hitCount += 1;
    return entry;
  }

  /**
   * @param {string} hash
   * @returns {boolean}
   */
  has(hash) {
    return this.store.has(hash);
  }

  /**
   * @param {string} hash
   * @param {{ resolvedPrompt: string, configKey: string, text: string, estTokens: number, backend?: string }} entry
   */
  set(hash, entry) {
    const existing = this.store.get(hash);
    this.store.set(hash, {
      hash,
      resolvedPrompt: entry.resolvedPrompt,
      configKey: entry.configKey,
      text: entry.text,
      estTokens: entry.estTokens,
      backend: entry.backend || 'worker-ndjson',
      createdAt: existing ? existing.createdAt : Date.now(),
      hitCount: existing ? existing.hitCount : 0,
    });
  }

  clear() {
    this.store.clear();
  }

  entries() {
    return Array.from(this.store.values()).map((entry) => ({ ...entry }));
  }
}

/**
 * Default deterministic local mock runner (used only if caller omits a runner).
 * @param {{ cellId: string, prompt: string, hash: string, signal: AbortSignal, onChunk?: (chunk: string) => void }} ctx
 * @returns {Promise<{ text: string, estTokens: number, backend: string }>}
 */
async function defaultRunner(ctx) {
  if (ctx.signal.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  const text = `[${ctx.cellId}] ${ctx.prompt.slice(0, 140)}`;
  if (ctx.onChunk) ctx.onChunk(text);
  return {
    text,
    estTokens: estimateTokens(ctx.prompt) + estimateTokens(text),
    backend: 'local-default',
  };
}

/**
 * Incremental View Maintenance (IVM) manager for keyed row collections.
 * Updating 1 row of N recomputes only that row + incremental rollup.
 */
export class KeyedCollectionIVM {
  /**
   * @param {{
   *   id?: string,
   *   cache?: PromptCache,
   *   rowRunner?: (ctx: { rowId: string, prompt: string, row: any, sharedContext: Record<string, string>, hash: string, signal: AbortSignal }) => Promise<{ text: string, estTokens?: number, backend?: string }>
   * }} [options]
   */
  constructor(options = {}) {
    this.id = options.id || 'feature-matrix';
    this.cache = options.cache || new PromptCache();
    this.rowRunner = options.rowRunner || null;
    /** @type {Array<{ id: string, fields: Record<string, string>, hash: string, output: string, estTokens: number, status: 'idle' | 'pending' | 'recomputed' | 'cached' | 'error', computeCount: number, error?: string }>} */
    this.rows = [];
    this.rollup = {
      computeCount: 0,
      rowCount: 0,
      totalEstTokens: 0,
      summaryText: '',
      rollupHash: '',
      lastChangedRowId: /** @type {string | null} */ (null),
    };
    this.seqCounter = 0;
  }

  /**
   * @param {Record<string, string>} fields
   * @param {Record<string, string>} [sharedContext]
   * @returns {{ prompt: string, hash: string }}
   */
  computeRowSignature(fields, sharedContext = {}) {
    const orderedFields = Object.keys(fields)
      .sort()
      .map((k) => `${k}=${fields[k] ?? ''}`)
      .join('|');
    const orderedContext = Object.keys(sharedContext)
      .sort()
      .map((k) => `${k}=${sharedContext[k] ?? ''}`)
      .join('|');
    const prompt = `row(${orderedFields}) ctx(${orderedContext})`;
    const hash = hashPromptConfig(prompt, { kind: 'ivm-row', collectionId: this.id });
    return { prompt, hash };
  }

  /**
   * Initialize or replace rows cleanly.
   * @param {Array<{ id: string, fields: Record<string, string> }>} initialRows
   * @param {Record<string, string>} [sharedContext]
   */
  async initialize(initialRows, sharedContext = {}) {
    this.rows = initialRows.map((item) => ({
      id: item.id,
      fields: { ...item.fields },
      hash: '',
      output: '',
      estTokens: 0,
      status: 'idle',
      computeCount: 0,
    }));
    await this.reconcileAll(sharedContext);
    return this.snapshot();
  }

  /**
   * Reconcile all rows against sharedContext; unchanged hashes stay 'cached'.
   * @param {Record<string, string>} [sharedContext]
   */
  async reconcileAll(sharedContext = {}) {
    const changedIds = [];
    for (const row of this.rows) {
      const { prompt, hash } = this.computeRowSignature(row.fields, sharedContext);
      if (row.hash === hash && row.output) {
        row.status = 'cached';
        continue;
      }
      changedIds.push(row.id);
      await this.#computeSingleRow(row, prompt, hash, sharedContext);
    }
    if (changedIds.length > 0 || this.rollup.computeCount === 0) {
      this.#recomputeRollup(changedIds[changedIds.length - 1] || null);
    }
    return this.snapshot();
  }

  /**
   * Add a new row without recomputing existing sibling rows.
   * @param {{ id?: string, fields: Record<string, string> }} input
   * @param {Record<string, string>} [sharedContext]
   */
  async addRow(input, sharedContext = {}) {
    const id = input.id || `row-${++this.seqCounter}-${Date.now().toString(36)}`;
    for (const row of this.rows) {
      row.status = 'cached';
    }
    const newRow = {
      id,
      fields: { ...input.fields },
      hash: '',
      output: '',
      estTokens: 0,
      status: /** @type {'idle' | 'pending' | 'recomputed' | 'cached' | 'error'} */ ('pending'),
      computeCount: 0,
    };
    this.rows.push(newRow);
    const { prompt, hash } = this.computeRowSignature(newRow.fields, sharedContext);
    await this.#computeSingleRow(newRow, prompt, hash, sharedContext);
    this.#recomputeRollup(id);
    return { row: { ...newRow, fields: { ...newRow.fields } }, rollup: { ...this.rollup } };
  }

  /**
   * Update exactly one row by key; sibling rows stay 'cached' and untouched.
   * @param {string} rowId
   * @param {Record<string, string>} patch
   * @param {Record<string, string>} [sharedContext]
   */
  async updateRow(rowId, patch, sharedContext = {}) {
    const target = this.rows.find((r) => r.id === rowId);
    if (!target) {
      throw new Error(`Unknown row id: ${rowId}`);
    }
    // Explicitly mark all sibling rows as cached before recomputing target.
    for (const row of this.rows) {
      if (row.id !== rowId) {
        row.status = 'cached';
      }
    }
    target.fields = { ...target.fields, ...patch };
    const { prompt, hash } = this.computeRowSignature(target.fields, sharedContext);
    if (target.hash === hash && target.output) {
      target.status = 'cached';
      return { row: { ...target, fields: { ...target.fields } }, rollup: { ...this.rollup }, recomputed: false };
    }
    await this.#computeSingleRow(target, prompt, hash, sharedContext);
    this.#recomputeRollup(rowId);
    return { row: { ...target, fields: { ...target.fields } }, rollup: { ...this.rollup }, recomputed: true };
  }

  /**
   * Remove a row by key without recomputing sibling rows; updates rollup.
   * @param {string} rowId
   */
  removeRow(rowId) {
    const idx = this.rows.findIndex((r) => r.id === rowId);
    if (idx === -1) return false;
    this.rows.splice(idx, 1);
    for (const row of this.rows) {
      row.status = 'cached';
    }
    this.#recomputeRollup(rowId);
    return true;
  }

  /**
   * @param {any} row
   * @param {string} prompt
   * @param {string} hash
   * @param {Record<string, string>} sharedContext
   */
  async #computeSingleRow(row, prompt, hash, sharedContext) {
    const cached = this.cache.get(hash);
    if (cached) {
      row.hash = hash;
      row.output = cached.text;
      row.estTokens = cached.estTokens;
      row.status = 'cached';
      return;
    }

    row.status = 'pending';
    const controller = new AbortController();
    let text = '';
    let estTokens = 0;

    if (this.rowRunner) {
      const result = await this.rowRunner({
        rowId: row.id,
        prompt,
        row: { id: row.id, fields: { ...row.fields } },
        sharedContext: { ...sharedContext },
        hash,
        signal: controller.signal,
      });
      text = result.text;
      estTokens = result.estTokens ?? (estimateTokens(prompt) + estimateTokens(text));
    } else {
      const feature = row.fields.feature || row.id;
      const priority = row.fields.priority || 'P1';
      const spec = row.fields.spec || 'Deterministic specification';
      const product = sharedContext.product || 'Reactive Cells';
      text = `[${priority}] ${feature}: ${spec} (scoped to ${product})`;
      estTokens = estimateTokens(prompt) + estimateTokens(text);
    }

    this.cache.set(hash, {
      resolvedPrompt: prompt,
      configKey: 'ivm-row',
      text,
      estTokens,
      backend: this.rowRunner ? 'row-runner' : 'ivm-local',
    });

    row.hash = hash;
    row.output = text;
    row.estTokens = estTokens;
    row.computeCount += 1;
    row.status = 'recomputed';
  }

  /**
   * @param {string | null} changedRowId
   */
  #recomputeRollup(changedRowId) {
    const lines = this.rows.map((r) => `- (${r.fields.priority || 'P1'}) ${r.fields.feature || r.id}: ${r.output}`);
    const totalEstTokens = this.rows.reduce((sum, r) => sum + (r.estTokens || 0), 0);
    const summaryText = lines.length > 0 ? lines.join('\n') : 'No features defined.';
    const rollupHash = hashPromptConfig(summaryText, { kind: 'ivm-rollup', count: this.rows.length });
    this.rollup = {
      computeCount: this.rollup.computeCount + 1,
      rowCount: this.rows.length,
      totalEstTokens,
      summaryText,
      rollupHash,
      lastChangedRowId: changedRowId,
    };
  }

  snapshot() {
    return {
      rows: this.rows.map((r) => ({
        id: r.id,
        fields: { ...r.fields },
        hash: r.hash,
        output: r.output,
        estTokens: r.estTokens,
        status: r.status,
        computeCount: r.computeCount,
      })),
      rollup: { ...this.rollup },
    };
  }
}

/**
 * Run a side-by-side Naive-Race (uncancelled) vs Controlled-Abort (`switch`) comparison.
 * Proves stale DOM overwrites under inverted latency or rapid abort-storm bursts.
 * @param {{
 *   revisions: Array<{ rev: number, text: string, delayMs: number }>,
 *   dispatchSpacingMs?: number,
 *   onProgress?: (event: { side: 'naive' | 'controlled', kind: 'start' | 'write' | 'stale-write' | 'abort', rev: number, text?: string }) => void,
 *   executeStep: (ctx: { side: 'naive' | 'controlled', rev: number, text: string, delayMs: number, signal?: AbortSignal }) => Promise<string>
 * }} options
 */
export async function runRaceBaselineComparator(options) {
  const revisions = options.revisions || [];
  const spacingMs = Math.max(0, Number(options.dispatchSpacingMs ?? 12));
  const onProgress = options.onProgress;
  const executeStep = options.executeStep;

  const wait = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

  // 1. Naive uncancelled path
  const naivePromise = (async () => {
    let finalText = '';
    let finalRev = 0;
    let highestWrittenRev = 0;
    let requestsStarted = 0;
    let staleWrites = 0;
    /** @type {Array<{ rev: number, kind: 'write' | 'stale-write', text: string }>} */
    const timeline = [];
    /** @type {Array<Promise<void>>} */
    const tasks = [];

    for (let i = 0; i < revisions.length; i++) {
      const item = revisions[i];
      if (i > 0) await wait(spacingMs);
      requestsStarted += 1;
      onProgress?.({ side: 'naive', kind: 'start', rev: item.rev, text: item.text });
      const task = executeStep({
        side: 'naive',
        rev: item.rev,
        text: item.text,
        delayMs: item.delayMs,
      }).then((output) => {
        const isStale = item.rev < highestWrittenRev;
        if (isStale) {
          staleWrites += 1;
        } else {
          highestWrittenRev = item.rev;
        }
        finalText = output;
        finalRev = item.rev;
        const kind = isStale ? 'stale-write' : 'write';
        timeline.push({ rev: item.rev, kind, text: output });
        onProgress?.({ side: 'naive', kind, rev: item.rev, text: output });
      });
      tasks.push(task);
    }

    await Promise.all(tasks);
    return { finalText, finalRev, requestsStarted, staleWrites, timeline };
  })();

  // 2. Controlled AbortController (switch) path
  const controlledPromise = (async () => {
    let finalText = '';
    let finalRev = 0;
    let highestWrittenRev = 0;
    let requestsStarted = 0;
    let abortsIssued = 0;
    let staleWrites = 0;
    /** @type {AbortController | null} */
    let activeController = null;
    /** @type {Array<{ rev: number, kind: 'write' | 'abort', text: string }>} */
    const timeline = [];
    /** @type {Array<Promise<void>>} */
    const tasks = [];

    for (let i = 0; i < revisions.length; i++) {
      const item = revisions[i];
      if (i > 0) await wait(spacingMs);
      if (activeController && !activeController.signal.aborted) {
        activeController.abort('superseded');
        abortsIssued += 1;
      }
      const controller = new AbortController();
      activeController = controller;
      requestsStarted += 1;
      onProgress?.({ side: 'controlled', kind: 'start', rev: item.rev, text: item.text });

      const task = executeStep({
        side: 'controlled',
        rev: item.rev,
        text: item.text,
        delayMs: item.delayMs,
        signal: controller.signal,
      })
        .then((output) => {
          if (controller.signal.aborted) {
            timeline.push({ rev: item.rev, kind: 'abort', text: '' });
            onProgress?.({ side: 'controlled', kind: 'abort', rev: item.rev });
            return;
          }
          if (item.rev < highestWrittenRev) {
            staleWrites += 1;
          } else {
            highestWrittenRev = item.rev;
          }
          finalText = output;
          finalRev = item.rev;
          timeline.push({ rev: item.rev, kind: 'write', text: output });
          onProgress?.({ side: 'controlled', kind: 'write', rev: item.rev, text: output });
        })
        .catch(() => {
          timeline.push({ rev: item.rev, kind: 'abort', text: '' });
          onProgress?.({ side: 'controlled', kind: 'abort', rev: item.rev });
        });
      tasks.push(task);
    }

    await Promise.all(tasks);
    return { finalText, finalRev, requestsStarted, abortsIssued, staleWrites, timeline };
  })();

  const [naive, controlled] = await Promise.all([naivePromise, controlledPromise]);
  return {
    naive,
    controlled: {
      ...controlled,
      staleWritesAvoided: Math.max(0, naive.staleWrites - controlled.staleWrites),
    },
  };
}

/**
 * Reactive Prompt Cell Graph Engine.
 * Orchestrates declarative dependencies, content-addressed cache hits,
 * execution policies (`auto`, `debounce`, `manual`, `frozen`),
 * concurrency policies (`switch`, `exhaust`, `concat`),
 * human pinning with conflict resolution, and time-travel snapshots.
 */
export class CellGraphEngine {
  /**
   * @param {{
   *   runner?: (ctx: { cellId: string, prompt: string, hash: string, cell: any, signal: AbortSignal, onChunk: (chunk: string, isCumulative?: boolean) => void }) => Promise<{ text: string, estTokens?: number, backend?: string }>,
   *   cache?: PromptCache,
   *   maxEvents?: number
   * }} [options]
   */
  constructor(options = {}) {
    this.runner = options.runner || defaultRunner;
    this.cache = options.cache || new PromptCache();
    this.maxEvents = options.maxEvents ?? 250;

    /** @type {Map<string, string>} */
    this.inputs = new Map();

    /** @type {Map<string, any>} */
    this.cells = new Map();

    /** @type {Array<any>} */
    this.eventLog = [];
    this.seq = 0;

    /** @type {Set<(event: any) => void>} */
    this.listeners = new Set();

    /** @type {Set<Promise<unknown>>} */
    this.inFlightPromises = new Set();

    this.metrics = {
      runnerCalls: 0,
      cacheHits: 0,
      abortedRuns: 0,
      droppedRuns: 0,
      frozenBlocks: 0,
      conflictsTriggered: 0,
      totalEstTokens: 0,
    };

    /** @type {KeyedCollectionIVM | null} */
    this.collection = null;
  }

  /**
   * Attach a KeyedCollectionIVM instance so snapshots capture collection rows too.
   * @param {KeyedCollectionIVM} collection
   */
  attachCollection(collection) {
    this.collection = collection;
  }

  /**
   * @param {(event: any) => void} listener
   * @returns {() => void}
   */
  subscribe(listener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * @returns {number}
   */
  getSubscriberCount() {
    return this.listeners.size;
  }

  /**
   * Register or update a reactive prompt cell definition.
   * @param {{
   *   id: string,
   *   label?: string,
   *   template: string,
   *   deps?: string[],
   *   mode?: ExecutionMode,
   *   policy?: ConcurrencyPolicy,
   *   debounceMs?: number,
   *   model?: string,
   *   systemPrompt?: string,
   *   initialOutput?: string
   * }} def
   */
  registerCell(def) {
    const existing = this.cells.get(def.id);
    if (existing) {
      existing.label = def.label ?? existing.label;
      existing.template = def.template ?? existing.template;
      existing.deps = Array.isArray(def.deps) ? [...def.deps] : existing.deps;
      existing.policy = def.policy ?? existing.policy;
      existing.debounceMs = def.debounceMs ?? existing.debounceMs;
      existing.model = def.model ?? existing.model;
      existing.systemPrompt = def.systemPrompt ?? existing.systemPrompt;
      if (def.mode && def.mode !== existing.mode) {
        this.setCellMode(def.id, def.mode);
      }
      this.#checkAndMarkCycles();
      return existing;
    }

    const mode = def.mode || 'auto';
    const isFrozen = mode === 'frozen';
    const cell = {
      id: def.id,
      label: def.label || def.id,
      template: def.template || '',
      deps: Array.isArray(def.deps) ? [...def.deps] : [],
      mode,
      preFreezeMode: isFrozen ? 'auto' : mode,
      policy: def.policy || 'switch',
      debounceMs: Number.isFinite(def.debounceMs) ? Number(def.debounceMs) : 350,
      model: def.model || 'worker-edge',
      systemPrompt: def.systemPrompt || '',
      state: /** @type {CellState} */ (isFrozen ? 'frozen' : def.initialOutput ? 'ready' : 'idle'),
      output: def.initialOutput || '',
      streamingText: '',
      outputHash: '',
      pendingPrompt: '',
      pendingHash: '',
      pendingInputTokens: 0,
      lastEvaluatedHash: '',
      lastBackend: '',
      estTokens: def.initialOutput ? estimateTokens(def.initialOutput) : 0,
      cacheStatus: /** @type {'none' | 'hit' | 'miss'} */ ('none'),
      pinned: false,
      pinnedValue: '',
      baseHash: '',
      candidateValue: '',
      candidateStreamingText: '',
      candidateHash: '',
      candidateTokens: 0,
      frozen: isFrozen,
      upstreamDrifted: false,
      blockedInvalidations: 0,
      runCount: 0,
      error: '',
      activeRun: /** @type {{ abortController: AbortController, runId: string, promise: Promise<unknown> } | null} */ (null),
      queuedRuns: /** @type {Array<{ resolved: { prompt: string, hash: string }, options: { forConflictCandidate?: boolean, force?: boolean, skipPropagate?: boolean } }>} */ ([]),
      debounceTimer: /** @type {ReturnType<typeof setTimeout> | null} */ (null),
    };

    this.cells.set(def.id, cell);
    this.#recordEvent('cell-registered', def.id, 'idle', cell.state, '', 0, `Registered cell (${cell.mode}/${cell.policy})`);
    this.#checkAndMarkCycles();
    return cell;
  }

  /**
   * Unregister a cell, aborting active runs and clearing timers.
   * @param {string} cellId
   */
  unregisterCell(cellId) {
    const cell = this.cells.get(cellId);
    if (!cell) return false;
    if (cell.debounceTimer !== null) {
      clearTimeout(cell.debounceTimer);
      cell.debounceTimer = null;
    }
    if (cell.activeRun) {
      cell.activeRun.abortController.abort('unregistered');
      cell.activeRun = null;
    }
    cell.queuedRuns.length = 0;
    this.cells.delete(cellId);
    this.#recordEvent('cell-unregistered', cellId, cell.state, 'idle', '', 0, 'Unregistered cell and cleaned up timers/runs');
    this.#checkAndMarkCycles();
    return true;
  }

  /**
   * Return a clean serializable view of a cell.
   * @param {string} cellId
   */
  getCell(cellId) {
    const cell = this.cells.get(cellId);
    if (!cell) return null;
    return this.#serializeCell(cell);
  }

  /**
   * Set a root input value and propagate through dependent cells.
   * @param {string} inputId
   * @param {string} value
   */
  async setInput(inputId, value) {
    const nextValue = String(value ?? '');
    const prevValue = this.inputs.get(inputId);
    this.inputs.set(inputId, nextValue);
    if (prevValue === nextValue) {
      return;
    }
    this.#recordEvent('input-updated', inputId, 'ready', 'ready', fnv1a64(nextValue), estimateTokens(nextValue), `Input #${inputId} updated`);
    await this.#propagateFrom(inputId);
  }

  /**
   * Detect any cyclic watch dependencies across registered cells.
   * @returns {{ hasCycle: boolean, cycles: string[][], cyclicCellIds: string[] }}
   */
  detectCycles() {
    /** @type {Set<string>} */
    const visited = new Set();
    /** @type {string[]} */
    const stack = [];
    /** @type {Set<string>} */
    const stackSet = new Set();
    /** @type {string[][]} */
    const cycles = [];
    /** @type {Set<string>} */
    const cyclicCellIds = new Set();
    /** @type {Set<string>} */
    const seenSignatures = new Set();

    /** @param {string} id */
    const dfs = (id) => {
      const cell = this.cells.get(id);
      if (!cell) return;
      visited.add(id);
      stack.push(id);
      stackSet.add(id);

      for (const dep of cell.deps) {
        if (!this.cells.has(dep)) continue;
        if (stackSet.has(dep)) {
          const startIdx = stack.indexOf(dep);
          const cyclePath = [...stack.slice(startIdx), dep];
          const canonical = [...cyclePath.slice(0, -1)].sort().join('|');
          if (!seenSignatures.has(canonical)) {
            seenSignatures.add(canonical);
            cycles.push(cyclePath);
          }
          for (const node of cyclePath) {
            cyclicCellIds.add(node);
          }
        } else if (!visited.has(dep)) {
          dfs(dep);
        }
      }

      stack.pop();
      stackSet.delete(id);
    };

    for (const id of this.cells.keys()) {
      if (!visited.has(id)) {
        dfs(id);
      }
    }

    return {
      hasCycle: cycles.length > 0,
      cycles,
      cyclicCellIds: Array.from(cyclicCellIds),
    };
  }

  /**
   * Evaluate all registered cells in topological order.
   */
  async evaluateAll() {
    const cycleInfo = this.#checkAndMarkCycles();
    const cyclicSet = new Set(cycleInfo.cyclicCellIds);
    const ordered = this.#topologicalOrder();
    for (const cellId of ordered) {
      if (cyclicSet.has(cellId)) continue;
      await this.#evaluateCell(cellId, { triggerSource: 'init', skipPropagate: true });
    }
    await this.whenIdle();
  }

  /**
   * Change a cell's execution mode (`auto`, `debounce`, `manual`, `frozen`).
   * @param {string} cellId
   * @param {ExecutionMode} mode
   */
  async setCellMode(cellId, mode) {
    const cell = this.cells.get(cellId);
    if (!cell) return;
    const prevState = cell.state;

    if (mode === 'frozen') {
      if (cell.mode !== 'frozen') {
        cell.preFreezeMode = cell.mode;
      }
      if (cell.debounceTimer !== null) {
        clearTimeout(cell.debounceTimer);
        cell.debounceTimer = null;
      }
      if (cell.activeRun) {
        cell.activeRun.abortController.abort('frozen');
        this.metrics.abortedRuns += 1;
        cell.activeRun = null;
      }
      cell.queuedRuns.length = 0;
      cell.mode = 'frozen';
      cell.frozen = true;
      cell.state = 'frozen';
      this.#recordEvent('mode-frozen', cellId, prevState, 'frozen', cell.outputHash, 0, 'Cell frozen; upstream invalidations blocked');
      return;
    }

    const wasFrozen = cell.frozen || cell.mode === 'frozen';
    cell.frozen = false;
    cell.mode = mode;

    if (wasFrozen) {
      if (cell.upstreamDrifted) {
        cell.upstreamDrifted = false;
        this.#recordEvent('mode-unfrozen', cellId, prevState, 'stale', cell.outputHash, 0, `Unfrozen to ${mode}; catching up drifted upstream`);
        await this.#evaluateCell(cellId, { triggerSource: 'unfreeze' });
        return;
      }
      if (cell.pinned) {
        cell.state = cell.candidateValue ? 'conflict' : 'pinned';
      } else {
        cell.state = cell.output ? 'ready' : 'idle';
      }
      this.#recordEvent('mode-unfrozen', cellId, prevState, cell.state, cell.outputHash, 0, `Unfrozen to ${mode}`);
      return;
    }

    this.#recordEvent('mode-changed', cellId, prevState, cell.state, cell.outputHash, 0, `Execution mode set to ${mode}`);
  }

  /**
   * Toggle frozen state explicitly.
   * @param {string} cellId
   * @param {boolean} [frozen]
   */
  async setFrozen(cellId, frozen) {
    const cell = this.cells.get(cellId);
    if (!cell) return;
    const nextFrozen = frozen !== undefined ? Boolean(frozen) : !cell.frozen;
    if (nextFrozen) {
      await this.setCellMode(cellId, 'frozen');
    } else {
      await this.setCellMode(cellId, cell.preFreezeMode || 'auto');
    }
  }

  /**
   * Change concurrency policy (`switch`, `exhaust`, `concat`).
   * @param {string} cellId
   * @param {ConcurrencyPolicy} policy
   */
  setCellPolicy(cellId, policy) {
    const cell = this.cells.get(cellId);
    if (!cell) return;
    cell.policy = policy;
    this.#recordEvent('policy-changed', cellId, cell.state, cell.state, cell.outputHash, 0, `Concurrency policy set to ${policy}`);
  }

  /**
   * Pin a human edit onto a cell and propagate downstream.
   * @param {string} cellId
   * @param {string} editedText
   */
  async pinOutput(cellId, editedText) {
    const cell = this.cells.get(cellId);
    if (!cell) throw new Error(`Unknown cell: ${cellId}`);
    if (cell.debounceTimer !== null) {
      clearTimeout(cell.debounceTimer);
      cell.debounceTimer = null;
    }
    if (cell.activeRun) {
      cell.activeRun.abortController.abort('human-pin');
      this.metrics.abortedRuns += 1;
      cell.activeRun = null;
    }
    cell.queuedRuns.length = 0;
    const prevState = cell.state;
    const resolved = this.#resolveCellPrompt(cell);
    cell.pinned = true;
    cell.pinnedValue = String(editedText);
    cell.output = cell.pinnedValue;
    cell.baseHash = resolved.hash;
    cell.lastEvaluatedHash = resolved.hash;
    cell.candidateValue = '';
    cell.candidateStreamingText = '';
    cell.candidateHash = '';
    cell.estTokens = estimateTokens(cell.pinnedValue);
    cell.state = cell.frozen ? 'frozen' : 'pinned';
    this.#recordEvent('human-pinned', cellId, prevState, cell.state, resolved.hash, cell.estTokens, 'Human output pinned');
    if (!cell.frozen) {
      await this.#propagateFrom(cellId);
    }
  }

  /**
   * Unpin a cell without an upstream conflict, restoring auto/manual sync.
   * @param {string} cellId
   */
  async unpinCell(cellId) {
    const cell = this.cells.get(cellId);
    if (!cell) return;
    const prevState = cell.state;
    cell.pinned = false;
    cell.pinnedValue = '';
    cell.candidateValue = '';
    cell.candidateStreamingText = '';
    cell.candidateHash = '';
    cell.state = cell.frozen ? 'frozen' : cell.output ? 'ready' : 'idle';
    this.#recordEvent('human-unpinned', cellId, prevState, cell.state, cell.outputHash, 0, 'Pin cleared');
    await this.#evaluateCell(cellId, { triggerSource: 'unpin' });
  }

  /**
   * Resolve a `conflict` cell with `keepPinned`, `acceptCandidate`, or `mergeCandidate`.
   * @param {string} cellId
   * @param {ConflictResolution} action
   * @param {string} [mergedText]
   */
  async resolveConflict(cellId, action, mergedText) {
    const cell = this.cells.get(cellId);
    if (!cell) throw new Error(`Unknown cell: ${cellId}`);
    const prevState = cell.state;
    const resolved = this.#resolveCellPrompt(cell);

    if (action === 'keepPinned') {
      cell.output = cell.pinnedValue;
      cell.baseHash = resolved.hash;
      cell.lastEvaluatedHash = resolved.hash;
      cell.candidateValue = '';
      cell.candidateStreamingText = '';
      cell.candidateHash = '';
      cell.pinned = true;
      cell.state = cell.frozen ? 'frozen' : 'pinned';
      this.#recordEvent('conflict-resolved', cellId, prevState, cell.state, resolved.hash, 0, 'Kept human-pinned edit');
      return this.getCell(cellId);
    }

    if (action === 'acceptCandidate') {
      const nextText = cell.candidateValue || cell.candidateStreamingText || cell.output;
      cell.pinned = false;
      cell.pinnedValue = '';
      cell.output = nextText;
      cell.outputHash = cell.candidateHash || resolved.hash;
      cell.lastEvaluatedHash = cell.outputHash;
      cell.baseHash = '';
      cell.candidateValue = '';
      cell.candidateStreamingText = '';
      cell.candidateHash = '';
      cell.estTokens = cell.candidateTokens || estimateTokens(nextText);
      cell.state = cell.frozen ? 'frozen' : 'ready';
      this.#recordEvent('conflict-resolved', cellId, prevState, cell.state, cell.outputHash, cell.estTokens, 'Accepted regenerated candidate');
      if (!cell.frozen) {
        await this.#propagateFrom(cellId);
      }
      return this.getCell(cellId);
    }

    if (action === 'mergeCandidate') {
      const combined = mergedText !== undefined
        ? String(mergedText)
        : mergePinnedAndCandidate(cell.pinnedValue, cell.candidateValue || cell.candidateStreamingText);
      cell.pinned = true;
      cell.pinnedValue = combined;
      cell.output = combined;
      cell.baseHash = resolved.hash;
      cell.lastEvaluatedHash = resolved.hash;
      cell.candidateValue = '';
      cell.candidateStreamingText = '';
      cell.candidateHash = '';
      cell.estTokens = estimateTokens(combined);
      cell.state = cell.frozen ? 'frozen' : 'pinned';
      this.#recordEvent('conflict-resolved', cellId, prevState, cell.state, resolved.hash, cell.estTokens, 'Merged pinned edit with candidate');
      if (!cell.frozen) {
        await this.#propagateFrom(cellId);
      }
      return this.getCell(cellId);
    }

    throw new Error(`Unsupported conflict resolution action: ${action}`);
  }

  /**
   * Explicitly trigger execution of a cell (e.g. when `mode === 'manual'` or Force Re-run).
   * @param {string} cellId
   * @param {{ force?: boolean }} [options]
   */
  async runCell(cellId, options = {}) {
    const cell = this.cells.get(cellId);
    if (!cell) throw new Error(`Unknown cell: ${cellId}`);
    const cycleInfo = this.#checkAndMarkCycles();
    if (cycleInfo.cyclicCellIds.includes(cellId)) {
      return { status: 'error', error: cell.error || 'Cyclic watch dependency detected' };
    }
    if (cell.frozen || cell.mode === 'frozen') {
      this.metrics.frozenBlocks += 1;
      cell.blockedInvalidations += 1;
      this.#recordEvent('frozen-block', cellId, 'frozen', 'frozen', cell.outputHash, 0, 'Manual run blocked while cell is frozen');
      return { status: 'frozen' };
    }
    if (cell.debounceTimer !== null) {
      clearTimeout(cell.debounceTimer);
      cell.debounceTimer = null;
    }

    const resolved = this.#resolveCellPrompt(cell);
    const forConflictCandidate = Boolean(cell.pinned);
    if (!options.force) {
      const cached = this.cache.get(resolved.hash);
      if (cached) {
        return this.#applyCacheHit(cell, resolved, cached, forConflictCandidate);
      }
    }
    return this.#executeCell(cell, resolved, { forConflictCandidate, force: Boolean(options.force) });
  }

  /**
   * Abort an active run on a cell if one is in flight.
   * @param {string} cellId
   * @param {string} [reason]
   */
  abortCell(cellId, reason = 'user-aborted') {
    const cell = this.cells.get(cellId);
    if (!cell || !cell.activeRun) return false;
    cell.activeRun.abortController.abort(reason);
    cell.activeRun = null;
    cell.queuedRuns.length = 0;
    this.metrics.abortedRuns += 1;
    if (!cell.frozen && !cell.pinned) {
      cell.state = 'stale';
    }
    this.#recordEvent('run-aborted', cellId, 'streaming', cell.state, cell.pendingHash, 0, `Aborted active run (${reason})`);
    return true;
  }

  /**
   * Wait for all currently executing cell promises to settle.
   */
  async whenIdle() {
    while (this.inFlightPromises.size > 0) {
      await Promise.allSettled(Array.from(this.inFlightPromises));
    }
  }

  /**
   * Reconstruct graph state snapshot at an event sequence index for time-travel inspection.
   * @param {number} seqIndex
   */
  getSnapshotAt(seqIndex) {
    if (this.eventLog.length === 0) {
      return this.snapshot();
    }
    const clamped = Math.max(0, Math.min(seqIndex, this.eventLog.length - 1));
    return this.eventLog[clamped].snapshot;
  }

  /**
   * Produce a clean immutable snapshot of current inputs, cells, collection, and metrics.
   */
  snapshot() {
    /** @type {Record<string, string>} */
    const inputs = {};
    for (const [k, v] of this.inputs.entries()) {
      inputs[k] = v;
    }
    /** @type {Record<string, any>} */
    const cells = {};
    for (const [id, cell] of this.cells.entries()) {
      cells[id] = this.#serializeCell(cell);
    }
    const cycleInfo = this.detectCycles();
    return {
      inputs,
      cells,
      collection: this.collection ? this.collection.snapshot() : null,
      metrics: { ...this.metrics },
      cacheSize: this.cache.store.size,
      hasCycle: cycleInfo.hasCycle,
      cycles: cycleInfo.cycles,
    };
  }

  /**
   * @param {string} sourceId
   */
  async #propagateFrom(sourceId) {
    const cycleInfo = this.#checkAndMarkCycles();
    const cyclicSet = new Set(cycleInfo.cyclicCellIds);
    const order = this.#topologicalOrder();
    const affected = new Set([sourceId]);

    for (const cellId of order) {
      if (cyclicSet.has(cellId)) continue;
      const cell = this.cells.get(cellId);
      if (!cell) continue;
      const watchesAffected = cell.deps.some((depId) => affected.has(depId));
      if (!watchesAffected) continue;

      if (cell.frozen || cell.mode === 'frozen') {
        cell.blockedInvalidations += 1;
        cell.upstreamDrifted = true;
        cell.state = 'frozen';
        this.metrics.frozenBlocks += 1;
        this.#recordEvent('frozen-block', cellId, 'frozen', 'frozen', cell.outputHash, 0, `Blocked invalidation from ${sourceId}`);
        // Crucial: do NOT add frozen cellId to `affected` so downstream cells are insulated!
        continue;
      }

      const prevOutput = cell.output;
      await this.#evaluateCell(cellId, { triggerSource: sourceId, skipPropagate: true });
      if (cell.output !== prevOutput) {
        affected.add(cellId);
      }
    }
  }

  /**
   * @param {string} cellId
   * @param {{ triggerSource: string, skipPropagate?: boolean }} meta
   */
  async #evaluateCell(cellId, meta) {
    const cell = this.cells.get(cellId);
    if (!cell) return;
    const skipPropagate = Boolean(meta.skipPropagate);

    if (cell.frozen || cell.mode === 'frozen') {
      cell.blockedInvalidations += 1;
      cell.upstreamDrifted = true;
      cell.state = 'frozen';
      this.metrics.frozenBlocks += 1;
      this.#recordEvent('frozen-block', cellId, 'frozen', 'frozen', cell.outputHash, 0, `Blocked evaluation (${meta.triggerSource})`);
      return;
    }

    const resolved = this.#resolveCellPrompt(cell);
    cell.pendingPrompt = resolved.prompt;
    cell.pendingHash = resolved.hash;
    cell.pendingInputTokens = estimateTokens(resolved.prompt);

    if (cell.pinned) {
      if (resolved.hash === cell.baseHash) {
        return;
      }
      const prevState = cell.state;
      cell.state = 'conflict';
      cell.candidateHash = resolved.hash;
      this.metrics.conflictsTriggered += 1;
      this.#recordEvent('conflict-detected', cellId, prevState, 'conflict', resolved.hash, cell.pendingInputTokens, `Upstream drifted from pinned baseline (${meta.triggerSource})`);

      if (cell.mode === 'manual') {
        return;
      }
      if (cell.mode === 'debounce') {
        this.#scheduleDebounce(cell, resolved, true);
        return;
      }
      const cached = this.cache.get(resolved.hash);
      if (cached) {
        await this.#applyCacheHit(cell, resolved, cached, true, skipPropagate);
        return;
      }
      await this.#executeCell(cell, resolved, { forConflictCandidate: true, skipPropagate });
      return;
    }

    if (resolved.hash === cell.lastEvaluatedHash && cell.state === 'ready') {
      return;
    }

    if (cell.mode === 'manual') {
      const prevState = cell.state;
      cell.state = 'stale';
      cell.cacheStatus = this.cache.has(resolved.hash) ? 'hit' : 'none';
      this.#recordEvent('marked-stale', cellId, prevState, 'stale', resolved.hash, cell.pendingInputTokens, `Manual gate held (${cell.pendingInputTokens} est. input tokens)`);
      return;
    }

    if (cell.mode === 'debounce') {
      const prevState = cell.state;
      cell.state = 'stale';
      this.#recordEvent('debounce-scheduled', cellId, prevState, 'stale', resolved.hash, cell.pendingInputTokens, `Debouncing ${cell.debounceMs}ms`);
      this.#scheduleDebounce(cell, resolved, false);
      return;
    }

    // mode === 'auto'
    const cached = this.cache.get(resolved.hash);
    if (cached) {
      await this.#applyCacheHit(cell, resolved, cached, false, skipPropagate);
      return;
    }

    await this.#executeCell(cell, resolved, { forConflictCandidate: false, skipPropagate });
  }

  /**
   * @param {any} cell
   * @param {{ prompt: string, hash: string }} resolved
   * @param {boolean} forConflictCandidate
   */
  #scheduleDebounce(cell, resolved, forConflictCandidate) {
    if (cell.debounceTimer !== null) {
      clearTimeout(cell.debounceTimer);
    }
    cell.debounceTimer = setTimeout(() => {
      cell.debounceTimer = null;
      if (cell.frozen || cell.mode === 'frozen') return;
      const latest = this.#resolveCellPrompt(cell);
      const cached = this.cache.get(latest.hash);
      if (cached) {
        void this.#applyCacheHit(cell, latest, cached, Boolean(cell.pinned), false);
        return;
      }
      void this.#executeCell(cell, latest, { forConflictCandidate: Boolean(cell.pinned) || forConflictCandidate, skipPropagate: false });
    }, cell.debounceMs);
  }

  /**
   * @param {any} cell
   * @param {{ prompt: string, hash: string }} resolved
   * @param {any} cached
   * @param {boolean} forConflictCandidate
   * @param {boolean} [skipPropagate]
   */
  async #applyCacheHit(cell, resolved, cached, forConflictCandidate, skipPropagate = false) {
    const prevState = cell.state;
    this.metrics.cacheHits += 1;
    cell.cacheStatus = 'hit';
    cell.lastEvaluatedHash = resolved.hash;

    if (forConflictCandidate || cell.pinned) {
      cell.candidateValue = cached.text;
      cell.candidateStreamingText = cached.text;
      cell.candidateHash = resolved.hash;
      cell.candidateTokens = cached.estTokens;
      cell.state = 'conflict';
      this.#recordEvent('cache-hit-conflict', cell.id, prevState, 'conflict', resolved.hash, 0, 'Cache hit supplied conflict candidate (0 network tokens)');
      return { status: 'cache-hit-conflict', text: cached.text, hash: resolved.hash };
    }

    const outputChanged = cell.output !== cached.text;
    cell.output = cached.text;
    cell.streamingText = '';
    cell.outputHash = resolved.hash;
    cell.estTokens = cached.estTokens;
    cell.lastBackend = `${cached.backend} (cache)`;
    cell.state = 'ready';
    this.#recordEvent('cache-hit', cell.id, prevState, 'ready', resolved.hash, 0, 'Content-addressed cache hit; skipped runner');

    if (outputChanged && !skipPropagate) {
      await this.#propagateFrom(cell.id);
    }
    return { status: 'cache-hit', text: cached.text, hash: resolved.hash };
  }

  /**
   * @param {any} cell
   * @param {{ prompt: string, hash: string }} resolved
   * @param {{ forConflictCandidate?: boolean, force?: boolean, skipPropagate?: boolean }} options
   */
  async #executeCell(cell, resolved, options = {}) {
    const forConflictCandidate = Boolean(options.forConflictCandidate || cell.pinned);
    const skipPropagate = Boolean(options.skipPropagate);

    if (cell.activeRun) {
      if (cell.policy === 'exhaust') {
        this.metrics.droppedRuns += 1;
        this.#recordEvent('exhaust-dropped', cell.id, cell.state, cell.state, resolved.hash, 0, 'Dropped trigger under exhaust policy while busy');
        return { status: 'dropped' };
      }
      if (cell.policy === 'concat') {
        cell.queuedRuns.push({ resolved, options });
        this.#recordEvent(
          'concat-queued',
          cell.id,
          cell.state,
          cell.state,
          resolved.hash,
          0,
          `Queued trigger #${cell.queuedRuns.length} under FIFO concat policy`
        );
        return { status: 'queued', queueLength: cell.queuedRuns.length };
      }
      // policy === 'switch'
      cell.activeRun.abortController.abort('superseded');
      this.metrics.abortedRuns += 1;
      this.#recordEvent('run-superseded', cell.id, cell.state, 'pending', resolved.hash, 0, 'Aborted prior run under switch policy');
      cell.activeRun = null;
    }

    const abortController = new AbortController();
    const runId = `${cell.id}:${++this.seq}`;
    const prevState = cell.state;
    cell.cacheStatus = 'miss';

    if (!forConflictCandidate) {
      cell.state = 'pending';
      cell.streamingText = '';
      cell.error = '';
    } else {
      cell.state = 'conflict';
      cell.candidateStreamingText = '';
    }

    this.#recordEvent('run-started', cell.id, prevState, cell.state, resolved.hash, estimateTokens(resolved.prompt), 'Invoking prompt runner');

    const runPromise = (async () => {
      let accumulated = '';
      try {
        this.metrics.runnerCalls += 1;
        const result = await this.runner({
          cellId: cell.id,
          prompt: resolved.prompt,
          hash: resolved.hash,
          cell: this.#serializeCell(cell),
          signal: abortController.signal,
          onChunk: (chunk, isCumulative = false) => {
            if (abortController.signal.aborted || cell.frozen) return;
            accumulated = isCumulative ? chunk : accumulated + chunk;
            if (forConflictCandidate || cell.pinned) {
              cell.candidateStreamingText = accumulated;
              cell.state = 'conflict';
            } else {
              cell.streamingText = accumulated;
              cell.state = 'streaming';
            }
            this.#emit({ type: 'chunk', cellId: cell.id, cell: this.#serializeCell(cell) });
          },
        });

        if (abortController.signal.aborted || cell.frozen || !this.cells.has(cell.id)) {
          return { status: 'aborted' };
        }

        const finalText = result?.text ?? accumulated;
        const estTokens = result?.estTokens ?? (estimateTokens(resolved.prompt) + estimateTokens(finalText));
        const backend = result?.backend || 'worker-ndjson';
        this.metrics.totalEstTokens += estTokens;

        this.cache.set(resolved.hash, {
          resolvedPrompt: resolved.prompt,
          configKey: canonicalizeConfig({ model: cell.model, systemPrompt: cell.systemPrompt }),
          text: finalText,
          estTokens,
          backend,
        });

        cell.lastEvaluatedHash = resolved.hash;
        cell.runCount += 1;

        if (forConflictCandidate || cell.pinned) {
          cell.candidateValue = finalText;
          cell.candidateStreamingText = finalText;
          cell.candidateHash = resolved.hash;
          cell.candidateTokens = estTokens;
          cell.state = 'conflict';
          this.#recordEvent('conflict-candidate-ready', cell.id, 'conflict', 'conflict', resolved.hash, estTokens, 'Generated candidate while preserving pinned value');
          return { status: 'conflict', text: finalText, hash: resolved.hash };
        }

        const prevOutput = cell.output;
        cell.output = finalText;
        cell.streamingText = '';
        cell.outputHash = resolved.hash;
        cell.estTokens = estTokens;
        cell.lastBackend = backend;
        cell.state = 'ready';
        this.#recordEvent('run-completed', cell.id, 'streaming', 'ready', resolved.hash, estTokens, `Completed via ${backend} (${estTokens} est. tokens)`);

        if (prevOutput !== finalText && !skipPropagate) {
          await this.#propagateFrom(cell.id);
        }
        return { status: 'completed', text: finalText, hash: resolved.hash };
      } catch (err) {
        const isAbort = abortController.signal.aborted || (err && typeof err === 'object' && 'name' in err && err.name === 'AbortError');
        if (isAbort) {
          return { status: 'aborted' };
        }
        const message = err instanceof Error ? err.message : String(err);
        cell.state = 'error';
        cell.error = message;
        this.#recordEvent('run-error', cell.id, 'streaming', 'error', resolved.hash, 0, message);
        return { status: 'error', error: message };
      } finally {
        if (cell.activeRun && cell.activeRun.runId === runId) {
          cell.activeRun = null;
        }
        if (cell.queuedRuns.length > 0 && !cell.frozen && this.cells.has(cell.id)) {
          const next = cell.queuedRuns.shift();
          if (next) {
            void this.#executeCell(cell, next.resolved, next.options);
          }
        }
      }
    })();

    cell.activeRun = { abortController, runId, promise: runPromise };
    this.inFlightPromises.add(runPromise);
    runPromise.finally(() => {
      this.inFlightPromises.delete(runPromise);
    });
    return runPromise;
  }

  /**
   * @param {any} cell
   */
  #resolveCellPrompt(cell) {
    /** @type {Record<string, string>} */
    const lookup = {};
    for (const [k, v] of this.inputs.entries()) {
      lookup[k] = v;
    }
    for (const [id, other] of this.cells.entries()) {
      lookup[id] = other.output || '';
    }
    if (this.collection) {
      lookup[this.collection.id] = this.collection.rollup.summaryText;
      lookup.matrix = this.collection.rollup.summaryText;
      lookup.featureMatrix = this.collection.rollup.summaryText;
    }
    const prompt = resolvePromptTemplate(cell.template, lookup);
    const hash = hashPromptConfig(prompt, {
      model: cell.model,
      systemPrompt: cell.systemPrompt,
    });
    return { prompt, hash };
  }

  /**
   * Mark any cells participating in a cycle with state='error' and clear stale cycle errors when resolved.
   * @returns {{ hasCycle: boolean, cycles: string[][], cyclicCellIds: string[] }}
   */
  #checkAndMarkCycles() {
    const info = this.detectCycles();
    const cyclicSet = new Set(info.cyclicCellIds);

    for (const [id, cell] of this.cells.entries()) {
      if (cyclicSet.has(id)) {
        const matchingCycle = info.cycles.find((c) => c.includes(id)) || [id];
        const msg = `Cyclic watch dependency detected: ${matchingCycle.join(' -> ')}`;
        const alreadyMarked = cell.state === 'error' && cell.error === msg;
        if (cell.debounceTimer !== null) {
          clearTimeout(cell.debounceTimer);
          cell.debounceTimer = null;
        }
        if (cell.activeRun) {
          cell.activeRun.abortController.abort('cycle-detected');
          cell.activeRun = null;
        }
        cell.queuedRuns.length = 0;
        const prevState = cell.state;
        cell.state = 'error';
        cell.error = msg;
        if (!alreadyMarked) {
          this.#recordEvent('cycle-detected', id, prevState, 'error', '', 0, msg);
        }
      } else if (cell.state === 'error' && cell.error.startsWith('Cyclic watch dependency detected:')) {
        cell.error = '';
        cell.state = cell.frozen ? 'frozen' : cell.pinned ? 'pinned' : cell.output ? 'ready' : 'idle';
      }
    }

    return info;
  }

  /**
   * Compute topological evaluation order across registered cells.
   * @returns {string[]}
   */
  #topologicalOrder() {
    const visited = new Set();
    const visiting = new Set();
    /** @type {string[]} */
    const order = [];

    /** @param {string} id */
    const visit = (id) => {
      if (visited.has(id) || visiting.has(id)) return;
      const cell = this.cells.get(id);
      if (!cell) return;
      visiting.add(id);
      for (const dep of cell.deps) {
        if (this.cells.has(dep)) {
          visit(dep);
        }
      }
      visiting.delete(id);
      visited.add(id);
      order.push(id);
    };

    for (const id of this.cells.keys()) {
      visit(id);
    }
    return order;
  }

  /**
   * @param {any} cell
   */
  #serializeCell(cell) {
    return {
      id: cell.id,
      label: cell.label,
      template: cell.template,
      deps: [...cell.deps],
      mode: cell.mode,
      policy: cell.policy,
      debounceMs: cell.debounceMs,
      model: cell.model,
      systemPrompt: cell.systemPrompt,
      state: cell.state,
      output: cell.output,
      streamingText: cell.streamingText,
      outputHash: cell.outputHash,
      pendingPrompt: cell.pendingPrompt,
      pendingHash: cell.pendingHash,
      pendingInputTokens: cell.pendingInputTokens,
      lastBackend: cell.lastBackend,
      estTokens: cell.estTokens,
      cacheStatus: cell.cacheStatus,
      pinned: cell.pinned,
      pinnedValue: cell.pinnedValue,
      baseHash: cell.baseHash,
      candidateValue: cell.candidateValue,
      candidateStreamingText: cell.candidateStreamingText,
      candidateHash: cell.candidateHash,
      candidateTokens: cell.candidateTokens,
      frozen: cell.frozen,
      upstreamDrifted: cell.upstreamDrifted,
      blockedInvalidations: cell.blockedInvalidations,
      runCount: cell.runCount,
      error: cell.error,
      isBusy: Boolean(cell.activeRun),
      queuedCount: cell.queuedRuns.length,
    };
  }

  /**
   * @param {string} type
   * @param {string} cellId
   * @param {string} prevState
   * @param {string} nextState
   * @param {string} hash
   * @param {number} estTokens
   * @param {string} detail
   */
  #recordEvent(type, cellId, prevState, nextState, hash, estTokens, detail) {
    const entry = {
      seq: this.seq++,
      ts: new Date().toISOString(),
      type,
      cellId,
      prevState,
      nextState,
      hash,
      estTokens,
      detail,
      snapshot: this.snapshot(),
    };
    this.eventLog.push(entry);
    if (this.eventLog.length > this.maxEvents) {
      this.eventLog.shift();
    }
    this.#emit(entry);
  }

  /**
   * @param {any} payload
   */
  #emit(payload) {
    for (const listener of this.listeners) {
      listener(payload);
    }
  }
}
