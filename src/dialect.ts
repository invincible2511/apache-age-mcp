import { tokenize, type Token } from "./cypher.js";

export type Severity = "error" | "warning" | "info";

export interface DialectRule {
  id: string;
  /** Example of the Neo4j form, for the cheat sheet. */
  neo4j: string;
  severity: Severity;
  message: string;
  fix: string;
  /** Returns the source offset of each occurrence. Receives tokens only, so strings and comments never match. */
  match(view: TokenView): number[];
  /** First AGE version that accepts the form. Without it, no tested version does. */
  since?: string;
}

export interface Problem {
  rule: string;
  severity: Severity;
  message: string;
  fix: string;
  offset: number;
}

/** Tokens plus the bracket structure the rules need. */
export interface TokenView {
  tokens: Token[];
  /** Index of the opening bracket enclosing each token, or -1 at top level. */
  parent: number[];
  /** Index of the matching closing bracket for each opening bracket, or -1. */
  close: number[];
}

const OPEN = new Set(["(", "[", "{"]);
const CLOSE = new Set([")", "]", "}"]);

function buildView(tokens: Token[]): TokenView {
  const parent: number[] = [];
  const close: number[] = tokens.map(() => -1);
  const stack: number[] = [];
  tokens.forEach((token, i) => {
    if (token.kind === "symbol" && CLOSE.has(token.text)) {
      const open = stack.pop();
      parent.push(open ?? -1);
      if (open !== undefined) close[open] = i;
      return;
    }
    parent.push(stack.at(-1) ?? -1);
    if (token.kind === "symbol" && OPEN.has(token.text)) stack.push(i);
  });
  return { tokens, parent, close };
}

const isSym = (token: Token | undefined, text: string) => token?.kind === "symbol" && token.text === text;
const upper = (token: Token | undefined) => (token?.kind === "word" ? token.text.toUpperCase() : undefined);

/** A word used as a keyword or function name, not as `n.set`, `:Create` or `{set: 1}`. */
function isBare(tokens: Token[], i: number): boolean {
  const prev = tokens[i - 1];
  const next = tokens[i + 1];
  if (isSym(prev, ":")) return false;
  if (isSym(prev, ".") && tokens[i - 2]?.kind !== "number") return false;
  if (isSym(next, ":")) return false;
  return true;
}

function keywordAt(view: TokenView, names: string[], followedBy?: (next: Token | undefined, i: number) => boolean) {
  const found: number[] = [];
  view.tokens.forEach((token, i) => {
    if (token.kind !== "word" || !names.includes(token.text.toUpperCase()) || !isBare(view.tokens, i)) return;
    if (followedBy && !followedBy(view.tokens[i + 1], i)) return;
    found.push(token.start);
  });
  return found;
}

const NOT_IMPLEMENTED = "AGE does not accept";
const BEFORE_1_8 = "AGE before 1.8 does not accept";

function labelAlternation({ tokens, parent }: TokenView): number[] {
  const found: number[] = [];
  const colons = new Map<number, number>();
  tokens.forEach((token, i) => {
    if (token.kind !== "symbol") return;
    const frame = parent[i]!;
    const open = tokens[frame];
    if (token.text === "|" && isSym(open, "[") && isSym(tokens[frame - 1], "-")) found.push(token.start);
    if (token.text === ":" && isSym(open, "(")) {
      const seen = (colons.get(frame) ?? 0) + 1;
      colons.set(frame, seen);
      if (seen === 2 && tokens[i - 1]?.kind !== "symbol") found.push(token.start);
    }
  });
  return found;
}

function mergeActions(view: TokenView): number[] {
  const { tokens } = view;
  const found: number[] = [];
  tokens.forEach((token, i) => {
    if (upper(token) !== "ON" || !isBare(tokens, i)) return;
    const action = upper(tokens[i + 1]);
    if ((action === "CREATE" || action === "MATCH") && upper(tokens[i + 2]) === "SET") found.push(token.start);
  });
  return found;
}

