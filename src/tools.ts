import { isEdge, isPath, isVertex, parseAgtype, type AgValue, type Edge, type Vertex } from "./agtype.js";
import type { Config } from "./config.js";
import {
  assertGraphName,
  assertIdentifier,
  buildCypherSql,
  dedupeNames,
  dollarQuote,
  findWriteClauses,
  inferReturnColumns,
  normalizeCypher,
  quoteIdent,
  quoteLiteral,
  tokenize,
} from "./cypher.js";
import type { Database, Session } from "./db.js";
import { checkDialect, closestName, DIALECT_RULES, referencedNames, rulesFor, type NameRef, type Problem } from "./dialect.js";
import { formatError, isPgError, UserError } from "./errors.js";
import { suggestIndexes, type ExistingIndex, type LabelTable } from "./indexes.js";

export interface ToolContext {
  db: Database;
  config: Pick<Config, "readOnly" | "maxRows">;
}

export type CypherParams = Record<string, unknown>;

const DEFAULT_LABELS = ["_ag_label_vertex", "_ag_label_edge"];

export async function listGraphs({ db }: ToolContext) {
  return db.withSession({ readOnly: true }, async (session) => {
    const { rows } = await session.query<{ name: string; schema: string; vertex_labels: number; edge_labels: number }>(
      `SELECT g.name::text AS name,
              g.namespace::text AS schema,
              count(l.name) FILTER (WHERE l.kind = 'v')::int AS vertex_labels,
              count(l.name) FILTER (WHERE l.kind = 'e')::int AS edge_labels
         FROM ag_catalog.ag_graph g
         LEFT JOIN ag_catalog.ag_label l
           ON l.graph = g.graphid AND l.name::text <> ALL ($1::text[])
        GROUP BY g.graphid, g.name, g.namespace
        ORDER BY g.name`,
      [DEFAULT_LABELS],
    );
    return { graphs: rows };
  });
}

export type SampleMethod = "first" | "random";

export interface DescribeGraphArgs {
  graph: string;
  sampleSize?: number;
  exactCounts?: boolean;
  sample?: SampleMethod;
}

interface LabelRow {
  name: string;
  kind: "v" | "e";
  schema: string;
  table: string;
  estimate: number;
}

export async function describeGraph({ db }: ToolContext, args: DescribeGraphArgs) {
  const graph = assertGraphName(args.graph);
  const sampleSize = args.sampleSize ?? 100;
  const exactCounts = args.exactCounts ?? true;
  const sample = args.sample ?? "first";

  return db.withSession({ readOnly: true }, async (session) => {
    const graphId = await findGraphId(session, graph);
    const { rows: labels } = await session.query<LabelRow>(
      `SELECT l.name::text AS name, l.kind::text AS kind, n.nspname::text AS schema,
              c.relname::text AS table, c.reltuples::float8 AS estimate
         FROM ag_catalog.ag_label l
         JOIN pg_catalog.pg_class c ON c.oid = l.relation::oid
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE l.graph = $1 AND l.name::text <> ALL ($2::text[])
        ORDER BY l.kind DESC, l.name`,
      [graphId, DEFAULT_LABELS],
    );

    const { indexes } = await loadLabelIndexes(session, graph);

    const vertexLabels = [];
    const edgeLabels = [];
    for (const label of labels) {
      const table = `${quoteIdent(label.schema)}.${quoteIdent(label.table)}`;
      const count = exactCounts ? await exactCount(session, table) : label.estimate >= 0 ? Math.round(label.estimate) : null;
      let method: SampleMethod = sample === "random" && label.estimate > 0 ? "random" : "first";
      let keys = await samplePropertyKeys(session, sampleClause(table, method, sampleSize, label.estimate, "$1"), sampleSize);
      // A stale high estimate makes the random sample come back short; the first rows beat too few rows.
      if (method === "random" && keys.sampledRows < Math.min(sampleSize, Math.floor(label.estimate))) {
        method = "first";
        keys = await samplePropertyKeys(session, sampleClause(table, method, sampleSize, label.estimate, "$1"), sampleSize);
      }
      const summary = {
        label: label.name,
        count,
        property_keys: keys.propertyKeys,
        sampled_rows: keys.sampledRows,
        optional_keys: keys.optionalKeys,
        sample: method,
      };
      const labelIndexes = indexes
        .filter((index) => index.label === label.name)
        .map(({ name, definition }) => ({ name, definition }));
      if (label.kind === "v") {
        vertexLabels.push({ ...summary, indexes: labelIndexes });
      } else {
        const from = sampleClause(table, method, sampleSize, label.estimate, "$2");
        const endpoints = await sampleEndpoints(session, from, graphId, sampleSize);
        edgeLabels.push({ ...summary, endpoints, indexes: labelIndexes });
      }
    }

    return {
      graph,
      counts: exactCounts ? "exact" : "planner estimate (null if the table was never analyzed)",
      sampled_rows_per_label: sampleSize,
      sample,
      vertex_labels: vertexLabels,
      edge_labels: edgeLabels,
    };
  });
}

