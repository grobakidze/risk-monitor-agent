# syntax=docker/dockerfile:1
# Risk Monitor agent image (AgentCore Runtime + docker compose).
# Build from the REPO ROOT:  docker build --platform linux/arm64 -f packages/agent/Dockerfile -t risk-monitor-agent .

ARG NODE_IMAGE=node:22-slim

# ---------- build ----------
FROM ${NODE_IMAGE} AS build
WORKDIR /app
ENV npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false

COPY package.json package-lock.json tsconfig.base.json ./
# Only these three workspaces are in the image: narrow the root workspaces so npm doesn't look for the others.
# `npm install` (not `ci`) because the lockfile also lists workspaces that aren't in this context; versions stay
# pinned by the lockfile.
RUN node -e "const f='package.json',p=require('./'+f);p.workspaces=['packages/contracts','packages/mcp-history','packages/agent'];require('fs').writeFileSync(f,JSON.stringify(p,null,2))"
COPY packages/contracts/package.json packages/contracts/
COPY packages/mcp-history/package.json packages/mcp-history/
COPY packages/agent/package.json packages/agent/
RUN npm install --include=dev

# Sources only (never host node_modules/dist), so the build is correct even without a .dockerignore.
COPY packages/contracts/tsconfig.json packages/contracts/
COPY packages/contracts/src packages/contracts/src
COPY packages/mcp-history/tsconfig.json packages/mcp-history/
COPY packages/mcp-history/src packages/mcp-history/src
COPY packages/agent/tsconfig.json packages/agent/
COPY packages/agent/src packages/agent/src
RUN npm run build -w @risk-monitor/contracts \
 && npx tsc -p packages/mcp-history/tsconfig.json \
 && npx tsc -p packages/agent/tsconfig.json \
 && npm prune --omit=dev

# ---------- runtime ----------
FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080 \
    MCP_EMBEDDED=true \
    PROMPTS_DIR=/app/prompts \
    CONFIG_PATH=/app/config/defaults.json

COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/packages ./packages
COPY --chown=node:node prompts ./prompts
COPY --chown=node:node config ./config

USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:8080/ping').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "packages/agent/dist/main.js"]
