import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  CellGraphEngine,
  KeyedCollectionIVM,
  PromptCache,
  hashPromptConfig,
  runRaceBaselineComparator,
} from '../public/lib/cell-engine.js';
import { AiPromptElement } from '../public/lib/ai-prompt-element.js';
import worker, { STRICT_CSP } from '../src/worker.ts';

test('1. Content-addressed cache hit skips runner on identical resolved prompt', async () => {
  let runnerCalls = 0;
  const cache = new PromptCache();
  const engine = new CellGraphEngine({
    cache,
    runner: async ({ cellId, prompt }) => {
      runnerCalls += 1;
      return {
        text: `Generated(${cellId}): ${prompt}`,
        estTokens: 24,
        backend: 'test-runner',
      };
    },
  });

  engine.inputs.set('topic', 'Edge Caching');
  engine.registerCell({
    id: 'outline',
    template: 'Outline for {{topic}}',
    deps: ['topic'],
    mode: 'auto',
    policy: 'switch',
  });

  await engine.evaluateAll();
  assert.equal(runnerCalls, 1);
  assert.equal(engine.getCell('outline')?.cacheStatus, 'miss');
  const firstHash = engine.getCell('outline')?.outputHash;
  assert.ok(firstHash);

  // Change upstream to a new prompt -> cache miss, runner called again.
  await engine.setInput('topic', 'Streaming Workers');
  assert.equal(runnerCalls, 2);

  // Revert upstream to exact initial value -> content-addressed cache hit, runner skipped.
  await engine.setInput('topic', 'Edge Caching');
  assert.equal(runnerCalls, 2, 'runnerCalls must not increment on cache hit');
  const cell = engine.getCell('outline');
  assert.equal(cell?.state, 'ready');
  assert.equal(cell?.cacheStatus, 'hit');
  assert.equal(cell?.outputHash, firstHash);
  assert.equal(engine.metrics.cacheHits, 1);
  assert.equal(
    hashPromptConfig('Outline for Edge Caching', { model: 'worker-edge', systemPrompt: '' }),
    firstHash
  );
});

test('2. manual mode marks cell stale without invoking runner until explicit trigger', async () => {
  let runnerCalls = 0;
  const engine = new CellGraphEngine({
    runner: async ({ prompt }) => {
      runnerCalls += 1;
      return { text: `ManualOutput: ${prompt}`, estTokens: 15, backend: 'test-runner' };
    },
  });

  engine.inputs.set('topic', 'Initial');
  engine.registerCell({
    id: 'faq',
    template: 'FAQ for {{topic}}',
    deps: ['topic'],
    mode: 'manual',
  });

  await engine.evaluateAll();
  assert.equal(runnerCalls, 0);
  assert.equal(engine.getCell('faq')?.state, 'stale');

  await engine.setInput('topic', 'Updated Topic');
  assert.equal(runnerCalls, 0, 'upstream change in manual mode must not invoke runner');
  assert.equal(engine.getCell('faq')?.state, 'stale');
  assert.ok((engine.getCell('faq')?.pendingInputTokens || 0) > 0);

  // Explicit run trigger executes the cell.
  await engine.runCell('faq');
  assert.equal(runnerCalls, 1);
  assert.equal(engine.getCell('faq')?.state, 'ready');
  assert.equal(engine.getCell('faq')?.output, 'ManualOutput: FAQ for Updated Topic');
});

test('3. frozen mode blocks upstream invalidation propagation', async () => {
  let callsA = 0;
  let callsB = 0;
  const engine = new CellGraphEngine({
    runner: async ({ cellId, prompt }) => {
      if (cellId === 'cell-a') callsA += 1;
      if (cellId === 'cell-b') callsB += 1;
      return { text: `${cellId}=>${prompt}`, estTokens: 10, backend: 'test-runner' };
    },
  });

  engine.inputs.set('topic', 'Alpha');
  engine.registerCell({
    id: 'cell-a',
    template: 'A:{{topic}}',
    deps: ['topic'],
    mode: 'auto',
  });
  engine.registerCell({
    id: 'cell-b',
    template: 'B:{{cell-a}}',
    deps: ['cell-a'],
    mode: 'auto',
  });

  await engine.evaluateAll();
  assert.equal(callsA, 1);
  assert.equal(callsB, 1);
  const frozenOutputA = engine.getCell('cell-a')?.output;
  const frozenOutputB = engine.getCell('cell-b')?.output;

  await engine.setFrozen('cell-a', true);
  assert.equal(engine.getCell('cell-a')?.state, 'frozen');

  await engine.setInput('topic', 'Beta');
  assert.equal(callsA, 1, 'frozen cell must not invoke runner');
  assert.equal(callsB, 1, 'downstream cell must not recompute when upstream frozen cell blocks invalidation');
  assert.equal(engine.getCell('cell-a')?.output, frozenOutputA);
  assert.equal(engine.getCell('cell-b')?.output, frozenOutputB);
  assert.equal(engine.getCell('cell-a')?.blockedInvalidations, 1);
  assert.equal(engine.getCell('cell-a')?.upstreamDrifted, true);

  // Unfreezing catches up drifted upstream cleanly.
  await engine.setFrozen('cell-a', false);
  await engine.whenIdle();
  assert.equal(callsA, 2);
  assert.equal(callsB, 2);
});

