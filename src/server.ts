import { createRequire } from "node:module";
import { completable } from "@modelcontextprotocol/sdk/server/completable.js";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Config } from "./config.js";
import { z } from "zod";
import { DIALECT_RULES } from "./dialect.js";
import { dialectCheatSheet, writeCypherPrompt } from "./prompts.js";
import { formatError, isPgError, UserError } from "./errors.js";
import {
  cypherToSqlOutput,
  describeGraphOutput,
  explainCypherOutput,
  listGraphsOutput,
  runCypherOutput,
  validateCypherOutput,
  vertexNeighborsOutput,
} from "./schemas.js";
import {
  cypherToSql,
  describeGraph,
  explainCypher,
  getVertexNeighbors,
  listGraphs,
  MAX_NEIGHBOR_DEPTH,
  runCypher,
  type ToolContext,
  validateCypher,
} from "./tools.js";

const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

const graph = z.string().min(1).max(63).describe("Graph name, as returned by list_graphs.");
const query = z
  .string()
  .min(1)
  .max(100_000)
  .describe("A single openCypher statement in Apache AGE's dialect, without the surrounding SQL.");
const params = z
  .record(z.string(), z.unknown())
  .optional()
  .describe("Values for $name placeholders in the query, e.g. {\"name\": \"Alice\"}.");
const columns = z
  .array(z.string().min(1).max(100))
  .min(1)
  .max(100)
  .optional()
  .describe(
    "Names for the returned columns. Usually inferred from RETURN; required for RETURN * or when inference fails. Only the count matters to AGE.",
  );

const AGE_DIALECT_NOTES =
  "AGE does not support Neo4j-only syntax such as relationship type alternation [:A|B] or, before AGE 1.8, bare pattern " +
  "predicates (use exists((a)-[:R]->())).";

/** Sent to clients on initialize; many put it in the model's system prompt. */
export function serverInstructions({ readOnly, maxRows }: Pick<Config, "readOnly" | "maxRows">): string {
  return [
    "This server queries Apache AGE graphs: openCypher running inside PostgreSQL.",
    "",
    "Workflow: call list_graphs to find graph names, then describe_graph for the labels, property keys, " +
      "edge endpoints and indexes of one graph, then write Cypher for run_cypher. get_vertex_neighbors explores " +
      "around one entity without Cypher; explain_cypher shows the plan of a slow query and suggests indexes; validate_cypher checks a query against AGE's dialect and the graph's names without running it.",
    "",
    "AGE's Cypher dialect differs from Neo4j's:",
    ...DIALECT_RULES.filter((rule) => rule.severity === "error").map((rule) => `- ${rule.message} Use: ${rule.fix}`),
    "- One statement per call; no semicolon-separated scripts.",
    "- Columns are inferred from RETURN; RETURN * needs the columns argument.",
    "- Pass values through params and reference them as $name rather than splicing them into the query.",
    "",
    readOnly
      ? "This server is read-only: CREATE, MERGE, SET, DELETE, REMOVE and DETACH are rejected."
      : "Writes are enabled on this server: run_cypher accepts CREATE, MERGE, SET, DELETE and REMOVE.",
    `Results are capped at ${maxRows} rows; use LIMIT, SKIP or aggregation for larger results.`,
  ].join("\n");
}

// The JSON text stays alongside structuredContent for clients that ignore outputSchema.
function respond(value: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
}

async function handle(work: () => Promise<Record<string, unknown>>): Promise<CallToolResult> {
  try {
    return respond(await work());
  } catch (error) {
    const message = formatError(error);
    if (!(error instanceof UserError) && !isPgError(error)) console.error(`apache-age-mcp: ${message}`);
    return { isError: true, content: [{ type: "text", text: message }] };
  }
}

