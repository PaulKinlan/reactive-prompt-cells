import {
  CellGraphEngine,
  KeyedCollectionIVM,
  PromptCache,
  estimateTokens,
  runRaceBaselineComparator,
} from './lib/cell-engine.js';
import { AiPromptElement } from './lib/ai-prompt-element.js';
import { highlightElement } from './lib/syntax-highlight.js';

const CELL_IDS = [
  'cell-outline',
  'cell-draft',
  'cell-brief',
  'cell-social',
  'cell-faq',
  'cell-audit',
  'cell-surface-summary',
];

const SIMPLE_CELL_IDS = new Set([
  'cell-outline',
  'cell-draft',
  'cell-surface-summary',
  'ephemeral-probe',
  'race-naive',
  'race-controlled',
]);

/** @type {string[]} */
const wireEntries = [];
const MAX_WIRE_ENTRIES = 60;

/** @type {{ mode: 'auto' | 'builtin' | 'worker', availability: string, lastActiveSignal: AbortSignal | null }} */
const runtimeState = {
  mode: 'auto',
  availability: 'checking',
  lastActiveSignal: null,
};

/** @type {number | null} */
let timeTravelIndex = null;
let rowIdCounter = 4;

function initEmbedModeAndHeightBridge() {
  const params = new URLSearchParams(window.location.search);
  const isEmbedded = params.get('embed') === '1' || window.self !== window.top;
  if (isEmbedded) {
    document.documentElement.dataset.embed = '1';
  }

  if (window.parent && window.parent !== window) {
    let rafId = 0;
    let lastSentHeight = 0;

    const emitHeight = () => {
      rafId = 0;
      const height = Math.ceil(document.documentElement.scrollHeight);
      if (height > 0 && height !== lastSentHeight) {
        lastSentHeight = height;
        window.parent.postMessage({ type: 'aifocus:lab-height', height }, '*');
      }
    };

    const scheduleEmit = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(emitHeight);
    };

    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(scheduleEmit);
      ro.observe(document.documentElement);
      if (document.body) ro.observe(document.body);
    }
    window.addEventListener('resize', scheduleEmit, { passive: true });
    window.addEventListener('load', scheduleEmit, { passive: true });
    scheduleEmit();
  }
}

initEmbedModeAndHeightBridge();

/**
 * @param {string} direction
 * @param {string} summary
 * @param {string} [detail]
 */
function appendWireLog(direction, summary, detail = '') {
  const ts = new Date().toISOString().split('T')[1].replace('Z', '');
  const line = detail ? `[${ts}] ${direction} ${summary}\n  ${detail}` : `[${ts}] ${direction} ${summary}`;
  wireEntries.push(line);
  if (wireEntries.length > MAX_WIRE_ENTRIES) {
    wireEntries.shift();
  }
  const codeEl = document.getElementById('wire-log-code');
  const countEl = document.getElementById('wire-event-count');
  if (codeEl) {
    highlightElement(codeEl, wireEntries.join('\n'), 'wire');
  }
  if (countEl) {
    countEl.textContent = `${wireEntries.length} wire frames`;
  }
}

function readSharedStudioContext() {
  const product = /** @type {HTMLInputElement | null} */ (document.getElementById('studio-product'))?.value || '';
  const audience = /** @type {HTMLInputElement | null} */ (document.getElementById('studio-audience'))?.value || '';
  const budget = /** @type {HTMLInputElement | null} */ (document.getElementById('studio-budget'))?.value || '';
  const tone = /** @type {HTMLSelectElement | null} */ (document.getElementById('studio-tone'))?.value || '';
  return { product, audience, budget, tone };
}

/**
 * Scope context payload per tab/cell so Tab 2 #studio-tone never overwrites Tab 1 #tone.
 * @param {string} cellId
 * @returns {Record<string, string>}
 */
function readContextForCell(cellId) {
  if (SIMPLE_CELL_IDS.has(cellId)) {
    return {
      topic: /** @type {HTMLInputElement | null} */ (document.getElementById('topic'))?.value || '',
      tone: /** @type {HTMLSelectElement | null} */ (document.getElementById('tone'))?.value || '',
    };
  }
  return {
    ...readSharedStudioContext(),
    matrix: engine.inputs.get('matrix') || '',
  };
}

async function detectBuiltInAI() {
  const statusEl = document.getElementById('builtin-ai-status');
  const lm = /** @type {any} */ (globalThis).LanguageModel;
  if (!lm || typeof lm.availability !== 'function') {
    runtimeState.availability = 'unavailable';
    if (statusEl) {
      statusEl.textContent = 'LanguageModel: unavailable -> /api/cell-run fallback';
      statusEl.setAttribute('data-tone', 'warn');
    }
    return;
  }

  try {
    const availability = await lm.availability();
    runtimeState.availability = String(availability || 'unavailable');
    if (statusEl) {
      if (runtimeState.availability === 'unavailable') {
        statusEl.textContent = 'LanguageModel: unavailable -> /api/cell-run fallback';
        statusEl.setAttribute('data-tone', 'warn');
      } else {
        statusEl.textContent = `LanguageModel: ${runtimeState.availability}`;
        statusEl.setAttribute('data-tone', 'ok');
      }
    }
  } catch {
    runtimeState.availability = 'unavailable';
    if (statusEl) {
      statusEl.textContent = 'LanguageModel: unavailable -> /api/cell-run fallback';
      statusEl.setAttribute('data-tone', 'warn');
    }
  }
}

/**
 * @param {{ cellId: string, prompt: string, hash: string, signal: AbortSignal, onChunk: (chunk: string, isCumulative?: boolean) => void }} ctx
 */
