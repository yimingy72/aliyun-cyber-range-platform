ARG OPENTOFU_IMAGE=ghcr.io/opentofu/opentofu:1.13.1-minimal
ARG NODE_BASE_IMAGE=node:22-alpine
FROM ${OPENTOFU_IMAGE} AS tofu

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
  && apk add --no-cache bash curl openssl libc6-compat unzip zip \
  && corepack enable

WORKDIR /app

COPY --from=tofu /usr/local/bin/tofu /usr/local/bin/tofu

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/database/package.json packages/database/package.json
COPY packages/iac-runner/package.json packages/iac-runner/package.json
COPY packages/scenario-runtime/package.json packages/scenario-runtime/package.json

RUN pnpm install --frozen-lockfile

COPY . .
COPY deploy/current-system/scripts/docker/seed-provider-mirror.sh /usr/local/bin/seed-provider-mirror.sh

RUN chmod +x /usr/local/bin/tofu /usr/local/bin/seed-provider-mirror.sh

RUN build_attempt=1; \
  while [ "$build_attempt" -le 3 ]; do \
    if pnpm --filter @aliyun-cyber-range/api build; then \
      exit 0; \
    fi; \
    if [ "$build_attempt" -eq 3 ]; then \
      exit 1; \
    fi; \
    build_attempt=$((build_attempt + 1)); \
    echo "API build failed; retrying attempt $build_attempt of 3..."; \
    sleep 5; \
  done

EXPOSE 3001

ENV NODE_ENV=production
ENV OPENTOFU_PROVIDER_MIRROR_ROOT=/var/lib/cyber-range/provider-mirror

ENTRYPOINT ["seed-provider-mirror.sh"]
CMD ["sh", "-c", "pnpm --filter @aliyun-cyber-range/database prisma:migrate:deploy && pnpm --filter @aliyun-cyber-range/api start"]
