import { UserError } from "./errors.js";

export type TokenKind = "word" | "param" | "number" | "string" | "quoted" | "symbol";

export interface Token {
  kind: TokenKind;
  text: string;
  start: number;
  end: number;
  /** Bracket nesting depth of the token: (), [] and {} all count. */
  depth: number;
}

const WORD_START = /[\p{L}_]/u;
const WORD_PART = /[\p{L}\p{N}_]/u;
const NUMBER = /\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

/**
 * Splits Cypher into tokens, dropping whitespace and comments. String and
 * backtick escaping follows the AGE scanner closely enough that a keyword the
 * tokenizer considers quoted is also quoted for AGE. Unterminated strings,
 * identifiers and comments are rejected because AGE rejects them too.
 */
export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let depth = 0;
  let i = 0;
  const push = (kind: TokenKind, start: number, end: number, at = depth) =>
    tokens.push({ kind, text: source.slice(start, end), start, end, depth: at });

  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (/\s/.test(ch)) {
      i++;
    } else if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n" && source[i] !== "\r") i++;
    } else if (ch === "/" && next === "*") {
      const close = source.indexOf("*/", i + 2);
      if (close === -1) throw new UserError("Cypher has an unterminated /* comment.");
      i = close + 2;
    } else if (ch === "'" || ch === '"') {
      const start = i++;
      while (i < source.length && source[i] !== ch) i += source[i] === "\\" ? 2 : 1;
      if (i >= source.length) throw new UserError("Cypher has an unterminated string literal.");
      push("string", start, ++i);
    } else if (ch === "`") {
      const start = i++;
      for (;;) {
        const close = source.indexOf("`", i);
        if (close === -1) throw new UserError("Cypher has an unterminated `quoted identifier`.");
        i = close + 1;
        if (source[i] !== "`") break;
        i++;
      }
      push("quoted", start, i);
    } else if (ch === "$") {
      const start = i++;
      while (i < source.length && WORD_PART.test(source[i]!)) i++;
      push("param", start, i);
    } else if (/[0-9]/.test(ch)) {
      // Deliberately narrow: in "1CREATE" or "1.CREATE" the keyword must stay a separate token.
      NUMBER.lastIndex = i;
      NUMBER.exec(source);
      push("number", i, NUMBER.lastIndex);
      i = NUMBER.lastIndex;
    } else if (WORD_START.test(ch)) {
      const start = i;
      while (i < source.length && WORD_PART.test(source[i]!)) i++;
      push("word", start, i);
    } else {
      if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
      push("symbol", i, i + 1);
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      i++;
    }
  }
  return tokens;
}

export const WRITE_CLAUSES = ["CREATE", "MERGE", "SET", "DELETE", "REMOVE", "DETACH"] as const;
const WRITE_SET = new Set<string>(WRITE_CLAUSES);

/**
 * Returns the write clauses used in a Cypher query, in order of first use.
 * Keywords used as a property key (`n.set`), label (`:Create`) or map key
 * (`{delete: 1}`) are not clauses and are ignored. Anything ambiguous, such as
 * a keyword right after a number (`1.CREATE`), is reported as a write.
 */
export function findWriteClauses(cypher: string): string[] {
  const tokens = tokenize(cypher);
  const found = new Set<string>();
  tokens.forEach((token, index) => {
    if (token.kind !== "word") return;
    const upper = token.text.toUpperCase();
    if (!WRITE_SET.has(upper)) return;
    const prev = tokens[index - 1];
    const next = tokens[index + 1];
    const beforePrev = tokens[index - 2];
    if (prev?.kind === "symbol" && prev.text === ":") return;
    if (prev?.kind === "symbol" && prev.text === "." && beforePrev !== undefined && beforePrev.kind !== "number") return;
    if (next?.kind === "symbol" && next.text === ":") return;
    found.add(upper);
  });
  return [...found];
}

/** Removes surrounding whitespace and one trailing semicolon. */
export function normalizeCypher(cypher: string): string {
  const trimmed = cypher.trim();
  const tokens = tokenize(trimmed);
  const last = tokens.at(-1);
  const body = last?.kind === "symbol" && last.text === ";" ? trimmed.slice(0, last.start).trimEnd() : trimmed;
  if (body.length === 0) throw new UserError("Cypher query is empty.");
  if (body.includes("\0")) throw new UserError("Cypher query must not contain NUL characters.");
  return body;
}

const PROJECTION_END = new Set(["ORDER", "SKIP", "LIMIT", "UNION"]);

/**
 * Derives result column names from the last top-level RETURN clause.
 * AGE needs the column list up front (`AS (a agtype, ...)`), and only the
 * count has to match, so names are used solely as keys in the JSON output.
 * Returns an empty array when the query has no RETURN.
 */