async function runWithBuiltInAI(ctx) {
  const lm = /** @type {any} */ (globalThis).LanguageModel;
  if (!lm || typeof lm.create !== 'function') {
    throw new Error('LanguageModel API unavailable');
  }
  const availability = await lm.availability();
  if (availability === 'unavailable') {
    throw new Error('LanguageModel unavailable on device');
  }

  appendWireLog('BROWSER-AI', `LanguageModel.create() for #${ctx.cellId}`, `hash=${ctx.hash}`);
  const session = await lm.create({
    initialPrompts: [
      {
        role: 'system',
        content: 'Respond concisely in plain technical text without markdown wrappers.',
      },
    ],
    /** @param {EventTarget} monitorTarget */
    monitor(monitorTarget) {
      monitorTarget.addEventListener('downloadprogress', (event) => {
        const pct = Math.round((/** @type {any} */ (event).loaded || 0) * 100);
        appendWireLog('BROWSER-AI', `Model download ${pct}%`);
      });
    },
  });

  try {
    const stream = session.promptStreaming(ctx.prompt, { signal: ctx.signal });
    let fullText = '';
    for await (const chunk of stream) {
      if (ctx.signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      fullText += chunk;
      ctx.onChunk(chunk, false);
    }
    const estTokens = estimateTokens(ctx.prompt) + estimateTokens(fullText);
    appendWireLog('BROWSER-AI', `Done #${ctx.cellId}`, `tokens=${estTokens}`);
    return {
      text: fullText,
      estTokens,
      backend: 'chrome-language-model',
    };
  } finally {
    session.destroy();
  }
}

/**
 * @param {{ cellId: string, prompt: string, hash: string, cell?: { mode?: string, policy?: string }, signal?: AbortSignal, onChunk: (chunk: string, isCumulative?: boolean) => void }} ctx
 * @param {{ delayMs?: number, context?: Record<string, string> }} [extra]
 */
async function runWithWorkerNdjson(ctx, extra = {}) {
  const payload = {
    cellId: ctx.cellId,
    prompt: ctx.prompt,
    resolvedPrompt: ctx.prompt,
    hash: ctx.hash,
    mode: ctx.cell?.mode || 'auto',
    policy: ctx.cell?.policy || 'switch',
    delayMs: typeof extra.delayMs === 'number' ? extra.delayMs : 18,
    context: {
      ...readContextForCell(ctx.cellId),
      ...(extra.context || {}),
    },
  };

  appendWireLog(
    'REQ ->',
    `POST /api/cell-run cell=${ctx.cellId}`,
    `hash=${ctx.hash} mode=${payload.mode} policy=${payload.policy} promptChars=${ctx.prompt.length}`
  );

  const response = await fetch('/api/cell-run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: ctx.signal,
  });

  const contentType = response.headers.get('content-type') || '';
  appendWireLog('RES <-', `${response.status} ${response.statusText}`, `content-type=${contentType}`);

  if (!response.ok || !response.body) {
    const errText = await response.text();
    throw new Error(`Worker error ${response.status}: ${errText}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finalText = '';
  let finalTokens = 0;
  let chunkCount = 0;

  try {
    while (true) {
      if (ctx.signal?.aborted) {
        await reader.cancel('aborted').catch(() => {});
        throw new DOMException('Aborted', 'AbortError');
      }
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        if (line) {
          const frame = JSON.parse(line);
          if (frame.type === 'chunk') {
            chunkCount += 1;
            finalText += frame.delta || '';
            ctx.onChunk(frame.delta || '', false);
          } else if (frame.type === 'done') {
            finalText = frame.text || finalText;
            finalTokens = frame.estTokens || estimateTokens(finalText);
            appendWireLog(
              'NDJSON',
              `done cell=${ctx.cellId} chunks=${chunkCount}`,
              `estTokens=${finalTokens} hash=${ctx.hash}`
            );
          }
        }
        newlineIdx = buffer.indexOf('\n');
      }
    }
  } catch (err) {
    if (ctx.signal?.aborted || (err && typeof err === 'object' && 'name' in err && err.name === 'AbortError')) {
      appendWireLog('ABORT', `AbortSignal aborted #${ctx.cellId}`, `reason=${String(ctx.signal?.reason || 'cancelled')}`);
    }
    throw err;
  }

  return {
    text: finalText,
    estTokens: finalTokens || estimateTokens(ctx.prompt) + estimateTokens(finalText),
    backend: 'worker-ndjson',
  };
}

/**
 * @param {{ cellId: string, prompt: string, hash: string, cell: any, signal: AbortSignal, onChunk: (chunk: string, isCumulative?: boolean) => void }} ctx
 */
async function unifiedRunner(ctx) {
  runtimeState.lastActiveSignal = ctx.signal;
  const preferBuiltIn =
    runtimeState.mode === 'builtin' ||
    (runtimeState.mode === 'auto' && runtimeState.availability !== 'unavailable');

  if (preferBuiltIn) {
    try {
      return await runWithBuiltInAI(ctx);
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      if (runtimeState.mode === 'builtin') {
        appendWireLog('FALLBACK', `LanguageModel unavailable; routing #${ctx.cellId} to /api/cell-run`);
      }
    }
  }
  return await runWithWorkerNdjson(ctx);
}

const cache = new PromptCache();
const engine = new CellGraphEngine({ runner: unifiedRunner, cache });

const collection = new KeyedCollectionIVM({
  id: 'matrix',
  cache,
  rowRunner: async ({ rowId, prompt, row, sharedContext, hash, signal }) => {
    appendWireLog(
      'IVM-ROW',
      `Recomputing ${rowId} (${row.fields.feature})`,
      `hash=${hash}`
    );
    return await runWithWorkerNdjson(
      {
        cellId: rowId,
        prompt,
        hash,
        cell: { mode: 'auto', policy: 'switch' },
        signal,
        onChunk: () => {},
      },
      {
        delayMs: 8,
        context: {
          ...sharedContext,
          feature: row.fields.feature || '',
          spec: row.fields.spec || '',
          priority: row.fields.priority || 'P1',
        },
      }
    );
  },
});

engine.attachCollection(collection);
AiPromptElement.setDefaultEngine(engine);

