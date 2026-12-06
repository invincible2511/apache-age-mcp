# apache-age-mcp: MCP server for Apache AGE

An MCP server for Apache AGE: explore and query PostgreSQL graph databases with Cypher from Claude Desktop, Claude Code, Cursor and other Model Context Protocol clients. It lists your graphs, describes their schema, runs Cypher with parameters, walks a vertex's neighbourhood and shows query plans, read-only by default.

## Why

[Apache AGE](https://age.apache.org/) adds openCypher to PostgreSQL, but every query has to be wrapped in SQL with a hand-written column list:

```sql
SELECT * FROM cypher('movies', $$ MATCH (p:Person) RETURN p.name, p.born $$) AS (name agtype, born agtype);
```

Results come back as `agtype` text such as `{"id": 844424930131969, "label": "Person", ...}::vertex`, and AGE's Cypher dialect differs from Neo4j's in ways that trip up language models. This server takes care of that plumbing so an assistant can work with the graph directly:

- it writes the `cypher()` wrapper, infers the column list from `RETURN`, and binds parameters safely;
- it turns `agtype` (including `::vertex`, `::edge` and `::path`) into plain JSON;
- it gives the model a schema summary to start from instead of guessing labels and property names;
- it keeps the session read-only, time-limited and row-capped unless you decide otherwise.

## Use cases

- Ask questions about a graph in plain language and let the assistant write and run the Cypher.
- Explore an unfamiliar AGE database: which graphs exist, which labels connect to which, what properties they carry.
- Draft and debug Cypher for AGE, including the dialect differences from Neo4j, with real results and errors in the loop.
- Look at the PostgreSQL plan for a slow Cypher query and decide which index to add.
- Inspect the neighbourhood of one entity (a customer, a service, a person) without writing a traversal by hand.

## Requirements

- Node.js 22 or later
- PostgreSQL with the Apache AGE extension installed (`CREATE EXTENSION age;`)

The integration tests run against the `apache/age:release_PG17_1.7.0` Docker image. Other AGE releases with the same catalog layout should work but are not tested.

## Quick start

Start a local AGE database seeded with a small movies graph (optional, if you do not have one yet):

```sh
docker compose -f examples/docker-compose.yml up -d
```

Then point the server at it:

```sh
DATABASE_URL=postgresql://age:age@localhost:5455/age npx -y apache-age-mcp
```

The server speaks MCP over stdio, so you normally do not run it by hand; your MCP client starts it using one of the configurations below. To run from a clone instead of npm, use `npm ci && npm run build` and replace `npx -y apache-age-mcp` with `node /path/to/apache-age-mcp/dist/index.js`.

## Client configuration

### Claude Code

```sh
claude mcp add apache-age --env DATABASE_URL=postgresql://age:age@localhost:5455/age -- npx -y apache-age-mcp
```

### Claude Desktop

Add the server to `claude_desktop_config.json` (Settings, Developer, Edit Config):

```json
{
  "mcpServers": {
    "apache-age": {
      "command": "npx",
      "args": ["-y", "apache-age-mcp"],
      "env": {
        "DATABASE_URL": "postgresql://age:age@localhost:5455/age"
      }
    }
  }
}
```

### Cursor

Add the same block to `.cursor/mcp.json` in your project, or to `~/.cursor/mcp.json` for all projects:

```json
{
  "mcpServers": {
    "apache-age": {
      "command": "npx",
      "args": ["-y", "apache-age-mcp"],
      "env": {
        "DATABASE_URL": "postgresql://age:age@localhost:5455/age"
      }
    }
  }
}
```

On Windows, if the client cannot start `npx`, use `"command": "cmd"` with `"args": ["/c", "npx", "-y", "apache-age-mcp"]`.

## Configuration

All configuration is through environment variables.

| Variable | Default | Description |
| --- | --- | --- |
| `DATABASE_URL` | required | PostgreSQL connection string. |
| `AGE_READ_ONLY` | `true` | Reject Cypher write clauses and run every query in a `READ ONLY` transaction. Set to `false` to allow writes. |
| `AGE_MAX_ROWS` | `500` | Maximum rows returned by a query (1 to 100000). Tools report `truncated: true` when there were more. |
| `AGE_STATEMENT_TIMEOUT_MS` | `15000` | `statement_timeout` applied to every query, in milliseconds. It cannot be disabled. |
| `AGE_LIBRARY` | `age` | Library passed to `LOAD` on each new connection. Set to `$libdir/plugins/age` for non-superuser roles (see below), or to an empty string to skip `LOAD` when AGE is preloaded. |

Every new connection runs `LOAD 'age'` (or the library named in `AGE_LIBRARY`) and `SET search_path = ag_catalog, "$user", public`.

## Tools

| Tool | What it does | Main arguments |
| --- | --- | --- |
| `list_graphs` | Lists AGE graphs with their vertex and edge label counts. | none |
| `describe_graph` | Vertex and edge labels with row counts, property keys and their JSON types (from a sample), and which vertex labels each edge label connects. | `graph`, `sample_size` (default 100), `exact_counts` (default true) |
| `run_cypher` | Runs one Cypher statement and returns rows as JSON. Columns are inferred from `RETURN`. | `graph`, `query`, `params`, `columns`, `limit` |
| `get_vertex_neighbors` | Finds vertices by label and property value and returns the vertices and edges within `depth` hops. | `graph`, `label`, `property`, `value`, `depth` (1 to 5), `direction`, `edge_label`, `limit` |
| `explain_cypher` | Returns the PostgreSQL plan and the generated SQL. With `analyze: true` it executes the query and always rolls back. | `graph`, `query`, `params`, `columns`, `analyze` |

Parameters are passed as a JSON object and referenced as `$name` in Cypher:

```json
{
  "graph": "movies",
  "query": "MATCH (p:Person)-[:ACTED_IN]->(m:Movie) WHERE m.title = $title RETURN p.name AS actor ORDER BY actor",
  "params": { "title": "The Matrix" }
}
```

`columns` is only needed when the column count cannot be inferred, for example with `RETURN *`. AGE matches columns by position, so the names you give only become keys in the JSON output.

### Output format

- Vertices become `{"kind": "vertex", "id", "label", "properties"}`.
- Edges become `{"kind": "edge", "id", "label", "start_id", "end_id", "properties"}`.
- Paths become `{"kind": "path", "elements": [vertex, edge, vertex, ...]}`.
- Integers outside JavaScript's safe range are returned as strings so no digits are lost. This includes graph ids once a graph has more than about 30 labels, because AGE stores the label id in the top bits of each id.
- `::numeric` values and `NaN`/`Infinity` are returned as strings.

## Security model

The server is meant to give an assistant safe, bounded access to a graph. Read-only mode (the default) is enforced in several layers:

1. **Write clauses are rejected before execution.** Cypher is tokenized (strings, comments and quoted identifiers are skipped) and any `CREATE`, `MERGE`, `SET`, `DELETE`, `REMOVE` or `DETACH` clause causes the request to be refused without contacting the database. Keywords used as property keys, labels or map keys are not treated as clauses.
2. **Queries run inside `BEGIN READ ONLY`.** This is a second line of defence: PostgreSQL refuses, for example, the sequence call AGE needs to create a vertex, and writes attempted by SQL functions. AGE executes Cypher write clauses in its own executor nodes, so do not rely on the read-only transaction alone.
3. **Every query is bounded.** A transaction-local `statement_timeout` is always set, and results are capped at `AGE_MAX_ROWS`.
4. **Inputs are never spliced into SQL unchecked.** Graph names must match AGE's naming rules before they are placed in the query. Cypher text is wrapped in a dollar-quoted literal whose tag is chosen so that nothing in the text can close it. Labels and property keys used by `get_vertex_neighbors` must be plain identifiers, and values are always bound as parameters.

When `AGE_READ_ONLY=false`, queries without write clauses still run in a read-only transaction. Write queries run in a normal transaction; they are not limited with SQL `LIMIT` (that would stop AGE from applying the write to every matched row), so their results are capped after they are read.

For a hard guarantee, connect with a role that cannot write. A starting point, to adapt to your environment:

```sql
CREATE ROLE age_reader LOGIN PASSWORD 'change-me';
GRANT USAGE ON SCHEMA ag_catalog TO age_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA ag_catalog TO age_reader;
GRANT USAGE ON SCHEMA movies TO age_reader;            -- one schema per graph
GRANT SELECT ON ALL TABLES IN SCHEMA movies TO age_reader;
```

PostgreSQL only lets non-superusers `LOAD` libraries from `$libdir/plugins`. For such a role, either link AGE's library there (as described in the AGE documentation) and set `AGE_LIBRARY=$libdir/plugins/age`, or preload AGE with `session_preload_libraries` and set `AGE_LIBRARY` to an empty string.

Also keep in mind:

- Query results are sent to your MCP client and, from there, to the model provider it uses.
- Graph data is untrusted input to the model. If writes are enabled, text stored in the graph could try to steer the assistant into running write queries. Keep writes disabled unless you need them, and review write calls before approving them.
- Functions called from Cypher run with the privileges of the database role.

## Limitations

- One Cypher statement per call, as with AGE's `cypher()` function.
- Column inference reads the last top-level `RETURN`. It handles aliases, `DISTINCT`, `ORDER BY`/`SKIP`/`LIMIT`, `UNION` and nested expressions, but `RETURN *` needs explicit `columns`.
- The write-clause check is keyword based. It can refuse an unusual read query (for example a variable alias that is a write keyword); it does not try to understand every construct.
- `describe_graph` with `exact_counts: true` runs `count(*)` on every label table, and property keys and edge endpoints come from the first `sample_size` rows of each table, not a random sample. On very large graphs, use `exact_counts: false` and a small `sample_size`.
- `get_vertex_neighbors` uses variable-length matches, which can be expensive on dense graphs. Depth is capped at 5 and the statement timeout applies.
- Only the stdio transport is provided.

## FAQ

**How do I connect Claude to Apache AGE?**
Install Node.js 22, then register this server with your client using one of the configurations above, with `DATABASE_URL` pointing at a PostgreSQL database that has the AGE extension. In Claude Code that is a single `claude mcp add` command. Ask Claude to list the graphs to check the connection.

**Is it safe to run against production?**
It is designed to be: read-only by default, with every query time-limited and row-capped. For production, also use a dedicated role without write privileges (see the security model), point it at a replica if you have one, and set `AGE_STATEMENT_TIMEOUT_MS` and `AGE_MAX_ROWS` to values your database can absorb. Remember that results are shared with your model provider.

**Can it modify my graph?**
Only if you set `AGE_READ_ONLY=false`. With writes enabled, `run_cypher` accepts `CREATE`, `MERGE`, `SET`, `DELETE` and `REMOVE`, and the tool is marked as destructive so clients can ask for confirmation.

**Does it work with Neo4j Cypher?**
It sends Cypher to AGE as written, so AGE's dialect applies. Some Neo4j syntax is not supported by AGE, for example relationship type alternation (`[:A|B]`) in some releases. Errors from AGE are returned to the assistant with PostgreSQL's detail and hint so it can adjust the query.

**Why do I get `access to library "age" is not allowed`?**
The connecting role is not a superuser, and PostgreSQL only allows non-superusers to load libraries from `$libdir/plugins`. See the end of the security model section.

**Which AGE and PostgreSQL versions are supported?**
The tests run against Apache AGE 1.7.0 on PostgreSQL 17 (`apache/age:release_PG17_1.7.0`). Other versions are likely to work but are not tested.

## Development

```sh
npm ci
npm run lint
npm run build
npm test
```

`npm test` runs the unit tests and the integration tests. The integration tests start an `apache/age` container with [Testcontainers](https://testcontainers.com/) when Docker is available and are skipped otherwise. To run them against an existing database instead, set `AGE_TEST_DATABASE_URL`; note that they drop and recreate the `movies` and `mcp_scratch` graphs there.

See [CONTRIBUTING.md](CONTRIBUTING.md) for more.

## License

[MIT](LICENSE)
