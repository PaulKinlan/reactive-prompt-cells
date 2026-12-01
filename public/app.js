import {
  CellGraphEngine,
  KeyedCollectionIVM,
  PromptCache,
  estimateTokens,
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
];

const wireEntries = [];
const MAX_WIRE_ENTRIES = 60;

/** @type {{ mode: 'auto' | 'builtin' | 'worker', availability: string, lastActiveSignal: AbortSignal | null }} */
const runtimeState = {
  mode: 'auto',
  availability: 'checking',
  lastActiveSignal: null,
};

let timeTravelIndex = null;
let rowIdCounter = 4;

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

function readAllInputsContext() {
  return {
    topic: /** @type {HTMLInputElement | null} */ (document.getElementById('topic'))?.value || '',
    tone: /** @type {HTMLSelectElement | null} */ (document.getElementById('tone'))?.value || '',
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
    monitor(monitorTarget) {
      monitorTarget.addEventListener('downloadprogress', (event) => {
        const pct = Math.round((event.loaded || 0) * 100);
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
      ...readAllInputsContext(),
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
      if (ctx.signal.aborted) {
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
    if (ctx.signal.aborted || (err && typeof err === 'object' && 'name' in err && err.name === 'AbortError')) {
      appendWireLog('ABORT', `AbortSignal aborted #${ctx.cellId}`, `reason=${String(ctx.signal.reason || 'cancelled')}`);
    }
    throw err;
  }

  return {
    text: finalText,
    estTokens: finalTokens || estimateTokens(ctx.prompt) + estimateTokens(finalText),
    backend: 'worker-ndjson',
  };
}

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

function bindTabInterface() {
  const tabs = /** @type {HTMLButtonElement[]} */ (Array.from(document.querySelectorAll('[role="tab"]')));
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

function renderTelemetry(snap) {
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

    tr.append(tdKey, tdFeature, tdSpec, tdPrio, tdHash, tdRuns, tdStatus, tdOutput, tdAct);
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

function appendTestResult(label, passed, detail) {
  const list = document.getElementById('simple-test-log');
  if (!list) return;
  const li = document.createElement('li');
  li.setAttribute('data-pass', passed ? 'true' : 'false');
  li.textContent = `${passed ? 'PASS' : 'FAIL'} | ${label}: ${detail}`;
  list.prepend(li);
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
  document.getElementById('btn-test-disconnect')?.addEventListener('click', () => {
    void runDisconnectLeakTest();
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