function hydrateCellCards() {
  const tpl = /** @type {HTMLTemplateElement | null} */ (document.getElementById('cell-card-template'));
  if (!tpl) return;

  const cards = Array.from(document.querySelectorAll('[data-cell-card]'));
  for (const card of cards) {
    const cellId = card.getAttribute('data-cell-id');
    if (!cellId) continue;
    const promptEl = card.querySelector('ai-prompt');
    if (!promptEl) continue;

    const title = card.getAttribute('data-cell-title') || cellId;
    const watch = card.getAttribute('data-cell-watch') || '';
    const pinLabel = card.getAttribute('data-pin-label') || 'Manual Edit';
    const conflictTitle = card.getAttribute('data-conflict-title') || `Conflict detected on ${title}`;
    const hasFreeze = card.getAttribute('data-has-freeze') === 'true';

    const frag = /** @type {DocumentFragment} */ (tpl.content.cloneNode(true));
    const head = frag.querySelector('.cell-card-head');
    const pinEditor = frag.querySelector('[data-slot="pin-editor"]');
    const conflictBox = frag.querySelector('[data-slot="conflict-box"]');

    const titleEl = frag.querySelector('[data-slot="title"]');
    if (titleEl) titleEl.textContent = title;
    const watchEl = frag.querySelector('[data-slot="watch"]');
    if (watchEl) watchEl.textContent = watch;
    const watchWrap = frag.querySelector('[data-slot="watch-wrap"]');
    if (watchWrap instanceof HTMLElement && !watch) watchWrap.hidden = true;

    const stateBadge = frag.querySelector('[data-slot="state-badge"]');
    if (stateBadge) {
      stateBadge.id = `badge-${cellId}-state`;
      const initMode = promptEl.getAttribute('mode') === 'frozen' ? 'frozen' : 'idle';
      stateBadge.setAttribute('data-state', initMode);
      stateBadge.textContent = initMode;
    }

    const cacheBadge = frag.querySelector('[data-slot="cache-badge"]');
    if (cacheBadge) cacheBadge.id = `badge-${cellId}-cache`;

    const tokBadge = frag.querySelector('[data-slot="tokens-badge"]');
    if (tokBadge) tokBadge.id = `badge-${cellId}-tokens`;

    const freezeBtn = frag.querySelector('[data-slot="freeze-btn"]');
    if (freezeBtn instanceof HTMLButtonElement) {
      freezeBtn.id = `btn-toggle-freeze-${cellId.replace(/^cell-/, '')}`;
      freezeBtn.hidden = !hasFreeze;
    }

    const modeSel = /** @type {HTMLSelectElement | null} */ (frag.querySelector('[data-slot="mode-select"]'));
    if (modeSel) {
      modeSel.id = `ctrl-${cellId}-mode`;
      modeSel.setAttribute('aria-label', `Execution mode for ${title}`);
      const initMode = promptEl.getAttribute('mode') || 'auto';
      modeSel.value = initMode;
    }

    const policySel = /** @type {HTMLSelectElement | null} */ (frag.querySelector('[data-slot="policy-select"]'));
    if (policySel) {
      policySel.id = `ctrl-${cellId}-policy`;
      policySel.setAttribute('aria-label', `Concurrency policy for ${title}`);
      const initPolicy = promptEl.getAttribute('policy') || 'switch';
      policySel.value = initPolicy;
    }

    const runBtn = frag.querySelector('[data-slot="run-btn"]');
    if (runBtn) runBtn.id = `btn-run-${cellId}`;

    const pinBtn = frag.querySelector('[data-slot="pin-btn"]');
    if (pinBtn) pinBtn.id = `btn-pin-${cellId}`;

    if (pinEditor) {
      pinEditor.id = `pin-editor-${cellId}`;
      const labelEl = pinEditor.querySelector('[data-slot="pin-label"]');
      const labelTxt = pinEditor.querySelector('[data-slot="pin-label-text"]');
      const inputEl = pinEditor.querySelector('[data-slot="pin-input"]');
      const saveBtn = pinEditor.querySelector('[data-slot="save-pin-btn"]');
      const cancelBtn = pinEditor.querySelector('[data-slot="cancel-pin-btn"]');
      if (labelEl) labelEl.setAttribute('for', `pin-input-${cellId}`);
      if (labelTxt) labelTxt.textContent = pinLabel;
      if (inputEl) inputEl.id = `pin-input-${cellId}`;
      if (saveBtn) saveBtn.id = `btn-save-pin-${cellId}`;
      if (cancelBtn) cancelBtn.id = `btn-cancel-pin-${cellId}`;
    }

    if (conflictBox) {
      conflictBox.id = `conflict-${cellId}`;
      const cTitle = conflictBox.querySelector('[data-slot="conflict-title"]');
      const cPinned = conflictBox.querySelector('[data-slot="conflict-pinned"]');
      const cCand = conflictBox.querySelector('[data-slot="conflict-cand"]');
      const keepBtn = conflictBox.querySelector('[data-slot="keep-btn"]');
      const acceptBtn = conflictBox.querySelector('[data-slot="accept-btn"]');
      const mergeBtn = conflictBox.querySelector('[data-slot="merge-btn"]');
      if (cTitle) cTitle.textContent = conflictTitle;
      if (cPinned) cPinned.id = `conflict-pinned-${cellId}`;
      if (cCand) cCand.id = `conflict-cand-${cellId}`;
      if (keepBtn) keepBtn.id = `btn-keep-${cellId}`;
      if (acceptBtn) acceptBtn.id = `btn-accept-${cellId}`;
      if (mergeBtn) mergeBtn.id = `btn-merge-${cellId}`;
    }

    if (head) card.insertBefore(head, promptEl);
    if (pinEditor) card.appendChild(pinEditor);
    if (conflictBox) card.appendChild(conflictBox);
  }
}

function bindTabInterface() {
  const tabs = /** @type {HTMLButtonElement[]} */ (Array.from(document.querySelectorAll('[role="tab"]')));
  /** @param {HTMLButtonElement} targetTab */
  const selectTab = (targetTab) => {
    for (const tab of tabs) {
      const selected = tab === targetTab;
      tab.setAttribute('aria-selected', selected ? 'true' : 'false');
      tab.tabIndex = selected ? 0 : -1;
      const panelId = tab.getAttribute('aria-controls');
      const panel = panelId ? document.getElementById(panelId) : null;
      if (panel) {
        panel.hidden = !selected;
      }
    }
  };

  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i];
    tab.addEventListener('click', () => selectTab(tab));
    tab.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault();
        const dir = event.key === 'ArrowRight' ? 1 : -1;
        const next = tabs[(i + dir + tabs.length) % tabs.length];
        selectTab(next);
        next.focus();
      }
    });
  }

  return selectTab;
}

/** @param {import('./lib/cell-engine.js').CellSnapshot} cell */
function renderCellCardUI(cell) {
  const card = document.getElementById(`card-${cell.id}`);
  if (card) {
    card.setAttribute('data-cell-state', cell.state);
  }

  const stateBadge = document.getElementById(`badge-${cell.id}-state`);
  if (stateBadge) {
    stateBadge.textContent = cell.state;
    stateBadge.setAttribute('data-state', cell.state);
  }

  const cacheBadge = document.getElementById(`badge-${cell.id}-cache`);
  if (cacheBadge) {
    cacheBadge.textContent = `cache: ${cell.cacheStatus}`;
    cacheBadge.setAttribute('data-tone', cell.cacheStatus === 'hit' ? 'ok' : '');
  }

  const tokBadge = document.getElementById(`badge-${cell.id}-tokens`);
  if (tokBadge) {
    const tok = cell.estTokens || cell.pendingInputTokens || 0;
    tokBadge.textContent = `${tok} tok`;
  }

  const modeSel = /** @type {HTMLSelectElement | null} */ (document.getElementById(`ctrl-${cell.id}-mode`));
  if (modeSel && modeSel.value !== cell.mode) {
    modeSel.value = cell.mode;
  }

  const policySel = /** @type {HTMLSelectElement | null} */ (document.getElementById(`ctrl-${cell.id}-policy`));
  if (policySel && policySel.value !== cell.policy) {
    policySel.value = cell.policy;
  }

  const runBtn = /** @type {HTMLButtonElement | null} */ (document.getElementById(`btn-run-${cell.id}`));
  if (runBtn) {
    if (cell.isBusy) {
      runBtn.textContent = 'Abort';
    } else if (cell.mode === 'manual' && cell.state === 'stale') {
      runBtn.textContent = `Run (~${cell.pendingInputTokens} est. tokens)`;
    } else {
      runBtn.textContent = 'Run';
    }
  }

  if (cell.id === 'cell-audit') {
    const freezeBtn = document.getElementById('btn-toggle-freeze-audit');
    if (freezeBtn) {
      freezeBtn.textContent = cell.frozen
        ? `Unfreeze (${cell.blockedInvalidations} blocked)`
        : 'Freeze';
    }
  }

  const conflictBox = document.getElementById(`conflict-${cell.id}`);
  if (conflictBox) {
    const hasConflict = cell.state === 'conflict';
    conflictBox.hidden = !hasConflict;
    if (hasConflict) {
      const pinnedEl = document.getElementById(`conflict-pinned-${cell.id}`);
      const candEl = document.getElementById(`conflict-cand-${cell.id}`);
      if (pinnedEl) pinnedEl.textContent = cell.pinnedValue || cell.output;
      if (candEl) {
        candEl.textContent =
          cell.candidateValue ||
          cell.candidateStreamingText ||
          '(Click Run to generate candidate for updated upstream prompt)';
      }
    }
  }
}

