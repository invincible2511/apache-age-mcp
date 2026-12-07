import { describe, expect, it } from "vitest";
import { suggestIndexes, type ExistingIndex } from "../../src/indexes.js";
import * as plans from "./fixtures/age-plans.js";

const labels = [
  { label: "Item", schema: "probe", table: "Item" },
  { label: "REL", schema: "probe", table: "REL" },
];
const defaults: ExistingIndex[] = [
  { table: "Item", definition: 'CREATE UNIQUE INDEX "Item_pkey" ON probe."Item" USING btree (id)' },
  { table: "REL", definition: 'CREATE INDEX "REL_start_id_idx" ON probe."REL" USING btree (start_id)' },
];

const btree = (property: string, path = `'"${property}"'::ag_catalog.agtype`) => ({
  label: "Item",
  property,
  kind: "btree",
  sql: `CREATE INDEX CONCURRENTLY ON "probe"."Item" USING btree (ag_catalog.agtype_access_operator(VARIADIC ARRAY[properties, ${path}]));`,
});
const gin = (property: string) => ({
  label: "Item",
  property,
  kind: "gin",
  sql: 'CREATE INDEX CONCURRENTLY ON "probe"."Item" USING gin (properties);',
});

describe("suggestIndexes", () => {
  it("suggests a B-tree expression index for a compared property", () => {
    expect(suggestIndexes(plans.whereEquals, labels, defaults)).toEqual([btree("name")]);
    expect(suggestIndexes(plans.analyzed, labels, defaults)).toEqual([btree("name")]);
    expect(suggestIndexes(plans.range, labels, defaults)).toEqual([btree("i")]);
    expect(suggestIndexes(plans.inList, labels, defaults)).toEqual([btree("name")]);
  });

  it("suggests one index per compared property", () => {
    expect(suggestIndexes(plans.twoProperties, labels, defaults)).toEqual([btree("name"), btree("tag")]);
  });

  it("keeps the full path of nested properties", () => {
    expect(suggestIndexes(plans.nested, labels, defaults)).toEqual([
      btree("meta.x", `'"meta"'::ag_catalog.agtype, '"x"'::ag_catalog.agtype`),
    ]);
  });

  it("suggests a GIN index for inline property maps", () => {
    expect(suggestIndexes(plans.inlineMap, labels, defaults)).toEqual([gin("name")]);
    expect(suggestIndexes(plans.edgeJoin, labels, defaults)).toEqual([gin("i")]);
  });

  it("finds filters on nested scans of edge labels and ignores AGE's default label tables", () => {
    expect(suggestIndexes(plans.edgeFilter, labels, defaults)).toEqual([
      {
        label: "REL",
        property: "w",
        kind: "btree",
        sql: `CREATE INDEX CONCURRENTLY ON "probe"."REL" USING btree (ag_catalog.agtype_access_operator(VARIADIC ARRAY[properties, '"w"'::ag_catalog.agtype]));`,
      },
    ]);
    expect(suggestIndexes(plans.unlabeled, labels, defaults)).toEqual([btree("name")]);
  });

  it("suggests nothing without a property filter or a usable comparison", () => {
    expect(suggestIndexes(plans.noFilter, labels, defaults)).toEqual([]);
    expect(suggestIndexes(plans.startsWith, labels, defaults)).toEqual([]);
    expect(suggestIndexes(plans.indexedEquals, labels, defaults)).toEqual([]);
    expect(suggestIndexes(plans.indexedMap, labels, defaults)).toEqual([]);
  });

  it("skips filters an existing index covers, even if the planner still chose a sequential scan", () => {
    const existing = [...defaults, ...plans.itemIndexDefinitions.map((definition) => ({ table: "Item", definition }))];
    expect(suggestIndexes(plans.whereEquals, labels, existing)).toEqual([]);
    expect(suggestIndexes(plans.inlineMap, labels, existing)).toEqual([]);
    expect(suggestIndexes(plans.twoProperties, labels, existing)).toEqual([btree("tag")]);
  });

  it("treats schema-qualified definitions and other tables correctly", () => {
    const qualified = [
      {
        table: "Item",
        definition:
          "CREATE INDEX x ON probe.\"Item\" USING btree (ag_catalog.agtype_access_operator(VARIADIC ARRAY[properties, '\"name\"'::ag_catalog.agtype]))",
      },
    ];
    expect(suggestIndexes(plans.whereEquals, labels, qualified)).toEqual([]);
    const elsewhere = plans.itemIndexDefinitions.map((definition) => ({ table: "Other", definition }));
    expect(suggestIndexes(plans.whereEquals, labels, elsewhere)).toEqual([btree("name")]);
    const notLeading = [
      {
        table: "Item",
        definition:
          "CREATE INDEX x ON probe.\"Item\" USING btree (id, agtype_access_operator(VARIADIC ARRAY[properties, '\"name\"'::agtype]))",
      },
    ];
    expect(suggestIndexes(plans.whereEquals, labels, notLeading)).toEqual([btree("name")]);
  });

  it("matches lower-case and quoted table names, and parallel scans", () => {
    const plan = [
      "Gather  (cost=1000.00..2000.00 rows=1 width=32)",
      "  Workers Planned: 2",
      "  ->  Parallel Seq Scan on person p  (cost=0.00..1000.00 rows=1 width=32)",
      "        Filter: (agtype_access_operator(VARIADIC ARRAY[properties, '\"name\"'::agtype]) = '\"x\"'::agtype)",
    ].join("\n");
    expect(suggestIndexes(plan, [{ label: "person", schema: "g", table: "person" }], [])).toEqual([
      expect.objectContaining({ label: "person", property: "name", kind: "btree" }),
    ]);
    const quoted = plans.whereEquals.replace('"Item"', '"It""em"');
    expect(suggestIndexes(quoted, [{ label: 'It"em', schema: "probe", table: 'It"em' }], [])).toEqual([
      expect.objectContaining({ label: 'It"em', sql: expect.stringContaining('"probe"."It""em"') }),
    ]);
  });

  it("only suggests a B-tree when the property is compared with a constant or a parameter", () => {
    expect(suggestIndexes(plans.propVsProp, labels, defaults)).toEqual([]);
    expect(suggestIndexes(plans.constLeft, labels, defaults)).toEqual([btree("name")]);
    expect(suggestIndexes(plans.genericParam, labels, defaults)).toEqual([btree("name")]);
  });

  it("builds the SQL from the parsed keys, so quotes and ::agtype inside a key stay inside its literal", () => {
    expect(suggestIndexes(plans.oddKey, labels, defaults)).toEqual([
      {
        label: "Item",
        property: `it's "q"'::agtype`,
        kind: "btree",
        sql: `CREATE INDEX CONCURRENTLY ON "probe"."Item" USING btree (ag_catalog.agtype_access_operator(VARIADIC ARRAY[properties, '"it''s \\"q\\"''::agtype"'::ag_catalog.agtype]));`,
      },
    ]);
  });

  it("keeps a flat dotted key and a nested path apart", () => {
    const plan = [
      `Seq Scan on "Item" n  (cost=0.00..63.01 rows=1 width=32)`,
      `  Filter: ((agtype_access_operator(VARIADIC ARRAY[properties, '"meta.x"'::agtype]) = '1'::agtype) AND ` +
        `(agtype_access_operator(VARIADIC ARRAY[properties, '"meta"'::agtype, '"x"'::agtype]) = '1'::agtype))`,
    ].join("\n");
    expect(suggestIndexes(plan, labels, defaults)).toEqual([
      btree("meta.x", `'"meta.x"'::ag_catalog.agtype`),
      btree("meta.x", `'"meta"'::ag_catalog.agtype, '"x"'::ag_catalog.agtype`),
    ]);
  });

  it("does not attribute a filter to the wrong label", () => {
    expect(suggestIndexes(plans.whereEquals, [{ label: "Other", schema: "probe", table: "Other" }], [])).toEqual([]);
  });
});