function pathFunctions(view: TokenView): number[] {
  return keywordAt(view, ["SHORTESTPATH", "ALLSHORTESTPATHS"], (next) => isSym(next, "("));
}

function startsRelationship(tokens: Token[], i: number): boolean {
  const next = tokens[i + 1];
  if (isSym(tokens[i], "-")) return isSym(next, "[") || isSym(next, "-") || isSym(next, ">");
  return isSym(tokens[i], "<") && isSym(next, "-");
}

function patternComprehension({ tokens, parent, close }: TokenView): number[] {
  const found: number[] = [];
  tokens.forEach((token, i) => {
    if (!isSym(token, "[") || isSym(tokens[i - 1], "-")) return;
    let first = i + 1;
    if (tokens[first]?.kind === "word" && isSym(tokens[first + 1], "=")) first += 2;
    if (!isSym(tokens[first], "(")) return;
    const inner = tokens[first + 1];
    if (inner?.kind !== "word" && !isSym(inner, ":") && !isSym(inner, ")")) return;
    if (!startsRelationship(tokens, close[first]! + 1)) return;
    const end = close[i]! === -1 ? tokens.length : close[i]!;
    const hasBar = tokens.some((t, j) => j > i && j < end && parent[j] === i && isSym(t, "|"));
    if (hasBar) found.push(token.start);
  });
  return found;
}

const WHERE_END = new Set([
  "RETURN", "WITH", "MATCH", "OPTIONAL", "UNWIND", "CREATE", "MERGE", "DELETE", "REMOVE", "SET", "DETACH",
  "ORDER", "SKIP", "LIMIT", "UNION", "CALL",
]);

function bareWherePatterns({ tokens, parent, close }: TokenView): number[] {
  const found = new Set<number>();
  const inExistsScope = (index: number): boolean => {
    for (let frame = parent[index]!; frame !== -1; frame = parent[frame]!) {
      const before = upper(tokens[frame - 1]);
      if (isSym(tokens[frame], "(") && before === "EXISTS") return true;
      if (isSym(tokens[frame], "{") && (before === "EXISTS" || before === "COUNT")) return true;
    }
    return false;
  };

  tokens.forEach((token, w) => {
    if (upper(token) !== "WHERE" || !isBare(tokens, w)) return;
    const level = parent[w]!;
    const end = level === -1 ? tokens.length : close[level] === -1 ? tokens.length : close[level]!;
    for (let i = w + 1; i < end; i++) {
      const t = tokens[i]!;
      if (parent[i] === level) {
        if (isSym(t, ";") || isSym(t, "|")) break;
        const word = upper(t);
        if (word !== undefined && WHERE_END.has(word) && isBare(tokens, i)) break;
      }
      if (!isSym(t, ")")) continue;
      const a = tokens[i + 1];
      const b = tokens[i + 2];
      const edge = (isSym(a, "-") && (isSym(b, "[") || isSym(b, "-"))) || (isSym(a, "<") && isSym(b, "-"));
      if (!edge || inExistsScope(i)) continue;
      // Only the first node of a chain reports, so a multi-hop pattern is one problem.
      const open = parent[i]!;
      if (isSym(tokens[open - 1], "-") || isSym(tokens[open - 1], ">")) continue;
      found.add(tokens[open]!.start);
    }
  });
  return [...found];
}

