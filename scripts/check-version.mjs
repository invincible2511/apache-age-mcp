// Fails unless package.json, package-lock.json and server.json agree on the version and server name,
// and, when a tag such as v1.2.3 is given, the tag matches that version. The Claude Code plugin only
// has to agree with itself: it installs from main, so it stays on the last version published on npm
// and moves to a new one after that version is approved there.
//   node scripts/check-version.mjs [tag]
import { readFileSync } from "node:fs";
import process from "node:process";
import { URL } from "node:url";

const read = (file) => JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"));
const pkg = read("package.json");
const lock = read("package-lock.json");
const server = read("server.json");
const plugin = read("plugin/.claude-plugin/plugin.json");
const pinned = Object.values(read("plugin/.mcp.json").mcpServers)
  .flatMap((s) => s.args)
  .find((arg) => arg.startsWith(`${pkg.name}@`));
const npmPackage = server.packages?.find((p) => p.registryType === "npm" && p.identifier === pkg.name);

const image = "ghcr.io/invincible2511/apache-age-mcp:";
const ociPackage = server.packages?.find((p) => p.registryType === "oci" && p.identifier.startsWith(image));

const checks = [
  ["package-lock.json version", lock.version],
  ['package-lock.json packages[""].version', lock.packages?.[""]?.version],
  ["server.json version", server.version],
  ["server.json npm package version", npmPackage?.version],
  ["server.json OCI image tag", ociPackage?.identifier.slice(image.length)],
];
const tag = process.argv[2];
if (tag) checks.push(["tag", tag.replace(/^v/, "")]);

const problems = checks
  .filter(([, version]) => version !== pkg.version)
  .map(([what, version]) => `${what} is ${JSON.stringify(version)}, package.json version is ${JSON.stringify(pkg.version)}`);
if (tag && !tag.startsWith("v")) problems.push(`tag ${JSON.stringify(tag)} should look like v${pkg.version}`);
const pinnedVersion = pinned?.slice(pkg.name.length + 1);
if (pinnedVersion !== plugin.version) {
  problems.push(`plugin/.mcp.json pins ${JSON.stringify(pinnedVersion)}, plugin.json version is ${JSON.stringify(plugin.version)}`);
}
if (server.name !== pkg.mcpName) {
  problems.push(`server.json name ${JSON.stringify(server.name)} does not match package.json mcpName ${JSON.stringify(pkg.mcpName)}`);
}

if (problems.length > 0) {
  process.stderr.write(`Version check failed:\n- ${problems.join("\n- ")}\n`);
  process.exit(1);
}
process.stdout.write(`Versions match: ${pkg.version}${tag ? ` (tag ${tag})` : ""}\n`);