/** The graph's label tables and every index on them, in one catalog query. */
async function loadLabelIndexes(session: Session, graph: string) {
  const { rows } = await session.query<{
    label: string;
    schema: string;
    table: string;
    name: string | null;
    definition: string | null;
  }>(
    `SELECT l.name::text AS label, n.nspname::text AS schema, c.relname::text AS table,
            ic.relname::text AS name, pg_catalog.pg_get_indexdef(i.indexrelid) AS definition
       FROM ag_catalog.ag_label l
       JOIN ag_catalog.ag_graph g ON g.graphid = l.graph
       JOIN pg_catalog.pg_class c ON c.oid = l.relation::oid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_catalog.pg_index i ON i.indrelid = c.oid
       LEFT JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
      WHERE g.name = $1 AND l.name::text <> ALL ($2::text[])
      ORDER BY 1, 4`,
    [graph, DEFAULT_LABELS],
  );
  const labels = new Map<string, LabelTable>();
  const indexes: (ExistingIndex & { label: string; name: string })[] = [];
  for (const row of rows) {
    labels.set(row.label, { label: row.label, schema: row.schema, table: row.table });
    if (row.name !== null && row.definition !== null) {
      indexes.push({ label: row.label, table: row.table, name: row.name, definition: row.definition });
    }
  }
  return { labels: [...labels.values()], indexes };
}

async function findGraphId(session: Session, graph: string): Promise<string> {
  const { rows } = await session.query<{ graphid: string }>(
    "SELECT graphid::text AS graphid FROM ag_catalog.ag_graph WHERE name = $1",
    [graph],
  );
  if (rows[0]) return rows[0].graphid;
  const { rows: all } = await session.query<{ name: string }>(
    "SELECT name::text AS name FROM ag_catalog.ag_graph ORDER BY name",
  );
  const available = all.map((row) => row.name).join(", ") || "none";
  throw new UserError(`Graph ${JSON.stringify(graph)} does not exist. Available graphs: ${available}.`);
}

async function exactCount(session: Session, table: string): Promise<number | string> {
  const { rows } = await session.query<{ count: string }>(`SELECT count(*)::text AS count FROM ONLY ${table}`);
  const value = Number(rows[0]!.count);
  return Number.isSafeInteger(value) ? value : rows[0]!.count;
}

function typeOf(value: AgValue): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "list";
  if (typeof value === "object") return "map";
  return typeof value;
}

const MIN_SAMPLE_PERCENT = 0.001;
const SAMPLE_SCAN_FACTOR = 20;

/**
 * The FROM ... LIMIT tail of a sample query. A random sample uses TABLESAMPLE BERNOULLI
 * with a percentage aimed at about twice the rows needed, stops reading after
 * SAMPLE_SCAN_FACTOR times that many rows (a stale low estimate would otherwise make it
 * read the whole table), then shuffles and cuts. Without an estimate it reads the first rows.
 */
