// EXPLAIN (FORMAT TEXT) output captured from apache/age:release_PG17_1.7.0 for queries on graph "probe",
// whose "Item" label has 2000 vertices with properties i, name and tag, and one REL edge.
// Each constant is the query in the comment above it, one plan row per line.

// MATCH (n:Item) WHERE n.name = 'n5' RETURN n
export const whereEquals = "Seq Scan on \"Item\" n  (cost=0.00..53.05 rows=10 width=32)\n  Filter: (agtype_access_operator(VARIADIC ARRAY[properties, '\"name\"'::agtype]) = '\"n5\"'::agtype)";

// MATCH (n:Item {name: 'n5'}) RETURN n
export const inlineMap = "Seq Scan on \"Item\" n  (cost=0.00..48.01 rows=1 width=32)\n  Filter: (properties @> '{\"name\": \"n5\"}'::agtype)";

// EXPLAIN ANALYZE of whereEquals
export const analyzed = "Seq Scan on \"Item\" n  (cost=0.00..53.05 rows=10 width=32) (actual time=0.121..2.299 rows=1 loops=1)\n  Filter: (agtype_access_operator(VARIADIC ARRAY[properties, '\"name\"'::agtype]) = '\"n5\"'::agtype)\n  Rows Removed by Filter: 1999\n  Buffers: shared hit=60\nPlanning Time: 0.047 ms\nExecution Time: 2.310 ms";

// MATCH (n:Item) WHERE n.meta.x = 5 RETURN n
export const nested = "Seq Scan on \"Item\" n  (cost=0.00..53.05 rows=10 width=32)\n  Filter: (agtype_access_operator(VARIADIC ARRAY[properties, '\"meta\"'::agtype, '\"x\"'::agtype]) = '5'::agtype)";

// MATCH (n:Item) WHERE n.name STARTS WITH 'n1' RETURN n
export const startsWith = "Seq Scan on \"Item\" n  (cost=0.00..61.34 rows=667 width=32)\n  Filter: agtype_string_match_starts_with(agtype_access_operator(VARIADIC ARRAY[properties, '\"name\"'::agtype]), '\"n1\"'::agtype)";

// MATCH (a:Item {i: 1})-[r:REL]->(b) RETURN b
export const edgeJoin = "Nested Loop  (cost=4.19..61.21 rows=10 width=32)\n  ->  Nested Loop  (cost=4.19..60.71 rows=1 width=8)\n        ->  Seq Scan on \"Item\" a  (cost=0.00..48.00 rows=1 width=8)\n              Filter: (properties @> '{\"i\": 1}'::agtype)\n        ->  Bitmap Heap Scan on \"REL\" r  (cost=4.19..12.66 rows=5 width=16)\n              Recheck Cond: (a.id = start_id)\n              ->  Bitmap Index Scan on \"REL_start_id_idx\"  (cost=0.00..4.19 rows=5 width=0)\n                    Index Cond: (start_id = a.id)\n  ->  Append  (cost=0.00..0.43 rows=2 width=62)\n        ->  Seq Scan on _ag_label_vertex b_1  (cost=0.00..0.00 rows=1 width=40)\n              Filter: (id = r.end_id)\n        ->  Index Scan using \"Item_pkey\" on \"Item\" b_2  (cost=0.28..0.42 rows=1 width=62)\n              Index Cond: (id = r.end_id)";

// MATCH (n) WHERE n.name = 'n5' RETURN n
export const unlabeled = "Result  (cost=0.00..53.22 rows=11 width=32)\n  ->  Append  (cost=0.00..53.05 rows=11 width=60)\n        ->  Seq Scan on _ag_label_vertex n_1  (cost=0.00..0.00 rows=1 width=40)\n              Filter: (agtype_access_operator(VARIADIC ARRAY[properties, '\"name\"'::agtype]) = '\"n5\"'::agtype)\n        ->  Seq Scan on \"Item\" n_2  (cost=0.00..53.00 rows=10 width=62)\n              Filter: (agtype_access_operator(VARIADIC ARRAY[properties, '\"name\"'::agtype]) = '\"n5\"'::agtype)";

// MATCH (n:Item) WHERE n.name = 'n5' AND n.tag = 'x' RETURN n
export const twoProperties = "Seq Scan on \"Item\" n  (cost=0.00..63.01 rows=1 width=32)\n  Filter: ((agtype_access_operator(VARIADIC ARRAY[properties, '\"name\"'::agtype]) = '\"n5\"'::agtype) AND (agtype_access_operator(VARIADIC ARRAY[properties, '\"tag\"'::agtype]) = '\"x\"'::agtype))";

