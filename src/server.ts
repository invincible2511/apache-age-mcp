import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { formatError, isPgError, UserError } from "./errors.js";
import {
  describeGraphOutput,
  explainCypherOutput,
  listGraphsOutput,
  runCypherOutput,
  vertexNeighborsOutput,
} from "./schemas.js";
import {
  describeGraph,
  explainCypher,
  getVertexNeighbors,
  listGraphs,
  MAX_NEIGHBOR_DEPTH,
  runCypher,
  type ToolContext,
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
  "AGE does not support Neo4j-only syntax such as relationship type alternation [:A|B] or bare pattern predicates " +
  "(use exists((a)-[:R]->())).";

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
  const server = new McpServer({ name: "apache-age-mcp", version });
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
        "(from a sample of rows), and which vertex labels each edge label connects. Call this before writing Cypher.",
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
      },
      outputSchema: describeGraphOutput,
      annotations: readOnlyTool,
    },
    (args) =>
      handle(() => describeGraph(context, { graph: args.graph, sampleSize: args.sample_size, exactCounts: args.exact_counts })),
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

  return server;
}
