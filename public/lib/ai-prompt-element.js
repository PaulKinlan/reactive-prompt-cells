/**
 * Declarative <ai-prompt> Custom Element backed by CellGraphEngine.
 * Wires dependencies via `watch="#a, #b"`, enforces cost/execution policies
 * (`mode="auto|debounce|manual|frozen"`, `policy="switch|exhaust|concat"`),
 * reflects `data-state` and `aria-busy`, and cleans up all DOM listeners
 * and active AbortControllers in disconnectedCallback().
 */

import { CellGraphEngine } from './cell-engine.js';

const BaseHTMLElement =
  typeof globalThis.HTMLElement === 'function'
    ? globalThis.HTMLElement
    : class {
        /** @type {Map<string, string>} */
        #attrs = new Map();
        /** @type {EventTarget} */
        #events = new EventTarget();
        id = '';
        isConnected = false;

        /** @param {string} name */
        getAttribute(name) {
          return this.#attrs.has(name) ? this.#attrs.get(name) ?? null : null;
        }
        /**
         * @param {string} name
         * @param {string} value
         */
        setAttribute(name, value) {
          const prev = this.getAttribute(name);
          const next = String(value);
          this.#attrs.set(name, next);
          if (name === 'id') this.id = next;
          // @ts-ignore
          if (typeof this.attributeChangedCallback === 'function' && prev !== next) {
            // @ts-ignore
            this.attributeChangedCallback(name, prev, next);
          }
        }
        /** @param {string} name */
        hasAttribute(name) {
          return this.#attrs.has(name);
        }
        /** @param {string} name */
        removeAttribute(name) {
          const prev = this.getAttribute(name);
          this.#attrs.delete(name);
          // @ts-ignore
          if (typeof this.attributeChangedCallback === 'function' && prev !== null) {
            // @ts-ignore
            this.attributeChangedCallback(name, prev, null);
          }
        }
        /** @param {string} _selector */
        querySelector(_selector) {
          return null;
        }
        /** @returns {ElementInternals | null} */
        attachInternals() {
          /** @type {string | FormData | File | null} */
          let formValue = null;
          let validityMessage = '';
          return /** @type {any} */ ({
            form: null,
            get formValue() {
              return formValue;
            },
            get validationMessage() {
              return validityMessage;
            },
            /** @param {string | FormData | File | null} value */
            setFormValue(value) {
              formValue = value;
            },
            /**
             * @param {ValidityStateFlags} [flags]
             * @param {string} [message]
             */
            setValidity(flags = {}, message = '') {
              validityMessage = Object.values(flags).some(Boolean) ? message : '';
            },
          });
        }
        /** @param {Event} event */
        dispatchEvent(event) {
          return this.#events.dispatchEvent(event);
        }
        /**
         * @param {string} type
         * @param {EventListenerOrEventListenerObject} listener
         * @param {AddEventListenerOptions | boolean} [options]
         */
        addEventListener(type, listener, options) {
          this.#events.addEventListener(type, listener, options);
        }
        /**
         * @param {string} type
         * @param {EventListenerOrEventListenerObject} listener
         * @param {EventListenerOptions | boolean} [options]
         */
        removeEventListener(type, listener, options) {
          this.#events.removeEventListener(type, listener, options);
        }
      };

/** @type {CellGraphEngine | null} */
let defaultSharedEngine = null;

/** @type {Set<AiPromptElement>} */
const activeElements = new Set();

export class AiPromptElement extends BaseHTMLElement {
  static formAssociated = true;
  static observedAttributes = ['watch', 'policy', 'mode', 'debounce', 'prompt', 'model', 'system', 'frozen', 'name'];

  /**
   * Bind a shared CellGraphEngine for declarative <ai-prompt> elements.
   * @param {CellGraphEngine | null} engine
   */
  static setDefaultEngine(engine) {
    defaultSharedEngine = engine;
  }

  /**
   * Total active listeners across all connected <ai-prompt> elements.
   * @returns {number}
   */
  static get totalActiveListeners() {
    let total = 0;
    for (const el of activeElements) {
      total += el.activeListenerCount;
    }
    return total;
  }

  /** @type {CellGraphEngine | null} */
  #engine = null;
  /** @type {AbortController | null} */
  #listenerAbortController = null;
  /** @type {MutationObserver[]} */
  #mutationObservers = [];
  /** @type {(() => void) | null} */
  #unsubscribeEngine = null;
  /** @type {number} */
  #activeListenerCount = 0;
  /** @type {boolean} */
  #reflectingAttributes = false;
  /** @type {any} */
  #customRoot = null;
  /** @type {string} */
  #lastEmittedOutput = '';
  /** @type {string} */
  #lastState = 'idle';
  /** @type {HTMLElement | null} */
  #outputNode = null;
  /** @type {boolean} */
  #connected = false;
  /** @type {ElementInternals | null} */
  #internals = null;
  /** @type {string} */
  #lastFormValue = '';

