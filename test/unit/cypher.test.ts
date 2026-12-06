import { describe, expect, it } from "vitest";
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
} from "../../src/cypher.js";
import { UserError } from "../../src/errors.js";

/** Mimics the PostgreSQL lexer: the literal ends at the first closing tag after the opening one. */
function unquoteDollar(sql: string): { body: string; rest: string } {
  const tag = /^\$[A-Za-z_0-9]*\$/.exec(sql)![0];
  const close = sql.indexOf(tag, tag.length);
  return { body: sql.slice(tag.length, close), rest: sql.slice(close + tag.length) };
}

describe("tokenize", () => {
  it("skips comments and keeps strings whole", () => {
    const tokens = tokenize("MATCH (n) // CREATE\n/* SET */ RETURN 'a // b'");
    expect(tokens.map((t) => t.text)).toEqual(["MATCH", "(", "n", ")", "RETURN", "'a // b'"]);
  });

  it("tracks bracket depth", () => {
    const depths = tokenize("RETURN f(a, [b])").map((t) => [t.text, t.depth]);
    expect(depths).toEqual([
      ["RETURN", 0],
      ["f", 0],
      ["(", 0],
      ["a", 1],
      [",", 1],
      ["[", 1],
      ["b", 2],
      ["]", 1],
      [")", 0],
    ]);
  });

  it("handles escaped quotes and doubled backticks", () => {
    expect(tokenize(String.raw`RETURN 'it\'s', "a\\" , ` + "`we``ird`").map((t) => t.kind)).toEqual([
      "word",
      "string",
      "symbol",
      "string",
      "symbol",
      "quoted",
    ]);
  });

  it.each(["RETURN 'open", 'RETURN "open', "RETURN `open", "MATCH (n) /* open"])("rejects unterminated %j", (input) => {
    expect(() => tokenize(input)).toThrow(UserError);
  });

  it("splits variable-length ranges", () => {
    expect(tokenize("[*1..3]").map((t) => t.text)).toEqual(["[", "*", "1", ".", ".", "3", "]"]);
  });
});

describe("findWriteClauses", () => {
  it.each([
    ["CREATE (n:Person {name: 'a'})", ["CREATE"]],
    ["MERGE (n:Person {name: 'a'}) ON CREATE SET n.x = 1", ["MERGE", "CREATE", "SET"]],
    ["MATCH (n) SET n.x = 1", ["SET"]],
    ["MATCH (n) DETACH DELETE n", ["DETACH", "DELETE"]],
    ["MATCH (n) DELETE n", ["DELETE"]],
    ["MATCH (n) REMOVE n.x", ["REMOVE"]],
    ["match (n) set n.x = 1", ["SET"]],
    ["MATCH (n) WITH n /* comment */ CrEaTe (m)", ["CREATE"]],
    ["UNWIND [1, 2] AS x FOREACH (y IN [x] | CREATE (:N {v: y}))", ["CREATE"]],
    ["MATCH (n) RETURN 'it\\'s' AS s CREATE (m)", ["CREATE"]],
    ["MATCH (n) RETURN 'x\\\\' CREATE (m)", ["CREATE"]],
    ["MATCH (n) WITH n LIMIT 1CREATE (m)", ["CREATE"]],
    ["MATCH (n) WITH n, 1 AS x WHERE x = 1.CREATE (m)", ["CREATE"]],
    ["MATCH (n) WHERE n.x = 1.5e3.DELETE n", ["DELETE"]],
    ["MATCH (n) CREATE (m)", ["CREATE"]],
    ["MATCH (n) RETURN 1 // note\rCREATE (m)", ["CREATE"]],
    ["MATCH (n) /* a /* b */ CREATE (m) */ RETURN n", ["CREATE"]],
  ])("detects writes in %j", (query, expected) => {
    expect(findWriteClauses(query)).toEqual(expected);
  });

  it.each([
    "MATCH (n:Person) RETURN n",
    "MATCH (n) WHERE n.name = 'CREATE (x)' RETURN n",
    'MATCH (n) WHERE n.note = "DELETE everything" RETURN n',
    "MATCH (n) // CREATE (m)\nRETURN n",
    "MATCH (n) /* SET n.x = 1 */ RETURN n",
    "MATCH (n) RETURN n.set, n.delete, n.create",
    "MATCH (n:Create)-[:SET]->(m:Delete) RETURN n",
    "RETURN {create: 1, merge: 2, remove: 3}",
    "MATCH (n) RETURN n.`DELETE` AS `CREATE`",
    "MATCH (n) WHERE n.createdAt > 0 AND n.reset = true RETURN n.settings",
    "MATCH (n) WHERE n.name = $create RETURN n",
  ])("allows read-only query %j", (query) => {
    expect(findWriteClauses(query)).toEqual([]);
  });
});

