// Starts the Docker image over stdio and checks the MCP handshake and tool list. No database needed.
//   node scripts/smoke-image.mjs <image>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import process from "node:process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const image = process.argv[2];
assert.ok(image, "usage: node scripts/smoke-image.mjs <image>");

const config = JSON.parse(execFileSync("docker", ["image", "inspect", "--format", "{{json .Config}}", image], { encoding: "utf8" }));
assert.equal(config.User, "node", "the image must not run as root");
assert.equal(config.Labels["io.modelcontextprotocol.server.name"], "io.github.invincible2511/apache-age-mcp");

const client = new Client({ name: "smoke", version: "0.0.0" });
await client.connect(
  new StdioClientTransport({
    command: "docker",
    args: ["run", "-i", "--rm", "-e", "DATABASE_URL=postgresql://dummy:dummy@127.0.0.1:1/dummy", image],
  }),
);
try {
  assert.equal(client.getServerVersion()?.name, "apache-age-mcp");
  const names = (await client.listTools()).tools.map((tool) => tool.name);
  for (const name of ["list_graphs", "describe_graph", "run_cypher"]) assert.ok(names.includes(name), `missing tool ${name}`);
  process.stdout.write(`Smoke test passed: ${names.join(", ")}\n`);
} finally {
  await client.close();
}
