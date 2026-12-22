# Roadmap

This is the plan for apache-age-mcp. It describes direction, not promises: there are no fixed dates, and a release ships when its tests pass against a real Apache AGE database. Released changes are listed in [CHANGELOG.md](CHANGELOG.md).

## Principles

- **Read-only by default.** No release weakens this. Anything that inspects a query (validation, plans) runs in a read-only transaction that is rolled back, even when writes are enabled.
- **Additive changes.** Tool names, arguments and output fields stay compatible within 0.x; new behaviour arrives as new tools, new optional arguments or new fields.
- **Grounded in AGE itself.** Dialect rules and advice cite the Apache AGE grammar or regression tests for the version they apply to, and each rule is tested against a real AGE instance in both its rejected and its accepted form.
- **Small and dependency-light.** Features that need heavy dependencies or long-running services are kept out of the core server.

## Released

| Version | Theme | Highlights |
| --- | --- | --- |
| 0.1.0 | Explore and query | `list_graphs`, `describe_graph`, `run_cypher`, `get_vertex_neighbors`, `explain_cypher`; read-only mode, row limits and statement timeouts. |
| 0.2.0 | Understand the graph | Structured output for every tool; server instructions; `explore_graph` prompt; schema resource; index inspection and index suggestions; sampling details in `describe_graph`; release automation with npm provenance and the MCP Registry. |
| 0.3.0 | Write correct AGE Cypher | `validate_cypher` with AGE 1.7 dialect rules and schema name checks; fix hints in syntax errors; `cypher_to_sql` for application code; `write_cypher` prompt; `age://dialect` resource. |

## 0.3.0: write correct AGE Cypher and use it from application code

Released in 0.3.0. Most problems people hit with AGE come from Cypher written for Neo4j and from the SQL wrapper AGE requires. This release targets both.

### `validate_cypher` tool

Checks a query without running it and explains what to change.

- Input: `graph`, `query`, optional `params` and `columns`.
- Output: `valid`, `problems` (`rule`, `severity`, `message`, `fix`, `offset`), `writes`, `columns`, and the SQL that would run.
- Static rules for syntax that AGE 1.7 does not accept, each with the AGE equivalent (see the table below).
- Schema checks against `describe_graph`: unknown labels and property keys, with the closest existing name ("`Persn`: did you mean `Person`?").
- A final `EXPLAIN` in a read-only transaction that is always rolled back. AGE creates missing labels while it parses `CREATE` and `MERGE`, so validation never runs outside that transaction.

### Fix hints in errors

When `run_cypher` or `explain_cypher` fails with a syntax error or an unknown function, the same rules run on the query and the error gains a hint with the AGE form. The dialect section of the server instructions is generated from the same rule table, so the two cannot drift apart.

### `cypher_to_sql` tool

Turns a Cypher query into the SQL an application runs, which is the most tedious part of using AGE from code.

- Input: `graph`, `query`, optional `columns`.
- Output: the full `SELECT * FROM ag_catalog.cypher(...) AS (...)` statement with the column list derived from `RETURN`, the parameters found in the query and how to bind them (AGE takes one agtype map), and the one-time session setup (`LOAD 'age'`, `search_path`).
- No database access. `RETURN *` still needs explicit `columns`.

### `write_cypher` prompt and `age://dialect` resource

- `write_cypher` takes a plain-language question and a graph, and gives the model the graph's schema, the dialect rules, starter queries built from the graph's real edge patterns, and the workflow: validate, run, then convert to SQL.
- `age://dialect` is a cheat sheet of what AGE supports, what it does not, and the workaround for each, with sources.

### AGE 1.7 dialect rules (initial set)

| Neo4j syntax | Status in AGE 1.7 | AGE form |
| --- | --- | --- |
| `[:A\|B]`, `(:A:B)` | One label per pattern element | `type(r) IN ['A', 'B']`, or `UNION` |
| `MERGE ... ON CREATE SET / ON MATCH SET` | Not in 1.7 (on AGE master) | `MERGE`, then `SET` with `coalesce` |
| `CALL { ... }` subqueries | Only function calls are accepted | Chain with `WITH`; `EXISTS { }` and `COUNT { }` are supported |
| `apoc.*` | Not available | Plain Cypher or SQL functions |
| `FOREACH`, `LOAD CSV`, `shortestPath`, pattern comprehension | Not in the grammar | `UNWIND`; `load_labels_from_file`; bounded variable-length match ordered by `length(p)` |
| `reduce()`, `any()`, `all()`, `none()`, `single()` | Not in 1.7 (on AGE master) | `UNWIND` with aggregation, or list comprehension |
| Bare pattern predicates in `WHERE` | Not accepted | `exists((a)-[:R]->())` |

Supported and never flagged: `=~`, list comprehension, map projection, `CASE`, `OPTIONAL MATCH`, `UNWIND`, `UNION [ALL]`, `CALL f() YIELD`, `STARTS WITH`, `ENDS WITH`, `CONTAINS`. Rules are tied to the installed AGE version (read from `pg_extension`), so features added in later AGE releases are not reported as errors.

## 0.4.0: remote use

Under consideration.

- **Streamable HTTP transport**, opt-in, alongside stdio. It needs, at minimum: binding to localhost by default, DNS-rebinding protection, bearer-token authentication, and a clear model for many clients sharing one database credential. It ships only when all of these are in place.
- **Version-aware dialect rules** for AGE 1.8 and later, as AGE adds `MERGE` actions and list predicates.

## Later

Ideas that fit the project but are not scheduled:

- Typed casts and per-language snippets in `cypher_to_sql` (node-postgres, psycopg, JDBC).
- Several graphs and custom `search_path` per connection.
- Guided bulk loading through AGE's `load_labels_from_file` and `load_edges_from_file`, behind write mode.

## Not planned

- Running writes without explicitly enabling write mode.
- Translating and executing Neo4j queries automatically. The server explains the AGE form; the client or the developer decides what runs.
- Support for graph databases other than Apache AGE.

## Proposing changes

Open an issue describing the problem first, with the AGE version and an example query where possible. Bugs in the dialect rules (a valid query reported as invalid, or the reverse) are especially useful. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to build and test.
