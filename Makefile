COMPOSE := docker compose --profile dev
RUN_APP := $(COMPOSE) run --build --rm --no-deps app
# Docker tags and Compose project names must be lowercase; the clone is named MONEI-Holded.
E2E_PROJECT ?= $(shell printf '%s' '$(notdir $(CURDIR))' | tr '[:upper:]' '[:lower:]')-e2e
E2E_TOOLS_IMAGE := $(E2E_PROJECT)-tools
E2E_COMPOSE := docker compose -p $(E2E_PROJECT) --profile e2e
E2E_DOCKER_SOCKET = $$(printf '%s' "$${DOCKER_HOST:-$$(docker context inspect --format '{{(index .Endpoints "docker").Host}}')}" | sed 's|^unix://||')
RUN_E2E_TOOLS = docker run --rm --init \
	--mount 'type=bind,source=$(CURDIR),target=$(CURDIR)' -w '$(CURDIR)' \
	--mount "type=bind,source=$(E2E_DOCKER_SOCKET),target=/var/run/docker.sock" \
	-e E2E_PROJECT=$(E2E_PROJECT) $(1) -e APP_PORT="$${APP_PORT:-13000}" \
	$(E2E_TOOLS_IMAGE) node
RUN_PLAYWRIGHT = env -u MONEI_TEST_API_KEY -u HOLDED_E2E_API_KEY \
	$(E2E_COMPOSE) --env-file .env --env-file e2e/.env run --rm --no-deps
RUN_E2E = $(RUN_PLAYWRIGHT) playwright

.PHONY: install dev lint typecheck test e2e-tools e2e-start e2e-run e2e smoke-remote e2e-stop

install:
	umask 077 && touch .env
	$(RUN_APP) node scripts/init-env.mjs
	$(RUN_APP) pnpm install --frozen-lockfile

dev: install
	$(COMPOSE) up -d --wait

lint:
	$(RUN_APP) pnpm lint

typecheck:
	$(RUN_APP) pnpm typecheck

test:
	$(COMPOSE) up -d --wait dynamodb-test
	$(COMPOSE) run --build --rm --no-deps -e DYNAMODB_ENDPOINT=http://dynamodb-test:8000 app pnpm test

e2e-tools:
	docker build --target e2e-tools -t $(E2E_TOOLS_IMAGE) .

e2e-start: install e2e-tools
	$(RUN_E2E_TOOLS) e2e/scripts/start.ts

# E2E_SPEC=<path under e2e/> runs one spec file against the started stack.
e2e-run:
	$(RUN_E2E) $(if $(E2E_SPEC),node node_modules/@playwright/test/cli.js test $(E2E_SPEC))

e2e: install e2e-tools
	$(RUN_E2E_TOOLS) e2e/scripts/stop.ts
	$(RUN_E2E_TOOLS) e2e/scripts/start.ts
	$(RUN_E2E)

# With E2E_APP_URL set, stop and start leave the local stack's containers and seed alone and use their
# own seed file, so the smoke can also run against the local stack's tunnel. Its seed still deletes the
# quick tunnel webhooks (one webhook per event per Holded account): disconnect a local connection first.
# The stop after the run deletes its Holded data.
smoke-remote: install e2e-tools
	@test -n "$$E2E_APP_URL" || { printf '%s\n' 'Set E2E_APP_URL to the deployed app HTTPS origin.'; exit 1; }
	@umask 077; logs=$$(mktemp) || exit 1; trap 'rm -f "$$logs"' EXIT; status=0; \
		{ $(call RUN_E2E_TOOLS,-e E2E_APP_URL) e2e/scripts/stop.ts && \
		  $(call RUN_E2E_TOOLS,-e E2E_APP_URL) e2e/scripts/start.ts && \
		  $(RUN_PLAYWRIGHT) -T -e E2E_APP_URL \
		    playwright node node_modules/@playwright/test/cli.js test --reporter=list --output .generated/smoke-results; \
		} >"$$logs" 2>&1 || status=$$?; \
		$(call RUN_E2E_TOOLS,-e E2E_APP_URL) e2e/scripts/stop.ts >>"$$logs" 2>&1 || { code=$$?; [ "$$status" -ne 0 ] || status=$$code; }; \
		$(RUN_PLAYWRIGHT) -T \
		  playwright node scripts/scan-logs.ts --runner <"$$logs" || exit $$?; \
		exit "$$status"

e2e-stop: e2e-tools
	$(RUN_E2E_TOOLS) e2e/scripts/stop.ts
