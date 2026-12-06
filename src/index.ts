#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigError, loadConfig } from "./config.js";
import { PgDatabase } from "./db.js";
import { createServer } from "./server.js";

// stdout carries the MCP protocol, so all diagnostics go to stderr.
async function main(): Promise<void> {
  const config = loadConfig();
  const db = new PgDatabase(config);
  const server = createServer({ db, config });

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await server.close().catch(() => {});
    await db.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.on("close", shutdown);

  await server.connect(new StdioServerTransport());
  console.error(
    `apache-age-mcp: ready (read-only: ${config.readOnly}, max rows: ${config.maxRows}, ` +
      `statement timeout: ${config.statementTimeoutMs} ms)`,
  );
}

main().catch((error: unknown) => {
  console.error(`apache-age-mcp: ${error instanceof ConfigError ? error.message : String(error)}`);
  process.exit(1);
});