export function inferReturnColumns(cypher: string): string[] {
  const tokens = tokenize(cypher);
  let returnIndex = -1;
  tokens.forEach((token, index) => {
    if (token.depth === 0 && token.kind === "word" && token.text.toUpperCase() === "RETURN") returnIndex = index;
  });
  if (returnIndex === -1) return [];

  let i = returnIndex + 1;
  if (tokens[i]?.kind === "word" && tokens[i]!.text.toUpperCase() === "DISTINCT") i++;
  if (tokens[i]?.kind === "symbol" && tokens[i]!.text === "*") {
    throw new UserError("Cannot infer columns for RETURN *. List the returned expressions or pass `columns`.");
  }

  const items: Token[][] = [[]];
  for (; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.depth === 0) {
      if (token.kind === "word" && PROJECTION_END.has(token.text.toUpperCase())) break;
      if (token.kind === "symbol" && token.text === ";") break;
      if (token.kind === "symbol" && token.text === ",") {
        items.push([]);
        continue;
      }
    }
    items.at(-1)!.push(token);
  }
  if (items.some((item) => item.length === 0)) {
    throw new UserError("Could not parse the RETURN clause. Pass `columns` explicitly.");
  }

  return dedupeNames(items.map((item) => columnName(cypher, item)));
}

function columnName(source: string, item: Token[]): string {
  const alias = item.at(-1)!;
  const as = item.at(-2);
  if (item.length >= 3 && as?.kind === "word" && as.text.toUpperCase() === "AS" && as.depth === 0) {
    if (alias.kind === "word") return alias.text;
    if (alias.kind === "quoted") return alias.text.slice(1, -1).replaceAll("``", "`");
  }
  return source.slice(item[0]!.start, alias.end).replace(/\s+/g, " ");
}

/** Makes names unique by suffixing repeats: n, n_2, n_3. */
export function dedupeNames(names: string[]): string[] {
  const seen = new Map<string, number>();
  return names.map((name) => {
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    return count === 1 ? name : `${name}_${count}`;
  });
}

/**
 * Wraps text in a dollar-quoted SQL literal whose tag cannot be closed early
 * by anything inside the text, so the Cypher can never break out into SQL.
 */
export function dollarQuote(body: string): string {
  for (let n = 0; ; n++) {
    const tag = n === 0 ? "$cypher$" : `$cypher_${n}$`;
    if ((body + tag).indexOf(tag) === body.length) return `${tag}${body}${tag}`;
  }
}

const GRAPH_NAME = /^[A-Za-z_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?$/;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_IDENTIFIER_BYTES = 63;

/** Graph names follow AGE's rules: letters, digits, `_`, and `.`/`-` in the middle. */
export function assertGraphName(name: string): string {
  if (!GRAPH_NAME.test(name) || Buffer.byteLength(name) > MAX_IDENTIFIER_BYTES) {
    throw new UserError(
      `Invalid graph name ${JSON.stringify(name)}. Use letters, digits and underscores (max 63 characters).`,
    );
  }
  return name;
}

/** Labels and property keys that get interpolated into Cypher must be plain identifiers. */
export function assertIdentifier(value: string, what: string): string {
  if (!IDENTIFIER.test(value) || Buffer.byteLength(value) > MAX_IDENTIFIER_BYTES) {
    throw new UserError(
      `Invalid ${what} ${JSON.stringify(value)}. Use letters, digits and underscores, starting with a letter or underscore.`,
    );
  }
  return value;
}

/** Double-quotes a SQL identifier. */
export function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Single-quotes a SQL string literal (standard_conforming_strings is assumed on, the default since PostgreSQL 9.1). */
export function quoteLiteral(value: string): string {
  if (value.includes("\0")) throw new UserError("SQL literal must not contain NUL characters.");
  return `'${value.replaceAll("'", "''")}'`;
}

export interface CypherSqlOptions {
  graph: string;
  cypher: string;
  /** Number of result columns; at least one column is always declared. */
  columnCount: number;
  withParams: boolean;
  limit?: number;
}

/**
 * Builds `SELECT * FROM ag_catalog.cypher(...) AS (...)`. Result columns are
 * named c0..cN so user-supplied names never reach SQL; parameters are bound
 * as `$1` because AGE only accepts a bound parameter as the third argument.
 */
export function buildCypherSql(options: CypherSqlOptions): string {
  const graph = quoteLiteral(assertGraphName(options.graph));
  const count = Math.max(1, options.columnCount);
  const columns = Array.from({ length: count }, (_, i) => `c${i} agtype`).join(", ");
  const params = options.withParams ? ", $1" : "";
  const limit = options.limit === undefined ? "" : ` LIMIT ${Math.trunc(options.limit)}`;
  return `SELECT * FROM ag_catalog.cypher(${graph}, ${dollarQuote(options.cypher)}${params}) AS (${columns})${limit}`;
}
