export type TokenType =
  | "plain"
  | "kw"
  | "str"
  | "cm"
  | "num"
  | "fn"
  | "tag"
  | "attr"
  | "key"
  | "hdr"
  | "ok"
  | "deny";

export interface HighlightToken {
  type: TokenType;
  value: string;
}

export type HighlightLanguage = "auto" | "js" | "json" | "wire" | "plain";

export interface HighlightDocumentLike {
  createDocumentFragment(): { appendChild(node: unknown): unknown };
  createTextNode(data: string): unknown;
  createElement(tagName: string): { className: string; textContent: string | null };
}

export interface HighlightCodeElement {
  textContent: string | null;
  dataset?: Record<string, string | undefined>;
  ownerDocument: HighlightDocumentLike | null;
  replaceChildren(...nodes: unknown[]): void;
}

export function detectLanguage(source: string): HighlightLanguage;
export function tokenizeCode(
  source: string,
  language?: HighlightLanguage
): HighlightToken[];
export function highlightElement(
  codeEl: HighlightCodeElement | null,
  sourceText?: string | null,
  language?: HighlightLanguage
): void;
