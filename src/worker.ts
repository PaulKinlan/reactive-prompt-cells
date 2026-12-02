export const STRICT_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self' https://aifoc.us https://*.aifoc.us http://localhost:* http://127.0.0.1:*",
].join('; ') + ';';

interface CellRunRequestBody {
  cellId?: string;
  prompt?: string;
  resolvedPrompt?: string;
  hash?: string;
  mode?: string;
  policy?: string;
  delayMs?: number;
  context?: Record<string, string>;
}

function estimateTokenCount(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

function extractField(text: string, label: string): string {
  const regex = new RegExp(`${label}\\s*:\\s*([^\\n]+)`, 'i');
  const match = text.match(regex);
  return match ? match[1].trim() : '';
}

function buildDeterministicOutput(body: CellRunRequestBody, resolvedPrompt: string): string {
  const cellId = String(body.cellId || 'cell');
  const ctx = body.context || {};
  const topic = extractField(resolvedPrompt, 'Topic') || ctx.topic || 'declarative prompt cells';
  const tone = extractField(resolvedPrompt, 'Tone') || ctx.tone || 'concise technical';
  const product = extractField(resolvedPrompt, 'Product') || ctx.product || 'Reactive Prompt Cells';
  const audience = extractField(resolvedPrompt, 'Audience') || ctx.audience || 'Web platform engineers';
  const budget = extractField(resolvedPrompt, 'Budget') || ctx.budget || '$0.02/session';
  const matrix = extractField(resolvedPrompt, 'Feature Matrix') || ctx.matrix || '';

  if (cellId === 'cell-outline') {
    return [
      `Outline (${tone}) — ${topic}:`,
      `1. Dependency graph declared directly via DOM watch attributes.`,
      `2. Content-addressed hash gates redundant model calls on repeat inputs.`,
      `3. Explicit human pins preserve edits and surface upstream diffs as conflicts.`,
    ].join('\n');
  }

  if (cellId === 'cell-draft') {
    const outlineLine = extractField(resolvedPrompt, 'Outline') || resolvedPrompt.slice(0, 120);
    return [
      `Draft [${tone}]:`,
      `Built around "${outlineLine}", this design keeps reactive state inspectable in HTML attributes while bounding inference cost per cell.`,
    ].join(' ');
  }

  if (cellId === 'cell-brief') {
    return [
      `Executive Launch Brief — ${product}`,
      `Audience: ${audience} | Target Budget: ${budget} | Tone: ${tone}`,
      `Summary: ${product} replaces implicit reactive effects with inspectable DOM attributes, content-addressed prompt caching, and keyed row IVM.`,
      matrix ? `Tracked Matrix Inputs:\n${matrix.split('\n').slice(0, 4).join('\n')}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  if (cellId === 'cell-social') {
    return [
      `1/3 ${product} ships declarative <ai-prompt> cells for ${audience}.`,
      `2/3 Every cell carries explicit auto, debounce, manual, and frozen gates plus hash-keyed caching to cap spend (${budget}).`,
      `3/3 Manual edits pin the cell and isolate upstream updates into reviewable conflicts (${tone} voice).`,
    ].join('\n');
  }

  if (cellId === 'cell-faq') {
    return [
      `Q1: How does ${product} limit token spend under ${budget}?`,
      `A1: Manual/debounce gates hold updates until triggered, and identical (resolvedPrompt, config) hashes hit the local cache.`,
      `Q2: What happens if a human edits a cell before an upstream change?`,
      `A2: The cell stays pinned and stores the regenerated candidate separately in conflict state.`,
    ].join('\n');
  }

  if (cellId === 'cell-audit') {
    return [
      `Compliance & Cost Audit — ${product}`,
      `- Budget guardrail: ${budget} enforced via mode gates and AbortController cancellation.`,
      `- Output isolation: Client writes only to textContent (zero innerHTML).`,
      `- Matrix rows audited: ${matrix ? matrix.split('\n').length : 0} feature row(s).`,
    ].join('\n');
  }

  if (cellId === 'cell-surface-summary') {
    const surface = extractField(resolvedPrompt, 'Surface') || topic;
    return [
      `Surface Signal [${tone}]: ${surface}`,
      `- MutationObserver -> <ai-prompt watch="#topic-surface"> invalidated & streamed via AbortController.`,
    ].join('\n');
  }

  if (cellId === 'race-naive' || cellId === 'race-controlled') {
    const rev = extractField(resolvedPrompt, 'Revision') || 'rev-0';
    const surface = extractField(resolvedPrompt, 'Surface') || topic;
    return `[${rev}] ${surface} (tone=${tone}, path=${cellId})`;
  }

  if (cellId.startsWith('row-')) {
    const feature = ctx.feature || extractField(resolvedPrompt, 'feature') || cellId;
    const priority = ctx.priority || 'P1';
    const spec = ctx.spec || resolvedPrompt.slice(0, 96);
    return `[${priority}] ${feature}: ${spec} -> validated for ${product} (${audience}).`;
  }

  return `[${cellId} | ${tone}] Processed ${resolvedPrompt.length} chars (${estimateTokenCount(resolvedPrompt)} input tokens): ${resolvedPrompt.slice(0, 140)}`;
}

function splitIntoChunks(text: string, chunkSize = 28): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += chunkSize) {
    chunks.push(text.slice(i, i + chunkSize));
  }
  return chunks.length > 0 ? chunks : [''];
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': STRICT_CSP,
    },
  });
}

export async function handleCellRun(request: Request): Promise<Response> {
  if (request.signal.aborted) {
    return jsonResponse({ error: 'Request aborted before execution' }, 499);
  }

  let body: CellRunRequestBody;
  try {
    body = (await request.json()) as CellRunRequestBody;
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body' }, 400);
  }

  const resolvedPrompt = String(body.resolvedPrompt ?? body.prompt ?? '').trim();
  if (!resolvedPrompt) {
    return jsonResponse({ error: 'Missing non-empty prompt or resolvedPrompt' }, 400);
  }

  const cellId = String(body.cellId || 'cell');
  const hash = String(body.hash || '');
  const fullText = buildDeterministicOutput(body, resolvedPrompt);
  const chunks = splitIntoChunks(fullText, 24);
  const inputTokens = estimateTokenCount(resolvedPrompt);
  const outputTokens = estimateTokenCount(fullText);
  const estTokens = inputTokens + outputTokens;
  const rawDelay = typeof body.delayMs === 'number' && Number.isFinite(body.delayMs) ? body.delayMs : 18;
  const delayMs = Math.max(0, Math.min(150, rawDelay));
  const encoder = new TextEncoder();

  let cancelled = false;
  const signal = request.signal;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const enqueueLine = (obj: Record<string, unknown>) => {
        if (cancelled || signal.aborted) return false;
        controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
        return true;
      };

      const onAbort = () => {
        cancelled = true;
        try {
          controller.error(new DOMException('Request aborted', 'AbortError'));
        } catch {
          // Stream may already be closed/errored.
        }
      };

      signal.addEventListener('abort', onAbort, { once: true });

      try {
        if (!enqueueLine({ type: 'meta', cellId, hash, backend: 'worker-ndjson', inputTokens })) {
          return;
        }

        for (let i = 0; i < chunks.length; i++) {
          await waitAbortable(delayMs, signal);
          if (cancelled || signal.aborted) return;
          enqueueLine({ type: 'chunk', cellId, index: i, delta: chunks[i] });
        }

        await waitAbortable(Math.min(delayMs, 10), signal);
        if (cancelled || signal.aborted) return;

        enqueueLine({
          type: 'done',
          cellId,
          hash,
          text: fullText,
          estTokens,
          inputTokens,
          outputTokens,
          backend: 'worker-ndjson',
        });
        controller.close();
      } catch (err) {
        if (!cancelled && !signal.aborted) {
          const message = err instanceof Error ? err.message : 'Stream failure';
          console.error(JSON.stringify({ message: 'cell-run stream error', cellId, error: message }));
          try {
            controller.error(err);
          } catch {
            // Already closed.
          }
        }
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    },
    cancel() {
      cancelled = true;
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': STRICT_CSP,
    },
  });
}

function withSecurityHeaders(
  response: Response,
  isHtml: boolean,
  noCache: boolean,
  method = 'GET'
): Response {
  const headers = new Headers(response.headers);
  headers.delete('X-Frame-Options');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (isHtml) {
    headers.set('Content-Security-Policy', STRICT_CSP);
    headers.set('Content-Type', 'text/html; charset=utf-8');
  }
  if (noCache) {
    headers.set('Cache-Control', 'no-cache');
  }
  return new Response(method === 'HEAD' ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const url = new URL(request.url);

      if (url.pathname === '/api/health') {
        if (request.method !== 'GET') {
          return jsonResponse({ error: 'Method not allowed' }, 405);
        }
        return jsonResponse({ ok: true, service: 'reactive-prompt-cells', endpoints: ['/api/cell-run', '/api/health'] });
      }

      if (url.pathname === '/api/cell-run') {
        if (request.method !== 'POST') {
          return jsonResponse({ error: 'Method not allowed' }, 405);
        }
        return await handleCellRun(request);
      }

      if (url.pathname.startsWith('/api/')) {
        return jsonResponse({ error: 'Not found' }, 404);
      }

      const assetResponse = await env.ASSETS.fetch(request);
      const isHtml = url.pathname === '/' || url.pathname === '/index.html';
      const isNoCache =
        isHtml ||
        url.pathname === '/styles.css' ||
        url.pathname === '/app.js' ||
        url.pathname.startsWith('/lib/');
      return withSecurityHeaders(assetResponse, isHtml, isNoCache, request.method);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Internal error';
      console.error(JSON.stringify({ message: 'worker fetch failure', error: message }));
      return jsonResponse({ error: 'Internal server error' }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