export function sampleClause(table: string, method: SampleMethod, size: number, estimate: number, limitParam: string): string {
  if (method === "random" && estimate > 0) {
    // Inlined rather than bound: both numbers are computed here, never taken from input as text.
    const percent = Number(Math.min(100, Math.max(MIN_SAMPLE_PERCENT, (100 * (2 * size + 10)) / estimate)).toFixed(4));
    const cap = SAMPLE_SCAN_FACTOR * size;
    return (
      `FROM (SELECT * FROM ONLY ${table} TABLESAMPLE BERNOULLI (${percent}) LIMIT ${cap}) s ` +
      `ORDER BY random() LIMIT ${limitParam}`
    );
  }
  return `FROM ONLY ${table} LIMIT ${limitParam}`;
}

async function samplePropertyKeys(session: Session, from: string, limit: number) {
  const { rows } = await session.query<{ properties: string | null }>(`SELECT properties ${from}`, [limit]);
  const keys = new Map<string, { types: Set<string>; seen: number }>();
  for (const row of rows) {
    const properties = parseAgtype(row.properties);
    if (typeof properties !== "object" || properties === null || Array.isArray(properties)) continue;
    for (const [key, value] of Object.entries(properties)) {
      const entry = keys.get(key) ?? { types: new Set<string>(), seen: 0 };
      entry.types.add(typeOf(value));
      entry.seen++;
      keys.set(key, entry);
    }
  }
  const sorted = [...keys].sort(([a], [b]) => a.localeCompare(b));
  return {
    sampledRows: rows.length,
    propertyKeys: Object.fromEntries(sorted.map(([key, { types }]) => [key, [...types].sort()])),
    optionalKeys: sorted.filter(([, { seen }]) => seen < rows.length).map(([key]) => key),
  };
}

// A graphid keeps the label id in its top 16 bits (AGE's ENTRY_ID_BITS = 48).
async function sampleEndpoints(session: Session, from: string, graphId: string, limit: number) {
  const { rows } = await session.query<{ from: string; to: string; sampled: number }>(
    `SELECT sl.name::text AS "from", el.name::text AS "to", count(*)::int AS sampled
       FROM (SELECT start_id, end_id ${from}) e
       JOIN ag_catalog.ag_label sl ON sl.graph = $1 AND sl.id = (e.start_id::text::bigint >> 48)::int
       JOIN ag_catalog.ag_label el ON el.graph = $1 AND el.id = (e.end_id::text::bigint >> 48)::int
      GROUP BY 1, 2
      ORDER BY 3 DESC, 1, 2`,
    [graphId, limit],
  );
  return rows;
}

export interface RunCypherArgs {
  graph: string;
  query: string;
  params?: CypherParams;
  columns?: string[];
  limit?: number;
}

interface PreparedCypher {
  graph: string;
  cypher: string;
  columns: string[];
  writes: string[];
  readOnlySession: boolean;
}

function prepareCypher(config: ToolContext["config"], args: Omit<RunCypherArgs, "limit">): PreparedCypher {
  const graph = assertGraphName(args.graph);
  const cypher = normalizeCypher(args.query);
  const writes = findWriteClauses(cypher);
  if (config.readOnly && writes.length > 0) {
    throw new UserError(
      `Write clauses are not allowed in read-only mode (found: ${writes.join(", ")}). ` +
        "The server administrator can set AGE_READ_ONLY=false to enable writes.",
    );
  }
  const columns = args.columns?.length ? dedupeNames(args.columns) : inferReturnColumns(cypher);
  // Queries without write clauses run read-only even when writes are enabled.
  return { graph, cypher, columns, writes, readOnlySession: config.readOnly || writes.length === 0 };
}

function bindParams(params: CypherParams | undefined): unknown[] | undefined {
  return params === undefined ? undefined : [JSON.stringify(params)];
}

const HINTED_CODES = new Set(["42601", "42883"]);

const VERSIONED_RULES = new Set(DIALECT_RULES.filter((rule) => rule.since).map((rule) => rule.id));