export const DIALECT_RULES: DialectRule[] = [
  {
    id: "label-alternation",
    neo4j: "MATCH (a)-[r:A|B]->(b), MATCH (n:A:B)",
    severity: "error",
    message: `${NOT_IMPLEMENTED} several labels in one pattern element ([:A|B] or (:A:B)); each relationship or node takes one label.`,
    fix: "Match without the label and filter, e.g. MATCH (a)-[r]->(b) WHERE type(r) IN ['A', 'B'], or combine one query per label with UNION.",
    match: labelAlternation,
  },
  {
    id: "merge-on-action",
    neo4j: "MERGE (n:P {id: 1}) ON CREATE SET n.new = true ON MATCH SET n.seen = true",
    severity: "error",
    since: "1.8",
    message: `${BEFORE_1_8} MERGE ... ON CREATE SET / ON MATCH SET.`,
    fix: "Use MERGE on its own, then SET the properties, using coalesce(n.prop, value) to keep an existing value.",
    match: mergeActions,
  },
  {
    id: "call-subquery",
    neo4j: "CALL { MATCH (n) RETURN n } RETURN n",
    severity: "error",
    message: `${NOT_IMPLEMENTED} CALL { ... } subqueries; CALL takes a function.`,
    fix: "Chain the parts with WITH. EXISTS { } and COUNT { } subqueries are supported.",
    match: (view) => keywordAt(view, ["CALL"], (next) => isSym(next, "{")),
  },
  {
    id: "apoc",
    neo4j: "CALL apoc.create.node(['P'], {}) / apoc.text.join(...)",
    severity: "error",
    message: "apoc.* procedures and functions are not available in Apache AGE.",
    fix: "Use plain Cypher, or an AGE or PostgreSQL function.",
    match: ({ tokens }) =>
      tokens.flatMap((token, i) => {
        if (token.kind !== "word" || token.text.toLowerCase() !== "apoc" || !isBare(tokens, i)) return [];
        let j = i + 1;
        while (isSym(tokens[j], ".") && tokens[j + 1]?.kind === "word") j += 2;
        return j > i + 1 && isSym(tokens[j], "(") ? [token.start] : [];
      }),
  },
  {
    id: "foreach",
    neo4j: "FOREACH (x IN xs | CREATE (:P {v: x}))",
    severity: "error",
    message: `${NOT_IMPLEMENTED} FOREACH.`,
    fix: "Use UNWIND to iterate over a list, then CREATE, MERGE or SET on each element.",
    match: (view) => keywordAt(view, ["FOREACH"], (next) => isSym(next, "(")),
  },
  {
    id: "load-csv",
    neo4j: "LOAD CSV FROM 'file.csv' AS row",
    severity: "error",
    message: `${NOT_IMPLEMENTED} LOAD CSV.`,
    fix: "Load files with AGE's load_labels_from_file and load_edges_from_file, or pass rows as params and use UNWIND.",
    match: (view) => keywordAt(view, ["LOAD"], (next) => upper(next) === "CSV"),
  },
  {
    id: "shortest-path",
    neo4j: "shortestPath((a)-[*]-(b))",
    severity: "error",
    message: `${NOT_IMPLEMENTED} shortestPath() or allShortestPaths().`,
    fix: "Match a bounded variable-length path, e.g. MATCH p = (a)-[*1..6]->(b) RETURN p ORDER BY length(p) LIMIT 1.",
    match: pathFunctions,
  },
  {
    id: "pattern-comprehension",
    neo4j: "[(a)-->(b) | b.name]",
    severity: "error",
    message: `${NOT_IMPLEMENTED} pattern comprehension ([(a)-->(b) | b.name]).`,
    fix: "MATCH the pattern and collect() the expression, with OPTIONAL MATCH if rows without a match must be kept.",
    match: patternComprehension,
  },
  {
    id: "list-predicate",
    neo4j: "any(x IN xs WHERE x > 1), reduce(s = 0, x IN xs | s + x)",
    severity: "error",
    since: "1.8",
    message: `${BEFORE_1_8} reduce(), any(), all(), none() or single().`,
    fix: "UNWIND the list and aggregate (count, sum, collect), or use a list comprehension such as size([x IN xs WHERE x > 1]) > 0.",
    match: (view) => keywordAt(view, ["REDUCE", "ANY", "ALL", "NONE", "SINGLE"], (next) => isSym(next, "(")),
  },
  {
    id: "bare-pattern-predicate",
    neo4j: "MATCH (a) WHERE (a)-[:R]->()",
    severity: "error",
    since: "1.8",
    message: `${BEFORE_1_8} a bare pattern as a WHERE predicate.`,
    fix: "Wrap the pattern in exists(), e.g. WHERE exists((a)-[:R]->()).",
    match: bareWherePatterns,
  },
];

