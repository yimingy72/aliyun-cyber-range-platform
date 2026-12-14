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
ENV NEXT_TELEMETRY_DISABLED=1
ENV PRISMA_ENGINES_MIRROR=$PRISMA_ENGINES_MIRROR
ENV COREPACK_NPM_REGISTRY=$PNPM_REGISTRY
ENV npm_config_registry=$PNPM_REGISTRY
ENV npm_config_fetch_retries=$PNPM_FETCH_RETRIES
ENV npm_config_fetch_retry_mintimeout=$PNPM_FETCH_RETRY_MIN_TIMEOUT
ENV npm_config_fetch_retry_maxtimeout=$PNPM_FETCH_RETRY_MAX_TIMEOUT

ARG NEXT_PUBLIC_API_BASE_URL=http://localhost:3001
ENV NEXT_PUBLIC_API_BASE_URL=$NEXT_PUBLIC_API_BASE_URL
ARG NEXT_PUBLIC_OIDC_ISSUER=http://localhost:8080/realms/cyber-range
ENV NEXT_PUBLIC_OIDC_ISSUER=$NEXT_PUBLIC_OIDC_ISSUER
ARG NEXT_PUBLIC_OIDC_CLIENT_ID=platform-web
ENV NEXT_PUBLIC_OIDC_CLIENT_ID=$NEXT_PUBLIC_OIDC_CLIENT_ID
ARG NEXT_PUBLIC_PLATFORM_AUTH_MODE=legacy
ENV NEXT_PUBLIC_PLATFORM_AUTH_MODE=$NEXT_PUBLIC_PLATFORM_AUTH_MODE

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
  && apk add --no-cache curl openssl libc6-compat \
  && corepack enable

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/database/package.json packages/database/package.json
COPY packages/iac-runner/package.json packages/iac-runner/package.json
COPY packages/platform-api-client/package.json packages/platform-api-client/package.json
COPY packages/scenario-runtime/package.json packages/scenario-runtime/package.json

RUN pnpm install --frozen-lockfile

COPY . .

RUN pnpm --filter @aliyun-cyber-range/database prisma:generate \
  && pnpm --filter @aliyun-cyber-range/scenario-runtime build \
  && pnpm --filter @aliyun-cyber-range/platform-api-client build \
  && pnpm --filter @aliyun-cyber-range/web build

EXPOSE 3000

ENV NODE_ENV=production

CMD ["pnpm", "--filter", "@aliyun-cyber-range/web", "start"]