/** Dialect problems for the installed AGE version, which is only read when a problem depends on it. */
async function dialectProblems(db: Database, cypher: string): Promise<Problem[]> {
  const problems = checkDialect(cypher);
  if (!problems.some((p) => VERSIONED_RULES.has(p.rule))) return problems;
  const { rows } = await db.withSession({ readOnly: true }, (session) =>
    session.query<{ version: string }>("SELECT extversion AS version FROM pg_catalog.pg_extension WHERE extname = 'age'"),
  );
  return checkDialect(cypher, rulesFor(rows[0]?.version));
}

/** Appends the dialect fix for each rule the query trips when PostgreSQL rejects it as a syntax error or unknown function. */
async function withDialectHints<T>(db: Database, cypher: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!isPgError(error) || !HINTED_CODES.has(error.code ?? "")) throw error;
    // The query error matters more than a failure to read the version.
    const problems = await dialectProblems(db, cypher).catch(() => checkDialect(cypher));
    const hints = problems.map((p) => `apache-age-mcp hint: ${p.message} Use: ${p.fix}`);
    if (hints.length === 0) throw error;
    throw new UserError([formatError(error), ...hints].join("\n"));
  }
}

export async function runCypher({ db, config }: ToolContext, args: RunCypherArgs) {
  const prepared = prepareCypher(config, args);
  const maxRows = Math.min(args.limit ?? config.maxRows, config.maxRows);
  // A SQL LIMIT would stop AGE from applying writes to rows it never reads, so write queries are capped client-side.
  const sql = buildCypherSql({
    graph: prepared.graph,
    cypher: prepared.cypher,
    columnCount: prepared.columns.length,
    withParams: args.params !== undefined,
    limit: prepared.writes.length > 0 ? undefined : maxRows + 1,
  });

  const { rows } = await withDialectHints(db, prepared.cypher, () =>
    db.withSession({ readOnly: prepared.readOnlySession }, (session) => session.queryArrays(sql, bindParams(args.params))),
  );

  const truncated = rows.length > maxRows;
  const records = rows.slice(0, maxRows).map((row) => {
    const record: Record<string, AgValue> = {};
    prepared.columns.forEach((name, i) => {
      record[name] = parseAgtype(row[i] as string | null);
    });
    return record;
  });
  return {
    columns: prepared.columns,
    rows: records,
    row_count: records.length,
    truncated,
    ...(truncated ? { note: `Result capped at ${maxRows} rows. Add LIMIT/SKIP or narrow the query.` } : {}),
  };
}

export interface ExplainCypherArgs {
  graph: string;
  query: string;
  params?: CypherParams;
  columns?: string[];
  analyze?: boolean;
}

export async function explainCypher({ db, config }: ToolContext, args: ExplainCypherArgs) {
  const prepared = prepareCypher(config, args);
  const sql = buildCypherSql({
    graph: prepared.graph,
    cypher: prepared.cypher,
    columnCount: prepared.columns.length,
    withParams: args.params !== undefined,
  });
  const options = args.analyze ? "ANALYZE, BUFFERS, FORMAT TEXT" : "FORMAT TEXT";
  const { plan, suggestions } = await withDialectHints(db, prepared.cypher, () =>
    db.withSession({ readOnly: prepared.readOnlySession, rollback: true }, async (session) => {
      const { rows } = await session.queryArrays(`EXPLAIN (${options}) ${sql}`, bindParams(args.params));
      const plan = rows.map((row) => String(row[0])).join("\n");
      // Only a filtered sequential scan can produce a suggestion, so skip the catalog query otherwise.
      if (!/Seq Scan on /.test(plan) || !plan.includes("Filter: ")) return { plan, suggestions: [] };
      const { labels, indexes } = await loadLabelIndexes(session, prepared.graph);
      return { plan, suggestions: suggestIndexes(plan, labels, indexes) };
    }),
  );
  return {
    sql,
    analyzed: args.analyze ?? false,
    plan,
    index_suggestions: suggestions,
  };
}

export type Direction = "out" | "in" | "both";