function renderDomAttributeInspector() {
  const tbody = document.getElementById('dom-inspector-tbody');
  const snapshotCode = document.getElementById('dom-snapshot-code');
  const simpleIds = ['cell-outline', 'cell-draft'];

  if (tbody) {
    const rows = [];
    for (const id of simpleIds) {
      const el = /** @type {AiPromptElement | null} */ (document.getElementById(id));
      if (!el || typeof el.inspectAttributes !== 'function') continue;
      const attrs = el.inspectAttributes();
      const tr = document.createElement('tr');
      const cols = [
        attrs.id,
        attrs['data-state'],
        attrs['aria-busy'],
        attrs.mode,
        attrs.policy,
        attrs.watch,
        attrs['data-hash'] ? attrs['data-hash'].slice(0, 14) : '-',
        attrs['data-cache'],
        attrs['data-listeners'],
      ];
      for (let i = 0; i < cols.length; i++) {
        const td = document.createElement('td');
        if (i === 1) {
          const span = document.createElement('span');
          span.className = 'badge';
          span.setAttribute('data-state', cols[i]);
          span.textContent = cols[i];
          td.appendChild(span);
        } else {
          const code = document.createElement('code');
          code.textContent = cols[i];
          td.appendChild(code);
        }
        tr.appendChild(td);
      }
      rows.push(tr);
    }
    tbody.replaceChildren(...rows);
  }

  if (snapshotCode) {
    const lines = [];
    for (const id of CELL_IDS) {
      const el = /** @type {AiPromptElement | null} */ (document.getElementById(id));
      if (!el || typeof el.inspectAttributes !== 'function') continue;
      const a = el.inspectAttributes();
      lines.push(
        `<ai-prompt id="${a.id}" watch="${a.watch}" mode="${a.mode}" policy="${a.policy}" data-state="${a['data-state']}" aria-busy="${a['aria-busy']}" data-cache="${a['data-cache']}" data-hash="${a['data-hash']}" data-listeners="${a['data-listeners']}">`
      );
    }
    highlightElement(snapshotCode, lines.join('\n'), 'js');
  }
}

function renderCacheInspector() {
  const codeEl = document.getElementById('cache-inspector-code');
  const countEl = document.getElementById('cache-inspector-count');
  const entries = cache.entries();
  if (countEl) {
    countEl.textContent = `${entries.length} entries`;
  }
  if (!codeEl) return;
  if (entries.length === 0) {
    codeEl.textContent = 'Cache is empty.';
    return;
  }
  const lines = entries.map(
    (e) =>
      `${e.hash} | hits=${e.hitCount} | tokens=${e.estTokens} | backend=${e.backend}\n  prompt: ${e.resolvedPrompt.replace(/\n/g, ' \\n ').slice(0, 120)}`
  );
  highlightElement(codeEl, lines.join('\n'), 'wire');
}

/** @param {import('./lib/cell-engine.js').GraphSnapshot} snap */
function renderMinimap(snap) {
  const studioCellIds = ['cell-brief', 'cell-social', 'cell-faq', 'cell-audit'];
  for (const id of studioCellIds) {
    const cell = snap.cells[id];
    if (!cell) continue;
    const node = document.getElementById(`mini-${id}`);
    const sub = document.getElementById(`mini-${id}-sub`);
    if (node) node.setAttribute('data-state', cell.state);
    if (sub) {
      const hashShort = cell.outputHash ? cell.outputHash.slice(6, 12) : '------';
      sub.textContent = `${cell.mode} | ${cell.state} | #${hashShort}`;
    }
  }
  if (snap.collection) {
    const matrixSub = document.getElementById('mini-matrix-sub');
    const rollupSub = document.getElementById('mini-rollup-sub');
    const recomputed = snap.collection.rows.filter((r) => r.status === 'recomputed').length;
    if (matrixSub) {
      matrixSub.textContent = `${snap.collection.rows.length} rows | ${recomputed} recomputed`;
    }
    if (rollupSub) {
      rollupSub.textContent = `Rollup: ${snap.collection.rollup.computeCount} computes | ${snap.collection.rollup.totalEstTokens} tok`;
    }
  }
}

/** @param {import('./lib/cell-engine.js').GraphSnapshot} snap */
function renderTelemetry(snap) {
  /**
   * @param {string} id
   * @param {number | string} val
   */
  const setTxt = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = String(val);
  };
  setTxt('metric-runs', snap.metrics.runnerCalls);
  setTxt('metric-hits', snap.metrics.cacheHits);
  setTxt('metric-aborts', snap.metrics.abortedRuns);
  setTxt('metric-frozen', snap.metrics.frozenBlocks);
  setTxt('metric-listeners', AiPromptElement.totalActiveListeners);
  setTxt('metric-tokens', snap.metrics.totalEstTokens);
}

function renderScrubberControls() {
  const range = /** @type {HTMLInputElement | null} */ (document.getElementById('scrubber-range'));
  const posEl = document.getElementById('scrubber-pos');
  const detailEl = document.getElementById('scrubber-detail-code') || document.getElementById('scrubber-detail');
  const liveBtn = /** @type {HTMLButtonElement | null} */ (document.getElementById('btn-scrubber-live'));
  const total = engine.eventLog.length;

  if (range) {
    range.max = String(Math.max(0, total - 1));
    if (timeTravelIndex === null) {
      range.value = String(Math.max(0, total - 1));
    }
  }

  const activeIdx = timeTravelIndex === null ? Math.max(0, total - 1) : timeTravelIndex;
  if (liveBtn) {
    liveBtn.disabled = timeTravelIndex === null;
  }

  if (total === 0) {
    if (posEl) posEl.textContent = 'Live (0 / 0)';
    return;
  }

  const evt = engine.eventLog[activeIdx];
  if (posEl) {
    posEl.textContent = timeTravelIndex === null
      ? `Live (${activeIdx + 1} / ${total})`
      : `Time-Travel (${activeIdx + 1} / ${total})`;
  }

  if (detailEl && evt) {
    const summaryCells = Object.values(evt.snapshot.cells)
      .map((c) => `  - ${c.id}: state=${c.state} mode=${c.mode} cache=${c.cacheStatus} hash=${c.outputHash || '-'}`)
      .join('\n');
    highlightElement(
      detailEl,
      `seq #${evt.seq} | ${evt.type} | target=${evt.cellId} (${evt.prevState} -> ${evt.nextState})\n` +
        `detail: ${evt.detail}\n` +
        `metrics: runs=${evt.snapshot.metrics.runnerCalls} hits=${evt.snapshot.metrics.cacheHits} aborts=${evt.snapshot.metrics.abortedRuns}\n` +
        `cells:\n${summaryCells}`,
      'wire'
    );
  }

  if (timeTravelIndex !== null && evt) {
    renderMinimap(evt.snapshot);
  }
}

function renderAllViews() {
  const snap = engine.snapshot();
  for (const id of CELL_IDS) {
    if (snap.cells[id]) {
      renderCellCardUI(snap.cells[id]);
    }
  }
  renderDomAttributeInspector();
  renderCacheInspector();
  renderTelemetry(snap);
  if (timeTravelIndex === null) {
    renderMinimap(snap);
  }
  renderScrubberControls();
}

function syncMatrixInput() {
  const summary = collection.rollup.summaryText;
  const matrixEl = /** @type {HTMLOutputElement | null} */ (document.getElementById('matrix'));
  if (matrixEl) {
    matrixEl.textContent = summary;
  }
  void engine.setInput('matrix', summary);
}

