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
};

export const describeGraphOutput = z.looseObject({
  graph: z.string(),
  counts: z.string(),
  sampled_rows_per_label: z.number(),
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
});