export interface NeighborsArgs {
  graph: string;
  label: string;
  property: string;
  value: string | number | boolean;
  depth?: number;
  direction?: Direction;
  edgeLabel?: string;
  limit?: number;
}

export const MAX_NEIGHBOR_DEPTH = 5;
const MAX_START_VERTICES = 25;

export function buildNeighborCypher(args: NeighborsArgs): { start: string; paths: string } {
  const label = assertIdentifier(args.label, "label");
  const property = assertIdentifier(args.property, "property key");
  const depth = args.depth ?? 1;
  if (!Number.isInteger(depth) || depth < 1 || depth > MAX_NEIGHBOR_DEPTH) {
    throw new UserError(`depth must be an integer from 1 to ${MAX_NEIGHBOR_DEPTH}.`);
  }
  const type = args.edgeLabel === undefined ? "" : `:${assertIdentifier(args.edgeLabel, "edge label")}`;
  const hop = `[${type}*1..${depth}]`;
  const pattern = { out: `-${hop}->`, in: `<-${hop}-`, both: `-${hop}-` }[args.direction ?? "both"];
  const match = `MATCH (v:${label}) WHERE v.${property} = $value`;
  return {
    start: `${match} RETURN v`,
    paths: `MATCH p = (v:${label})${pattern}(n) WHERE v.${property} = $value RETURN p`,
  };
}

export async function getVertexNeighbors({ db, config }: ToolContext, args: NeighborsArgs) {
  const graph = assertGraphName(args.graph);
  const cypher = buildNeighborCypher(args);
  const maxPaths = Math.min(args.limit ?? config.maxRows, config.maxRows);
  const params = bindParams({ value: args.value });

  const { startRows, pathRows } = await db.withSession({ readOnly: true }, async (session) => {
    const startSql = buildCypherSql({ graph, cypher: cypher.start, columnCount: 1, withParams: true, limit: MAX_START_VERTICES + 1 });
    const { rows: startRows } = await session.queryArrays(startSql, params);
    if (startRows.length === 0) return { startRows, pathRows: [] };
    const pathSql = buildCypherSql({ graph, cypher: cypher.paths, columnCount: 1, withParams: true, limit: maxPaths + 1 });
    const { rows: pathRows } = await session.queryArrays(pathSql, params);
    return { startRows, pathRows };
  });

  const start = startRows.slice(0, MAX_START_VERTICES).map((row) => parseAgtype(row[0] as string)).filter(isVertex);
  if (start.length === 0) {
    return { start: [], neighbors: [], edges: [], note: `No ${args.label} vertex has ${args.property} = ${JSON.stringify(args.value)}.` };
  }

  const startIds = new Set(start.map((v) => String(v.id)));
  const neighbors = new Map<string, { depth: number; vertex: Vertex }>();
  const edges = new Map<string, Edge>();
  const truncated = pathRows.length > maxPaths;
  for (const row of pathRows.slice(0, maxPaths)) {
    const path = parseAgtype(row[0] as string);
    if (!isPath(path)) continue;
    path.elements.forEach((element, index) => {
      if (isEdge(element)) {
        edges.set(String(element.id), element);
      } else if (index > 0 && !startIds.has(String(element.id))) {
        const depth = index / 2;
        const known = neighbors.get(String(element.id));
        if (!known || depth < known.depth) neighbors.set(String(element.id), { depth, vertex: element });
      }
    });
  }

  return {
    start,
    start_truncated: startRows.length > MAX_START_VERTICES,
    neighbors: [...neighbors.values()].sort((a, b) => a.depth - b.depth),
    edges: [...edges.values()],
    paths_read: Math.min(pathRows.length, maxPaths),
    truncated,
    ...(truncated ? { note: `Stopped after ${maxPaths} paths; lower depth or filter by edge_label.` } : {}),
  };
}

export interface ValidateCypherArgs {
  graph: string;
  query: string;
  params?: CypherParams;
  columns?: string[];
}

