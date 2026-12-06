import pg from "pg";
import type { Config } from "./config.js";
import { quoteLiteral } from "./cypher.js";

export interface QueryResult<Row> {
  rows: Row[];
}

export interface Session {
  query<Row extends object = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<Row>>;
  /** Returns each row as an array of column values, in column order. */
  queryArrays(sql: string, params?: unknown[]): Promise<QueryResult<unknown[]>>;
}

export interface SessionOptions {
  readOnly: boolean;
  /** Roll back instead of committing, e.g. after EXPLAIN ANALYZE. */
  rollback?: boolean;
}

export interface Database {
  withSession<T>(options: SessionOptions, work: (session: Session) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function sessionSetupSql(ageLibrary: string | null): string[] {
  const statements = ageLibrary === null ? [] : [`LOAD ${quoteLiteral(ageLibrary)}`];
  statements.push(`SET search_path = ag_catalog, "$user", public`);
  return statements;
}

/**
 * PostgreSQL access through a small pool. Every connection loads AGE and sets
 * the search path once; every unit of work runs in its own transaction with a
 * local statement timeout, read-only unless writes are enabled.
 */
export class PgDatabase implements Database {
  private readonly pool: pg.Pool;
  private readonly prepared = new WeakSet<pg.PoolClient>();

  constructor(
    private readonly config: Pick<Config, "databaseUrl" | "statementTimeoutMs" | "ageLibrary">,
    poolOptions: pg.PoolConfig = {},
  ) {
    this.pool = new pg.Pool({
      connectionString: config.databaseUrl,
      application_name: "apache-age-mcp",
      max: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      ...poolOptions,
    });
    // An idle client can error when the server goes away; without a listener that crashes the process.
    this.pool.on("error", (error) => console.error(`apache-age-mcp: idle connection error: ${error.message}`));
  }

  async withSession<T>(options: SessionOptions, work: (session: Session) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let discard = false;
    try {
      if (!this.prepared.has(client)) {
        for (const statement of sessionSetupSql(this.config.ageLibrary)) await client.query(statement);
        this.prepared.add(client);
      }
      await client.query(options.readOnly ? "BEGIN READ ONLY" : "BEGIN");
      try {
        await client.query("SELECT set_config('statement_timeout', $1, true)", [String(this.config.statementTimeoutMs)]);
        const result = await work({
          query: async <Row extends object>(sql: string, params?: unknown[]) => {
            const { rows } = await client.query<Row & pg.QueryResultRow>(sql, params);
            return { rows };
          },
          queryArrays: async (sql, params) => {
            const { rows } = await client.query<unknown[]>({ text: sql, values: params, rowMode: "array" });
            return { rows };
          },
        });
        await client.query(options.rollback ? "ROLLBACK" : "COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {
          discard = true;
        });
        throw error;
      }
    } catch (error) {
      if (!this.prepared.has(client)) discard = true;
      throw error;
    } finally {
      client.release(discard);
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
