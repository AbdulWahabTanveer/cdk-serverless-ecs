# Everything CI does, runnable locally. Needs Node.js 24 and Docker. Nothing here talks to AWS:
# every CDK command runs with credentials blanked and a fake default account, and synth reads the
# availability-zone lookup from infra/cdk.context.json.
NO_AWS   := env AWS_ACCESS_KEY_ID= AWS_SECRET_ACCESS_KEY= AWS_SESSION_TOKEN= AWS_PROFILE=__none__ \
            AWS_CONFIG_FILE=/nonexistent AWS_SHARED_CREDENTIALS_FILE=/nonexistent \
            CDK_DEFAULT_ACCOUNT=123456789012 CDK_DEFAULT_REGION=us-east-1
CFN_LINT := 1.64.0
SAM_CLI  := 1.175.0
PY_IMG   := python:3.13-slim

.PHONY: install lint typecheck test synth cfn-lint sam-validate check image local-up local-test local-down

install:
	cd app && npm ci
	cd infra && npm ci

lint:
	cd app && npm run lint
	cd infra && npm run lint

typecheck:
	cd app && npm run build
	cd infra && npm run build

test:
	cd app && npm test
	cd infra && $(NO_AWS) npm test

# Both stages, with esbuild bundling and cdk-nag. Output in infra/cdk.out/<stage>.
synth:
	cd infra && rm -rf cdk.out && $(NO_AWS) npm run synth

cfn-lint: synth
	docker run --rm -v "$(CURDIR)/infra/cdk.out:/work:ro" $(PY_IMG) sh -c \
	  "pip install -q --root-user-action=ignore cfn-lint==$(CFN_LINT) && cfn-lint /work/*/*.template.json --non-zero-exit-code error --ignore-checks W3005"

sam-validate:
	docker run --rm -e AWS_REGION=us-east-1 -e SAM_CLI_TELEMETRY=0 -v "$(CURDIR)/sam:/work:ro" -w /work $(PY_IMG) sh -c \
	  "pip install -q --root-user-action=ignore aws-sam-cli==$(SAM_CLI) && sam validate --lint --region us-east-1 -t template.yaml"

check: lint typecheck test cfn-lint sam-validate local-test

image:
	docker build -t cdk-serverless-ecs-api:local app

# The container front door against DynamoDB Local and ElasticMQ (docker-compose.yml).
local-up:
	docker compose up -d --build --wait
	cd app && node scripts/local-tables.ts
	@echo "API on http://127.0.0.1:$${API_PORT:-18080} (auth disabled locally)"

local-test:
	docker compose up -d --build --wait
	cd app && npm run test:integration; status=$$?; cd .. && docker compose down -v; exit $$status

local-down:
	docker compose down -v