test('4. Human-pinned cell + upstream update transitions to conflict preserving pinnedValue and candidateValue', async () => {
  const engine = new CellGraphEngine({
    runner: async ({ prompt }) => ({
      text: `Model(${prompt})`,
      estTokens: 18,
      backend: 'test-runner',
    }),
  });

  engine.inputs.set('topic', 'V1');
  engine.registerCell({
    id: 'brief',
    template: 'Brief:{{topic}}',
    deps: ['topic'],
    mode: 'auto',
  });
  engine.registerCell({
    id: 'social',
    template: 'Social:{{brief}}',
    deps: ['brief'],
    mode: 'auto',
  });

  await engine.evaluateAll();

  // Human pins custom edit -> propagates downstream immediately.
  await engine.pinOutput('brief', 'Human curated brief');
  assert.equal(engine.getCell('brief')?.state, 'pinned');
  assert.equal(engine.getCell('brief')?.output, 'Human curated brief');
  assert.equal(engine.getCell('social')?.output, 'Model(Social:Human curated brief)');

  // Upstream update while pinned transitions to conflict, preserving pinnedValue + candidateValue.
  await engine.setInput('topic', 'V2');
  const conflictCell = engine.getCell('brief');
  assert.equal(conflictCell?.state, 'conflict');
  assert.equal(conflictCell?.pinnedValue, 'Human curated brief');
  assert.equal(conflictCell?.output, 'Human curated brief');
  assert.equal(conflictCell?.candidateValue, 'Model(Brief:V2)');

  // Action 1: keepPinned preserves human edit.
  await engine.resolveConflict('brief', 'keepPinned');
  assert.equal(engine.getCell('brief')?.state, 'pinned');
  assert.equal(engine.getCell('brief')?.output, 'Human curated brief');
  assert.equal(engine.getCell('brief')?.candidateValue, '');

  // Trigger another conflict to test mergeCandidate & acceptCandidate.
  await engine.setInput('topic', 'V3');
  assert.equal(engine.getCell('brief')?.state, 'conflict');
  await engine.resolveConflict('brief', 'mergeCandidate');
  assert.equal(engine.getCell('brief')?.state, 'pinned');
  assert.ok(engine.getCell('brief')?.output.includes('Human curated brief'));
  assert.ok(engine.getCell('brief')?.output.includes('Model(Brief:V3)'));
  assert.ok(engine.getCell('social')?.output.includes('Model(Brief:V3)'));

  await engine.setInput('topic', 'V4');
  assert.equal(engine.getCell('brief')?.state, 'conflict');
  await engine.resolveConflict('brief', 'acceptCandidate');
  assert.equal(engine.getCell('brief')?.state, 'ready');
  assert.equal(engine.getCell('brief')?.pinned, false);
  assert.equal(engine.getCell('brief')?.output, 'Model(Brief:V4)');
  assert.equal(engine.getCell('social')?.output, 'Model(Social:Model(Brief:V4))');
});