describe("normalizeCypher", () => {
  it("trims whitespace and one trailing semicolon", () => {
    expect(normalizeCypher("  MATCH (n) RETURN n ;  ")).toBe("MATCH (n) RETURN n");
  });

  it("leaves semicolons inside strings alone", () => {
    expect(normalizeCypher("RETURN ';'")).toBe("RETURN ';'");
  });

  it("rejects empty queries and NUL characters", () => {
    expect(() => normalizeCypher("  ;  ")).toThrow("empty");
    expect(() => normalizeCypher("RETURN 1\0")).toThrow("NUL");
  });
});

describe("inferReturnColumns", () => {
  it.each([
    ["MATCH (n) RETURN n", ["n"]],
    ["MATCH (n) RETURN n.name, n.born AS year", ["n.name", "year"]],
    ["MATCH (n) RETURN DISTINCT n.name AS name ORDER BY name LIMIT 5", ["name"]],
    ["MATCH (n) RETURN count(*)", ["count(*)"]],
    ["RETURN {a: 1, b: [2, 3]} AS m, coalesce(null, 1)", ["m", "coalesce(null, 1)"]],
    ["RETURN [x IN range(1, 3) WHERE x > 1 | x * 2] AS xs", ["xs"]],
    ["RETURN CASE WHEN true THEN 1 ELSE 2 END AS v", ["v"]],
    ["RETURN 'a, b' AS s, 1", ["s", "1"]],
    ["RETURN 1 AS `my col`", ["my col"]],
    ["RETURN n.a, n.a", ["n.a", "n.a_2"]],
    ["MATCH (n) RETURN n.x AS x SKIP 1", ["x"]],
    ["MATCH (a) RETURN a.x AS x UNION MATCH (b) RETURN b.x AS x", ["x"]],
    ["MATCH (n) WITH n RETURN n\n  .name", ["n .name"]],
    ["MATCH (n) WHERE exists { MATCH (n)-->(m) RETURN m } RETURN n.id, n.name", ["n.id", "n.name"]],
  ])("infers columns for %j", (query, expected) => {
    expect(inferReturnColumns(query)).toEqual(expected);
  });

  it("returns no columns without RETURN", () => {
    expect(inferReturnColumns("CREATE (n:Person)")).toEqual([]);
    expect(inferReturnColumns("MATCH (n) WHERE n.note = 'RETURN x' DELETE n")).toEqual([]);
  });

  it("asks for explicit columns for RETURN *", () => {
    expect(() => inferReturnColumns("MATCH (n) RETURN *")).toThrow("columns");
  });

  it("rejects a malformed projection", () => {
    expect(() => inferReturnColumns("MATCH (n) RETURN n,")).toThrow(UserError);
  });
});

describe("dedupeNames", () => {
  it("suffixes repeats", () => {
    expect(dedupeNames(["a", "b", "a", "a"])).toEqual(["a", "b", "a_2", "a_3"]);
  });
});

