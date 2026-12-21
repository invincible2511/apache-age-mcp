import { z } from "zod";

// Output schemas are deliberately loose: they describe the fields clients can rely on,
// accept extra fields so new ones can be added without breaking validation, and leave
// graph values (vertices, edges, paths, scalars) as unknown.

const count = z.union([z.number(), z.string(), z.null()]).describe("Row count; a string if it exceeds 2^53.");

export const listGraphsOutput = z.looseObject({
  graphs: z.array(
    z.looseObject({
      name: z.string(),
      schema: z.string(),
      vertex_labels: z.number(),
      edge_labels: z.number(),
    }),
  ),
});

const labelFields = {
  label: z.string(),
  count,
  property_keys: z.record(z.string(), z.array(z.string())).describe("Property key to the JSON types seen in the sample."),
  sampled_rows: z.number().describe("Rows actually read for property_keys."),
  optional_keys: z.array(z.string()).describe("Keys missing from at least one sampled row."),
  sample: z.enum(["first", "random"]).describe("How this label was sampled; random falls back to first without usable statistics."),
  indexes: z
    .array(z.looseObject({ name: z.string(), definition: z.string() }))
    .describe("Indexes on the label's table, as pg_get_indexdef prints them."),
};

export const describeGraphOutput = z.looseObject({
  graph: z.string(),
  counts: z.string(),
  sampled_rows_per_label: z.number(),
  sample: z.enum(["first", "random"]),
  vertex_labels: z.array(z.looseObject(labelFields)),
  edge_labels: z.array(
    z.looseObject({
      ...labelFields,
      endpoints: z.array(z.looseObject({ from: z.string(), to: z.string(), sampled: z.number() })),
    }),
  ),
});

export const runCypherOutput = z.looseObject({
  columns: z.array(z.string()),
  rows: z.array(z.record(z.string(), z.unknown())),
  row_count: z.number(),
  truncated: z.boolean(),
  note: z.string().optional(),
});

export const vertexNeighborsOutput = z.looseObject({
  start: z.array(z.unknown()),
  start_truncated: z.boolean().optional(),
  neighbors: z.array(z.looseObject({ depth: z.number(), vertex: z.unknown() })),
  edges: z.array(z.unknown()),
  paths_read: z.number().optional(),
  truncated: z.boolean().optional(),
  note: z.string().optional(),
});

export const explainCypherOutput = z.looseObject({
  sql: z.string(),
  analyzed: z.boolean(),
  plan: z.string(),
  index_suggestions: z
    .array(
      z.looseObject({
        label: z.string(),
        property: z.string(),
        kind: z.enum(["btree", "gin"]),
        sql: z.string().describe("For the database owner to review and run; the server never executes it."),
      }),
    )
    .describe("Indexes that could replace sequential scans filtered on a property."),
});

export const validateCypherOutput = z.looseObject({
  valid: z.boolean().describe("False when any problem has severity error."),
  problems: z.array(
    z.looseObject({
      rule: z.string(),
      severity: z.enum(["error", "warning", "info"]),
      message: z.string(),
      fix: z.string(),
      offset: z.number().describe("Character offset in the query the problem refers to."),
    }),
  ),
  writes: z.array(z.string()).describe("Write clauses found in the query."),
  columns: z.array(z.string()),
  sql: z.string().nullable().describe("The SQL run_cypher would execute, or null when validation stopped early."),
});

export const cypherToSqlOutput = z.looseObject({
  sql: z.string().describe("The statement to run; binds $1 only when parameters is not empty."),
  columns: z.array(z.string()),
  parameters: z.array(z.string()).describe("Names of the $name placeholders in the query."),
  param_note: z.string(),
  setup_sql: z.array(z.string()).describe("Statements to run once per connection before the query."),
});
