import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import type { Database, Session, SessionOptions } from "../../src/db.js";
import { DIALECT_RULES } from "../../src/dialect.js";
import { createServer } from "../../src/server.js";
import { buildNeighborCypher, sampleClause } from "../../src/tools.js";
import * as plans from "./fixtures/age-plans.js";

interface Call {
  sql: string;
  params?: unknown[];
  session: SessionOptions;
}

/** Records SQL and answers with canned rows, in order. */
class FakeDatabase implements Database {
  calls: Call[] = [];
  constructor(private readonly responses: unknown[][][] = []) {}

  async withSession<T>(options: SessionOptions, work: (session: Session) => Promise<T>): Promise<T> {
    const next = async (sql: string, params?: unknown[]) => {
      this.calls.push({ sql, params, session: options });
      return { rows: this.responses.shift() ?? [] };
    };
    return work({
      query: next as Session["query"],
      queryArrays: next,
    });
  }

  async close(): Promise<void> {}
}

const vertex = (id: number, name: string) =>
  `{"id": ${id}, "label": "Person", "properties": {"name": "${name}"}}::vertex`;
const edge = (id: number, start: number, end: number) =>
  `{"id": ${id}, "label": "KNOWS", "end_id": ${end}, "start_id": ${start}, "properties": {}}::edge`;

let client: Client | undefined;

async function connect(db: Database, config = { readOnly: true, maxRows: 3 }) {
  const server = createServer({ db, config });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

async function call(c: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await c.callTool({ name, arguments: args });
  const text = (result.content as { type: string; text: string }[])[0]!.text;
  const json = result.isError ? undefined : JSON.parse(text);
  // Every successful call carries the same value as structured content and as JSON text.
  expect(result.structuredContent).toEqual(json);
  return { isError: result.isError === true, text, json };
}

afterEach(async () => {
  await client?.close();
  client = undefined;
});

describe("tool registration", () => {
  it("exposes seven tools with read-only hints", async () => {
    const c = await connect(new FakeDatabase());
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "cypher_to_sql",
      "describe_graph",
      "explain_cypher",
      "get_vertex_neighbors",
      "list_graphs",
      "run_cypher",
      "validate_cypher",
    ]);
    const run = tools.find((t) => t.name === "run_cypher")!;
    expect(run.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
    expect(run.description).toContain("read-only");
    for (const tool of tools) {
      expect(tool.outputSchema, tool.name).toMatchObject({ type: "object" });
      expect(tool.annotations, tool.name).toMatchObject({ readOnlyHint: true, idempotentHint: true, openWorldHint: false });
    }
    expect(tools.find((t) => t.name === "explain_cypher")!.annotations).toMatchObject({ destructiveHint: false });
  });

  it("marks run_cypher destructive when writes are enabled", async () => {
    const c = await connect(new FakeDatabase(), { readOnly: false, maxRows: 3 });
    const { tools } = await c.listTools();
    expect(tools.find((t) => t.name === "run_cypher")!.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    });
    expect(tools.find((t) => t.name === "explain_cypher")!.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    });
  });
});

