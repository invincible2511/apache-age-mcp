import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import pg from "pg";
import type { StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildCypherSql } from "../../src/cypher.js";
import { PgDatabase } from "../../src/db.js";
import { rulesFor } from "../../src/dialect.js";
import { createServer } from "../../src/server.js";

// Runs against AGE_TEST_DATABASE_URL when set (its "movies" and "mcp_scratch" graphs
// are recreated), otherwise against a throwaway apache/age container if Docker is available.
const IMAGE = process.env.AGE_TEST_IMAGE ?? "apache/age:release_PG17_1.7.0";
const externalUrl = process.env.AGE_TEST_DATABASE_URL;
const dockerAvailable = !externalUrl && spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const enabled = Boolean(externalUrl) || dockerAvailable;

if (!enabled) {
  console.warn("Skipping integration tests: Docker is not available and AGE_TEST_DATABASE_URL is not set.");
}

const seedSql = readFileSync(new URL("../../examples/seed.sql", import.meta.url), "utf8");

interface Harness {
  client: Client;
  db: PgDatabase;
}

async function startHarness(url: string, config: { readOnly: boolean; maxRows: number; statementTimeoutMs?: number }) {
  const db = new PgDatabase({ databaseUrl: url, statementTimeoutMs: config.statementTimeoutMs ?? 15_000, ageLibrary: "age" });
  const server = createServer({ db, config });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "integration", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, db };
}

async function call(harness: Harness, name: string, args: Record<string, unknown> = {}) {
  const result = await harness.client.callTool({ name, arguments: args });
  const text = (result.content as { text: string }[])[0]!.text;
  if (result.isError) return { isError: true as const, text, json: undefined };
  const json = JSON.parse(text);
  expect(result.structuredContent).toEqual(json);
  return { isError: false as const, text, json };
}

const edgeIndexes = (label: string) =>
  ["end_id", "start_id"].map((column) => ({
    name: `${label}_${column}_idx`,
    definition: `CREATE INDEX "${label}_${column}_idx" ON movies."${label}" USING btree (${column})`,
  }));