function renderIvmMatrix() {
  const tbody = document.getElementById('ivm-matrix-tbody');
  const snap = collection.snapshot();

  /**
   * @param {string} id
   * @param {string} text
   */
  const setText = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  setText('ivm-rollup-count', `${snap.rollup.rowCount} rows`);
  setText('ivm-rollup-computes', `${snap.rollup.computeCount} rollups`);
  setText('ivm-rollup-tokens', `${snap.rollup.totalEstTokens} est. tokens`);
  setText('ivm-rollup-hash', `hash: ${snap.rollup.rollupHash ? snap.rollup.rollupHash.slice(6, 14) : '-'}`);

  if (!tbody) return;
  const trNodes = [];

  for (const row of snap.rows) {
    const tr = document.createElement('tr');
    tr.className = 'ivm-row';
    tr.setAttribute('data-row-id', row.id);
    tr.setAttribute('data-row-status', row.status);

    // 1. Row Key
    const tdKey = document.createElement('td');
    const keyCode = document.createElement('code');
    keyCode.textContent = row.id;
    tdKey.appendChild(keyCode);

    // 2. Feature input
    const tdFeature = document.createElement('td');
    const featInput = document.createElement('input');
    featInput.type = 'text';
    featInput.className = 'text-input';
    featInput.value = row.fields.feature || '';
    featInput.setAttribute('aria-label', `Feature for ${row.id}`);
    featInput.addEventListener('change', async () => {
      await collection.updateRow(row.id, { feature: featInput.value }, readSharedStudioContext());
      renderIvmMatrix();
      syncMatrixInput();
      renderAllViews();
    });
    tdFeature.appendChild(featInput);

    // 3. Spec input
    const tdSpec = document.createElement('td');
    const specInput = document.createElement('input');
    specInput.type = 'text';
    specInput.className = 'text-input';
    specInput.value = row.fields.spec || '';
    specInput.setAttribute('aria-label', `Spec for ${row.id}`);
    specInput.addEventListener('change', async () => {
      await collection.updateRow(row.id, { spec: specInput.value }, readSharedStudioContext());
      renderIvmMatrix();
      syncMatrixInput();
      renderAllViews();
    });
    tdSpec.appendChild(specInput);

    // 4. Priority select
    const tdPrio = document.createElement('td');
    const prioSelect = document.createElement('select');
    prioSelect.className = 'compact-select';
    prioSelect.setAttribute('aria-label', `Priority for ${row.id}`);
    for (const p of ['P0', 'P1', 'P2']) {
      const opt = document.createElement('option');
      opt.value = p;
      opt.textContent = p;
      if ((row.fields.priority || 'P1') === p) opt.selected = true;
      prioSelect.appendChild(opt);
    }
    prioSelect.addEventListener('change', async () => {
      await collection.updateRow(row.id, { priority: prioSelect.value }, readSharedStudioContext());
      renderIvmMatrix();
      syncMatrixInput();
      renderAllViews();
    });
    tdPrio.appendChild(prioSelect);

    // 5. Hash
    const tdHash = document.createElement('td');
    const hashCode = document.createElement('code');
    hashCode.textContent = row.hash ? row.hash.slice(6, 14) : '-';
    tdHash.appendChild(hashCode);

    // 6. Runs
    const tdRuns = document.createElement('td');
    const runsCode = document.createElement('code');
    runsCode.textContent = String(row.computeCount);
    tdRuns.appendChild(runsCode);

    // 7. Status badge
    const tdStatus = document.createElement('td');
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.setAttribute('data-status', row.status);
    badge.textContent = row.status;
    tdStatus.appendChild(badge);

    // 8. Output preview
    const tdOutput = document.createElement('td');
    tdOutput.className = 'small-note';
    tdOutput.textContent = row.output ? row.output.slice(0, 72) : '';

    // 9. Delete action
    const tdAct = document.createElement('td');
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-danger';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', () => {
      collection.removeRow(row.id);
      renderIvmMatrix();
      syncMatrixInput();
      renderAllViews();
    });
    tdAct.appendChild(delBtn);

    for (const td of [tdKey, tdFeature, tdSpec, tdPrio, tdHash, tdRuns, tdStatus, tdOutput, tdAct]) {
      tr.appendChild(td);
    }
    trNodes.push(tr);
  }

  tbody.replaceChildren(...trNodes);
}

function wireCellControls() {
  for (const id of CELL_IDS) {
    const modeSel = /** @type {HTMLSelectElement | null} */ (document.getElementById(`ctrl-${id}-mode`));
    const policySel = /** @type {HTMLSelectElement | null} */ (document.getElementById(`ctrl-${id}-policy`));
    const runBtn = document.getElementById(`btn-run-${id}`);
    const pinBtn = document.getElementById(`btn-pin-${id}`);
    const pinEditor = document.getElementById(`pin-editor-${id}`);
    const pinInput = /** @type {HTMLTextAreaElement | null} */ (document.getElementById(`pin-input-${id}`));
    const savePinBtn = document.getElementById(`btn-save-pin-${id}`);
    const cancelPinBtn = document.getElementById(`btn-cancel-pin-${id}`);
    const keepBtn = document.getElementById(`btn-keep-${id}`);
    const acceptBtn = document.getElementById(`btn-accept-${id}`);
    const mergeBtn = document.getElementById(`btn-merge-${id}`);

    modeSel?.addEventListener('change', () => {
      void engine.setCellMode(id, /** @type {any} */ (modeSel.value));
    });

    policySel?.addEventListener('change', () => {
      engine.setCellPolicy(id, /** @type {any} */ (policySel.value));
    });

    runBtn?.addEventListener('click', () => {
      const snap = engine.getCell(id);
      if (snap?.isBusy) {
        engine.abortCell(id, 'user-clicked-abort');
      } else {
        void engine.runCell(id, { force: snap?.state === 'ready' });
      }
    });

    pinBtn?.addEventListener('click', () => {
      const snap = engine.getCell(id);
      if (pinEditor && pinInput) {
        pinInput.value = snap?.output || '';
        pinEditor.hidden = !pinEditor.hidden;
      }
    });

    savePinBtn?.addEventListener('click', async () => {
      if (!pinEditor || !pinInput) return;
      await engine.pinOutput(id, pinInput.value);
      pinEditor.hidden = true;
    });

    cancelPinBtn?.addEventListener('click', () => {
      if (pinEditor) pinEditor.hidden = true;
    });

    keepBtn?.addEventListener('click', () => {
      void engine.resolveConflict(id, 'keepPinned');
    });

    acceptBtn?.addEventListener('click', () => {
      void engine.resolveConflict(id, 'acceptCandidate');
    });

    mergeBtn?.addEventListener('click', () => {
      void engine.resolveConflict(id, 'mergeCandidate');
    });
  }

  const freezeAuditBtn = document.getElementById('btn-toggle-freeze-audit');
  freezeAuditBtn?.addEventListener('click', () => {
    void engine.setFrozen('cell-audit');
  });
}

/**
 * @param {string} label
 * @param {boolean} passed
 * @param {string} detail
 */