test('5. Keyed Collection IVM editing 1 row of N recomputes only that row + rollup', async () => {
  const computedRowIds = [];
  const ivm = new KeyedCollectionIVM({
    id: 'matrix',
    rowRunner: async ({ rowId, row }) => {
      computedRowIds.push(rowId);
      return {
        text: `${row.fields.feature}::${row.fields.spec}`,
        estTokens: 12,
      };
    },
  });

  await ivm.initialize(
    [
      { id: 'r1', fields: { feature: 'Watch', spec: 'DOM attr', priority: 'P0' } },
      { id: 'r2', fields: { feature: 'Cache', spec: 'FNV-1a', priority: 'P0' } },
      { id: 'r3', fields: { feature: 'Pin', spec: 'Conflict', priority: 'P1' } },
      { id: 'r4', fields: { feature: 'IVM', spec: 'Row diff', priority: 'P1' } },
    ],
    { product: 'Lab' }
  );

  assert.equal(computedRowIds.length, 4);
  assert.equal(ivm.rollup.computeCount, 1);

  computedRowIds.length = 0;
  const updateRes = await ivm.updateRow('r2', { spec: 'FNV-1a + SHA' }, { product: 'Lab' });

  assert.deepEqual(computedRowIds, ['r2'], 'only edited row r2 should recompute');
  assert.equal(updateRes.rollup.computeCount, 2, 'rollup computeCount increments by 1');

  const snap = ivm.snapshot();
  const byId = Object.fromEntries(snap.rows.map((r) => [r.id, r]));
  assert.equal(byId.r1.status, 'cached');
  assert.equal(byId.r1.computeCount, 1);
  assert.equal(byId.r2.status, 'recomputed');
  assert.equal(byId.r2.computeCount, 2);
  assert.equal(byId.r3.status, 'cached');
  assert.equal(byId.r3.computeCount, 1);
  assert.equal(byId.r4.status, 'cached');
  assert.equal(byId.r4.computeCount, 1);
});

test('6. Teardown/disconnect aborts active run and leaves 0 active listeners', async () => {
  let capturedSignal = null;
  let runnerCalls = 0;

  const engine = new CellGraphEngine({
    runner: ({ signal }) =>
      new Promise((resolve, reject) => {
        runnerCalls += 1;
        capturedSignal = signal;
        if (signal.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        signal.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true }
        );
      }),
  });

  // Minimal DOM ElementTarget mock for Node test verification of AiPromptElement.
  const topicInput = new EventTarget();
  Object.assign(topicInput, {
    id: 'topic',
    tagName: 'INPUT',
    value: 'Initial topic',
    getAttribute(name) {
      return name === 'id' ? 'topic' : null;
    },
  });

  const mockRoot = {
    querySelectorAll(selector) {
      return selector === '#topic' ? [topicInput] : [];
    },
  };

  const el = new AiPromptElement();
  el.setAttribute('id', 'probe-cell');
  el.setAttribute('watch', '#topic');
  el.setAttribute('mode', 'auto');
  el.setAttribute('policy', 'switch');
  el.setAttribute('prompt', 'Prompt: {{topic}}');
  el.setRootNode(mockRoot);
  el.connectEngine(engine, mockRoot);
  el.connectedCallback();

  assert.ok(el.activeListenerCount > 0, 'connected element must track active DOM + graph listeners');
  assert.equal(el.getAttribute('data-listeners'), String(el.activeListenerCount));

  const runPromise = el.run({ force: true });
  assert.equal(runnerCalls, 1);
  assert.equal(el.getAttribute('aria-busy'), 'true');
  assert.ok(capturedSignal && !capturedSignal.aborted);

  // Disconnect element mid-flight.
  el.disconnectedCallback();
  await runPromise;

  assert.equal(capturedSignal.aborted, true, 'disconnectedCallback must abort active AbortController');
  assert.equal(el.activeListenerCount, 0, 'activeListenerCount must be 0 after disconnect');
  assert.equal(el.getAttribute('data-listeners'), '0');
  assert.equal(el.getAttribute('aria-busy'), 'false');
  assert.equal(AiPromptElement.totalActiveListeners, 0);

  // Mutating upstream input after disconnect must not invoke runner.
  Object.assign(topicInput, { value: 'Post-disconnect mutation' });
  topicInput.dispatchEvent(new Event('input'));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(runnerCalls, 1, 'disconnected DOM listener must not trigger after teardown');
});