function atLeast(version: string, minimum: string): boolean {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  const [minMajor = 0, minMinor = 0] = minimum.split(".").map(Number);
  return major > minMajor || (major === minMajor && minor >= minMinor);
}

/** The rules that apply to an installed AGE version, or all of them when it is unknown. */
export function rulesFor(version: string | undefined): DialectRule[] {
  return DIALECT_RULES.filter((rule) => !(rule.since && version && atLeast(version, rule.since)));
}

/** Runs every dialect rule on a query. Strings and comments are skipped because rules see tokens only. */
export function checkDialect(cypher: string, rules: DialectRule[] = DIALECT_RULES): Problem[] {
  const view = buildView(tokenize(cypher));
  return rules
    .flatMap((rule) =>
      rule.match(view).map((offset) => ({
        rule: rule.id,
        severity: rule.severity,
        message: rule.message,
        fix: rule.fix,
        offset,
      })),
    )
    .sort((a, b) => a.offset - b.offset);
}

export interface NameRef {
  name: string;
  offset: number;
}

export interface ReferencedNames {
  vertexLabels: NameRef[];
  edgeLabels: NameRef[];
  propertyKeys: NameRef[];
}

const unquote = (token: Token) => (token.kind === "quoted" ? token.text.slice(1, -1).replaceAll("``", "`") : token.text);
const isName = (token: Token | undefined): token is Token => token?.kind === "word" || token?.kind === "quoted";

/** Labels and property keys a query mentions, first occurrence of each. */
export function referencedNames(cypher: string): ReferencedNames {
  const { tokens, parent } = buildView(tokenize(cypher));
  const seen = new Set<string>();
  const result: ReferencedNames = { vertexLabels: [], edgeLabels: [], propertyKeys: [] };
  const add = (list: NameRef[], kind: string, token: Token) => {
    const name = unquote(token);
    if (seen.has(`${kind}:${name}`)) return;
    seen.add(`${kind}:${name}`);
    list.push({ name, offset: token.start });
  };
  const isRelFrame = (frame: number) => isSym(tokens[frame], "[") && isSym(tokens[frame - 1], "-");
  // (n:Label ...) or (:Label ...); a function call never has a colon right after its first argument name.
  const isNodeColon = (i: number) => isSym(tokens[i - 1], "(") || (isName(tokens[i - 1]) && isSym(tokens[i - 2], "("));
  const isPatternFrame = (frame: number) => isSym(tokens[frame], "(") || isRelFrame(frame);

  tokens.forEach((token, i) => {
    const frame = parent[i]!;
    const name = tokens[i + 1];
    if (isSym(token, ":") && isName(name) && frame !== -1 && (isRelFrame(frame) || (isSym(tokens[frame], "(") && isNodeColon(i)))) {
      if (isSym(tokens[frame], "(")) add(result.vertexLabels, "v", name);
      else add(result.edgeLabels, "e", name);
    } else if (isSym(token, ".") && isName(name) && isName(tokens[i - 1]) && tokens[i - 1]!.kind !== "number" && !isSym(tokens[i + 2], "(")) {
      add(result.propertyKeys, "p", name);
    } else if (isName(token) && isSym(name, ":") && isSym(tokens[frame], "{") && frame > 0 && isPatternFrame(parent[frame]!)) {
      add(result.propertyKeys, "p", token);
    }
  });
  return result;
}

function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    }
    row = next;
  }
  return row[b.length]!;
}

/** The known name nearest to `name` (case-insensitively), if it is close enough to be a likely typo. */
export function closestName(name: string, known: Iterable<string>): string | undefined {
  const target = name.toLowerCase();
  const limit = Math.min(3, Math.max(2, Math.floor(name.length / 3)), name.length - 1);
  let best: { name: string; distance: number } | undefined;
  for (const candidate of [...known].sort()) {
    const distance = editDistance(target, candidate.toLowerCase());
    if (distance <= limit && (best === undefined || distance < best.distance)) best = { name: candidate, distance };
  }
  return best?.name;
}