function appendTestResult(label, passed, detail) {
  const list = document.getElementById('simple-test-log');
  if (!list) return;
  const li = document.createElement('li');
  li.setAttribute('data-pass', passed ? 'true' : 'false');
  li.textContent = `${passed ? 'PASS' : 'FAIL'} | ${label}: ${detail}`;
  list.insertBefore(li, list.firstChild);
}

async function runMutateUpstreamTest() {
  const topicEl = /** @type {HTMLInputElement | null} */ (document.getElementById('topic'));
  if (!topicEl) return;

  await engine.unpinCell('cell-outline');
  await engine.unpinCell('cell-draft');
  await engine.setCellMode('cell-outline', 'auto');
  await engine.setCellMode('cell-draft', 'auto');
  await engine.whenIdle();

  const initialTopic = topicEl.value;
  const altTopic = initialTopic === 'Zero-Copy Edge Streams'
    ? 'Declarative Prompt Cells'
    : 'Zero-Copy Edge Streams';

  topicEl.value = altTopic;
  await engine.setInput('topic', altTopic);
  await engine.whenIdle();

  const callsBeforeRevert = engine.metrics.runnerCalls;
  const hitsBeforeRevert = engine.metrics.cacheHits;

  topicEl.value = initialTopic;
  await engine.setInput('topic', initialTopic);
  await engine.whenIdle();

  const outline = engine.getCell('cell-outline');
  const passed =
    engine.metrics.runnerCalls === callsBeforeRevert &&
    engine.metrics.cacheHits > hitsBeforeRevert &&
    outline?.cacheStatus === 'hit';

  appendTestResult(
    'Mutate Upstream + Cache Hit',
    Boolean(passed),
    `reverted to "${initialTopic}" -> runnerCalls=${engine.metrics.runnerCalls} (unchanged), cacheHits=${engine.metrics.cacheHits}, #cell-outline data-cache=${outline?.cacheStatus}`
  );
}

async function runPinConflictTest() {
  const topicEl = /** @type {HTMLInputElement | null} */ (document.getElementById('topic'));
  if (!topicEl) return;

  await engine.setCellMode('cell-outline', 'auto');
  await engine.pinOutput(
    'cell-outline',
    'Human-pinned outline:\n1. Explicit watch attributes.\n2. Bounded cost gates.'
  );

  const nextTopic = `Conflict Probe ${Date.now().toString(36).slice(-4)}`;
  topicEl.value = nextTopic;
  await engine.setInput('topic', nextTopic);
  await engine.whenIdle();

  const outline = engine.getCell('cell-outline');
  const passed =
    outline?.state === 'conflict' &&
    outline.pinnedValue.includes('Human-pinned outline') &&
    Boolean(outline.candidateValue);

  appendTestResult(
    'Pin Cell & Trigger Conflict',
    Boolean(passed),
    `#cell-outline state=${outline?.state}, output kept pinnedValue, candidateValue populated (${outline?.candidateValue.length || 0} chars)`
  );
}

async function runFreezeTest() {
  const topicEl = /** @type {HTMLInputElement | null} */ (document.getElementById('topic'));
  if (!topicEl) return;

  await engine.setFrozen('cell-outline', true);
  const beforeCalls = engine.metrics.runnerCalls;
  const beforeOut = engine.getCell('cell-outline')?.output || '';

  const frozenTopic = `Frozen Input ${Date.now().toString(36).slice(-4)}`;
  topicEl.value = frozenTopic;
  await engine.setInput('topic', frozenTopic);
  await engine.whenIdle();

  const outline = engine.getCell('cell-outline');
  const passed =
    outline?.state === 'frozen' &&
    outline.output === beforeOut &&
    engine.metrics.runnerCalls === beforeCalls &&
    outline.blockedInvalidations > 0;

  appendTestResult(
    'Freeze Cell',
    Boolean(passed),
    `#cell-outline data-state=${outline?.state}, blockedInvalidations=${outline?.blockedInvalidations}, runnerCalls unchanged at ${beforeCalls}`
  );
}

async function runManualGateTest() {
  const topicEl = /** @type {HTMLInputElement | null} */ (document.getElementById('topic'));
  if (!topicEl) return;

  await engine.setFrozen('cell-outline', false);
  await engine.unpinCell('cell-outline');
  await engine.setCellMode('cell-outline', 'auto');
  await engine.setCellMode('cell-draft', 'manual');
  await engine.whenIdle();

  const draftRunsBefore = engine.getCell('cell-draft')?.runCount || 0;
  const nextTopic = `Manual Gate Topic ${Date.now().toString(36).slice(-4)}`;
  topicEl.value = nextTopic;
  await engine.setInput('topic', nextTopic);
  await engine.whenIdle();

  const draft = engine.getCell('cell-draft');
  const passed =
    draft?.state === 'stale' &&
    draft.runCount === draftRunsBefore;

  appendTestResult(
    'Manual Gate Mode',
    Boolean(passed),
    `#cell-draft data-state=${draft?.state}, pendingInputTokens=${draft?.pendingInputTokens}, runCount unchanged (${draftRunsBefore})`
  );
}

async function runDisconnectLeakTest() {
  const host = document.getElementById('ephemeral-host');
  if (!host) return;
  host.replaceChildren();

  const probe = /** @type {AiPromptElement} */ (document.createElement('ai-prompt'));
  probe.setAttribute('id', 'ephemeral-probe');
  probe.setAttribute('watch', '#topic, #tone');
  probe.setAttribute('mode', 'manual');
  probe.setAttribute('policy', 'switch');
  probe.setAttribute('prompt', 'Ephemeral probe: {{topic}} / {{tone}}');

  host.appendChild(probe);
  probe.connectEngine(engine);

  const listenersWhileMounted = probe.activeListenerCount;
  // Trigger an active streaming run, then disconnect mid-flight.
  const runPromise = probe.run({ force: true });
  await new Promise((r) => setTimeout(r, 15));
  const capturedSignal = runtimeState.lastActiveSignal;

  probe.remove();
  await runPromise.catch(() => {});
  engine.unregisterCell('ephemeral-probe');

  const listenersAfterDisconnect = probe.activeListenerCount;
  const attrListeners = probe.getAttribute('data-listeners');
  const signalAborted = Boolean(capturedSignal?.aborted);
  const passed = listenersWhileMounted > 0 && listenersAfterDisconnect === 0 && attrListeners === '0' && signalAborted;

  appendTestResult(
    'Disconnect & Verify 0 Leaks',
    passed,
    `mounted listeners=${listenersWhileMounted} -> disconnected listeners=${listenersAfterDisconnect}, data-listeners=${attrListeners}, AbortSignal.aborted=${signalAborted}`
  );
}