describe("identifier validation", () => {
  it.each(["movies", "_g", "Graph_2", "org-chart", "my.graph"])("accepts graph name %j", (name) => {
    expect(assertGraphName(name)).toBe(name);
  });

  it.each([
    "",
    "1graph",
    "g'; DROP TABLE x; --",
    "g$$",
    'g"',
    "g ",
    "trailing-",
    "a".repeat(64),
    "gräph",
  ])("rejects graph name %j", (name) => {
    expect(() => assertGraphName(name)).toThrow(UserError);
  });

  it.each(["Person", "_x", "born_on2"])("accepts identifier %j", (name) => {
    expect(assertIdentifier(name, "label")).toBe(name);
  });

  it.each(["", "a-b", "a.b", "a b", "a`b", "a})-[*]-(b", "9a", "x".repeat(64)])("rejects identifier %j", (name) => {
    expect(() => assertIdentifier(name, "label")).toThrow(/Invalid label/);
  });

  it("quotes SQL identifiers and literals", () => {
    expect(quoteIdent('we"ird')).toBe('"we""ird"');
    expect(quoteLiteral("it's")).toBe("'it''s'");
    expect(() => quoteLiteral("a\0b")).toThrow(UserError);
  });
});

describe("dollarQuote", () => {
  it("uses $cypher$ when it is safe", () => {
    expect(dollarQuote("MATCH (n) RETURN n")).toBe("$cypher$MATCH (n) RETURN n$cypher$");
  });

  it.each([
    "RETURN '$cypher$'",
    "RETURN 1 $cypher$; DROP TABLE users; --",
    "RETURN 'x' $$) AS (a agtype); DROP TABLE users; --",
    "RETURN '$cypher_1$ $cypher$'",
    "RETURN 1 // ends with $cypher",
    "RETURN 1 // ends with $",
    "$cypher$",
    "",
  ])("never lets the body close the literal: %j", (body) => {
    const { body: parsed, rest } = unquoteDollar(dollarQuote(body));
    expect(parsed).toBe(body);
    expect(rest).toBe("");
  });

  it("holds for generated bodies made of delimiter fragments", () => {
    const fragments = ["$", "cypher", "_1", "$cypher$", "$cypher_1$", "x", "'"];
    let seed = 7;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (let run = 0; run < 2000; run++) {
      const body = Array.from({ length: 1 + Math.floor(random() * 8) }, () => fragments[Math.floor(random() * fragments.length)]).join("");
      const { body: parsed, rest } = unquoteDollar(dollarQuote(body));
      expect(parsed).toBe(body);
      expect(rest).toBe("");
    }
  });
});

describe("buildCypherSql", () => {
  it("builds a cypher() call with numbered agtype columns", () => {
    expect(buildCypherSql({ graph: "movies", cypher: "MATCH (n) RETURN n, n.name", columnCount: 2, withParams: false })).toBe(
      "SELECT * FROM ag_catalog.cypher('movies', $cypher$MATCH (n) RETURN n, n.name$cypher$) AS (c0 agtype, c1 agtype)",
    );
  });

  it("binds parameters as $1 and applies a limit", () => {
    expect(
      buildCypherSql({ graph: "g", cypher: "MATCH (n) WHERE n.id = $id RETURN n", columnCount: 1, withParams: true, limit: 501 }),
    ).toBe("SELECT * FROM ag_catalog.cypher('g', $cypher$MATCH (n) WHERE n.id = $id RETURN n$cypher$, $1) AS (c0 agtype) LIMIT 501");
  });

  it("declares one column for queries without RETURN", () => {
    expect(buildCypherSql({ graph: "g", cypher: "CREATE (n)", columnCount: 0, withParams: false })).toContain("AS (c0 agtype)");
  });

  it("validates the graph name", () => {
    expect(() => buildCypherSql({ graph: "x') --", cypher: "RETURN 1", columnCount: 1, withParams: false })).toThrow(UserError);
  });
});
