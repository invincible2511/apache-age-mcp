# Contributing

Thanks for taking the time to help. Bug reports, fixes and small focused improvements are welcome.

## Reporting a bug

Open an issue with:

- the AGE and PostgreSQL versions (`SELECT extversion FROM pg_extension WHERE extname = 'age'; SELECT version();`),
- the tool you called and its arguments, with the graph and data reduced to a minimal example,
- the result you expected and the result or error you got.

Please do not include connection strings, passwords or private data. Report security issues privately through GitHub's "Report a vulnerability" option rather than in a public issue.

## Making a change

1. Install Node.js 22 and run `npm ci`.
2. Make the change, with tests. Parsing and query-building logic is covered by unit tests in `test/unit`; behaviour that depends on AGE belongs in `test/integration`.
3. Run `npm run lint`, `npm run build` and `npm test`. The integration tests need Docker, or an AGE database in `AGE_TEST_DATABASE_URL` (its `movies` and `mcp_scratch` graphs will be recreated).
4. Open a pull request that explains what changed and why.

Keep the tool surface small. A new tool or option should solve a problem that the existing ones cannot, and anything that can change data must stay behind `AGE_READ_ONLY=false`.

## Project layout

- `src/agtype.ts` parses agtype text into JSON
- `src/cypher.ts` tokenizer, write-clause detection, column inference and SQL building
- `src/db.ts` connection pool and transaction handling
- `src/indexes.ts` index suggestions from text query plans
- `src/tools.ts` tool implementations
- `src/schemas.ts` tool output schemas
- `src/server.ts` MCP tool, prompt and resource registration, input schemas and server instructions
- `src/index.ts` stdio entry point

## Releasing

1. Add the release to `CHANGELOG.md`.
2. Set the version with `npm version X.Y.Z --no-git-tag-version`, and set both `version` fields and the image tag in the OCI `identifier` in `server.json` to match. Also bump the Claude Code plugin: `version` in `plugin/.claude-plugin/plugin.json` and the pinned `apache-age-mcp@X.Y.Z` in `plugin/.mcp.json`. `node scripts/check-version.mjs` checks that they all agree; CI runs it too. Installed plugins follow `main`, so approve the npm version soon after merging.
3. Merge to `main`, tag that commit `vX.Y.Z` and push the tag. The release workflow refuses tags on commits that are not on `main`. Its `test` job checks the tag against the versions and runs lint, build and the full test suite; its `publish` job then stages the version on npm through trusted publishing (`npm stage publish`, with provenance).
4. Approve the staged version on npmjs.com (Staged Packages) with 2FA. The trusted publisher is stage-only, so nothing reaches npm without this approval.
5. The `mcp-registry` job waits up to an hour for the approved version to appear on npm, then publishes `server.json` to the MCP Registry. It also needs the `docker` job, which pushes the multi-arch image to `ghcr.io/invincible2511/apache-age-mcp` as `X.Y.Z` and `latest`. If the approval comes later, re-run that job. Re-running the release skips staging if that version is already on npm.

Publishing needs three one-time settings:

- On npmjs.com, under the package's settings, add a trusted publisher for GitHub Actions with organization or user `invincible2511`, repository `apache-age-mcp`, workflow filename `release.yml` and environment name `release`. Leave "Allow npm publish" off so that every release needs a maintainer's approval.
- In the GitHub repository settings, create an environment named `release`. Restricting its deployment tags to `v*` and adding required reviewers is recommended.
- After the first image is pushed, make the `apache-age-mcp` package public in its GitHub package settings, then re-run the `mcp-registry` job if it failed. The registry only accepts public images.
