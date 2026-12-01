import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  detectLanguage,
  highlightElement,
  tokenizeCode,
} from '../public/lib/syntax-highlight.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

describe('CSP-safe syntax highlighter and DOM hygiene (cells)', () => {
  it('tokenizes multi-line <ai-prompt> HTML tags and JS setup code losslessly', () => {
    const sample = [
      '<!-- Declarative cell -->',
      '<ai-prompt',
      '  id="cell-draft"',
      '  watch="#cell-outline, #tone"',
      '  mode="manual"',
      '  prompt="Expand outline: {{cell-outline}}"',
      '></ai-prompt>',
      'const ok = pending < maxPending && cached === true;',
      'await draftCell.pin("Human-verified text.");',
    ].join('\n');

    assert.equal(detectLanguage(sample), 'js');
    const tokens = tokenizeCode(sample, 'js');
    assert.equal(tokens.map((t) => t.value).join(''), sample);

    const types = new Set(tokens.map((t) => t.type));
    assert.ok(types.has('cm'));
    assert.ok(types.has('tag'));
    assert.ok(types.has('attr'));
    assert.ok(types.has('str'));
    assert.ok(types.has('kw'));
    assert.ok(types.has('fn'));
    const maxPendingTok = tokens.find((t) => t.value.includes('maxPending'));
    assert.equal(maxPendingTok?.type, 'plain');
  });

  it('tokenizes HTTP wire logs, PromptCache entries, and scrubber output losslessly', () => {
    const sample = [
      '[12:00:00.123] REQ -> POST /api/cell-run cell=cell-outline',
      '  hash=fnv64:0011223344556677 mode=auto policy=switch promptChars=84',
      '[12:00:00.250] ABORT AbortSignal aborted #cell-outline',
      'fnv64:0011223344556677 | hits=2 | tokens=36 | backend=worker-ndjson',
    ].join('\n');

    assert.equal(detectLanguage(sample), 'wire');
    const tokens = tokenizeCode(sample, 'wire');
    assert.equal(tokens.map((t) => t.value).join(''), sample);

    assert.ok(tokens.some((t) => t.type === 'cm' && t.value === '[12:00:00.123]'));
    assert.ok(tokens.some((t) => t.type === 'kw' && t.value === 'POST'));
    assert.ok(tokens.some((t) => t.type === 'str' && t.value === '/api/cell-run'));
    assert.ok(tokens.some((t) => t.type === 'deny' && t.value === 'ABORT'));
    assert.ok(tokens.some((t) => t.type === 'num' && t.value === 'fnv64:0011223344556677'));
  });

  it('highlights elements in place via DocumentFragment and span nodes only', () => {
    const nodes = [];
    const mockDoc = {
      createDocumentFragment() {
        const children = [];
        return {
          children,
          appendChild(n) {
            children.push(n);
            return n;
          },
        };
      },
      createTextNode(data) {
        return { kind: 'text', data };
      },
      createElement(tag) {
        return { kind: 'element', tag, className: '', textContent: '' };
      },
    };
    const codeEl = {
      textContent: '<ai-prompt id="cell-brief" mode="auto"></ai-prompt>',
      dataset: { lang: 'js' },
      ownerDocument: mockDoc,
      replaceChildren(frag) {
        nodes.push(...frag.children);
      },
    };

    highlightElement(codeEl);
    assert.equal(codeEl.dataset.highlighted, 'true');
    assert.ok(nodes.some((n) => n.kind === 'element' && n.className === 'hl-tag' && n.textContent === '<ai-prompt'));
    assert.ok(nodes.some((n) => n.kind === 'element' && n.className === 'hl-attr' && n.textContent === 'mode'));
  });

  it('keeps client JS and HTML free of unsafe HTML/script sinks and anthropomorphism', () => {
    const jsFiles = [
      'public/app.js',
      'public/lib/ai-prompt-element.js',
      'public/lib/cell-engine.js',
      'public/lib/syntax-highlight.js',
    ];
    const unsafeSinkRe =
      /\b(innerHTML|outerHTML|insertAdjacentHTML|setHTMLUnsafe|createContextualFragment|document\.write|eval)\b|\bnew\s+Function\b|\bsrcdoc\b/;

    for (const rel of jsFiles) {
      const src = fs.readFileSync(path.join(root, rel), 'utf8');
      assert.equal(unsafeSinkRe.test(src), false, `Unsafe sink detected in ${rel}`);
    }

    const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
    assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, 'Inline <script> detected in public/index.html');
    assert.equal(/\son[a-z]+\s*=/i.test(html), false, 'Inline on*= handler detected in public/index.html');
    assert.equal(/\bsrcdoc\s*=/i.test(html), false, 'srcdoc detected in public/index.html');

    const bannedWords = /\b(thinks|believes|knows|understands|wants|learns|remembers|brain)\b/i;
    for (const rel of ['public/index.html', ...jsFiles, 'src/worker.ts']) {
      const content = fs.readFileSync(path.join(root, rel), 'utf8');
      const match = content.match(bannedWords);
      assert.equal(match, null, `${rel} contains anthropomorphic term: ${match?.[0]}`);
    }
  });
});