export function createServer(context: ToolContext): McpServer {
  const { readOnly, maxRows } = context.config;
  const server = new McpServer({ name: "apache-age-mcp", version }, { instructions: serverInstructions(context.config) });

  // Completion and resource listing are conveniences: a database error is logged and
  // treated as "no graphs" instead of failing the client's request.
  const graphNames = async (): Promise<string[]> => {
    try {
      const { graphs } = await listGraphs(context);
      return graphs.map((g) => g.name);
    } catch (error) {
      console.error(`apache-age-mcp: could not list graphs: ${formatError(error)}`);
      return [];
    }
  };
  const completeGraph = async (value: string | undefined) =>
    (await graphNames()).filter((name) => name.startsWith(value ?? ""));
  const readOnlyTool = { readOnlyHint: true, idempotentHint: true, openWorldHint: false } as const;

  server.registerTool(
    "list_graphs",
    {
      title: "List graphs",
      description: "List the Apache AGE graphs in the database with their vertex and edge label counts.",
      outputSchema: listGraphsOutput,
      annotations: readOnlyTool,
    },
    () => handle(() => listGraphs(context)),
  );

  server.registerTool(
    "describe_graph",
    {
      title: "Describe graph",
      description:
        "Describe a graph's schema: vertex and edge labels, row counts, property keys with their JSON types " +
        "(from a sample of rows, with keys missing from some rows listed as optional_keys), which vertex labels " +
        "each edge label connects, and the indexes on each label. Call this before writing Cypher.",
      inputSchema: {
        graph,
        sample_size: z
          .number()
          .int()
          .min(1)
          .max(10_000)
          .optional()
          .describe("Rows sampled per label to discover property keys and edge endpoints. Default 100."),
        exact_counts: z
          .boolean()
          .optional()
          .describe("Count rows exactly (default true). Set false on very large graphs to use planner estimates."),
        sample: z
          .enum(["first", "random"])
          .optional()
          .describe(
            "Which rows to sample: the first rows of each table (default) or a random sample. " +
              "Random sampling needs planner statistics and falls back to the first rows for tables never analyzed.",
          ),
      },
      outputSchema: describeGraphOutput,
      annotations: readOnlyTool,
    },
    (args) =>
      handle(() =>
        describeGraph(context, {
          graph: args.graph,
          sampleSize: args.sample_size,
          exactCounts: args.exact_counts,
          sample: args.sample,
        }),
      ),
  );

  server.registerTool(
    "run_cypher",
    {
      title: "Run Cypher",
      description:
        `Run a Cypher query against a graph and return rows as JSON. Vertices, edges and paths are returned as objects ` +
        `with a "kind" field. At most ${maxRows} rows are returned; "truncated" tells you when more exist. ` +
        (readOnly
          ? "The server is read-only: CREATE, MERGE, SET, DELETE, REMOVE and DETACH are rejected. "
          : "Writes are enabled on this server. ") +
        AGE_DIALECT_NOTES,
      inputSchema: {
        graph,
        query,
        params,
        columns,
        limit: z.number().int().min(1).max(maxRows).optional().describe(`Maximum rows to return (default and cap ${maxRows}).`),
      },
      outputSchema: runCypherOutput,
      annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, idempotentHint: readOnly, openWorldHint: false },
    },
    (args) => handle(() => runCypher(context, args)),
  );

  server.registerTool(
    "get_vertex_neighbors",
    {
      title: "Get vertex neighbors",
      description:
        "Find vertices by label and property value, then return the vertices and edges within a few hops. " +
        "Useful for exploring an entity's surroundings without writing Cypher.",
      inputSchema: {
        graph,
        label: z.string().min(1).max(63).describe("Vertex label of the starting vertex, e.g. Person."),
        property: z.string().min(1).max(63).describe("Property key used to find the starting vertex, e.g. name."),
        value: z.union([z.string(), z.number(), z.boolean()]).describe("Property value to match exactly."),
        depth: z
          .number()
          .int()
          .min(1)
          .max(MAX_NEIGHBOR_DEPTH)
          .optional()
          .describe(`Maximum hops from the starting vertex, 1 to ${MAX_NEIGHBOR_DEPTH}. Default 1.`),
        direction: z.enum(["out", "in", "both"]).optional().describe("Edge direction to follow. Default both."),
        edge_label: z.string().min(1).max(63).optional().describe("Only follow edges with this label."),
        limit: z.number().int().min(1).max(maxRows).optional().describe(`Maximum paths to read (default and cap ${maxRows}).`),
      },
      outputSchema: vertexNeighborsOutput,
      annotations: readOnlyTool,
    },
    (args) =>
      handle(() =>
        getVertexNeighbors(context, {
          graph: args.graph,
          label: args.label,
          property: args.property,
          value: args.value,
          depth: args.depth,
          direction: args.direction,
          edgeLabel: args.edge_label,
          limit: args.limit,
        }),
      ),
  );

  server.registerTool(
    "explain_cypher",
    {
      title: "Explain Cypher",
      description:
        "Show the PostgreSQL execution plan for a Cypher query, plus the SQL that was generated. " +
        "With analyze=true the query is executed to collect real timings; the transaction is always rolled back.",
      inputSchema: {
        graph,
        query,
        params,
        columns,
        analyze: z.boolean().optional().describe("Run EXPLAIN ANALYZE (executes the query). Default false."),
      },
      outputSchema: explainCypherOutput,
      // Always rolled back, so repeating it changes nothing even when writes are enabled.
      annotations: { readOnlyHint: readOnly, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (args) => handle(() => explainCypher(context, args)),
  );

  server.registerTool(
    "validate_cypher",
    {
      title: "Validate Cypher",
      description:
        "Check a Cypher query without running it. Reports syntax the installed AGE version does not accept (each with the AGE form), " +
        "labels and property keys missing from the graph with the closest existing name, and any error PostgreSQL " +
        "raises when planning it. Nothing is written: planning runs in a read-only transaction that is rolled back. " +
        "Call it before run_cypher when unsure; valid is false only when a problem has severity error.",
      inputSchema: { graph, query, params, columns },
      outputSchema: validateCypherOutput,
      annotations: readOnlyTool,
    },
    (args) => handle(() => validateCypher(context, args)),
  );

  server.registerTool(
    "cypher_to_sql",
    {
      title: "Cypher to SQL",
      description:
        "Turn a Cypher query into the SQL an application runs: the full SELECT * FROM ag_catalog.cypher(...) AS (...) " +
        "statement with its column list, the $name parameters found and how to bind them, and the session setup. " +
        "Does not connect to the database. RETURN * needs `columns`.",
      inputSchema: { graph, query, columns },
      outputSchema: cypherToSqlOutput,
      annotations: readOnlyTool,
    },
    (args) => handle(async () => cypherToSql(args)),
  );

  server.registerPrompt(
    "explore_graph",
    {
      title: "Explore a graph",
      description: "Walk through a graph's schema and data, then suggest questions it can answer.",
      // completable() tags the schema it is given, so each server needs its own instance.
      argsSchema: { graph: completable(z.string().min(1).max(63).describe("Graph name to explore."), completeGraph) },
    },
    ({ graph: name }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Explore the Apache AGE graph ${JSON.stringify(name)}.`,
              "",
              `1. Call describe_graph for ${JSON.stringify(name)} to learn its labels, property keys, edge endpoints and indexes.`,
              "2. Summarise the schema in a few sentences: the main entity types, how they connect and their notable properties.",
              "3. Run two or three small run_cypher queries with LIMIT that show representative data, such as the most connected vertices or a typical path.",
              "4. Suggest five questions this graph can answer, each with the Cypher you would run.",
              "",
              "Stay within AGE's Cypher dialect as described in the server instructions.",
            ].join("\n"),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "write_cypher",
    {
      title: "Write Cypher",
      description: "Write an AGE Cypher query for a question, with the graph schema, dialect rules and starter queries.",
      argsSchema: {
        question: z.string().min(1).max(2000).describe("What you want to find out, in plain language."),
        graph: completable(z.string().min(1).max(63).describe("Graph name to query."), completeGraph),
      },
    },
    async ({ question, graph: name }) => {
      const schema = await describeGraph(context, { graph: name, sampleSize: 20, exactCounts: false });
      return { messages: [{ role: "user", content: { type: "text", text: writeCypherPrompt(question, schema) } }] };
    },
  );

  server.registerResource(
    "dialect",
    "age://dialect",
    {
      title: "AGE Cypher dialect",
      description: "What Apache AGE does not accept from Neo4j Cypher, the AGE form of each, and what is supported.",
      mimeType: "text/markdown",
    },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: dialectCheatSheet() }] }),
  );

  server.registerResource(
    "graph_schema",
    new ResourceTemplate("age://graphs/{graph}/schema", {
      list: async () => ({
        resources: (await graphNames()).map((name) => ({
          uri: `age://graphs/${name}/schema`,
          name: `${name} schema`,
          mimeType: "application/json",
        })),
      }),
      complete: { graph: completeGraph },
    }),
    {
      title: "Graph schema",
      description:
        "The describe_graph summary of a graph with planner-estimated counts: labels, property keys, edge endpoints and indexes.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const name = String(variables.graph);
      const schema = await describeGraph(context, { graph: name, exactCounts: false });
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(schema) }] };
    },
  );

  return server;
}
