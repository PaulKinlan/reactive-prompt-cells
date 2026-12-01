import { CellGraphEngine, CellSnapshot, ConflictResolution } from './cell-engine.js';

export class AiPromptElement extends HTMLElement {
  static observedAttributes: string[];
  static setDefaultEngine(engine: CellGraphEngine | null): void;
  static readonly totalActiveListeners: number;

  readonly cellId: string;
  readonly activeListenerCount: number;
  readonly engine: CellGraphEngine;
  readonly output: string;
  readonly state: string;

  connectEngine(engine: CellGraphEngine, rootNode?: Document | Element | null): void;
  setRootNode(rootNode: unknown): void;
  connectedCallback(): void;
  disconnectedCallback(): void;
  attributeChangedCallback(name: string, oldValue: string | null, newValue: string | null): void;
  run(options?: { force?: boolean }): Promise<unknown>;
  abort(reason?: string): boolean;
  pin(text: string): Promise<void>;
  resolveConflict(action: ConflictResolution, mergedText?: string): Promise<CellSnapshot | null>;
  inspectAttributes(): Record<string, string>;
}
