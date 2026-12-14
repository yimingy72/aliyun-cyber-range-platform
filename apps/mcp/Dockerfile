ARG NODE_BASE_IMAGE=node:22-alpine
FROM ${NODE_BASE_IMAGE}

ARG PNPM_REGISTRY=https://registry.npmmirror.com
ARG ALPINE_REPOSITORY=https://mirrors.aliyun.com/alpine
ARG PNPM_FETCH_RETRIES=10
ARG PNPM_FETCH_RETRY_MIN_TIMEOUT=2000
ARG PNPM_FETCH_RETRY_MAX_TIMEOUT=30000
ARG PRISMA_ENGINES_MIRROR=https://registry.npmmirror.com/-/binary/prisma

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
ENV PRISMA_ENGINES_MIRROR=$PRISMA_ENGINES_MIRROR
ENV COREPACK_NPM_REGISTRY=$PNPM_REGISTRY
ENV npm_config_registry=$PNPM_REGISTRY
ENV npm_config_fetch_retries=$PNPM_FETCH_RETRIES
ENV npm_config_fetch_retry_mintimeout=$PNPM_FETCH_RETRY_MIN_TIMEOUT
ENV npm_config_fetch_retry_maxtimeout=$PNPM_FETCH_RETRY_MAX_TIMEOUT

RUN alpine_repo=$(printf '%s' "${ALPINE_REPOSITORY}" | tr -d '[:space:]'); \
    if [ -n "${alpine_repo}" ]; then \
      repo="${alpine_repo%/}"; \
      case "$repo" in \
        http://*|https://*) ;; \
        */*) repo="https://${repo}" ;; \
        *) repo="https://${repo}/alpine" ;; \
      esac; \
      escaped_repo=$(printf '%s' "$repo" | sed -e 's/\\/\\\\/g' -e 's/&/\\&/g' -e 's/|/\\|/g'); \
      sed -i \
        -e "s|https://dl-cdn.alpinelinux.org/alpine|${escaped_repo}|g" \
        -e "s|http://dl-cdn.alpinelinux.org/alpine|${escaped_repo}|g" \
        /etc/apk/repositories; \
    fi \
  && apk add --no-cache curl libc6-compat \
  && corepack enable

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/mcp/package.json apps/mcp/package.json
COPY apps/api/package.json apps/api/package.json
COPY packages/database/package.json packages/database/package.json
COPY packages/platform-api-client/package.json packages/platform-api-client/package.json
COPY packages/scenario-runtime/package.json packages/scenario-runtime/package.json

RUN pnpm install --frozen-lockfile --filter @aliyun-cyber-range/mcp...

COPY . .

RUN pnpm --filter @aliyun-cyber-range/database prisma:generate

EXPOSE 8787

ENV NODE_ENV=production
ENV MCP_HOST=0.0.0.0
ENV MCP_PORT=8787

CMD ["pnpm", "--filter", "@aliyun-cyber-range/mcp", "dev"]
