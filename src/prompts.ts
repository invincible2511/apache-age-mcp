import { DIALECT_RULES } from "./dialect.js";
import type { describeGraph } from "./tools.js";

type GraphSchema = Awaited<ReturnType<typeof describeGraph>>;

const SUPPORTED = [
  "`=~`",
  "list comprehension",
  "map projection",
  "`CASE`",
  "`OPTIONAL MATCH`",
  "`UNWIND`",
  "`UNION [ALL]`",
  "`CALL f() YIELD`",
  "`STARTS WITH`",
  "`ENDS WITH`",
  "`CONTAINS`",
];

/** Generated from DIALECT_RULES so the rules and the cheat sheet cannot drift apart. */
export function dialectCheatSheet(): string {
  return [
    "# Apache AGE 1.7 Cypher dialect",
    "",
    "AGE runs a subset of openCypher. These Neo4j forms are not accepted; use the AGE form.",
    "",
    ...DIALECT_RULES.flatMap((rule) => [
      `## ${rule.id}`,
      `- Neo4j: \`${rule.neo4j}\``,
      `- AGE 1.7: ${rule.message}`,
      `- AGE form: ${rule.fix}`,
      "",
    ]),
    "## Supported and never flagged",
    SUPPORTED.join(", "),
    "",
    "Rules follow the installed AGE version, so features added in later releases are not reported as errors.",
    "",
    "Also: one statement per call, `RETURN *` needs explicit columns, and values go through `$name` params.",
  ].join("\n");
}

const PLAIN_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const label = (name: string) => (PLAIN_NAME.test(name) ? name : `\`${name.replaceAll("`", "``")}\``);

const MAX_STARTERS = 4;

/** Queries built from edge patterns the graph really has, so the first attempt names real labels. */
export function starterQueries(schema: GraphSchema): string[] {
  const queries: string[] = [];
  for (const edge of schema.edge_labels) {
    const top = edge.endpoints[0];
    if (top === undefined) continue;
    queries.push(`MATCH (a:${label(top.from)})-[r:${label(edge.label)}]->(b:${label(top.to)}) RETURN a, r, b LIMIT 10`);
    if (queries.length === MAX_STARTERS) return queries;
  }
  for (const vertex of schema.vertex_labels) {
    if (queries.length === MAX_STARTERS) break;
    queries.push(`MATCH (n:${label(vertex.label)}) RETURN n LIMIT 10`);
  }
  return queries;
}

function schemaLines(schema: GraphSchema): string[] {
  const keys = (l: { property_keys: Record<string, unknown>; optional_keys: string[] }) =>
    Object.entries(l.property_keys)
      .map(([key, types]) => `${key}: ${(types as string[]).join("|")}${l.optional_keys.includes(key) ? "?" : ""}`)
      .join(", ");
  const count = (n: string | number | null) => (n === null ? "unknown" : `~${n}`);
  return [
    ...schema.vertex_labels.map((l) => `- (:${label(l.label)}) ${count(l.count)} rows; ${keys(l) || "no properties"}`),
    ...schema.edge_labels.map((l) => {
      const ends = l.endpoints.map((e) => `(:${label(e.from)})->(:${label(e.to)})`).join(", ");
      return `- [:${label(l.label)}] ${count(l.count)} rows; ${ends || "no sampled endpoints"}; ${keys(l) || "no properties"}`;
    }),
  ];
}

export function writeCypherPrompt(question: string, schema: GraphSchema): string {
  const starters = starterQueries(schema);
  return [
    `Write an Apache AGE Cypher query for graph ${JSON.stringify(schema.graph)} that answers: ${question}`,
    "",
    "## Schema",
    `Counts are planner estimates; properties come from a small sample (\`?\` marks optional keys). This session is read-only.`,
    ...schemaLines(schema),
    "",
    "## Starter queries",
    ...(starters.length > 0 ? ["```cypher", ...starters, "```"] : ["The graph has no labels yet."]),
    "",
    dialectCheatSheet().replace("# Apache AGE 1.7 Cypher dialect", "## Dialect"),
    "",
    "## Workflow",
    "1. Call validate_cypher with your query and fix every error it reports.",
    "2. Call run_cypher with the validated query and answer the question from its rows.",
    "3. If the query is for application code, call cypher_to_sql to get the SQL and parameter binding.",
  ].join("\n");
}
