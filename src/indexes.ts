import { quoteIdent, quoteLiteral } from "./cypher.js";

export interface LabelTable {
  label: string;
  schema: string;
  table: string;
}

export interface ExistingIndex {
  /** Name of the indexed table, without schema. */
  table: string;
  /** Output of pg_get_indexdef. */
  definition: string;
}

export interface IndexSuggestion {
  label: string;
  /** Property key, dotted for nested keys; for a GIN index, the keys of the containment filter. */
  property: string;
  kind: "btree" | "gin";
  /** A statement for the database owner to review and run. The server never executes it. */
  sql: string;
}

// In AGE 1.7 text plans, a scan node looks like
//   ->  Seq Scan on "Person" p  (cost=...)
// with its Filter on a following, more indented line. Plain EXPLAIN prints the table
// without schema; VERBOSE adds it, so an optional schema prefix is accepted.
const NAME = String.raw`(?:"(?:[^"]|"")+"|[^\s".]+)`;
const SEQ_SCAN = new RegExp(String.raw`^(\s*)(?:->\s+)?(?:Parallel )?Seq Scan on (?:${NAME}\.)?(${NAME})(?:\s|$)`);
// n.name and n.meta.x compile to agtype_access_operator(VARIADIC ARRAY[properties, '"name"'::agtype, ...]).
const ACCESS = /agtype_access_operator\(VARIADIC ARRAY\[(?:[A-Za-z_]\w*\.)?properties((?:, '(?:[^']|'')*'::agtype)+)\]\)/g;
const ACCESS_KEY = /'((?:[^']|'')*)'::agtype/g;
// Inline property maps such as (n:Person {name: 'x'}) compile to properties @> '{...}'::agtype.
const CONTAINMENT = /(?:^|[\s(])(?:[A-Za-z_]\w*\.)?properties @> (?:'((?:[^']|'')*)'::agtype)?/;
// A B-tree helps when the access expression is compared with a constant or a parameter, not with
// another property (n.a = n.b) and not when it is passed to a function such as STARTS WITH.
const LITERAL = String.raw`'(?:[^']|'')*'::agtype(?:\[\])?`;
// In a generic plan, $name becomes agtype_access_operator($1, '"name"'::agtype).
const PARAM = String.raw`\$\d+|agtype_access_operator\(\$\d+(?:, '(?:[^']|'')*'::agtype)+\)`;
const OPERATOR = String.raw`(?:<=|>=|=|<|>)`;
const COMPARED_AFTER = new RegExp(String.raw`^ ${OPERATOR} (?:ANY \()?(?:${LITERAL}|${PARAM})`);
const COMPARED_BEFORE = new RegExp(String.raw`(?:${LITERAL}|${PARAM}) ${OPERATOR} $`);

function unquoteName(name: string): string {
  return name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name;
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function accessKeys(list: string): string[] | null {
  const keys: string[] = [];
  for (const [, literal] of list.matchAll(ACCESS_KEY)) {
    try {
      const key: unknown = JSON.parse(literal!.replaceAll("''", "'"));
      if (typeof key !== "string") return null;
      keys.push(key);
    } catch {
      return null;
    }
  }
  return keys;
}

function containmentKeys(literal: string | undefined): string {
  if (literal === undefined) return "properties";
  try {
    const map: unknown = JSON.parse(literal.replaceAll("''", "'"));
    if (map && typeof map === "object" && !Array.isArray(map)) {
      const keys = Object.keys(map);
      if (keys.length > 0) return keys.join(", ");
    }
  } catch {
    // agtype literals are not always valid JSON, e.g. with ::numeric annotations.
  }
  return "properties";
}

function normalizeDefinition(definition: string): string {
  return definition.replaceAll("ag_catalog.", "").replace(/\s+/g, " ");
}

/** True when an index definition has `column` as its first key, whatever the access method. */
function leadsWith(definition: string, column: string): boolean {
  const at = definition.indexOf(` (${column}`);
  return at !== -1 && /USING \w+$/.test(definition.slice(0, at)) && /^[,)]/.test(definition.slice(at + 2 + column.length));
}

/** The Filter lines attached to each sequential scan in a text plan. */
function seqScanFilters(planText: string): { table: string; filter: string }[] {
  const lines = planText.split(/\r?\n/);
  const found: { table: string; filter: string }[] = [];
  lines.forEach((line, i) => {
    const match = SEQ_SCAN.exec(line);
    if (!match) return;
    const indent = match[1]!.length;
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j]!;
      const text = next.trim();
      if (indentOf(next) <= indent || text.startsWith("->")) break;
      if (text.startsWith("Filter: ")) found.push({ table: unquoteName(match[2]!), filter: text.slice("Filter: ".length) });
    }
  });
  return found;
}

/**
 * Reads a text EXPLAIN plan and suggests indexes for property filters that forced a
 * sequential scan of a label table: an expression B-tree for compared properties and
 * a GIN index on properties for containment (inline property map) filters. Filters an
 * existing index already covers are skipped.
 */
export function suggestIndexes(planText: string, labels: LabelTable[], existingIndexes: ExistingIndex[]): IndexSuggestion[] {
  const suggestions = new Map<string, IndexSuggestion>();

  for (const { table, filter } of seqScanFilters(planText)) {
    const label = labels.find((l) => l.table === table);
    if (!label) continue;
    const target = `${quoteIdent(label.schema)}.${quoteIdent(label.table)}`;
    const existing = existingIndexes.filter((index) => index.table === table).map((index) => normalizeDefinition(index.definition));

    for (const match of filter.matchAll(ACCESS)) {
      const start = match.index;
      const end = start + match[0].length;
      if (!COMPARED_AFTER.test(filter.slice(end)) && !COMPARED_BEFORE.test(filter.slice(0, start))) continue;
      const keys = accessKeys(match[1]!);
      if (!keys) continue;
      // Coverage is checked against the plan's own spelling, which is how pg_get_indexdef prints it too.
      const expression = `agtype_access_operator(VARIADIC ARRAY[properties${match[1]}])`;
      if (existing.some((definition) => leadsWith(definition, expression))) continue;
      const path = keys.map((key) => `${quoteLiteral(JSON.stringify(key))}::ag_catalog.agtype`).join(", ");
      suggestions.set(`${table}\0btree\0${JSON.stringify(keys)}`, {
        label: label.label,
        property: keys.join("."),
        kind: "btree",
        sql: `CREATE INDEX CONCURRENTLY ON ${target} USING btree (ag_catalog.agtype_access_operator(VARIADIC ARRAY[properties, ${path}]));`,
      });
    }

    const containment = CONTAINMENT.exec(filter);
    if (containment && !existing.some((definition) => leadsWith(definition, "properties") && definition.includes(" USING gin "))) {
      suggestions.set(`${table}\0gin`, {
        label: label.label,
        property: containmentKeys(containment[1]),
        kind: "gin",
        sql: `CREATE INDEX CONCURRENTLY ON ${target} USING gin (properties);`,
      });
    }
  }

  return [...suggestions.values()];
}
