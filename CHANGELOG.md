# Changelog

All notable changes to this project are documented here. The project follows [semantic versioning](https://semver.org/).

## 0.3.1

### Fixed

- AGE 1.8: `validate_cypher` and the fix hints no longer report `MERGE ... ON CREATE SET / ON MATCH SET`, `reduce()`, `any()`, `all()`, `none()`, `single()` and bare patterns in `WHERE` as errors, because AGE 1.8 accepts them. The installed version is read from `pg_extension` when a query uses one of these forms. The server instructions, the `write_cypher` prompt and `age://dialect` say which forms depend on the version.

### Added

- The integration tests also run against AGE 1.8.0 on PostgreSQL 18.
- Claude Code plugin: the repository is a plugin marketplace (`/plugin marketplace add invincible2511/apache-age-mcp`) whose plugin starts the pinned npm version and asks for the database URL and limits.
- Docker image: each release publishes a multi-arch (`linux/amd64`, `linux/arm64`) image with provenance and SBOM to `ghcr.io/invincible2511/apache-age-mcp`, also listed in `server.json`.

## 0.3.0

### Added

- Fix hints in errors: when `run_cypher` or `explain_cypher` fails with a PostgreSQL syntax error (42601) or undefined function (42883), each dialect rule the query trips adds an `apache-age-mcp hint: ... Use: ...` line to the error. The dialect list in the server instructions is now generated from the same rule table.

- `validate_cypher` tool: checks a query without running it and returns `valid`, `problems` (`rule`, `severity`, `message`, `fix`, `offset`), `writes`, `columns` and the generated SQL. It applies AGE 1.7 dialect rules (label alternation, `MERGE ... ON CREATE/MATCH SET`, `CALL { }`, `apoc.*`, `FOREACH`, `LOAD CSV`, `shortestPath`, pattern comprehension, `reduce`/`any`/`all`/`none`/`single`, bare pattern predicates in `WHERE`), suggests the closest existing label or property key, and finishes with an `EXPLAIN` in a read-only transaction that is always rolled back.

- `cypher_to_sql` tool: turns a query into the SQL an application runs, without touching the database. It returns the `SELECT * FROM ag_catalog.cypher(...) AS (...)` statement with the column list from `RETURN`, the `$name` parameters found and how to bind them as one agtype map in `$1`, and the `LOAD 'age'` and `search_path` setup statements. `RETURN *` and queries without `RETURN` need `columns`.

- `write_cypher` prompt: takes a `question` and a `graph` (completable) and returns the graph's schema, the dialect cheat sheet, starter queries built from its real edge endpoint patterns, and the validate, run, convert-to-SQL workflow.

- `age://dialect` resource: a static Markdown cheat sheet generated from the dialect rule table, with the Neo4j form, the AGE 1.7 limitation and the AGE form of each rule, and the syntax that is supported.

## 0.2.0

All 0.1.0 tool names, arguments and output fields are unchanged; this release only adds to them.

### Added

- Structured output: every tool declares an output schema and returns `structuredContent` alongside the same JSON as text.
- Server instructions sent on connection: the recommended workflow, AGE dialect differences from Neo4j, and whether the server is read-only.
- An `explore_graph` prompt with completion of graph names.
- A `age://graphs/{graph}/schema` resource template with the `describe_graph` output for each graph, using planner-estimated counts.
- `explain_cypher` returns `index_suggestions`: a B-tree expression index for compared properties or a GIN index for inline property maps, for each filtered sequential scan of a label table not already covered by an index. The SQL is returned as text and never executed.
- `describe_graph` returns `indexes` for each label, and `sampled_rows`, `optional_keys` and `sample` alongside `property_keys`.
- `describe_graph` accepts `sample: "random"` to sample with `TABLESAMPLE BERNOULLI` instead of reading the first rows.
- `idempotentHint` annotations on read tools; `explain_cypher` is marked non-destructive.
- An `mcpName` in `package.json` and a `server.json` for the MCP Registry, and a release workflow that publishes to npm and the registry from a version tag.

## 0.1.0

Initial release.

- Tools: `list_graphs`, `describe_graph`, `run_cypher`, `get_vertex_neighbors` and `explain_cypher`, over stdio.
- Read-only by default (`AGE_READ_ONLY`), with write-clause detection and `READ ONLY` transactions, a statement timeout (`AGE_STATEMENT_TIMEOUT_MS`) and a row cap (`AGE_MAX_ROWS`).
- agtype results, including vertices, edges and paths, converted to plain JSON.
