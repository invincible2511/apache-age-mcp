# The dependencies are pure JavaScript, so the build stage runs natively and no RUN step needs emulation.
FROM --platform=$BUILDPLATFORM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
LABEL io.modelcontextprotocol.server.name="io.github.invincible2511/apache-age-mcp" \
      org.opencontainers.image.source="https://github.com/invincible2511/apache-age-mcp" \
      org.opencontainers.image.title="apache-age-mcp" \
      org.opencontainers.image.description="MCP server for exploring and querying Apache AGE graphs in PostgreSQL" \
      org.opencontainers.image.licenses="MIT"
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
ENTRYPOINT ["node", "dist/index.js"]