test('7. Worker POST /api/cell-run streams valid NDJSON, emits CSP on /, and respects AbortSignal', async () => {
  const mockEnv = {
    ASSETS: {
      async fetch() {
        return new Response('<!DOCTYPE html><title>Test</title>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      },
    },
  };
  const mockCtx = {
    waitUntil() {},
    passThroughOnException() {},
    props: {},
  };

  // Verify GET / and static assets apply strict CSP, no-cache, and no X-Frame-Options.
  const homeRes = await worker.fetch(new Request('https://example.test/'), /** @type {any} */ (mockEnv), /** @type {any} */ (mockCtx));
  assert.equal(homeRes.status, 200);
  const csp = homeRes.headers.get('content-security-policy');
  assert.equal(csp, STRICT_CSP);
  assert.ok(csp?.includes("frame-ancestors 'self' https://aifoc.us https://*.aifoc.us http://localhost:* http://127.0.0.1:*;"));
  assert.equal(homeRes.headers.get('cache-control'), 'no-cache');
  assert.equal(homeRes.headers.get('x-frame-options'), null);

  for (const assetPath of [
    '/index.html',
    '/styles.css',
    '/app.js',
    '/lib/cell-engine.js',
    '/lib/ai-prompt-element.js',
    '/lib/syntax-highlight.js',
  ]) {
    const assetRes = await worker.fetch(
      new Request(`https://example.test${assetPath}`),
      /** @type {any} */ (mockEnv),
      /** @type {any} */ (mockCtx)
    );
    assert.equal(assetRes.status, 200, `Expected 200 for ${assetPath}`);
    assert.equal(assetRes.headers.get('cache-control'), 'no-cache', `Expected no-cache for ${assetPath}`);
    assert.equal(assetRes.headers.get('x-frame-options'), null);
    assert.equal(assetRes.headers.get('x-content-type-options'), 'nosniff');
  }

  // Verify POST /api/cell-run streams valid NDJSON frames.
  const streamRes = await worker.fetch(
    new Request('https://example.test/api/cell-run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cellId: 'cell-outline',
        resolvedPrompt: 'Topic: Declarative Prompt Cells\nTone: concise technical',
        hash: 'fnv64:0000111122223333',
        delayMs: 0,
      }),
    }),
    /** @type {any} */ (mockEnv),
    /** @type {any} */ (mockCtx)
  );
  assert.equal(streamRes.status, 200);
  assert.match(streamRes.headers.get('content-type') || '', /application\/x-ndjson/);

  const rawBody = await streamRes.text();
  const lines = rawBody.trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(lines.length >= 3, 'NDJSON stream must emit meta, chunk(s), and done');
  assert.equal(lines[0].type, 'meta');
  assert.equal(lines[0].backend, 'worker-ndjson');
  assert.ok(lines.some((f) => f.type === 'chunk' && typeof f.delta === 'string'));
  const doneFrame = lines[lines.length - 1];
  assert.equal(doneFrame.type, 'done');
  assert.ok(doneFrame.text.length > 0);
  assert.ok(doneFrame.estTokens > 0);

  // Verify AbortSignal cancels mid-stream cleanly.
  const ac = new AbortController();
  const abortReq = new Request('https://example.test/api/cell-run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      cellId: 'cell-draft',
      resolvedPrompt: 'Topic: Abort Test\nTone: concise',
      delayMs: 35,
    }),
    signal: ac.signal,
  });

  const abortRes = await worker.fetch(abortReq, /** @type {any} */ (mockEnv), /** @type {any} */ (mockCtx));
  assert.equal(abortRes.status, 200);
  const reader = abortRes.body.getReader();
  const firstRead = await reader.read();
  assert.equal(firstRead.done, false);

  ac.abort('test-cancelled');
  await assert.rejects(async () => {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
    }
  });
});

test('8. Concurrency policies (exhaust & concat) and time-travel snapshot reconstruction', async () => {
  let activeCalls = 0;
  let totalCalls = 0;
  let releaseFirst = null;

  const engine = new CellGraphEngine({
    runner: ({ cellId, prompt }) => {
      totalCalls += 1;
      activeCalls += 1;
      return new Promise((resolve) => {
        if (totalCalls === 1) {
          releaseFirst = () => {
            activeCalls -= 1;
            resolve({ text: `R1:${prompt}`, estTokens: 5, backend: 'test' });
          };
        } else {
          setTimeout(() => {
            activeCalls -= 1;
            resolve({ text: `R${totalCalls}:${prompt}`, estTokens: 5, backend: 'test' });
          }, 5);
        }
      });
    },
  });

  engine.inputs.set('x', 'one');
  engine.registerCell({
    id: 'exhaust-cell',
    template: '{{x}}',
    deps: ['x'],
    mode: 'auto',
    policy: 'exhaust',
  });

  const firstRun = engine.evaluateAll();
  assert.equal(totalCalls, 1);

  // Under exhaust policy, triggering while busy is dropped.
  const dropped = await engine.runCell('exhaust-cell', { force: true });
  assert.equal(dropped.status, 'dropped');
  assert.equal(engine.metrics.droppedRuns, 1);

  releaseFirst();
  await firstRun;

  // Verify time-travel snapshot at seq 0 vs latest.
  const firstSnap = engine.getSnapshotAt(0);
  const latestSnap = engine.getSnapshotAt(engine.eventLog.length - 1);
  assert.ok(firstSnap);
  assert.equal(latestSnap.cells['exhaust-cell'].state, 'ready');
});

