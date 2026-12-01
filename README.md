# reactive-prompt-cells

Declarative `<ai-prompt>` Custom Element workbench and reactive prompt cell engine with explicit cost policies, content-addressed caching, human pin conflict preservation, and keyed Collection IVM.

## Architecture

- [`public/lib/cell-engine.js`](public/lib/cell-engine.js) ([types](public/lib/cell-engine.d.ts)): Pure ESM graph engine (`CellGraphEngine`), FNV-1a/SHA content-addressed `PromptCache`, execution modes (`auto | debounce | manual | frozen`), concurrency policies (`switch | exhaust | concat`), human pin/conflict resolution (`keepPinned | acceptCandidate | mergeCandidate`), keyed `KeyedCollectionIVM`, and append-only time-travel event snapshots.
- [`public/lib/ai-prompt-element.js`](public/lib/ai-prompt-element.js) ([types](public/lib/ai-prompt-element.d.ts)): Declarative `<ai-prompt>` Custom Element observing `watch`, `mode`, `policy`, `debounce`, and `prompt`, reflecting `data-state`, `aria-busy`, `data-hash`, `data-cache`, and `data-listeners`, with automatic `AbortController` and DOM listener teardown in `disconnectedCallback()`.
- [`src/worker.ts`](src/worker.ts): Cloudflare Worker serving `/` with strict CSP headers (`frame-ancestors 'self' https://aifoc.us https://*.aifoc.us http://localhost:* http://127.0.0.1:*;`) and abort-aware `POST /api/cell-run` NDJSON streaming.
- [`public/index.html`](public/index.html), [`public/app.js`](public/app.js), [`public/styles.css`](public/styles.css): Two-gear workbench (Simple 3-Cell DOM Graph + Launch Brief & Feature Matrix Studio), Chrome Built-in AI (`LanguageModel`) feature detection with Worker fallback, live SVG minimap, time-travel scrubber, and HTTP wire inspector.

## Local Development & Verification

```bash
npm install
npx wrangler types
npm run check
npm run dev
```

## Endpoints

- `GET /` — Workbench HTML with strict `Content-Security-Policy`
- `POST /api/cell-run` — Abort-aware NDJSON stream (`meta`, `chunk`, `done`) with token estimates
- `GET /api/health` — JSON health response