  constructor() {
    super();
    if (typeof this.attachInternals === 'function') {
      try {
        this.#internals = this.attachInternals();
      } catch {
        this.#internals = null;
      }
    }
  }

  get internals() {
    return this.#internals;
  }

  get form() {
    return this.#internals ? this.#internals.form : null;
  }

  get name() {
    return this.getAttribute('name') || this.cellId;
  }

  get value() {
    return this.output;
  }

  /** @returns {string} */
  get formValue() {
    return this.#lastFormValue;
  }

  /**
   * Standard form-associated lifecycle hook when ancestor fieldset/form disables the control.
   * @param {boolean} disabled
   */
  formDisabledCallback(disabled) {
    if (!this.#connected) return;
    void this.engine.setFrozen(this.cellId, Boolean(disabled));
  }

  /**
   * Standard form-associated lifecycle hook when the owning <form> resets.
   */
  formResetCallback() {
    if (!this.#connected) return;
    void this.engine.unpinCell(this.cellId);
  }

  get cellId() {
    const idAttr = this.getAttribute('id') || this.id;
    if (idAttr) return idAttr;
    const generated = `ai-cell-${Math.random().toString(36).slice(2, 8)}`;
    this.setAttribute('id', generated);
    return generated;
  }

  get activeListenerCount() {
    return this.#activeListenerCount;
  }

  get engine() {
    if (!this.#engine) {
      this.#engine = defaultSharedEngine || new CellGraphEngine();
    }
    return this.#engine;
  }

  get output() {
    const snap = this.engine.getCell(this.cellId);
    return snap ? snap.output : '';
  }

  get state() {
    const snap = this.engine.getCell(this.cellId);
    return snap ? snap.state : 'idle';
  }

  /**
   * Attach an explicit CellGraphEngine instance (useful for isolated tests or multi-graph pages).
   * @param {CellGraphEngine} engine
   * @param {any} [rootNode]
   */
  connectEngine(engine, rootNode = null) {
    this.#engine = engine;
    if (rootNode) {
      this.#customRoot = rootNode;
    }
    if (this.#connected) {
      this.#teardownBindings(false);
      this.#setupBindings();
    }
  }

  /**
   * Override root used for resolving `watch` selectors (primarily for Node tests).
   * @param {any} rootNode
   */
  setRootNode(rootNode) {
    this.#customRoot = rootNode;
  }

  connectedCallback() {
    this.#connected = true;
    activeElements.add(this);
    this.#setupBindings();
  }

  disconnectedCallback() {
    this.#connected = false;
    activeElements.delete(this);
    this.#teardownBindings(true);
  }

  /**
   * @param {string} name
   * @param {string | null} oldValue
   * @param {string | null} newValue
   */
  attributeChangedCallback(name, oldValue, newValue) {
    if (this.#reflectingAttributes || oldValue === newValue) return;
    if (!this.#connected) return;

    const engine = this.engine;
    const id = this.cellId;
    if (name === 'mode' && newValue) {
      void engine.setCellMode(id, /** @type {any} */ (newValue));
    } else if (name === 'frozen') {
      void engine.setFrozen(id, newValue !== null && newValue !== 'false');
    } else if (name === 'policy' && newValue) {
      engine.setCellPolicy(id, /** @type {any} */ (newValue));
    } else if (name === 'watch' || name === 'prompt' || name === 'debounce' || name === 'model' || name === 'system') {
      this.#teardownBindings(false);
      this.#setupBindings();
    }
  }

  /**
   * Trigger explicit execution on this cell (respecting manual mode).
   * @param {{ force?: boolean }} [options]
   */
  run(options = {}) {
    return this.engine.runCell(this.cellId, options);
  }

  /**
   * Abort any in-flight run on this cell.
   * @param {string} [reason]
   */
  abort(reason = 'element-abort') {
    return this.engine.abortCell(this.cellId, reason);
  }

  /**
   * Pin a human edit onto this cell.
   * @param {string} text
   */
  pin(text) {
    return this.engine.pinOutput(this.cellId, text);
  }

  /**
   * Resolve a conflict on this cell.
   * @param {'keepPinned' | 'acceptCandidate' | 'mergeCandidate'} action
   * @param {string} [mergedText]
   */
  resolveConflict(action, mergedText) {
    return this.engine.resolveConflict(this.cellId, action, mergedText);
  }

  /**
   * Inspect live reflected DOM attributes as a plain object.
   */
  inspectAttributes() {
    return {
      id: this.cellId,
      watch: this.getAttribute('watch') || '',
      mode: this.getAttribute('mode') || 'auto',
      policy: this.getAttribute('policy') || 'switch',
      debounce: this.getAttribute('debounce') || '350',
      'data-state': this.getAttribute('data-state') || 'idle',
      'aria-busy': this.getAttribute('aria-busy') || 'false',
      'data-hash': this.getAttribute('data-hash') || '',
      'data-cache': this.getAttribute('data-cache') || 'none',
      'data-tokens': this.getAttribute('data-tokens') || '0',
      'data-listeners': this.getAttribute('data-listeners') || '0',
    };
  }

  #resolvePromptTemplate() {
    const attrPrompt = this.getAttribute('prompt');
    if (attrPrompt !== null) return attrPrompt;
    const tpl = this.querySelector?.('template[data-prompt]');
    if (tpl && 'content' in tpl && tpl.content) {
      return tpl.content.textContent || '';
    }
    return '';
  }

  #resolveRoot() {
    if (this.#customRoot) return this.#customRoot;
    if ('getRootNode' in this && typeof this.getRootNode === 'function') {
      const root = /** @type {any} */ (this.getRootNode());
      if (root && typeof root.querySelectorAll === 'function') return root;
    }
    if (typeof globalThis.document !== 'undefined') return globalThis.document;
    return null;
  }

  #parseWatchSelectors() {
    const raw = this.getAttribute('watch') || '';
    return raw
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
  }

  #setupBindings() {
    const engine = this.engine;
    const id = this.cellId;
    const selectors = this.#parseWatchSelectors();
    const root = this.#resolveRoot();
    const deps = [];

    this.#listenerAbortController = new AbortController();
    const signal = this.#listenerAbortController.signal;
    let listenerCount = 0;

    if (root && typeof root.querySelectorAll === 'function') {
      for (const selector of selectors) {
        let targets = [];
        try {
          targets = Array.from(root.querySelectorAll(selector));
        } catch {
          targets = [];
        }
        for (const target of targets) {
          const depId = target.getAttribute?.('id') || target.id || selector.replace(/^#/, '');
          if (!depId || deps.includes(depId)) continue;
          deps.push(depId);

          const isUpstreamCell =
            String(target.tagName || '').toUpperCase() === 'AI-PROMPT' ||
            target instanceof AiPromptElement;

          if (isUpstreamCell) {
            target.addEventListener(
              'ai-prompt:output',
              () => {
                // Upstream <ai-prompt> already propagates inside shared engine;
                // if separate engine instances are used, mirror output as input.
                if (target.engine !== engine) {
                  void engine.setInput(depId, target.output || '');
                }
              },
              { signal }
            );
            listenerCount += 1;
          } else {
            const readValue = () =>
              'value' in target && target.value !== undefined
                ? String(target.value)
                : String(target.textContent || '');
            // Seed initial value cleanly before registering cell.
            if (!engine.inputs.has(depId)) {
              engine.inputs.set(depId, readValue());
            }
            const onInputChange = () => {
              void engine.setInput(depId, readValue());
            };
            target.addEventListener('input', onInputChange, { signal });
            target.addEventListener('change', onInputChange, { signal });
            listenerCount += 2;

            const isEditableSurface =
              target.getAttribute?.('contenteditable') === 'true' ||
              Boolean(/** @type {any} */ (target).isContentEditable);
            if (isEditableSurface && typeof globalThis.MutationObserver === 'function') {
              const observer = new globalThis.MutationObserver(() => {
                onInputChange();
              });
              observer.observe(target, {
                characterData: true,
                childList: true,
                subtree: true,
              });
              this.#mutationObservers.push(observer);
              listenerCount += 1;
            }
          }
        }
      }
    } else {
      for (const selector of selectors) {
        deps.push(selector.replace(/^#/, ''));
      }
    }

    const modeAttr = this.getAttribute('mode') || (this.hasAttribute('frozen') ? 'frozen' : 'auto');
    const policyAttr = this.getAttribute('policy') || 'switch';
    const debounceAttr = Number.parseInt(this.getAttribute('debounce') || '350', 10);

    engine.registerCell({
      id,
      label: this.getAttribute('label') || id,
      template: this.#resolvePromptTemplate(),
      deps,
      mode: /** @type {any} */ (modeAttr),
      policy: /** @type {any} */ (policyAttr),
      debounceMs: Number.isFinite(debounceAttr) ? debounceAttr : 350,
      model: this.getAttribute('model') || 'worker-edge',
      systemPrompt: this.getAttribute('system') || '',
    });

    this.#unsubscribeEngine = engine.subscribe((event) => {
      if (!event || event.cellId === id || event.type === 'chunk') {
        const snap = engine.getCell(id);
        if (snap) {
          this.#syncDomFromCell(snap);
        }
      }
    });
    listenerCount += 1;

    this.#activeListenerCount = listenerCount;
    const snap = engine.getCell(id);
    if (snap) {
      this.#syncDomFromCell(snap);
    }
  }

  /**
   * @param {boolean} abortActiveRun
   */
  #teardownBindings(abortActiveRun) {
    if (abortActiveRun && this.#engine) {
      this.#engine.abortCell(this.cellId, 'disconnected');
    }
    if (this.#listenerAbortController) {
      this.#listenerAbortController.abort('disconnected');
      this.#listenerAbortController = null;
    }
    for (const observer of this.#mutationObservers) {
      observer.disconnect();
    }
    this.#mutationObservers.length = 0;
    if (this.#unsubscribeEngine) {
      this.#unsubscribeEngine();
      this.#unsubscribeEngine = null;
    }
    this.#activeListenerCount = 0;

    this.#reflectingAttributes = true;
    try {
      this.setAttribute('data-listeners', '0');
      this.setAttribute('aria-busy', 'false');
    } finally {
      this.#reflectingAttributes = false;
    }

    if (abortActiveRun) {
      this.dispatchEvent(
        new CustomEvent('ai-prompt:disconnected', {
          bubbles: true,
          detail: { cellId: this.cellId, activeListenerCount: 0 },
        })
      );
    }
  }

  /**
   * @param {any} cell
   */
  #syncDomFromCell(cell) {
    const busy = cell.state === 'pending' || cell.state === 'streaming';
    const hash = cell.outputHash || cell.pendingHash || '';
    const displayText =
      cell.state === 'error' && cell.error
        ? `Error: ${cell.error}`
        : cell.state === 'streaming' && cell.streamingText
          ? cell.streamingText
          : cell.output || '';

    this.#lastFormValue = cell.output || '';
    if (this.#internals && typeof this.#internals.setFormValue === 'function') {
      this.#internals.setFormValue(this.#lastFormValue);
      if (typeof this.#internals.setValidity === 'function') {
        if (cell.state === 'error' && cell.error) {
          this.#internals.setValidity({ customError: true }, cell.error);
        } else {
          this.#internals.setValidity({});
        }
      }
    }

    this.#reflectingAttributes = true;
    try {
      this.setAttribute('data-state', cell.state);
      this.setAttribute('aria-busy', busy ? 'true' : 'false');
      this.setAttribute('mode', cell.mode);
      this.setAttribute('policy', cell.policy);
      this.setAttribute('data-hash', hash);
      this.setAttribute('data-cache', cell.cacheStatus || 'none');
      this.setAttribute('data-tokens', String(cell.estTokens || cell.pendingInputTokens || 0));
      this.setAttribute('data-listeners', String(this.#activeListenerCount));
      this.setAttribute('data-form-associated', 'true');
    } finally {
      this.#reflectingAttributes = false;
    }

    if (typeof globalThis.document !== 'undefined' && !this.hasAttribute('headless')) {
      if (!this.#outputNode) {
        const existing = this.querySelector?.('.ai-prompt-output');
        if (existing) {
          this.#outputNode = /** @type {HTMLElement} */ (existing);
        } else if ('appendChild' in this && typeof this.appendChild === 'function') {
          const out = globalThis.document.createElement('output');
          out.className = 'ai-prompt-output';
          this.appendChild(out);
          this.#outputNode = out;
        }
      }
      if (this.#outputNode) {
        this.#outputNode.textContent = displayText;
      }
    }

    if (cell.state !== this.#lastState) {
      const prevState = this.#lastState;
      this.#lastState = cell.state;
      this.dispatchEvent(
        new CustomEvent('ai-prompt:state', {
          bubbles: true,
          detail: { cellId: cell.id, prevState, state: cell.state, cell },
        })
      );
    }

    if (cell.output !== this.#lastEmittedOutput) {
      this.#lastEmittedOutput = cell.output;
      this.dispatchEvent(
        new CustomEvent('ai-prompt:output', {
          bubbles: true,
          detail: { cellId: cell.id, output: cell.output, hash: cell.outputHash },
        })
      );
    }
  }
}

if (typeof globalThis.customElements !== 'undefined' && !globalThis.customElements.get('ai-prompt')) {
  globalThis.customElements.define('ai-prompt', AiPromptElement);
}