test('9. Strict FIFO concat policy executes queued prompts in arrival order without dropping triggers', async () => {
  /** @type {string[]} */
  const startedPrompts = [];
  /** @type {string[]} */
  const completedPrompts = [];
  /** @type {Array<() => void>} */
  const gates = [];

  const engine = new CellGraphEngine({
    runner: ({ prompt }) => {
      startedPrompts.push(prompt);
      return new Promise((resolve) => {
        gates.push(() => {
          completedPrompts.push(prompt);
          resolve({ text: `OUT:${prompt}`, estTokens: 6, backend: 'fifo-test' });
        });
      });
    },
  });

  engine.inputs.set('step', 'first');
  engine.registerCell({
    id: 'concat-cell',
    template: 'Step={{step}}',
    deps: ['step'],
    mode: 'auto',
    policy: 'concat',
  });

  const p1 = engine.evaluateAll();
  assert.deepEqual(startedPrompts, ['Step=first']);

  // Enqueue two distinct intermediate triggers while the first run is still active.
  const p2 = engine.setInput('step', 'second');
  const p3 = engine.setInput('step', 'third');

  assert.equal(startedPrompts.length, 1, 'concat must not start queued runs until active run completes');
  assert.equal(engine.getCell('concat-cell')?.queuedCount, 2);

  // Release run 1 -> triggers run 2 in FIFO order.
  gates.shift()?.();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(startedPrompts, ['Step=first', 'Step=second']);

  // Release run 2 -> triggers run 3 in FIFO order.
  gates.shift()?.();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(startedPrompts, ['Step=first', 'Step=second', 'Step=third']);

  // Release run 3 -> settles cleanly.
  gates.shift()?.();
  await Promise.all([p1, p2, p3]);
  await engine.whenIdle();

  assert.deepEqual(completedPrompts, ['Step=first', 'Step=second', 'Step=third']);
  assert.equal(engine.getCell('concat-cell')?.output, 'OUT:Step=third');
  assert.equal(engine.getCell('concat-cell')?.queuedCount, 0);
});

test('10. Cycle detection flags cyclic watch dependencies as error without crashing', async () => {
  let runnerCalls = 0;
  const engine = new CellGraphEngine({
    runner: async ({ prompt }) => {
      runnerCalls += 1;
      return { text: prompt, estTokens: 4, backend: 'test' };
    },
  });

  engine.registerCell({
    id: 'cycle-a',
    template: 'A={{cycle-b}}',
    deps: ['cycle-b'],
    mode: 'auto',
  });
  engine.registerCell({
    id: 'cycle-b',
    template: 'B={{cycle-a}}',
    deps: ['cycle-a'],
    mode: 'auto',
  });

  const cycleInfo = engine.detectCycles();
  assert.equal(cycleInfo.hasCycle, true);
  assert.ok(cycleInfo.cyclicCellIds.includes('cycle-a'));
  assert.ok(cycleInfo.cyclicCellIds.includes('cycle-b'));
  assert.equal(engine.snapshot().hasCycle, true);

  await engine.evaluateAll();
  assert.equal(runnerCalls, 0, 'cyclic cells must not execute');
  assert.equal(engine.getCell('cycle-a')?.state, 'error');
  assert.equal(engine.getCell('cycle-b')?.state, 'error');
  assert.match(engine.getCell('cycle-a')?.error || '', /Cyclic watch dependency detected/);

  const res = await engine.runCell('cycle-a');
  assert.equal(res.status, 'error');

  // Unregistering one node clears the cycle cleanly.
  engine.unregisterCell('cycle-b');
  assert.equal(engine.detectCycles().hasCycle, false);
  assert.notEqual(engine.getCell('cycle-a')?.state, 'error');
});