async function runCycleProbeTest() {
  const host = document.getElementById('ephemeral-host');
  if (!host) return;
  host.replaceChildren();

  const cellA = /** @type {AiPromptElement} */ (document.createElement('ai-prompt'));
  cellA.setAttribute('id', 'cycle-probe-a');
  cellA.setAttribute('watch', '#cycle-probe-b');
  cellA.setAttribute('mode', 'auto');
  cellA.setAttribute('prompt', 'A depends on {{cycle-probe-b}}');

  const cellB = /** @type {AiPromptElement} */ (document.createElement('ai-prompt'));
  cellB.setAttribute('id', 'cycle-probe-b');
  cellB.setAttribute('watch', '#cycle-probe-a');
  cellB.setAttribute('mode', 'auto');
  cellB.setAttribute('prompt', 'B depends on {{cycle-probe-a}}');

  host.appendChild(cellA);
  host.appendChild(cellB);
  cellA.connectEngine(engine, document);
  cellB.connectEngine(engine, document);

  const cycleInfo = engine.detectCycles();
  const stateA = cellA.getAttribute('data-state');
  const stateB = cellB.getAttribute('data-state');
  const passed =
    cycleInfo.hasCycle &&
    stateA === 'error' &&
    stateB === 'error';

  appendTestResult(
    'Cycle Detection Guard',
    passed,
    `hasCycle=${cycleInfo.hasCycle}, cycle=${cycleInfo.cycles.map((c) => c.join(' -> ')).join('; ')}, states=(${stateA}, ${stateB})`
  );

  cellA.remove();
  cellB.remove();
  engine.unregisterCell('cycle-probe-a');
  engine.unregisterCell('cycle-probe-b');
  renderAllViews();
}

function wireFormDataInspector() {
  const form = /** @type {HTMLFormElement | null} */ (document.getElementById('cell-form-demo'));
  const preview = document.getElementById('form-data-preview');
  if (!form || !preview) return;

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const data = new FormData(form);
    const lines = ['new FormData(#cell-form-demo) entries (ElementInternals formAssociated=true):'];
    for (const [key, value] of data.entries()) {
      const text = String(value).replace(/\s+/g, ' ').trim();
      lines.push(`  ${key} = "${text.slice(0, 120)}${text.length > 120 ? '...' : ''}"`);
    }
    preview.textContent = lines.join('\n');
    preview.hidden = false;
  });
}

/**
 * @param {Array<{ rev: number, text: string, delayMs: number }>} revisions
 * @param {number} dispatchSpacingMs
 */
async function runRaceExperiment(revisions, dispatchSpacingMs) {
  const naiveOut = document.getElementById('race-naive-output');
  const ctrlOut = document.getElementById('race-ctrl-output');
  const naiveLogEl = document.getElementById('race-naive-log');
  const ctrlLogEl = document.getElementById('race-ctrl-log');
  const naiveBadge = document.getElementById('race-naive-badge');
  const ctrlBadge = document.getElementById('race-ctrl-badge');
  const surfaceEl = document.getElementById('topic-surface');

  /** @type {string[]} */
  const naiveLines = [];
  /** @type {string[]} */
  const ctrlLines = [];

  if (naiveBadge) {
    naiveBadge.textContent = 'running';
    naiveBadge.setAttribute('data-tone', 'warn');
  }
  if (ctrlBadge) {
    ctrlBadge.textContent = 'running';
    ctrlBadge.setAttribute('data-tone', 'accent');
  }

  const tone = /** @type {HTMLSelectElement | null} */ (document.getElementById('tone'))?.value || 'concise technical';
  const result = await runRaceBaselineComparator({
    revisions,
    dispatchSpacingMs,
    onProgress: (ev) => {
      if (ev.side === 'naive') {
        if (ev.kind === 'start' && surfaceEl && ev.text) {
          surfaceEl.textContent = ev.text;
        }
        naiveLines.push(`[rev ${ev.rev}] ${ev.kind}${ev.text ? ` -> ${ev.text.slice(0, 72)}` : ''}`);
        if (naiveLogEl) highlightElement(naiveLogEl, naiveLines.join('\n'), 'wire');
        if ((ev.kind === 'write' || ev.kind === 'stale-write') && naiveOut && ev.text) {
          naiveOut.textContent = ev.text;
        }
      } else {
        ctrlLines.push(`[rev ${ev.rev}] ${ev.kind}${ev.text ? ` -> ${ev.text.slice(0, 72)}` : ''}`);
        if (ctrlLogEl) highlightElement(ctrlLogEl, ctrlLines.join('\n'), 'wire');
        if (ev.kind === 'write' && ctrlOut && ev.text) {
          ctrlOut.textContent = ev.text;
        }
      }
    },
    executeStep: async ({ side, rev, text, delayMs, signal }) => {
      const cellId = side === 'naive' ? 'race-naive' : 'race-controlled';
      const prompt = `Revision: rev-${rev}\nSurface: ${text}\nTone: ${tone}`;
      const res = await runWithWorkerNdjson(
        {
          cellId,
          prompt,
          hash: `race-${side}-${rev}`,
          cell: { mode: 'auto', policy: side === 'naive' ? 'exhaust' : 'switch' },
          signal,
          onChunk: () => {},
        },
        { delayMs }
      );
      return res.text;
    },
  });

  /**
   * @param {string} id
   * @param {number} value
   */
  const setMetric = (id, value) => {
    const el = document.getElementById(id);
    if (el) el.textContent = String(value);
  };
  setMetric('race-naive-reqs', result.naive.requestsStarted);
  setMetric('race-naive-stale', result.naive.staleWrites);
  setMetric('race-ctrl-aborts', result.controlled.abortsIssued);
  setMetric('race-ctrl-stale', result.controlled.staleWrites);
  setMetric('race-avoided', result.controlled.staleWritesAvoided);

  if (naiveBadge) {
    naiveBadge.textContent =
      result.naive.staleWrites > 0
        ? `STALE OVERWRITE (${result.naive.staleWrites})`
        : `settled rev-${result.naive.finalRev}`;
    naiveBadge.setAttribute('data-tone', result.naive.staleWrites > 0 ? 'danger' : 'ok');
  }
  if (ctrlBadge) {
    ctrlBadge.textContent = `CLEAN rev-${result.controlled.finalRev} (${result.controlled.abortsIssued} aborted)`;
    ctrlBadge.setAttribute('data-tone', result.controlled.staleWrites === 0 ? 'ok' : 'danger');
  }
}