const SCHEMA_SAMPLE_SIZE = 20;
const READ_ONLY_VIOLATION = "25006";

const problem = (rule: string, message: string, fix: string, offset = 0, severity: Problem["severity"] = "error"): Problem => ({
  rule,
  severity,
  message,
  fix,
  offset,
});

/**
 * Checks a query without running it: dialect rules, label and property names against the
 * graph, then EXPLAIN. AGE creates missing labels while parsing CREATE and MERGE, so EXPLAIN
 * always runs in a read-only transaction that is rolled back, whatever AGE_READ_ONLY says.
 */
export async function validateCypher({ db, config }: ToolContext, args: ValidateCypherArgs) {
  const graph = assertGraphName(args.graph);
  const problems: Problem[] = [];
  // Offsets are computed on the trimmed query; report them against the text the caller sent.
  const lead = args.query.length - args.query.trimStart().length;
  const result = (writes: string[], columns: string[], sql: string | null) => ({
    valid: !problems.some((p) => p.severity === "error"),
    problems: problems.map((p) => ({ ...p, offset: p.offset + lead })).sort((a, b) => a.offset - b.offset),
    writes,
    columns,
    sql,
  });

  let cypher: string;
  let writes: string[];
  try {
    cypher = normalizeCypher(args.query);
    problems.push(...(await dialectProblems(db, cypher)));
    writes = findWriteClauses(cypher);
  } catch (error) {
    if (!(error instanceof UserError)) throw error;
    problems.push(problem("syntax", error.message, "Fix the query text and validate again."));
    return result([], args.columns ?? [], null);
  }

  if (config.readOnly && writes.length > 0) {
    problems.push(
      problem(
        "read-only-mode",
        `Write clauses are not allowed in read-only mode (found: ${writes.join(", ")}).`,
        "Rewrite as a read query, or ask the server administrator to set AGE_READ_ONLY=false.",
      ),
    );
  }

  let columns: string[];
  try {
    columns = args.columns?.length ? dedupeNames(args.columns) : inferReturnColumns(cypher);
  } catch (error) {
    if (!(error instanceof UserError)) throw error;
    problems.push(problem("columns", error.message, "Pass `columns` with one name per returned value."));
    return result(writes, [], null);
  }

  try {
    problems.push(...(await checkNames({ db, config }, graph, cypher, writes.length > 0)));
  } catch (error) {
    if (!(error instanceof UserError)) throw error;
    problems.push(problem("unknown-graph", error.message, "Use a graph name from list_graphs."));
    return result(writes, columns, null);
  }

  const sql = buildCypherSql({ graph, cypher, columnCount: columns.length, withParams: args.params !== undefined });
  const explain = `EXPLAIN ${sql}`;
  try {
    await db.withSession({ readOnly: true, rollback: true }, (session) => session.queryArrays(explain, bindParams(args.params)));
  } catch (error) {
    if (!isPgError(error)) throw error;
    if (error.code === READ_ONLY_VIOLATION) {
      problems.push(
        problem(
          "new-label",
          "The query creates a label that does not exist yet. The syntax was accepted, but the read-only check cannot plan it.",
          "Run it with run_cypher when writes are enabled.",
          0,
          "info",
        ),
      );
    } else {
      const quoted = dollarQuote(cypher);
      const start = explain.indexOf(quoted) + quoted.indexOf("$", 1) + 1;
      const codePoints = Number(error.position) - 1;
      const utf16 = Number.isInteger(codePoints) && codePoints >= 0 ? [...explain].slice(0, codePoints).join("").length : NaN;
      const position = utf16 - start;
      const offset = Number.isInteger(position) && position >= 0 && position <= cypher.length ? position : 0;
      const detail = [error.detail, error.hint].filter(Boolean).join(" ");
      problems.push(
        problem(
          "database-error",
          `PostgreSQL error ${error.code}: ${error.message}${detail ? ` ${detail}` : ""}`,
          error.hint ?? "Check the query against the AGE dialect notes in the server instructions.",
          offset,
        ),
      );
    }
  }
  return result(writes, columns, sql);
}