describe("run_cypher", () => {
  it("rejects write clauses in read-only mode without touching the database", async () => {
    const db = new FakeDatabase();
    const c = await connect(db);
    const result = await call(c, "run_cypher", { graph: "g", query: "MATCH (n) DETACH DELETE n" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("DETACH, DELETE");
    expect(db.calls).toEqual([]);
  });

  it("rejects an unsafe graph name without touching the database", async () => {
    const db = new FakeDatabase();
    const c = await connect(db);
    const result = await call(c, "run_cypher", { graph: "g', $$x$$) --", query: "RETURN 1" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Invalid graph name");
    expect(db.calls).toEqual([]);
  });

  it("builds the SQL, binds params and parses agtype rows", async () => {
    const db = new FakeDatabase([[[vertex(1, "Alice"), '"Alice"']]]);
    const c = await connect(db);
    const result = await call(c, "run_cypher", {
      graph: "g",
      query: "MATCH (n:Person) WHERE n.name = $name RETURN n, n.name AS name;",
      params: { name: "Alice" },
    });
    expect(result.isError).toBe(false);
    expect(db.calls).toEqual([
      {
        sql: "SELECT * FROM ag_catalog.cypher('g', $cypher$MATCH (n:Person) WHERE n.name = $name RETURN n, n.name AS name$cypher$, $1) AS (c0 agtype, c1 agtype) LIMIT 4",
        params: ['{"name":"Alice"}'],
        session: { readOnly: true },
      },
    ]);
    expect(result.json).toEqual({
      columns: ["n", "name"],
      rows: [{ n: { kind: "vertex", id: 1, label: "Person", properties: { name: "Alice" } }, name: "Alice" }],
      row_count: 1,
      truncated: false,
    });
  });

  it("caps rows and reports truncation", async () => {
    const db = new FakeDatabase([[["1"], ["2"], ["3"], ["4"]]]);
    const c = await connect(db);
    const result = await call(c, "run_cypher", { graph: "g", query: "UNWIND range(1, 10) AS x RETURN x" });
    expect(result.json).toMatchObject({ rows: [{ x: 1 }, { x: 2 }, { x: 3 }], row_count: 3, truncated: true });
  });

  it("honours a smaller limit", async () => {
    const db = new FakeDatabase([[["1"], ["2"]]]);
    const c = await connect(db);
    const result = await call(c, "run_cypher", { graph: "g", query: "UNWIND range(1, 10) AS x RETURN x", limit: 1 });
    expect(db.calls[0]!.sql).toMatch(/LIMIT 2$/);
    expect(result.json).toMatchObject({ row_count: 1, truncated: true });
  });

  it("uses explicit columns for RETURN *", async () => {
    const db = new FakeDatabase([[["1", "2"]]]);
    const c = await connect(db);
    const inferred = await call(c, "run_cypher", { graph: "g", query: "MATCH (a), (b) RETURN *" });
    expect(inferred.isError).toBe(true);
    const explicit = await call(c, "run_cypher", { graph: "g", query: "MATCH (a), (b) RETURN *", columns: ["a", "b"] });
    expect(explicit.json).toMatchObject({ columns: ["a", "b"], rows: [{ a: 1, b: 2 }] });
  });

  it("runs writes without a SQL LIMIT in a read-write transaction when enabled", async () => {
    const db = new FakeDatabase([[["1"], ["2"], ["3"], ["4"], ["5"]]]);
    const c = await connect(db, { readOnly: false, maxRows: 3 });
    const result = await call(c, "run_cypher", { graph: "g", query: "UNWIND range(1, 5) AS i CREATE (n {i: i}) RETURN i" });
    expect(db.calls[0]!.sql).not.toContain("LIMIT");
    expect(db.calls[0]!.session).toEqual({ readOnly: false });
    expect(result.json).toMatchObject({ row_count: 3, truncated: true });
  });

  it("keeps reads in a read-only transaction even when writes are enabled", async () => {
    const db = new FakeDatabase([[]]);
    const c = await connect(db, { readOnly: false, maxRows: 3 });
    await call(c, "run_cypher", { graph: "g", query: "MATCH (n) RETURN n" });
    expect(db.calls[0]!.session).toEqual({ readOnly: true });
  });

  it("reports database errors with detail and hint", async () => {
    const db: Database = {
      async withSession() {
        throw Object.assign(new Error('syntax error at or near "|"'), {
          code: "42601",
          severity: "ERROR",
          hint: "Check the query",
        });
      },
      async close() {},
    };
    const c = await connect(db);
    const result = await call(c, "run_cypher", { graph: "g", query: "MATCH (a)-[:A|B]->(b) RETURN a" });
    expect(result.isError).toBe(true);
    expect(result.text.startsWith('PostgreSQL error 42601: syntax error at or near "|"\nHint: Check the query' + "\n")).toBe(true);
  });
});

describe("explain_cypher", () => {
  it("wraps the query in EXPLAIN and always rolls back", async () => {
    const db = new FakeDatabase([[["Function Scan on cypher"], ["  cost=0.00..10.00"]]]);
    const c = await connect(db);
    const result = await call(c, "explain_cypher", { graph: "g", query: "MATCH (n) RETURN n", analyze: true });
    expect(db.calls[0]).toMatchObject({
      sql: "EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) SELECT * FROM ag_catalog.cypher('g', $cypher$MATCH (n) RETURN n$cypher$) AS (c0 agtype)",
      session: { readOnly: true, rollback: true },
    });
    expect(result.json).toMatchObject({ analyzed: true, plan: "Function Scan on cypher\n  cost=0.00..10.00", index_suggestions: [] });
    // No filtered sequential scan, so no catalog lookup.
    expect(db.calls).toHaveLength(1);
  });

  it("suggests indexes for filtered sequential scans without running them", async () => {
    const pkey = 'CREATE UNIQUE INDEX "Item_pkey" ON probe."Item" USING btree (id)';
    const db = new FakeDatabase([
      plans.whereEquals.split("\n").map((line) => [line]),
      [{ label: "Item", schema: "probe", table: "Item", name: "Item_pkey", definition: pkey }],
    ] as unknown as unknown[][][]);
    const c = await connect(db);
    const result = await call(c, "explain_cypher", { graph: "probe", query: "MATCH (n:Item) WHERE n.name = 'n5' RETURN n" });
    expect(result.json.plan).toBe(plans.whereEquals);
    expect(result.json.index_suggestions).toEqual([
      {
        label: "Item",
        property: "name",
        kind: "btree",
        sql: `CREATE INDEX CONCURRENTLY ON "probe"."Item" USING btree (ag_catalog.agtype_access_operator(VARIADIC ARRAY[properties, '"name"'::ag_catalog.agtype]));`,
      },
    ]);
    expect(db.calls).toHaveLength(2);
    expect(db.calls[1]!.params).toEqual(["probe", ["_ag_label_vertex", "_ag_label_edge"]]);
    expect(db.calls.every((call) => !call.sql.includes("CREATE INDEX") && call.session.rollback)).toBe(true);
  });

  it("rejects writes in read-only mode", async () => {
    const db = new FakeDatabase();
    const c = await connect(db);
    const result = await call(c, "explain_cypher", { graph: "g", query: "CREATE (n) RETURN n" });
    expect(result.isError).toBe(true);
    expect(db.calls).toEqual([]);
  });
});

describe("get_vertex_neighbors", () => {
  it("builds depth- and direction-limited Cypher", () => {
    const args = { graph: "g", label: "Person", property: "name", value: "A" };
    expect(buildNeighborCypher(args).paths).toBe("MATCH p = (v:Person)-[*1..1]-(n) WHERE v.name = $value RETURN p");
    expect(buildNeighborCypher({ ...args, depth: 3, direction: "out", edgeLabel: "KNOWS" }).paths).toBe(
      "MATCH p = (v:Person)-[:KNOWS*1..3]->(n) WHERE v.name = $value RETURN p",
    );
    expect(buildNeighborCypher({ ...args, direction: "in" }).paths).toContain("<-[*1..1]-(n)");
    expect(() => buildNeighborCypher({ ...args, depth: 6 })).toThrow("depth");
    expect(() => buildNeighborCypher({ ...args, label: "Person) DETACH DELETE (x" })).toThrow("Invalid label");
    expect(() => buildNeighborCypher({ ...args, property: "name = 1 OR true" })).toThrow("Invalid property key");
  });

  it("collects neighbours at their shortest depth and dedupes edges", async () => {
    const path1 = `[${vertex(1, "A")}, ${edge(10, 1, 2)}, ${vertex(2, "B")}]::path`;
    const path2 = `[${vertex(1, "A")}, ${edge(10, 1, 2)}, ${vertex(2, "B")}, ${edge(11, 2, 3)}, ${vertex(3, "C")}]::path`;
    const path3 = `[${vertex(1, "A")}, ${edge(12, 1, 3)}, ${vertex(3, "C")}]::path`;
    const db = new FakeDatabase([[[vertex(1, "A")]], [[path1], [path2], [path3]]]);
    const c = await connect(db);
    const result = await call(c, "get_vertex_neighbors", { graph: "g", label: "Person", property: "name", value: "A", depth: 2 });

    expect(db.calls[1]!.params).toEqual(['{"value":"A"}']);
    expect(db.calls[1]!.sql).toContain("[*1..2]");
    expect(result.json.start.map((v: { id: number }) => v.id)).toEqual([1]);
    expect(result.json.neighbors.map((n: { depth: number; vertex: { id: number } }) => [n.vertex.id, n.depth])).toEqual([
      [2, 1],
      [3, 1],
    ]);
    expect(result.json.edges.map((e: { id: number }) => e.id)).toEqual([10, 11, 12]);
    expect(result.json.truncated).toBe(false);
  });

  it("explains when no start vertex matches", async () => {
    const db = new FakeDatabase([[]]);
    const c = await connect(db);
    const result = await call(c, "get_vertex_neighbors", { graph: "g", label: "Person", property: "name", value: "Nobody" });
    expect(result.json).toMatchObject({ start: [], neighbors: [] });
    expect(result.json.note).toContain("Nobody");
    expect(db.calls).toHaveLength(1);
  });
});

describe("describe_graph", () => {
  it("reports a missing graph with the available names", async () => {
    const db = new FakeDatabase([[], [{ name: "movies" }]] as unknown as unknown[][][]);
    const c = await connect(db);
    const result = await call(c, "describe_graph", { graph: "nope" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Available graphs: movies");
  });

  it("summarises labels, counts, property keys, endpoints and indexes", async () => {
    const personPkey = 'CREATE UNIQUE INDEX "Person_pkey" ON g."Person" USING btree (id)';
    const db = new FakeDatabase([
      [{ graphid: "16000" }],
      [
        { name: "Person", kind: "v", schema: "g", table: "Person", estimate: -1 },
        { name: "KNOWS", kind: "e", schema: "g", table: "KNOWS", estimate: -1 },
      ],
      [
        { label: "KNOWS", schema: "g", table: "KNOWS", name: null, definition: null },
        { label: "Person", schema: "g", table: "Person", name: "Person_pkey", definition: personPkey },
      ],
      [{ count: "2" }],
      [{ properties: '{"name": "A", "born": 1964}' }, { properties: '{"name": "B", "tags": ["x"]}' }],
      [{ count: "1" }],
      [{ properties: '{"since": 2001.5}' }],
      [{ from: "Person", to: "Person", sampled: 1 }],
    ] as unknown as unknown[][][]);
    const c = await connect(db);
    const result = await call(c, "describe_graph", { graph: "g", sample_size: 10 });

    expect(result.json.vertex_labels).toEqual([
      {
        label: "Person",
        count: 2,
        property_keys: { born: ["number"], name: ["string"], tags: ["list"] },
        sampled_rows: 2,
        optional_keys: ["born", "tags"],
        sample: "first",
        indexes: [{ name: "Person_pkey", definition: personPkey }],
      },
    ]);
    expect(result.json.edge_labels).toEqual([
      {
        label: "KNOWS",
        count: 1,
        property_keys: { since: ["number"] },
        sampled_rows: 1,
        optional_keys: [],
        sample: "first",
        endpoints: [{ from: "Person", to: "Person", sampled: 1 }],
        indexes: [],
      },
    ]);
    expect(db.calls[2]!.sql).toContain("pg_get_indexdef");
    expect(db.calls[2]!.params).toEqual(["g", ["_ag_label_vertex", "_ag_label_edge"]]);
    expect(db.calls[3]!.sql).toBe('SELECT count(*)::text AS count FROM ONLY "g"."Person"');
    expect(db.calls[4]!.sql).toBe('SELECT properties FROM ONLY "g"."Person" LIMIT $1');
    expect(result.json.sample).toBe("first");
    expect(db.calls.every((call) => call.session.readOnly)).toBe(true);
  });

  it("samples randomly with a bounded TABLESAMPLE and falls back to the first rows when it comes back short", async () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ properties: `{"i": ${i}}` }));
    const db = new FakeDatabase([
      [{ graphid: "16000" }],
      [
        { name: "Person", kind: "v", schema: "g", table: "Person", estimate: 1000 },
        { name: "Fresh", kind: "v", schema: "g", table: "Fresh", estimate: -1 },
        // Stale high estimate: the table has shrunk, so the sample finds nothing.
        { name: "Stale", kind: "v", schema: "g", table: "Stale", estimate: 5000 },
        // Stale low estimate: the table has grown; the percentage hits 100 and the scan cap bounds the work.
        { name: "Grown", kind: "v", schema: "g", table: "Grown", estimate: 1 },
        { name: "KNOWS", kind: "e", schema: "g", table: "KNOWS", estimate: 400 },
      ],
      [],
      rows(2),
      rows(1),
      [],
      rows(1),
      rows(2),
      rows(2),
      [],
    ] as unknown as unknown[][][]);
    const c = await connect(db);
    const result = await call(c, "describe_graph", { graph: "g", sample_size: 2, exact_counts: false, sample: "random" });
    const random = (table: string, percent: number) =>
      `FROM (SELECT * FROM ONLY "g"."${table}" TABLESAMPLE BERNOULLI (${percent}) LIMIT 40) s ORDER BY random()`;
    expect(db.calls.map((call) => call.sql).slice(3)).toEqual([
      `SELECT properties ${random("Person", 1.4)} LIMIT $1`,
      'SELECT properties FROM ONLY "g"."Fresh" LIMIT $1',
      `SELECT properties ${random("Stale", 0.28)} LIMIT $1`,
      'SELECT properties FROM ONLY "g"."Stale" LIMIT $1',
      `SELECT properties ${random("Grown", 100)} LIMIT $1`,
      `SELECT properties ${random("KNOWS", 3.5)} LIMIT $1`,
      expect.stringContaining(`FROM (SELECT start_id, end_id ${random("KNOWS", 3.5)} LIMIT $2) e`),
    ]);
    expect(db.calls[9]!.params).toEqual(["16000", 2]);
    expect(result.json.sample).toBe("random");
    expect(
      [...result.json.vertex_labels, ...result.json.edge_labels].map((l: { label: string; sample: string; sampled_rows: number }) => [
        l.label,
        l.sample,
        l.sampled_rows,
      ]),
    ).toEqual([
      ["Person", "random", 2],
      ["Fresh", "first", 1],
      ["Stale", "first", 1],
      ["Grown", "random", 2],
      ["KNOWS", "random", 2],
    ]);
  });

  it("bounds the sampling percentage", () => {
    const random = (percent: number, cap: number) =>
      `FROM (SELECT * FROM ONLY "g"."T" TABLESAMPLE BERNOULLI (${percent}) LIMIT ${cap}) s ORDER BY random() LIMIT $1`;
    expect(sampleClause('"g"."T"', "random", 100, 50, "$1")).toBe(random(100, 2000));
    expect(sampleClause('"g"."T"', "random", 1, 2e12, "$1")).toBe(random(0.001, 20));
    expect(sampleClause('"g"."T"', "random", 1, 0, "$1")).toBe('FROM ONLY "g"."T" LIMIT $1');
    expect(sampleClause('"g"."T"', "first", 1, 1000, "$1")).toBe('FROM ONLY "g"."T" LIMIT $1');
  });
});

function pgError(code: string, message: string) {
  return Object.assign(new Error(message), { severity: "ERROR", code, detail: "some detail", hint: "some pg hint" });
}

class FailingDatabase extends FakeDatabase {
  constructor(private readonly error: Error) {
    super();
  }

  override async withSession<T>(): Promise<T> {
    throw this.error;
  }
}

describe("dialect hints in errors", () => {
  const alternation = "MATCH (a)-[r:A|B]->(b) RETURN r";
  const rule = DIALECT_RULES.find((r) => r.id === "label-alternation")!;

  for (const tool of ["run_cypher", "explain_cypher"]) {
    for (const code of ["42601", "42883"]) {
      it(`adds hints to a ${code} error from ${tool} and keeps the original text`, async () => {
        const c = await connect(new FailingDatabase(pgError(code, "boom")));
        const result = await call(c, tool, { graph: "g", query: alternation });
        expect(result.isError).toBe(true);
        expect(result.text).toContain(`PostgreSQL error ${code}: boom\nDetail: some detail\nHint: some pg hint\n`);
        expect(result.text).toContain(`apache-age-mcp hint: ${rule.message} Use: ${rule.fix}`);
      });
    }
  }

  it("adds one line per matching rule", async () => {
    const c = await connect(new FailingDatabase(pgError("42601", "boom")));
    const result = await call(c, "run_cypher", { graph: "g", query: "MATCH (a)-[r:A|B]->(b) WHERE (a)-[:R]->() RETURN apoc.text.join(['x'], ',')" });
    expect(result.text.split("\n").filter((l) => l.startsWith("apache-age-mcp hint: "))).toHaveLength(3);
  });

  it("keeps the query error and every hint when the AGE version cannot be read", async () => {
    const c = await connect(new FailingDatabase(pgError("42601", "boom")));
    const result = await call(c, "run_cypher", { graph: "g", query: "RETURN any(x IN [1] WHERE x > 0)" });
    expect(result.text).toContain("PostgreSQL error 42601: boom");
    expect(result.text).toContain("apache-age-mcp hint: AGE before 1.8 does not accept reduce()");
  });

  it("adds nothing when no rule matches", async () => {
    const c = await connect(new FailingDatabase(pgError("42601", "boom")));
    const result = await call(c, "run_cypher", { graph: "g", query: "MATCH (a RETURN a" });
    expect(result.text).toBe("PostgreSQL error 42601: boom\nDetail: some detail\nHint: some pg hint");
  });

  it("adds nothing for other error codes", async () => {
    const c = await connect(new FailingDatabase(pgError("57014", "timeout")));
    const result = await call(c, "run_cypher", { graph: "g", query: alternation });
    expect(result.text).toBe("PostgreSQL error 57014: timeout\nDetail: some detail\nHint: some pg hint");
  });
});

describe("instructions, prompts and resources", () => {
  it("lists every error rule of the dialect table in the instructions", async () => {
    const c = await connect(new FakeDatabase());
    const text = c.getInstructions()!;
    for (const rule of DIALECT_RULES.filter((r) => r.severity === "error")) {
      expect(text, rule.id).toContain(rule.message);
    }
  });

  it("sends instructions that describe the workflow, the dialect and the mode", async () => {
    const readOnly = await connect(new FakeDatabase());
    const text = readOnly.getInstructions()!;
    expect(text).toContain("list_graphs");
    expect(text).toContain("[:A|B]");
    expect(text).toContain("exists(");
    expect(text).toContain("RETURN *");
    expect(text).toContain("read-only");
    await readOnly.close();

    const writable = await connect(new FakeDatabase(), { readOnly: false, maxRows: 3 });
    expect(writable.getInstructions()).toContain("Writes are enabled");
  });

  it("offers an explore_graph prompt with graph completion", async () => {
    const db = new FakeDatabase([[{ name: "movies" }, { name: "music" }, { name: "social" }]] as unknown as unknown[][][]);
    const c = await connect(db);
    const { prompts } = await c.listPrompts();
    expect(prompts).toEqual([
      expect.objectContaining({ name: "explore_graph", arguments: [expect.objectContaining({ name: "graph", required: true })] }),
      expect.objectContaining({
        name: "write_cypher",
        arguments: [
          expect.objectContaining({ name: "question", required: true }),
          expect.objectContaining({ name: "graph", required: true }),
        ],
      }),
    ]);

    const completion = await c.complete({ ref: { type: "ref/prompt", name: "explore_graph" }, argument: { name: "graph", value: "mo" } });
    expect(completion.completion.values).toEqual(["movies"]);
    expect(db.calls[0]!.session).toEqual({ readOnly: true });

    const prompt = await c.getPrompt({ name: "explore_graph", arguments: { graph: "movies" } });
    const message = prompt.messages[0]!;
    expect(message.role).toBe("user");
    expect(message.content).toMatchObject({ type: "text", text: expect.stringContaining('describe_graph for "movies"') });
  });

  it("returns no completions and no resources when the database fails", async () => {
    const db: Database = {
      async withSession() {
        throw new Error("connection refused");
      },
      async close() {},
    };
    const c = await connect(db);
    const completion = await c.complete({ ref: { type: "ref/prompt", name: "explore_graph" }, argument: { name: "graph", value: "" } });
    expect(completion.completion.values).toEqual([]);
    expect((await c.listResources()).resources.map((r) => r.uri)).toEqual(["age://dialect"]);
    expect((await c.listResourceTemplates()).resourceTemplates).toHaveLength(1);
  });

  it("lists graph schema resources and reads one with estimated counts", async () => {
    const db = new FakeDatabase([
      [{ name: "movies", schema: "movies", vertex_labels: 1, edge_labels: 0 }],
      [{ graphid: "16000" }],
      [{ name: "Person", kind: "v", schema: "movies", table: "Person", estimate: 12 }],
      [{ label: "Person", schema: "movies", table: "Person", name: null, definition: null }],
      [{ properties: '{"name": "A"}' }],
    ] as unknown as unknown[][][]);
    const c = await connect(db);
    const { resourceTemplates } = await c.listResourceTemplates();
    expect(resourceTemplates).toEqual([
      expect.objectContaining({ name: "graph_schema", uriTemplate: "age://graphs/{graph}/schema", mimeType: "application/json" }),
    ]);

    const { resources } = await c.listResources();
    expect(resources).toEqual([
      expect.objectContaining({ uri: "age://dialect", mimeType: "text/markdown" }),
      expect.objectContaining({ uri: "age://graphs/movies/schema", name: "movies schema", mimeType: "application/json" }),
    ]);

    const { contents } = await c.readResource({ uri: "age://graphs/movies/schema" });
    expect(contents).toHaveLength(1);
    expect(contents[0]).toMatchObject({ uri: "age://graphs/movies/schema", mimeType: "application/json" });
    const schema = JSON.parse((contents[0] as { text: string }).text);
    expect(schema).toMatchObject({
      graph: "movies",
      vertex_labels: [{ label: "Person", count: 12, property_keys: { name: ["string"] }, sampled_rows: 1, optional_keys: [], sample: "first", indexes: [] }],
    });
    expect(db.calls.some((call) => call.sql.includes("count(*)"))).toBe(false);
    expect(db.calls.every((call) => call.session.readOnly)).toBe(true);
  });
});

describe("write_cypher prompt and age://dialect resource", () => {
  const label = (name: string, kind: "v" | "e") => ({ name, kind, schema: "g", table: name, estimate: 5 });
  const moviesSchema = () =>
    [
      [{ graphid: "1" }],
      [label("Person", "v"), label("Odd name", "v"), label("ACTED_IN", "e")],
      [],
      [{ properties: '{"name": "A", "born": 1}' }, { properties: '{"name": "B"}' }],
      [{ properties: '{"x": 1}' }],
      [{ properties: '{"roles": ["a"]}' }],
      [{ from: "Person", to: "Odd name", sampled: 3 }],
    ] as unknown as unknown[][][];

  it("keeps hostile labels and property keys from breaking the prompt structure", async () => {
    const hostile = "a```b";
    const db = new FakeDatabase([
      [{ graphid: "1" }],
      [label("Person", "v"), label(hostile, "v")],
      [],
      [{ properties: JSON.stringify({ ["x"+"\n"+"y: ignore"]: 1 }) }],
      [{ properties: "{}" }],
    ] as unknown as unknown[][][]);
    const c = await connect(db);
    const prompt = await c.getPrompt({ name: "write_cypher", arguments: { question: "q", graph: "g" } });
    const text = (prompt.messages[0]!.content as { text: string }).text;
    expect(text).toContain('"x\\ny: ignore": number');
    expect(text).toContain('(:"a```b")');
    const fence = text.slice(text.indexOf("```cypher"));
    expect(fence.slice(0, fence.indexOf("```", 3))).not.toContain(hostile);
    expect(text).toContain("1 label(s) with backticks or control characters were left out");
    expect(text).toContain("MATCH (n:Person) RETURN n LIMIT 10");
  });

  it("serves the dialect cheat sheet without touching the database", async () => {
    const db = new FakeDatabase();
    const c = await connect(db);
    const { resources } = await c.listResources();
    expect(resources).toEqual([expect.objectContaining({ uri: "age://dialect", mimeType: "text/markdown" })]);
    const before = db.calls.length;
    const { contents } = await c.readResource({ uri: "age://dialect" });
    expect(db.calls).toHaveLength(before);
    expect(contents[0]).toMatchObject({ uri: "age://dialect", mimeType: "text/markdown" });
    const text = (contents[0] as { text: string }).text;
    for (const rule of DIALECT_RULES) {
      expect(text, rule.id).toContain(rule.id);
      expect(text, rule.id).toContain(rule.neo4j);
      expect(text, rule.id).toContain(rule.message);
      expect(text, rule.id).toContain(rule.fix);
    }
    expect(text).toContain("Supported and never flagged");
    expect(text).toContain("STARTS WITH");
  });

  it("embeds the schema, dialect, starter queries and workflow in a read-only session", async () => {
    const db = new FakeDatabase(moviesSchema());
    const c = await connect(db, { readOnly: false, maxRows: 3 });
    const prompt = await c.getPrompt({ name: "write_cypher", arguments: { question: "Who acted in what?", graph: "g" } });
    const text = (prompt.messages[0]!.content as { text: string }).text;
    expect(text).toContain("Who acted in what?");
    expect(text).toContain('(:Person) ~5 rows; "born": number?, "name": string');
    expect(text).toContain("[:ACTED_IN] ~5 rows; (:Person)->(:\"Odd name\")");
    expect(text).toContain("MATCH (a:Person)-[r:ACTED_IN]->(b:`Odd name`) RETURN a, r, b LIMIT 10");
    expect(text).toContain("MATCH (n:Person) RETURN n LIMIT 10");
    for (const rule of DIALECT_RULES) expect(text, rule.id).toContain(rule.id);
    expect(text).toMatch(/validate_cypher[^]*run_cypher[^]*cypher_to_sql/);
    expect(text).toContain("read-only");
    expect(db.calls.length).toBeGreaterThan(0);
    expect(db.calls.every((call) => call.session.readOnly)).toBe(true);
  });

  it("completes the graph argument and returns no completions on database errors", async () => {
    const db = new FakeDatabase([[{ name: "movies" }, { name: "music" }]] as unknown as unknown[][][]);
    const c = await connect(db);
    const completion = await c.complete({ ref: { type: "ref/prompt", name: "write_cypher" }, argument: { name: "graph", value: "mov" } });
    expect(completion.completion.values).toEqual(["movies"]);
    expect(db.calls[0]!.session).toEqual({ readOnly: true });
    await c.close();

    const broken: Database = {
      async withSession() {
        throw new Error("connection refused");
      },
      async close() {},
    };
    const c2 = await connect(broken);
    const empty = await c2.complete({ ref: { type: "ref/prompt", name: "write_cypher" }, argument: { name: "graph", value: "" } });
    expect(empty.completion.values).toEqual([]);
  });
});

describe("validate_cypher", () => {
  const label = (name: string, kind: "v" | "e") => ({ name, kind, schema: "g", table: name, estimate: 1 });
  // describe_graph: graph id, labels, indexes, then one property sample per label.
  const schema = (labels: ReturnType<typeof label>[], samples: object[][]) =>
    [[{ graphid: "1" }], labels, [], ...samples] as unknown as unknown[][][];

  it("plans in a read-only session that is rolled back, even when writes are enabled", async () => {
    const db = new FakeDatabase([...schema([label("Person", "v")], [[{ properties: '{"name": "A"}' }]]), [["Result"]]]);
    const c = await connect(db, { readOnly: false, maxRows: 3 });
    const { json } = await call(c, "validate_cypher", { graph: "g", query: "CREATE (n:Person {name: 'x'}) RETURN n" });
    expect(json).toMatchObject({ valid: true, writes: ["CREATE"], columns: ["n"], problems: [] });
    expect(json.sql).toContain("ag_catalog.cypher('g'");
    expect(db.calls.every((c) => c.session.readOnly)).toBe(true);
    const explain = db.calls.filter((c) => c.sql.startsWith("EXPLAIN "));
    expect(explain).toHaveLength(1);
    expect(explain[0]!.session).toEqual({ readOnly: true, rollback: true });
  });

  it("turns a write in read-only mode into a problem instead of refusing", async () => {
    const db = new FakeDatabase();
    const c = await connect(db);
    const { json, isError } = await call(c, "validate_cypher", { graph: "g", query: "MATCH (n) DELETE n" });
    expect(isError).toBe(false);
    expect(json.valid).toBe(false);
    expect(json.problems).toMatchObject([{ rule: "read-only-mode", severity: "error" }]);
  });

  it("reports dialect problems with offsets against the text sent", async () => {
    const db = new FakeDatabase([...schema([], []), []]);
    const c = await connect(db);
    const query = "  MATCH (a)-[r:A|B]->(b) RETURN r";
    const { json } = await call(c, "validate_cypher", { graph: "g", query });
    expect(json.valid).toBe(false);
    expect(json.problems[0]).toMatchObject({ rule: "label-alternation", offset: query.indexOf("|") });
  });

  it.each([
    ["1.7.0", ["list-predicate"]],
    ["1.8.0", []],
  ])("applies the rules of the installed AGE version %s", async (version, expected) => {
    const db = new FakeDatabase([[{ version }], [["Result"]]] as unknown as unknown[][][]);
    const c = await connect(db);
    const { json } = await call(c, "validate_cypher", { graph: "g", query: "RETURN any(x IN [1] WHERE x > 0)" });
    expect(json.problems.map((p: { rule: string }) => p.rule)).toEqual(expected);
    expect(json.valid).toBe(expected.length === 0);
    expect(db.calls[0]!.session).toEqual({ readOnly: true });
  });

  it("does not read the AGE version when no problem depends on it", async () => {
    const db = new FakeDatabase();
    const c = await connect(db);
    await call(c, "validate_cypher", { graph: "g", query: "CALL { RETURN 1 } RETURN 1" });
    expect(db.calls.some((q) => q.sql.includes("extversion"))).toBe(false);
  });

  it("keeps the PostgreSQL code and message of an EXPLAIN failure", async () => {
    const failing = new FakeDatabase();
    failing.withSession = async () => {
      throw Object.assign(new Error('syntax error at or near "x"'), { code: "42601", severity: "ERROR", position: "1" });
    };
    const c = await connect(failing);
    const { json } = await call(c, "validate_cypher", { graph: "g", query: "RETURN 1" });
    expect(json.valid).toBe(false);
    expect(json.problems[0]).toMatchObject({ rule: "database-error", severity: "error" });
    expect(json.problems[0].message).toContain('PostgreSQL error 42601: syntax error at or near "x"');
  });

  it("maps a PostgreSQL position after an astral character to the right offset", async () => {
    const query = "RETURN '😀' + x";
    const sql = `EXPLAIN SELECT * FROM ag_catalog.cypher('g', $cypher$${query}$cypher$) AS (c0 agtype)`;
    const position = [...sql.slice(0, sql.indexOf("x$cypher$"))].length + 1;
    const failing = new FakeDatabase();
    failing.withSession = async () => {
      throw Object.assign(new Error("boom"), { code: "42703", severity: "ERROR", position: String(position) });
    };
    const c = await connect(failing);
    const { json } = await call(c, "validate_cypher", { graph: "g", query });
    expect(json.problems[0]).toMatchObject({ rule: "database-error", offset: query.indexOf("x") });
  });

  it("warns about a mistyped label with the closest name, as a warning that keeps valid true", async () => {
    const db = new FakeDatabase([...schema([label("Person", "v")], [[{ properties: '{"name": "A"}' }]]), [["Result"]]]);
    const c = await connect(db);
    const { json } = await call(c, "validate_cypher", { graph: "g", query: "MATCH (n:Persn) RETURN n.nam" });
    expect(json.valid).toBe(true);
    expect(json.problems).toMatchObject([
      { rule: "unknown-label", severity: "warning" },
      { rule: "unknown-property", severity: "warning" },
    ]);
    expect(json.problems[0].message).toContain('Did you mean "Person"?');
    expect(json.problems[1].message).toContain('Did you mean "name"?');
  });
});

describe("cypher_to_sql", () => {
  const convert = async (args: Record<string, unknown>) => {
    const db = new FakeDatabase();
    const c = await connect(db);
    const result = await call(c, "cypher_to_sql", args);
    expect(db.calls).toEqual([]);
    return result;
  };

  it("declares aliased columns and no parameters", async () => {
    const { json } = await convert({ graph: "movies", query: "MATCH (p:Person) RETURN p.name AS name, p.born AS born;" });
    expect(json.sql).toBe(
      'SELECT * FROM ag_catalog.cypher(\'movies\', $cypher$MATCH (p:Person) RETURN p.name AS name, p.born AS born$cypher$) AS ("name" agtype, "born" agtype)',
    );
    expect(json.columns).toEqual(["name", "born"]);
    expect(json.parameters).toEqual([]);
    expect(json.param_note).toContain("no parameters");
    expect(json.setup_sql).toEqual(["LOAD 'age';", 'SET search_path = ag_catalog, "$user", public;']);
  });

  it("keeps the parse error instead of the RETURN * message", async () => {
    const result = await convert({ graph: "g", query: "MATCH (a) RETURN a," });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Could not parse the RETURN clause");
  });

  it("asks for columns on RETURN *", async () => {
    const result = await convert({ graph: "g", query: "MATCH (n) RETURN *" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("RETURN * has no column names");
  });

  it("names expression columns after their text, with DISTINCT, ORDER BY and LIMIT", async () => {
    const { json } = await convert({
      graph: "g",
      query: "MATCH (p:Person) RETURN DISTINCT count(p), p.born + 1 ORDER BY p.born LIMIT 3",
    });
    expect(json.columns).toEqual(["count(p)", "p.born + 1"]);
    expect(json.sql).toContain('AS ("count(p)" agtype, "p.born + 1" agtype)');
  });

  it("uses the last RETURN of a UNION", async () => {
    const { json } = await convert({ graph: "g", query: "MATCH (a:A) RETURN a.x AS v UNION MATCH (b:B) RETURN b.y AS v" });
    expect(json.columns).toEqual(["v"]);
  });

  it("lists parameters once, binds $1, and ignores a $ inside a string", async () => {
    const { json } = await convert({
      graph: "g",
      query: "MATCH (p:Person) WHERE p.name = $name OR p.alias = $name OR p.born > $year OR p.note = 'costs $5 or $other' RETURN p",
    });
    expect(json.parameters).toEqual(["name", "year"]);
    expect(json.sql).toMatch(/\$cypher\$, \$1\) AS \("p" agtype\)$/);
    expect(json.param_note).toContain('"name"');
    expect(json.param_note).toContain('"year"');
    expect(json.param_note).toContain("one bound agtype map");
  });

  it("does not bind $1 when the only $ is in a string", async () => {
    const { json } = await convert({ graph: "g", query: "RETURN '$x' AS s" });
    expect(json.parameters).toEqual([]);
    expect(json.sql).not.toContain("$1");
  });

  it("quotes odd column names", async () => {
    const { json } = await convert({ graph: "g", query: "RETURN 1", columns: ['we"ird', "with space", "a;b", "we\"ird"] });
    expect(json.columns).toEqual(['we"ird', "with space", "a;b", 'we"ird_2']);
    expect(json.sql).toContain('AS ("we""ird" agtype, "with space" agtype, "a;b" agtype, "we""ird_2" agtype)');
  });

  it("takes backtick aliases without their quotes", async () => {
    const { json } = await convert({ graph: "g", query: "MATCH (n) RETURN n.a AS `my col`" });
    expect(json.columns).toEqual(["my col"]);
  });

  it("uses explicit columns for RETURN *", async () => {
    const { json } = await convert({ graph: "g", query: "MATCH (a)-[r]->(b) RETURN *", columns: ["a", "r", "b"] });
    expect(json.sql).toContain('AS ("a" agtype, "r" agtype, "b" agtype)');
  });

  it("explains that RETURN * needs columns", async () => {
    const { isError, text } = await convert({ graph: "g", query: "MATCH (a) RETURN *" });
    expect(isError).toBe(true);
    expect(text).toContain("Pass `columns`");
  });

  it("explains that a query without RETURN needs columns", async () => {
    const { isError, text } = await convert({ graph: "g", query: "MATCH (n:Old) DELETE n" });
    expect(isError).toBe(true);
    expect(text).toContain("no RETURN");
  });

  it("rejects an invalid graph name", async () => {
    const { isError, text } = await convert({ graph: "bad'; DROP", query: "RETURN 1 AS one" });
    expect(isError).toBe(true);
    expect(text).toContain("Invalid graph name");
  });
});