/** @param {(tab: HTMLButtonElement) => void} selectTab */
function wireSimpleTestsAndQuickActions(selectTab) {
  document.getElementById('btn-test-mutate')?.addEventListener('click', () => {
    void runMutateUpstreamTest();
  });
  document.getElementById('btn-test-conflict')?.addEventListener('click', () => {
    void runPinConflictTest();
  });
  document.getElementById('btn-test-freeze')?.addEventListener('click', () => {
    void runFreezeTest();
  });
  document.getElementById('btn-test-manual')?.addEventListener('click', () => {
    void runManualGateTest();
  });
  document.getElementById('btn-test-cycle')?.addEventListener('click', () => {
    void runCycleProbeTest();
  });
  document.getElementById('btn-test-disconnect')?.addEventListener('click', () => {
    void runDisconnectLeakTest();
  });

  document.getElementById('btn-try-ivm-shortcut')?.addEventListener('click', () => {
    const studioTab = /** @type {HTMLButtonElement | null} */ (document.getElementById('tab-studio'));
    if (studioTab) selectTab(studioTab);
  });

  document.getElementById('btn-run-race')?.addEventListener('click', () => {
    void runRaceExperiment(
      [
        { rev: 1, text: 'Rev 1 (slow 110ms/chunk)', delayMs: 110 },
        { rev: 2, text: 'Rev 2 (medium 55ms/chunk)', delayMs: 55 },
        { rev: 3, text: 'Rev 3 (fast 6ms/chunk — newest edit)', delayMs: 6 },
      ],
      25
    );
  });

  document.getElementById('btn-run-abort-storm')?.addEventListener('click', () => {
    const revisions = Array.from({ length: 20 }, (_, idx) => {
      const rev = idx + 1;
      const delayMs = rev === 20 ? 5 : Math.max(18, 95 - rev * 3);
      return {
        rev,
        text: `Storm Edit #${rev}/20`,
        delayMs,
      };
    });
    void runRaceExperiment(revisions, 15);
  });

  document.getElementById('try-cache-hit')?.addEventListener('click', async () => {
    const simpleTab = /** @type {HTMLButtonElement | null} */ (document.getElementById('tab-simple'));
    if (simpleTab) selectTab(simpleTab);
    await runMutateUpstreamTest();
    document.getElementById('card-cell-outline')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });

  document.getElementById('try-pin-conflict')?.addEventListener('click', async () => {
    const simpleTab = /** @type {HTMLButtonElement | null} */ (document.getElementById('tab-simple'));
    if (simpleTab) selectTab(simpleTab);
    await runPinConflictTest();
    document.getElementById('conflict-cell-outline')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });

  document.getElementById('try-race-baseline')?.addEventListener('click', async () => {
    const raceTab = /** @type {HTMLButtonElement | null} */ (document.getElementById('tab-race'));
    if (raceTab) selectTab(raceTab);
    await runRaceExperiment(
      [
        { rev: 1, text: 'Rev 1 (slow 110ms/chunk)', delayMs: 110 },
        { rev: 2, text: 'Rev 2 (medium 55ms/chunk)', delayMs: 55 },
        { rev: 3, text: 'Rev 3 (fast 6ms/chunk — newest edit)', delayMs: 6 },
      ],
      25
    );
    document.getElementById('race-naive-output')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });

  document.getElementById('try-ivm-row')?.addEventListener('click', async () => {
    const studioTab = /** @type {HTMLButtonElement | null} */ (document.getElementById('tab-studio'));
    if (studioTab) selectTab(studioTab);
    await collection.updateRow(
      'row-2',
      {
        spec: `Cache hit skips inference on matching fnv64 hash (${new Date().toLocaleTimeString()})`,
      },
      readSharedStudioContext()
    );
    renderIvmMatrix();
    syncMatrixInput();
    renderAllViews();
    document.getElementById('ivm-matrix-tbody')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });
}

function wireStudioAndScrubberControls() {
  const sharedIds = ['studio-product', 'studio-audience', 'studio-budget', 'studio-tone'];
  for (const id of sharedIds) {
    const el = /** @type {HTMLInputElement | HTMLSelectElement | null} */ (document.getElementById(id));
    el?.addEventListener('change', async () => {
      await collection.reconcileAll(readSharedStudioContext());
      renderIvmMatrix();
      syncMatrixInput();
    });
  }

  document.getElementById('btn-add-ivm-row')?.addEventListener('click', async () => {
    rowIdCounter += 1;
    await collection.addRow(
      {
        id: `row-${rowIdCounter}`,
        fields: {
          feature: `Policy Gate Rule #${rowIdCounter}`,
          spec: 'Enforce bounded token execution per cell',
          priority: 'P1',
        },
      },
      readSharedStudioContext()
    );
    renderIvmMatrix();
    syncMatrixInput();
    renderAllViews();
  });

  const backendSelect = /** @type {HTMLSelectElement | null} */ (document.getElementById('backend-mode'));
  backendSelect?.addEventListener('change', () => {
    runtimeState.mode = /** @type {any} */ (backendSelect.value);
    appendWireLog('RUNTIME', `Switched inference backend preference to "${runtimeState.mode}"`);
  });

  const range = /** @type {HTMLInputElement | null} */ (document.getElementById('scrubber-range'));
  const prevBtn = document.getElementById('btn-scrubber-prev');
  const nextBtn = document.getElementById('btn-scrubber-next');
  const liveBtn = document.getElementById('btn-scrubber-live');

  range?.addEventListener('input', () => {
    timeTravelIndex = Number.parseInt(range.value, 10);
    renderScrubberControls();
  });

  prevBtn?.addEventListener('click', () => {
    const total = engine.eventLog.length;
    if (total === 0) return;
    const cur = timeTravelIndex === null ? total - 1 : timeTravelIndex;
    timeTravelIndex = Math.max(0, cur - 1);
    if (range) range.value = String(timeTravelIndex);
    renderScrubberControls();
  });

  nextBtn?.addEventListener('click', () => {
    const total = engine.eventLog.length;
    if (total === 0) return;
    const cur = timeTravelIndex === null ? total - 1 : timeTravelIndex;
    if (cur + 1 >= total - 1) {
      timeTravelIndex = null;
    } else {
      timeTravelIndex = cur + 1;
    }
    if (range) range.value = String(timeTravelIndex === null ? total - 1 : timeTravelIndex);
    renderScrubberControls();
  });

  liveBtn?.addEventListener('click', () => {
    timeTravelIndex = null;
    renderAllViews();
  });
}

async function init() {
  hydrateCellCards();

  for (const codeEl of document.querySelectorAll('code[data-lang]')) {
    if (codeEl instanceof HTMLElement) {
      highlightElement(codeEl);
    }
  }

  await detectBuiltInAI();

  const selectTab = bindTabInterface();

  // Connect all declarative <ai-prompt> tags in the HTML to the shared engine.
  const elements = /** @type {NodeListOf<AiPromptElement>} */ (document.querySelectorAll('ai-prompt'));
  for (const el of elements) {
    el.connectEngine(engine, document);
  }

  engine.subscribe(() => {
    renderAllViews();
  });

  wireCellControls();
  wireFormDataInspector();
  wireSimpleTestsAndQuickActions(selectTab);
  wireStudioAndScrubberControls();

  await collection.initialize(
    [
      {
        id: 'row-1',
        fields: {
          feature: 'DOM Watch Wiring',
          spec: 'Declare upstream selectors via watch="#a, #b"',
          priority: 'P0',
        },
      },
      {
        id: 'row-2',
        fields: {
          feature: 'Prompt Hash Cache',
          spec: 'Skip model call when fnv64(prompt, config) hits',
          priority: 'P0',
        },
      },
      {
        id: 'row-3',
        fields: {
          feature: 'Pin & Conflict Gate',
          spec: 'Preserve pinnedValue alongside candidateValue',
          priority: 'P1',
        },
      },
      {
        id: 'row-4',
        fields: {
          feature: 'Keyed Row IVM',
          spec: 'Recompute edited row + rollup only',
          priority: 'P1',
        },
      },
    ],
    readSharedStudioContext()
  );

  renderIvmMatrix();
  engine.inputs.set('matrix', collection.rollup.summaryText);
  const matrixEl = /** @type {HTMLOutputElement | null} */ (document.getElementById('matrix'));
  if (matrixEl) {
    matrixEl.textContent = collection.rollup.summaryText;
  }

  await engine.evaluateAll();
  renderAllViews();
}

void init();
