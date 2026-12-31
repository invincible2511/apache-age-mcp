import { describe, expect, it } from "vitest";
import { checkDialect, closestName, referencedNames, rulesFor } from "../../src/dialect.js";

const rules = (query: string) => checkDialect(query).map((p) => p.rule);

const rejected: [rule: string, query: string][] = [
  ["label-alternation", "MATCH (a)-[r:KNOWS|LIKES]->(b) RETURN r"],
  ["label-alternation", "MATCH (a)-[:KNOWS|:LIKES*1..2]->(b) RETURN b"],
  ["label-alternation", "MATCH (a:Person:Actor) RETURN a"],
  ["merge-on-action", "MERGE (a:A {n: 1}) ON CREATE SET a.x = 1 RETURN a"],
  ["merge-on-action", "merge (a:A {n: 1})\n  on match set a.seen = true"],
  ["call-subquery", "CALL { MATCH (a) RETURN a } RETURN 1"],
  ["apoc", "RETURN apoc.text.join(['a', 'b'], ',')"],
  ["apoc", "RETURN apoc.coll.sum([1])"],
  ["foreach", "MATCH (a) FOREACH (x IN [1] | SET a.z = x)"],
  ["load-csv", "LOAD CSV FROM 'file:///x.csv' AS row RETURN row"],
  ["shortest-path", "MATCH p = shortestPath((a)-[*]->(b)) RETURN p"],
  ["shortest-path", "MATCH p = allShortestPaths((a)-[*]->(b)) RETURN p"],
  ["pattern-comprehension", "MATCH (a) RETURN [(a)-->(b) | b.name]"],
  ["pattern-comprehension", "RETURN [(a)-->(b) | b.name]"],
  ["pattern-comprehension", "MATCH (a) RETURN [p = (a)-[:R]->(b) WHERE b.x > 1 | b.name]"],
  ["list-predicate", "RETURN reduce(s = 0, x IN [1, 2] | s + x)"],
  ["list-predicate", "RETURN any(x IN [1] WHERE x > 0)"],
  ["list-predicate", "RETURN ALL(x IN [1] WHERE x > 0)"],
  ["list-predicate", "RETURN none(x IN [1] WHERE x > 0)"],
  ["list-predicate", "RETURN single(x IN [1] WHERE x > 0)"],
  ["bare-pattern-predicate", "MATCH (a:A) WHERE (a)-[:R]->() RETURN a"],
  ["bare-pattern-predicate", "MATCH (a:A) WHERE NOT (a)-->(:B) RETURN a"],
  ["bare-pattern-predicate", "MATCH (a:A) WHERE a.x = 1 AND (a)<-[:R]-() RETURN a"],
];

const accepted: [rule: string, query: string][] = [
  ["label-alternation", "MATCH (a)-[r]->(b) WHERE type(r) IN ['KNOWS', 'LIKES'] RETURN r"],
  ["label-alternation", "RETURN [x IN [1, 2, 3] | x * 2]"],
  ["label-alternation", "MATCH (a:Person {name: 'x'})-[:KNOWS*1..2]->(b) RETURN [n IN [a, b] | n.name]"],
  ["label-alternation", "MATCH (a:Person) RETURN CASE WHEN a.x > 1 THEN 'a:b' ELSE 'c' END"],
  ["merge-on-action", "MERGE (a:A {n: 1}) SET a.x = coalesce(a.x, 1) RETURN a"],
  ["merge-on-action", "MATCH (a) WHERE a.on = 1 RETURN a.create"],
  ["call-subquery", "CALL my_func() YIELD x RETURN x"],
  ["apoc", "MATCH (a:Apoc) RETURN a.apoc"],
  ["apoc", "MATCH (apoc) RETURN apoc.name"],
  ["foreach", "UNWIND [1, 2] AS x CREATE (:A {n: x})"],
  ["foreach", "MATCH (a) RETURN a.foreach"],
  ["load-csv", "MATCH (a:Load) RETURN a"],
  ["shortest-path", "MATCH p = (a)-[*1..6]->(b) RETURN p ORDER BY length(p) LIMIT 1"],
  ["pattern-comprehension", "MATCH (a) RETURN [(1 + 2) * 3, 4]"],
  ["pattern-comprehension", "MATCH (n) RETURN [(n.a) - 1, 2]"],
  ["pattern-comprehension", "MATCH (n) RETURN [(n.a) < 3]"],
  ["pattern-comprehension", "MATCH (a) RETURN [(a)-->(b)]"],
  ["pattern-comprehension", "MATCH (a) RETURN [x IN a.list WHERE x > 1 | x]"],
  ["list-predicate", "RETURN size([x IN [1, 2] WHERE x > 1]) > 0"],
  ["list-predicate", "MATCH (a) RETURN a UNION ALL MATCH (a) RETURN a"],
  ["list-predicate", "MATCH (a) RETURN a.single, a.all"],
  ["bare-pattern-predicate", "MATCH (a:A) WHERE exists((a)-[:R]->()) RETURN a"],
  ["bare-pattern-predicate", "MATCH (a:A) WHERE EXISTS { (a)-[:R]->() } RETURN a"],
  ["bare-pattern-predicate", "MATCH (a:A) WHERE EXISTS { MATCH (a)-[:R]->(b) WHERE b.x > 1 } RETURN a"],
  ["bare-pattern-predicate", "MATCH (a:A)-[:R]->(b) WHERE (a.x + 1) - b.y > 0 RETURN a"],
  ["bare-pattern-predicate", "MATCH (a:A)-[:R]->(b) WHERE a.x < -1 RETURN a"],
];