async function checkNames(context: ToolContext, graph: string, cypher: string, writes: boolean): Promise<Problem[]> {
  const names = referencedNames(cypher);
  if (names.vertexLabels.length + names.edgeLabels.length + names.propertyKeys.length === 0) return [];
  const schema = await describeGraph(context, { graph, sampleSize: SCHEMA_SAMPLE_SIZE, exactCounts: false });
  const vertexLabels = schema.vertex_labels.map((l) => l.label);
  const edgeLabels = schema.edge_labels.map((l) => l.label);
  const keys = new Set([...schema.vertex_labels, ...schema.edge_labels].flatMap((l) => Object.keys(l.property_keys)));

  const unknown = (refs: NameRef[], known: string[], rule: string, what: string, hasData: boolean): Problem[] =>
    refs.flatMap(({ name, offset }) => {
      if (known.includes(name)) return [];
      const close = closestName(name, known);
      // A new name next to a write is normally intended; only a near miss is worth a warning there.
      if (close === undefined && (writes || !hasData)) return [];
      const suggestion = close === undefined ? "" : ` Did you mean "${close}"?`;
      const where = rule === "unknown-property" ? "was not seen in the sampled rows of" : "does not exist in";
      return [
        problem(
          rule,
          `${what} "${name}" ${where} graph "${graph}".${suggestion}`,
          close === undefined ? "Check the names with describe_graph." : `Use "${close}".`,
          offset,
          "warning",
        ),
      ];
    });

  return [
    ...unknown(names.vertexLabels, vertexLabels, "unknown-label", "Vertex label", vertexLabels.length > 0),
    ...unknown(names.edgeLabels, edgeLabels, "unknown-label", "Edge label", edgeLabels.length > 0),
    ...unknown(names.propertyKeys, [...keys], "unknown-property", "Property key", keys.size > 0),
  ];
}

export interface CypherToSqlArgs {
  graph: string;
  query: string;
  columns?: string[];
}

const SETUP_SQL = ["LOAD 'age';", 'SET search_path = ag_catalog, "$user", public;'];

/** Pure: no database access, so the result does not depend on which graphs exist. */
export function cypherToSql(args: CypherToSqlArgs) {
  const graph = assertGraphName(args.graph);
  const cypher = normalizeCypher(args.query);
  let columns: string[];
  try {
    columns = args.columns?.length ? dedupeNames(args.columns) : inferReturnColumns(cypher);
  } catch (error) {
    if (error instanceof UserError && error.message.includes("RETURN *")) {
      throw new UserError("RETURN * has no column names to put in the SQL. Pass `columns` with one name per returned value.");
    }
    throw error;
  }
  if (columns.length === 0) {
    throw new UserError(
      "The query has no RETURN clause, so the column list cannot be derived. " +
        "Pass `columns` (AGE still needs at least one column, even for a write-only query).",
    );
  }

  const parameters = [
    ...new Set(
      tokenize(cypher)
        .filter((t) => t.kind === "param" && t.text.length > 1)
        .map((t) => t.text.slice(1)),
    ),
  ];
  const bound = parameters.length > 0 ? ", $1" : "";
  const list = columns.map((name) => `${quoteIdent(name)} agtype`).join(", ");
  const sql = `SELECT * FROM ag_catalog.cypher(${quoteLiteral(graph)}, ${dollarQuote(cypher)}${bound}) AS (${list})`;
  const keys = parameters.map((name) => JSON.stringify(name)).join(", ");
  const paramNote =
    parameters.length === 0
      ? "The query has no parameters; run the SQL without bound values."
      : `Bind $1 as the JSON text of one object with the keys ${keys}, for example JSON.stringify({ ${parameters
          .map((name) => `${JSON.stringify(name)}: ...`)
          .join(", ")} }). AGE accepts only one bound agtype map, so the values cannot be bound as $1, $2, ... separately.`;
  return { sql, columns, parameters, param_note: paramNote, setup_sql: SETUP_SQL };
}