test('11. AiPromptElement supports ElementInternals form participation (static formAssociated = true)', async () => {
  assert.equal(AiPromptElement.formAssociated, true);

  const engine = new CellGraphEngine({
    runner: async ({ prompt }) => ({
      text: `FormValue(${prompt})`,
      estTokens: 8,
      backend: 'form-test',
    }),
  });
  engine.inputs.set('topic', 'Form Participation');

  const el = new AiPromptElement();
  el.setAttribute('id', 'form-cell');
  el.setAttribute('name', 'outline');
  el.setAttribute('watch', '#topic');
  el.setAttribute('mode', 'auto');
  el.setAttribute('prompt', 'Topic: {{topic}}');
  el.connectEngine(engine, null);
  el.connectedCallback();

  await engine.evaluateAll();
  assert.equal(el.name, 'outline');
  assert.equal(el.value, 'FormValue(Topic: Form Participation)');
  assert.equal(el.formValue, 'FormValue(Topic: Form Participation)');
  assert.equal(el.getAttribute('data-form-associated'), 'true');
  assert.equal(/** @type {any} */ (el.internals)?.formValue, 'FormValue(Topic: Form Participation)');

  el.disconnectedCallback();
});

test('12. Worker respects resolvedPrompt Tone over colliding studio ctx.tone', async () => {
  const mockEnv = { ASSETS: { async fetch() { return new Response(''); } } };
  const mockCtx = { waitUntil() {}, passThroughOnException() {}, props: {} };

  const res = await worker.fetch(
    new Request('https://example.test/api/cell-run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cellId: 'cell-outline',
        resolvedPrompt: 'Generate outline.\nTopic: Prompt Cells\nTone: executive brief',
        delayMs: 0,
        context: {
          topic: 'Prompt Cells',
          tone: 'direct architectural',
        },
      }),
    }),
    /** @type {any} */ (mockEnv),
    /** @type {any} */ (mockCtx)
  );
  const raw = await res.text();
  const frames = raw.trim().split('\n').map((l) => JSON.parse(l));
  const done = frames[frames.length - 1];
  assert.equal(done.type, 'done');
  assert.match(done.text, /Outline \(executive brief\)/);
  assert.doesNotMatch(done.text, /direct architectural/);
});

test('13. Naive-Race vs Controlled-Abort comparator proves stale DOM writes avoided', async () => {
  const result = await runRaceBaselineComparator({
    revisions: [
      { rev: 1, text: 'Old slow revision', delayMs: 45 },
      { rev: 2, text: 'Middle revision', delayMs: 25 },
      { rev: 3, text: 'Newest fast revision', delayMs: 5 },
    ],
    dispatchSpacingMs: 5,
    executeStep: ({ rev, text, delayMs, signal }) =>
      new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        const timer = setTimeout(() => resolve(`[rev-${rev}] ${text}`), delayMs);
        signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new DOMException('Aborted', 'AbortError'));
          },
          { once: true }
        );
      }),
  });

  assert.equal(result.naive.finalRev, 1, 'Naive uncancelled race ends overwritten by slow rev-1');
  assert.ok(result.naive.staleWrites >= 1, 'Naive mode records stale DOM overwrites');
  assert.equal(result.controlled.finalRev, 3, 'Controlled AbortController settles on newest rev-3');
  assert.equal(result.controlled.staleWrites, 0, 'Controlled mode has 0 stale DOM writes');
  assert.equal(result.controlled.abortsIssued, 2);
  assert.equal(result.controlled.staleWritesAvoided, result.naive.staleWrites);
});

test('14. HTML uses zero <svg><text> diagrams, safe external links, and zero inline scripts', async () => {
  const htmlPath = path.resolve(process.cwd(), 'public/index.html');
  const html = await fs.readFile(htmlPath, 'utf8');
  assert.doesNotMatch(html, /<svg[\s\S]*?<text\b/i, 'No <text> elements permitted inside <svg>');
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'No inline on*= event attributes permitted');
  const blankLinks = html.match(/<a\b[^>]*target="_blank"[^>]*>/gi) || [];
  assert.ok(blankLinks.length > 0);
  for (const tag of blankLinks) {
    assert.match(tag, /rel="noopener noreferrer"/i, `Missing rel="noopener noreferrer" on ${tag}`);
  }
});