// MATCH ()-[r:REL]->() WHERE r.w = 1 RETURN r
export const edgeFilter = "Hash Join  (cost=42.80..120.81 rows=500 width=32)\n  Hash Cond: (_age_default_alias_1.id = r.end_id)\n  ->  Append  (cost=0.00..53.01 rows=2001 width=8)\n        ->  Seq Scan on _ag_label_vertex _age_default_alias_1_1  (cost=0.00..0.00 rows=1 width=8)\n        ->  Seq Scan on \"Item\" _age_default_alias_1_2  (cost=0.00..43.00 rows=2000 width=8)\n  ->  Hash  (cost=42.17..42.17 rows=50 width=56)\n        ->  Nested Loop  (cost=0.00..42.17 rows=50 width=56)\n              ->  Seq Scan on \"REL\" r  (cost=0.00..24.55 rows=5 width=56)\n                    Filter: (agtype_access_operator(VARIADIC ARRAY[properties, '\"w\"'::agtype]) = '1'::agtype)\n              ->  Append  (cost=0.00..3.50 rows=2 width=8)\n                    ->  Seq Scan on _ag_label_vertex _age_default_alias_0_1  (cost=0.00..0.00 rows=1 width=8)\n                          Filter: (id = r.start_id)\n                    ->  Index Only Scan using \"Item_pkey\" on \"Item\" _age_default_alias_0_2  (cost=0.28..3.49 rows=1 width=8)\n                          Index Cond: (id = r.start_id)";

// MATCH (n:Item) WHERE n.i > 1990 RETURN n.name
export const range = "Seq Scan on \"Item\" n  (cost=0.00..58.00 rows=667 width=32)\n  Filter: (agtype_access_operator(VARIADIC ARRAY[properties, '\"i\"'::agtype]) > '1990'::agtype)";

// MATCH (n:Item) WHERE n.name IN ['n1', 'n2'] RETURN n
export const inList = "Seq Scan on \"Item\" n  (cost=0.00..53.10 rows=20 width=32)\n  Filter: (agtype_access_operator(VARIADIC ARRAY[properties, '\"name\"'::agtype]) = ANY ('{\"\\\"n1\\\"\",\"\\\"n2\\\"\"}'::agtype[]))";

// MATCH (n:Item) RETURN n
export const noFilter = "Seq Scan on \"Item\" n  (cost=0.00..53.00 rows=2000 width=32)";

// whereEquals after creating item_name_idx
export const indexedEquals = "Index Scan using item_name_idx on \"Item\" n  (cost=0.28..8.30 rows=1 width=32)\n  Index Cond: (agtype_access_operator(VARIADIC ARRAY[properties, '\"name\"'::agtype]) = '\"n5\"'::agtype)";

// inlineMap after creating item_props_gin
export const indexedMap = "Bitmap Heap Scan on \"Item\" n  (cost=21.50..25.52 rows=1 width=32)\n  Recheck Cond: (properties @> '{\"name\": \"n5\"}'::agtype)\n  ->  Bitmap Index Scan on item_props_gin  (cost=0.00..21.50 rows=1 width=0)\n        Index Cond: (properties @> '{\"name\": \"n5\"}'::agtype)";

// pg_get_indexdef output for the two indexes created before indexedEquals and indexedMap.
export const itemIndexDefinitions = [
  "CREATE INDEX item_name_idx ON probe.\"Item\" USING btree (agtype_access_operator(VARIADIC ARRAY[properties, '\"name\"'::agtype]))",
  "CREATE INDEX item_props_gin ON probe.\"Item\" USING gin (properties)",
  "CREATE UNIQUE INDEX \"Item_pkey\" ON probe.\"Item\" USING btree (id)"
];

// MATCH (n:Item) WHERE n.`it's "q"'::agtype` = 1 RETURN n
export const oddKey = "Seq Scan on \"Item\" n  (cost=0.00..106.10 rows=20 width=32)\n  Filter: (agtype_access_operator(VARIADIC ARRAY[properties, '\"it''s \\\"q\\\"''::agtype\"'::agtype]) = '1'::agtype)";

// MATCH (n:Item) WHERE n.name = n.tag RETURN n
export const propVsProp = "Seq Scan on \"Item\" n  (cost=0.00..116.10 rows=20 width=32)\n  Filter: (agtype_access_operator(VARIADIC ARRAY[properties, '\"name\"'::agtype]) = agtype_access_operator(VARIADIC ARRAY[properties, '\"tag\"'::agtype]))";

// MATCH (n:Item) WHERE 'n5' = n.name RETURN n
export const constLeft = "Seq Scan on \"Item\" n  (cost=0.00..106.10 rows=20 width=32)\n  Filter: ('\"n5\"'::agtype = agtype_access_operator(VARIADIC ARRAY[properties, '\"name\"'::agtype]))";

// MATCH (n:Item) WHERE n.name = $name RETURN n, as a generic prepared plan (plan_cache_mode = force_generic_plan)
export const genericParam = "Seq Scan on \"Item\" n  (cost=0.00..116.10 rows=20 width=32)\n  Filter: (agtype_access_operator(VARIADIC ARRAY[properties, '\"name\"'::agtype]) = agtype_access_operator($1, '\"name\"'::agtype))";