describe("dialect rules", () => {
  it.each(rejected)("%s rejects %s", (rule, query) => {
    expect(rules(query)).toContain(rule);
  });

  it.each(accepted)("%s accepts %s", (rule, query) => {
    expect(rules(query)).not.toContain(rule);
  });

  it("drops the rules that AGE 1.8 made obsolete, from 1.8 on", () => {
    const dropped = (version: string | undefined) => {
      const kept = new Set(rulesFor(version).map((rule) => rule.id));
      return [...new Set(rejected.map(([rule]) => rule))].filter((rule) => !kept.has(rule));
    };
    const since18 = ["merge-on-action", "list-predicate", "bare-pattern-predicate"];
    expect(dropped("1.8.0")).toEqual(since18);
    expect(dropped("1.10.0")).toEqual(since18);
    expect(dropped("2.0.0")).toEqual(since18);
    expect(dropped("1.7.0")).toEqual([]);
    expect(dropped(undefined)).toEqual([]);
  });

  it("reports one problem per occurrence with the offset of the offending token", () => {
    const query = "MATCH (a)-[:A|B]->(b)-[:C|D]->(c) RETURN a";
    expect(checkDialect(query).map((p) => p.offset)).toEqual([query.indexOf("|"), query.lastIndexOf("|")]);
  });

  it("reports a multi-hop bare pattern once, at its first node", () => {
    const query = "MATCH (a) WHERE (a)-[:R]->(:B)-[:S]->() RETURN a";
    const found = checkDialect(query).filter((p) => p.rule === "bare-pattern-predicate");
    expect(found.map((p) => p.offset)).toEqual([query.indexOf("(a)-[:R")]);
  });

  it("gives every problem an AGE form to use", () => {
    for (const [, query] of rejected) {
      for (const p of checkDialect(query)) expect(p.fix.length, p.rule).toBeGreaterThan(10);
    }
  });

  it("never flags syntax AGE supports", () => {
    const supported = [
      "MATCH (a) WHERE a.name =~ 'A.*' RETURN a",
      "MATCH (a) RETURN [x IN a.xs WHERE x > 1 | x + 1]",
      "MATCH (a:Person) RETURN a {.name, .born}",
      "MATCH (a) RETURN CASE WHEN a.x > 1 THEN 1 ELSE 0 END",
      "OPTIONAL MATCH (a)-[:R]->(b) RETURN a, b",
      "UNWIND [1, 2] AS x RETURN x",
      "MATCH (a) RETURN a.x UNION MATCH (a) RETURN a.y",
      "MATCH (a) RETURN a.x UNION ALL MATCH (a) RETURN a.y",
      "MATCH (a) WHERE a.name STARTS WITH 'A' AND a.name ENDS WITH 'z' AND a.name CONTAINS 'm' RETURN a",
      "MATCH (a) WHERE EXISTS { (a)-[:R]->() } RETURN a",
      "MATCH (a) RETURN COUNT { (a)-[:R]->() }",
      "CALL db.labels() YIELD label RETURN label",
    ];
    for (const query of supported) expect(checkDialect(query), query).toEqual([]);
  });

  it("ignores rule keywords inside strings, comments and quoted identifiers", () => {
    const queries = [
      "RETURN 'MERGE (a) ON CREATE SET a.x = 1'",
      'RETURN "CALL { RETURN 1 } apoc.text.join() FOREACH (x IN y | z)"',
      "RETURN 'LOAD CSV shortestPath(any(x IN y WHERE x)) [:A|B] (a:A:B)'",
      "RETURN 1 // reduce(s = 0, x IN [1] | s + x)",
      "RETURN 1 /* MATCH (a) WHERE (a)-[:R]->() */",
      "MATCH (a:`Foreach`) RETURN a.`apoc.x`",
      "MATCH (a) WHERE a.s = 'x' RETURN '(a)-[:R]->()'",
    ];
    for (const query of queries) expect(checkDialect(query), query).toEqual([]);
  });
});

describe("referencedNames", () => {
  it("collects labels and property keys, once each", () => {
    const names = referencedNames(
      "MATCH (a:Person {name: 'x'})-[r:KNOWS {since: 1}]->(b:`Movie`) WHERE a.born > 1 AND b.title = a.name RETURN a.name, {k: 1}",
    );
    expect(names.vertexLabels.map((n) => n.name)).toEqual(["Person", "Movie"]);
    expect(names.edgeLabels.map((n) => n.name)).toEqual(["KNOWS"]);
    expect(names.propertyKeys.map((n) => n.name)).toEqual(["name", "since", "born", "title"]);
  });
});

describe("closestName", () => {
  it("suggests near misses and ignores distant names", () => {
    const known = ["Person", "Movie"];
    expect(closestName("Persn", known)).toBe("Person");
    expect(closestName("person", known)).toBe("Person");
    expect(closestName("Moive", known)).toBe("Movie");
    expect(closestName("Company", known)).toBeUndefined();
  });
});
