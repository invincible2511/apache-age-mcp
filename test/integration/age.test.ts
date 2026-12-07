import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import pg from "pg";
import type { StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PgDatabase } from "../../src/db.js";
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

describe.skipIf(!enabled)("Apache AGE integration", () => {
  let container: StartedTestContainer | undefined;
  let url: string;
  let readOnly: Harness;
  let readWrite: Harness;
  let tinyTimeout: Harness;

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
      { label: "Movie", count: 4, property_keys: { released: ["number"], tagline: ["string"], title: ["string"] } },
      { label: "Person", count: 12, property_keys: { born: ["number"], name: ["string"] } },
    ]);
    expect(json.edge_labels).toEqual([
      {
        label: "ACTED_IN",
        count: 14,
        property_keys: { roles: ["list"] },
        endpoints: [{ from: "Person", to: "Movie", sampled: 14 }],
      },
      { label: "DIRECTED", count: 8, property_keys: {}, endpoints: [{ from: "Person", to: "Movie", sampled: 8 }] },
    ]);
  });

  it("supports planner estimates for counts", async () => {
    const { json } = await call(readOnly, "describe_graph", { graph: "movies", exact_counts: false, sample_size: 1 });
    expect(json.counts).toContain("estimate");
    expect(json.vertex_labels).toHaveLength(2);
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
});
