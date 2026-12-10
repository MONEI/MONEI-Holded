FROM docker:29-cli AS docker-cli

FROM node:26-bookworm-slim AS base
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN npm install --global corepack@0.36.0 && corepack enable pnpm
WORKDIR /workspace
COPY package.json ./
RUN pnpm --version

FROM base AS e2e-tools
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/ /usr/local/libexec/docker/cli-plugins/

FROM base AS workspace