describe.skipIf(!enabled)("Apache AGE integration", () => {
  let container: StartedTestContainer | undefined;
  let url: string;
  let readOnly: Harness;
  let readWrite: Harness;
  let tinyTimeout: Harness;
  let ageVersion: string;

  beforeAll(async () => {
    if (externalUrl) {
      url = externalUrl;
    } else {
      const { GenericContainer, Wait } = await import("testcontainers");
      container = await new GenericContainer(IMAGE)
        .withEnvironment({ POSTGRES_USER: "age", POSTGRES_PASSWORD: "age", POSTGRES_DB: "age" })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
        .start();
      url = `postgresql://age:age@${container.getHost()}:${container.getMappedPort(5432)}/age`;
    }

    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(seedSql);
    const { rows } = await admin.query<{ version: string }>("SELECT extversion AS version FROM pg_extension WHERE extname = 'age'");
    ageVersion = rows[0]!.version;
    console.info(`Testing against AGE ${ageVersion}`);
    await admin.query(`
      SELECT drop_graph('mcp_scratch', true) FROM ag_catalog.ag_graph WHERE name = 'mcp_scratch';
      SELECT create_graph('mcp_scratch');
    `);
    await admin.end();

    readOnly = await startHarness(url, { readOnly: true, maxRows: 5 });
    readWrite = await startHarness(url, { readOnly: false, maxRows: 100 });
    tinyTimeout = await startHarness(url, { readOnly: true, maxRows: 5, statementTimeoutMs: 200 });
  });

  afterAll(async () => {
    for (const harness of [readOnly, readWrite, tinyTimeout]) {
      await harness?.client.close();
      await harness?.db.close();
    }
    await container?.stop();
  });

  it("lists graphs with label counts", async () => {
    const { json } = await call(readOnly, "list_graphs");
    expect(json.graphs).toContainEqual({ name: "movies", schema: "movies", vertex_labels: 2, edge_labels: 2 });
  });

  it("describes the movies graph", async () => {
    const { json, text } = await call(readOnly, "describe_graph", { graph: "movies" });
    expect(json, text).toBeDefined();
    expect(json.vertex_labels).toEqual([
      {
        label: "Movie",
        count: 4,
        property_keys: { released: ["number"], tagline: ["string"], title: ["string"] },
        sampled_rows: 4,
        optional_keys: [],
        sample: "first",
        indexes: [{ name: "Movie_pkey", definition: 'CREATE UNIQUE INDEX "Movie_pkey" ON movies."Movie" USING btree (id)' }],
      },
      {
        label: "Person",
        count: 12,
        property_keys: { born: ["number"], name: ["string"] },
        sampled_rows: 12,
        optional_keys: [],
        sample: "first",
        indexes: [{ name: "Person_pkey", definition: 'CREATE UNIQUE INDEX "Person_pkey" ON movies."Person" USING btree (id)' }],
      },
    ]);
    expect(json.edge_labels).toEqual([
      {
        label: "ACTED_IN",
        count: 14,
        property_keys: { roles: ["list"] },
        sampled_rows: 14,
        optional_keys: [],
        sample: "first",
        endpoints: [{ from: "Person", to: "Movie", sampled: 14 }],
        indexes: edgeIndexes("ACTED_IN"),
      },
      {
        label: "DIRECTED",
        count: 8,
        property_keys: {},
        sampled_rows: 8,
        optional_keys: [],
        sample: "first",
        endpoints: [{ from: "Person", to: "Movie", sampled: 8 }],
        indexes: edgeIndexes("DIRECTED"),
      },
    ]);
  });

  it("supports planner estimates for counts", async () => {
    const { json } = await call(readOnly, "describe_graph", { graph: "movies", exact_counts: false, sample_size: 1 });
    expect(json.counts).toContain("estimate");
    expect(json.vertex_labels).toHaveLength(2);
  });

  it("samples randomly once the planner has statistics", async () => {
    // movies has never been analyzed, so random sampling falls back to the first rows.
    const fallback = await call(readOnly, "describe_graph", { graph: "movies", sample: "random" });
    const first = await call(readOnly, "describe_graph", { graph: "movies" });
    expect(fallback.json, fallback.text).toMatchObject({ sample: "random" });
    for (const labels of ["vertex_labels", "edge_labels"]) {
      expect(fallback.json[labels].map((l: { sample: string }) => l.sample)).toEqual(["first", "first"]);
      expect(fallback.json[labels]).toEqual(first.json[labels]);
    }

    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    try {
      await admin.query(`LOAD 'age'; SET search_path = ag_catalog, "$user", public;`);
      await admin.query(
        "SELECT * FROM cypher('mcp_scratch', $$ UNWIND range(1, 2000) AS i CREATE (:Sampled {i: i, odd: CASE WHEN i % 2 = 1 THEN true ELSE null END}) $$) AS (r agtype)",
      );
      await admin.query('ANALYZE mcp_scratch."Sampled"');
    } finally {
      await admin.end();
    }
    const { json, text } = await call(readOnly, "describe_graph", { graph: "mcp_scratch", sample: "random", sample_size: 50 });
    expect(json, text).toBeDefined();
    const sampled = json.vertex_labels.find((l: { label: string }) => l.label === "Sampled");
    expect(sampled.sample).toBe("random");
    expect(sampled.sampled_rows).toBe(50);
    expect(sampled.property_keys).toEqual({ i: ["number"], odd: ["boolean"] });
    expect(sampled.optional_keys).toEqual(["odd"]);
  });

  it("serves the graph schema as a resource matching describe_graph", async () => {
    const { resources } = await readOnly.client.listResources();
    expect(resources.map((r) => r.uri)).toContain("age://graphs/movies/schema");
    const { contents } = await readOnly.client.readResource({ uri: "age://graphs/movies/schema" });
    const { json } = await call(readOnly, "describe_graph", { graph: "movies", exact_counts: false });
    expect(JSON.parse((contents[0] as { text: string }).text)).toEqual(json);
  });

  it("completes graph names for the explore_graph prompt", async () => {
    const { completion } = await readOnly.client.complete({
      ref: { type: "ref/prompt", name: "explore_graph" },
      argument: { name: "graph", value: "mov" },
    });
    expect(completion.values).toEqual(["movies"]);
  });

  it("write_cypher offers starter queries that run against the graph", async () => {
    const prompt = await readOnly.client.getPrompt({
      name: "write_cypher",
      arguments: { question: "Who acted in which movie?", graph: "movies" },
    });
    const text = (prompt.messages[0]!.content as { text: string }).text;
    expect(text).toContain("[:ACTED_IN]");
    const starters = text.split("```cypher")[1]!.split("```")[0]!.trim().split(String.fromCharCode(10));
    expect(starters).toContain("MATCH (a:Person)-[r:ACTED_IN]->(b:Movie) RETURN a, r, b LIMIT 10");
    for (const query of starters) {
      const { isError, text: out } = await call(readOnly, "run_cypher", { graph: "movies", query });
      expect(isError, query + ": " + out).toBe(false);
    }
    const { json } = await call(readOnly, "run_cypher", { graph: "movies", query: starters[0]! });
    expect((json.rows as unknown[]).length).toBeGreaterThan(0);
  });

  it("reports unknown graphs", async () => {
    const result = await call(readOnly, "describe_graph", { graph: "no_such_graph" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("movies");
  });

  it("returns parsed vertices, scalars and lists", async () => {
    const { json, text } = await call(readOnly, "run_cypher", {
      graph: "movies",
      query: "MATCH (p:Person)-[r:ACTED_IN]->(m:Movie {title: 'The Matrix'}) RETURN p, p.name AS name, r.roles ORDER BY p.name LIMIT 2",
    });
    expect(json, text).toBeDefined();
    expect(json.columns).toEqual(["p", "name", "r.roles"]);
    expect(json.rows).toHaveLength(2);
    expect(json.rows[0]).toMatchObject({
      p: { kind: "vertex", label: "Person", properties: { name: "Carrie-Anne Moss", born: 1967 } },
      name: "Carrie-Anne Moss",
      "r.roles": ["Trinity"],
    });
  });

  it("binds parameters", async () => {
    const { json, text } = await call(readOnly, "run_cypher", {
      graph: "movies",
      query: "MATCH (p:Person) WHERE p.born >= $year RETURN p.name ORDER BY p.name",
      params: { year: 1967 },
    });
    expect(json, text).toBeDefined();
    expect(json.rows.map((r: Record<string, string>) => r["p.name"])).toEqual([
      "Carrie-Anne Moss",
      "Charlize Theron",
      "Lilly Wachowski",
    ]);
  });

  it("returns paths and edges", async () => {
    const { json, text } = await call(readOnly, "run_cypher", {
      graph: "movies",
      query: "MATCH p = (:Person {name: 'Tom Hanks'})-[:ACTED_IN]->(:Movie) RETURN p",
    });
    expect(json, text).toBeDefined();
    const path = json.rows[0].p;
    expect(path.kind).toBe("path");
    expect(path.elements.map((e: { kind: string; label: string }) => `${e.kind}:${e.label}`)).toEqual([
      "vertex:Person",
      "edge:ACTED_IN",
      "vertex:Movie",
    ]);
  });

  it("caps rows at AGE_MAX_ROWS", async () => {
    const { json } = await call(readOnly, "run_cypher", { graph: "movies", query: "MATCH (p:Person) RETURN p.name" });
    expect(json).toMatchObject({ row_count: 5, truncated: true });
  });

  it("rejects write clauses in read-only mode", async () => {
    const result = await call(readOnly, "run_cypher", { graph: "movies", query: "MATCH (p:Person) DETACH DELETE p" });
    expect(result.isError).toBe(true);
    const { json } = await call(readOnly, "run_cypher", { graph: "movies", query: "MATCH (p:Person) RETURN count(p)" });
    expect(json.rows[0]["count(p)"]).toBe(12);
  });

  it("blocks CREATE at the database level inside a read-only transaction", async () => {
    await expect(
      readOnly.db.withSession({ readOnly: true }, (session) =>
        session.query("SELECT * FROM ag_catalog.cypher('movies', $$ CREATE (n:Intruder) RETURN n $$) AS (n agtype)"),
      ),
    ).rejects.toThrow(/read-only transaction/);
  });

  it("keeps dollar-quote breakout attempts inside the Cypher string", async () => {
    const payload = "$cypher$) AS (c0 agtype); SELECT 1; --";
    const { json, text } = await call(readOnly, "run_cypher", { graph: "movies", query: `RETURN '${payload}' AS s` });
    expect(json, text).toBeDefined();
    expect(json.rows).toEqual([{ s: payload }]);
  });

  it("surfaces AGE errors", async () => {
    const result = await call(readOnly, "run_cypher", { graph: "movies", query: "MATCH (a RETURN a" });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/PostgreSQL error/);
  });

  it("adds the dialect hint to an AGE syntax error", async () => {
    const result = await call(readOnly, "run_cypher", { graph: "movies", query: "MATCH (a)-[r:A|B]->(b) RETURN r" });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/^PostgreSQL error 42601/);
    expect(result.text).toContain("apache-age-mcp hint: AGE does not accept several labels in one pattern element");
    expect(result.text).toContain("type(r) IN ['A', 'B']");
  });

  it("applies the statement timeout", async () => {
    const result = await call(tinyTimeout, "run_cypher", {
      graph: "movies",
      query: "MATCH (a:Person), (b:Person), (c:Person), (d:Person), (e:Person), (f:Person), (g:Person) RETURN count(*)",
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("57014");
  });

  it("finds neighbours within a depth", async () => {
    const one = await call(readOnly, "get_vertex_neighbors", {
      graph: "movies",
      label: "Person",
      property: "name",
      value: "Keanu Reeves",
      direction: "out",
    });
    expect(one.json, one.text).toBeDefined();
    expect(one.json.start).toHaveLength(1);
    expect(one.json.neighbors.map((n: { vertex: { properties: { title: string } } }) => n.vertex.properties.title).sort()).toEqual([
      "The Devil's Advocate",
      "The Matrix",
      "The Matrix Reloaded",
    ]);
    expect(one.json.edges).toHaveLength(3);

    const two = await call(readWrite, "get_vertex_neighbors", {
      graph: "movies",
      label: "Person",
      property: "name",
      value: "Keanu Reeves",
      depth: 2,
      edge_label: "ACTED_IN",
    });
    const coStars = two.json.neighbors
      .filter((n: { depth: number }) => n.depth === 2)
      .map((n: { vertex: { properties: { name: string } } }) => n.vertex.properties.name)
      .sort();
    expect(coStars).toEqual(["Al Pacino", "Carrie-Anne Moss", "Charlize Theron", "Hugo Weaving", "Laurence Fishburne"]);
  });

  it("explains queries, with and without ANALYZE", async () => {
    const plain = await call(readOnly, "explain_cypher", { graph: "movies", query: "MATCH (p:Person) RETURN p" });
    expect(plain.json, plain.text).toBeDefined();
    expect(plain.json.plan).toMatch(/Scan/);
    const analyzed = await call(readOnly, "explain_cypher", {
      graph: "movies",
      query: "MATCH (p:Person) WHERE p.name = $name RETURN p",
      params: { name: "Tom Hanks" },
      analyze: true,
    });
    expect(analyzed.json, analyzed.text).toBeDefined();
    expect(analyzed.json.plan).toContain("actual");
    // The analyzed plan has a filtered scan of Person, so it comes with advice.
    expect(analyzed.json.index_suggestions).toEqual([
      expect.objectContaining({ label: "Person", property: "name", kind: "btree" }),
    ]);
  });

  it("suggests indexes for filtered scans and stops once they exist", async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    try {
      await admin.query(`LOAD 'age'; SET search_path = ag_catalog, "$user", public;`);
      await admin.query(
        "SELECT * FROM cypher('mcp_scratch', $$ UNWIND range(1, 500) AS i CREATE (:Gadget {serial: 'g' + toString(i), size: i}) $$) AS (r agtype)",
      );
      await admin.query('ANALYZE mcp_scratch."Gadget"');

      const equality = { graph: "mcp_scratch", query: "MATCH (g:Gadget) WHERE g.serial = 'g42' RETURN g" };
      const containment = { graph: "mcp_scratch", query: "MATCH (g:Gadget {size: 7}) RETURN g" };
      const oddKey = { graph: "mcp_scratch", query: "MATCH (g:Gadget) WHERE g.`it's \"q\"'::agtype` = 1 RETURN g" };
      const before = await call(readOnly, "explain_cypher", equality);
      expect(before.json, before.text).toBeDefined();
      expect(before.json.index_suggestions).toEqual([
        {
          label: "Gadget",
          property: "serial",
          kind: "btree",
          sql: `CREATE INDEX CONCURRENTLY ON "mcp_scratch"."Gadget" USING btree (ag_catalog.agtype_access_operator(VARIADIC ARRAY[properties, '"serial"'::ag_catalog.agtype]));`,
        },
      ]);
      const map = await call(readOnly, "explain_cypher", containment);
      expect(map.json.index_suggestions).toEqual([
        { label: "Gadget", property: "size", kind: "gin", sql: 'CREATE INDEX CONCURRENTLY ON "mcp_scratch"."Gadget" USING gin (properties);' },
      ]);
      const odd = await call(readOnly, "explain_cypher", oddKey);
      expect(odd.json.index_suggestions).toEqual([expect.objectContaining({ property: `it's "q"'::agtype`, kind: "btree" })]);
      expect((await call(readOnly, "explain_cypher", { ...equality, query: "MATCH (g:Gadget) WHERE g.serial = g.size RETURN g" })).json.index_suggestions).toEqual([]);

      // The server only returns the SQL; an administrator runs it, here on a fresh session without AGE's search_path.
      const fresh = new pg.Client({ connectionString: url });
      await fresh.connect();
      try {
        await fresh.query(before.json.index_suggestions[0].sql);
        await fresh.query(map.json.index_suggestions[0].sql);
        await fresh.query(odd.json.index_suggestions[0].sql);
      } finally {
        await fresh.end();
      }
      await admin.query('ANALYZE mcp_scratch."Gadget"');

      const after = await call(readOnly, "explain_cypher", equality);
      expect(after.json.index_suggestions).toEqual([]);
      expect(after.json.plan).toMatch(/Index Scan|Bitmap Index Scan/);
      expect((await call(readOnly, "explain_cypher", containment)).json.index_suggestions).toEqual([]);
      // The index built from the parsed key is the one the plan's filter matches.
      expect((await call(readOnly, "explain_cypher", oddKey)).json.index_suggestions).toEqual([]);

      const { json } = await call(readOnly, "describe_graph", { graph: "mcp_scratch" });
      const gadget = json.vertex_labels.find((l: { label: string }) => l.label === "Gadget");
      const definitions = gadget.indexes.map((i: { definition: string }) => i.definition);
      expect(definitions).toContainEqual(
        expect.stringContaining(`USING btree (agtype_access_operator(VARIADIC ARRAY[properties, '"serial"'::agtype]))`),
      );
      expect(definitions).toContainEqual(expect.stringContaining("USING gin (properties)"));
    } finally {
      await admin.end();
    }
  });

  it("writes when enabled, without truncating the write", async () => {
    const created = await call(readWrite, "run_cypher", {
      graph: "mcp_scratch",
      query: "UNWIND range(1, 150) AS i CREATE (n:Item {i: i}) RETURN n.i",
    });
    expect(created.json, created.text).toMatchObject({ row_count: 100, truncated: true });
    const { json } = await call(readWrite, "run_cypher", { graph: "mcp_scratch", query: "MATCH (n:Item) RETURN count(n) AS c" });
    expect(json.rows).toEqual([{ c: 150 }]);
  });

  it("returns graph ids beyond 2^53 as exact strings", async () => {
    const labels = Array.from({ length: 34 }, (_, i) => `(:L${i})`).join(", ");
    const created = await call(readWrite, "run_cypher", { graph: "mcp_scratch", query: `CREATE ${labels}` });
    expect(created.isError, created.text).toBe(false);
    const { json } = await call(readWrite, "run_cypher", { graph: "mcp_scratch", query: "MATCH (n:L33) RETURN id(n) AS id, n" });
    expect(typeof json.rows[0].id).toBe("string");
    expect(json.rows[0].n.id).toBe(json.rows[0].id);
  });

  describe("validate_cypher", () => {
    const labelNames = async () => {
      const { rows } = await readWrite.db.withSession({ readOnly: true }, (session) =>
        session.query<{ name: string }>(
          "SELECT l.name::text AS name FROM ag_catalog.ag_label l JOIN ag_catalog.ag_graph g ON g.graphid = l.graph WHERE g.name = $1 ORDER BY 1",
          ["movies"],
        ),
      );
      return rows.map((row) => row.name);
    };

    // What AGE itself says about a query, independent of validate_cypher.
    const ageAccepts = async (query: string) => {
      const sql = `EXPLAIN ${buildCypherSql({ graph: "movies", cypher: query, columnCount: 1, withParams: false })}`;
      try {
        await readWrite.db.withSession({ readOnly: true, rollback: true }, (session) => session.queryArrays(sql));
        return true;
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === "42601" || code === "42883") return false;
        throw error;
      }
    };

    const forms: [rule: string, rejected: string, accepted: string][] = [
      ["label-alternation", "MATCH (a:Person)-[r:ACTED_IN|DIRECTED]->(m) RETURN r", "MATCH (a:Person)-[r]->(m) WHERE type(r) IN ['ACTED_IN', 'DIRECTED'] RETURN r"],
      ["label-alternation", "MATCH (a:Person:Movie) RETURN a", "MATCH (a:Person) RETURN a"],
      ["merge-on-action", "MERGE (a:Person {name: 'Zed'}) ON CREATE SET a.born = 1 RETURN a", "MERGE (a:Person {name: 'Zed'}) SET a.born = coalesce(a.born, 1) RETURN a"],
      ["merge-on-action", "MERGE (a:Person {name: 'Zed'}) ON MATCH SET a.born = 1 RETURN a", "MERGE (a:Person {name: 'Zed'}) SET a.born = 1 RETURN a"],
      ["call-subquery", "CALL { MATCH (a:Person) RETURN a } RETURN 1", "MATCH (a:Person) WITH a RETURN a"],
      ["apoc", "RETURN apoc.text.join(['a', 'b'], ',')", "RETURN 'a,b'"],
      ["foreach", "MATCH (a:Person) FOREACH (x IN [1] | SET a.z = x)", "UNWIND [1] AS x MATCH (a:Person) SET a.z = x RETURN a"],
      ["load-csv", "LOAD CSV FROM 'file:///x.csv' AS row RETURN row", "UNWIND [1, 2] AS row RETURN row"],
      ["shortest-path", "MATCH p = shortestPath((a:Person)-[*]->(b:Movie)) RETURN p", "MATCH p = (a:Person)-[*1..3]->(b:Movie) RETURN p ORDER BY length(p) LIMIT 1"],
      ["pattern-comprehension", "MATCH (a:Person) RETURN [(a)-->(m) | m.title]", "MATCH (a:Person) OPTIONAL MATCH (a)-->(m) RETURN collect(m.title)"],
      ["list-predicate", "RETURN reduce(s = 0, x IN [1, 2] | s + x)", "UNWIND [1, 2] AS x RETURN sum(x)"],
      ["list-predicate", "RETURN any(x IN [1, 2] WHERE x > 1)", "RETURN size([x IN [1, 2] WHERE x > 1]) > 0"],
      ["list-predicate", "RETURN all(x IN [1, 2] WHERE x > 0)", "RETURN size([x IN [1, 2] WHERE x <= 0]) = 0"],
      ["list-predicate", "RETURN none(x IN [1, 2] WHERE x > 5)", "RETURN size([x IN [1, 2] WHERE x > 5]) = 0"],
      ["list-predicate", "RETURN single(x IN [1, 2] WHERE x > 1)", "RETURN size([x IN [1, 2] WHERE x > 1]) = 1"],
      ["bare-pattern-predicate", "MATCH (a:Person) WHERE (a)-[:ACTED_IN]->() RETURN a", "MATCH (a:Person) WHERE exists((a)-[:ACTED_IN]->()) RETURN a"],
      ["bare-pattern-predicate", "MATCH (a:Person) WHERE NOT (a)-->(:Movie) RETURN a", "MATCH (a:Person) WHERE NOT exists((a)-->(:Movie)) RETURN a"],
    ];

    it.each(forms)("%s: flags the form exactly when AGE rejects it, and AGE accepts the fix (%#)", async (rule, rejected, accepted) => {
      const flagged = rulesFor(ageVersion).some((r) => r.id === rule);
      expect(await ageAccepts(rejected), `AGE ${ageVersion}: ${rejected}`).toBe(!flagged);
      expect(await ageAccepts(accepted), `AGE should accept: ${accepted}`).toBe(true);

      const bad = await call(readWrite, "validate_cypher", { graph: "movies", query: rejected });
      if (flagged) expect(bad.json.problems.map((p: { rule: string }) => p.rule), rejected).toContain(rule);
      else expect(bad.json.problems, rejected).toEqual([]);
      expect(bad.json.valid).toBe(!flagged);

      const good = await call(readWrite, "validate_cypher", { graph: "movies", query: accepted });
      expect(good.json.problems, accepted).toEqual([]);
      expect(good.json.valid).toBe(true);
    });

    it("accepts syntax AGE supports", async () => {
      const queries = [
        "MATCH (p:Person) WHERE p.name =~ 'K.*' RETURN p.name",
        "MATCH (p:Person) RETURN [x IN [1, 2, 3] | x * 2]",
        "MATCH (p:Person) RETURN p {.name}",
        "MATCH (p:Person) RETURN CASE WHEN p.born > 1960 THEN 1 ELSE 0 END",
        "MATCH (p:Person) OPTIONAL MATCH (p)-[:DIRECTED]->(m) RETURN m",
        "MATCH (p:Person) WHERE p.name STARTS WITH 'K' AND p.name ENDS WITH 's' AND p.name CONTAINS 'e' RETURN p.name",
        "MATCH (p:Person) WHERE EXISTS { (p)-[:ACTED_IN]->() } RETURN p.name",
        "MATCH (p:Person) RETURN COUNT { (p)-[:ACTED_IN]->() }",
        "MATCH (p:Person) RETURN p.name UNION ALL MATCH (m:Movie) RETURN m.title",
      ];
      for (const query of queries) {
        expect(await ageAccepts(query), query).toBe(true);
        const { json } = await call(readWrite, "validate_cypher", { graph: "movies", query });
        expect(json, query).toMatchObject({ valid: true, problems: [] });
      }
    });

    it("does not create labels while validating CREATE and MERGE", async () => {
      const before = await labelNames();
      for (const query of ["CREATE (:NewLabel {x: 1})", "MERGE (:AnotherLabel {x: 1})", "MATCH (a:Person) CREATE (a)-[:NEW_EDGE]->(a)"]) {
        const { json } = await call(readWrite, "validate_cypher", { graph: "movies", query });
        expect(json.valid, query).toBe(true);
      }
      expect(await labelNames()).toEqual(before);
    });

    it("accepts a parenthesized expression inside a list literal", async () => {
      const { json } = await call(readOnly, "validate_cypher", { graph: "movies", query: "RETURN [(1) - 1, 2]" });
      expect(json.valid).toBe(true);
      expect(json.problems).toEqual([]);
    });

    it("reports a PostgreSQL error as a problem with its code", async () => {
      const { json } = await call(readOnly, "validate_cypher", { graph: "movies", query: "MATCH (a:Person) RETURN nosuchfn(a)" });
      expect(json.valid).toBe(false);
      expect(json.problems[0].rule).toBe("database-error");
      expect(json.problems[0].message).toContain("PostgreSQL error 42883");
    });

    it("suggests the closest label and property key", async () => {
      const { json } = await call(readOnly, "validate_cypher", {
        graph: "movies",
        query: "MATCH (p:Persn)-[:ACTED_IM]->(m:Movie) WHERE m.titel = 'x' RETURN p.name",
      });
      expect(json.valid).toBe(true);
      expect(json.problems).toMatchObject([
        { rule: "unknown-label", severity: "warning", message: expect.stringContaining('Did you mean "Person"?') },
        { rule: "unknown-label", severity: "warning", message: expect.stringContaining('Did you mean "ACTED_IN"?') },
        { rule: "unknown-property", severity: "warning", message: expect.stringContaining('Did you mean "title"?') },
      ]);
    });

    it("turns a write into a problem in read-only mode", async () => {
      const { json } = await call(readOnly, "validate_cypher", { graph: "movies", query: "CREATE (:Person {name: 'x'})" });
      expect(json.valid).toBe(false);
      expect(json.problems.map((p: { rule: string }) => p.rule)).toContain("read-only-mode");
    });

    it("reports an unknown graph as a problem", async () => {
      const { json } = await call(readOnly, "validate_cypher", { graph: "nope", query: "MATCH (n:X) RETURN n" });
      expect(json).toMatchObject({ valid: false, problems: [{ rule: "unknown-graph" }], sql: null });
    });

  describe("cypher_to_sql", () => {
    it("generates SQL that plain pg runs to the same rows as run_cypher", async () => {
      const cases = [
        { query: "MATCH (p:Person)-[:ACTED_IN]->(m:Movie {title: 'The Matrix'}) RETURN p.name AS name ORDER BY name" },
        {
          query: "MATCH (p:Person) WHERE p.born >= $year AND p.name <> $skip RETURN p.name, p.born ORDER BY p.name",
          params: { year: 1967, skip: "Lilly Wachowski" },
        },
      ];
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        for (const { query, params } of cases) {
          const { json, text } = await call(readOnly, "cypher_to_sql", { graph: "movies", query });
          expect(json, text).toBeDefined();
          for (const statement of json.setup_sql) await client.query(statement);
          const bound = params === undefined ? undefined : [JSON.stringify(params)];
          const viaSql = await client.query({ text: json.sql, values: bound, rowMode: "array" });
          const viaTool = await call(readOnly, "run_cypher", { graph: "movies", query, params });
          expect(viaTool.json, viaTool.text).toBeDefined();
          const expected = viaTool.json.rows.map((row: Record<string, unknown>) => Object.values(row));
          const actual = viaSql.rows.map((row: string[]) => row.map((value) => JSON.parse(value)));
          expect(actual).toEqual(expected);
          expect(actual.length).toBeGreaterThan(0);
          expect(json.columns).toEqual(viaTool.json.columns);
        }
      } finally {
        await client.end();
      }
    });
  });
  });
});
