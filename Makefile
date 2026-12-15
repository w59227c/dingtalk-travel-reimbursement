.PHONY: \
	backend-install backend-test backend-lint backend-format \
	frontend-install frontend-test frontend-typecheck frontend-lint frontend-build \
	browser-smoke browser-smoke-install browser-smoke-ci \
	compose-config compose-config-development compose-config-release nginx-policy-check docs-check \
	ocr-models-check ocr-runtime-check ocr-memory-check verify deploy-check clean \
	dev dev-backend dev-frontend \
	dev-dingtalk dev-dingtalk-backend dev-dingtalk-frontend \
	dev-dingtalk-prod dev-dingtalk-prod-backend dev-dingtalk-prod-frontend \
	deploy up logs down images-build images-check

backend-install:
	cd backend && uv sync --locked --extra dev --extra ocr

BACKEND_TEST_WORKERS ?= 4

backend-test:
	cd backend && uv run --frozen --extra dev pytest -n $(BACKEND_TEST_WORKERS)

backend-lint:
	cd backend && uv run --frozen --extra dev ruff check app tests migrations scripts

backend-format:
	cd backend && uv run --frozen --extra dev ruff format app tests migrations

frontend-install:
	cd frontend && npm ci --ignore-scripts --no-audit --no-fund

FRONTEND_TEST_SHARD ?=

frontend-test:
	cd frontend && npm run test $(if $(FRONTEND_TEST_SHARD),-- --shard=$(FRONTEND_TEST_SHARD))

frontend-typecheck:
	cd frontend && npm run typecheck

frontend-lint:
	cd frontend && npm run lint

frontend-build:
	cd frontend && npm run build

browser-smoke-install:
	cd frontend && npm run test:browser:install

BROWSER_SMOKE_MODES ?=

browser-smoke: frontend-build
	cd frontend && npm run test:browser:runner
	cd frontend && npm run test:browser -- $(BROWSER_SMOKE_MODES)

browser-smoke-ci:
	bash scripts/browser-smoke-ci.sh

compose-config:
	docker compose config --quiet

compose-config-development:
	APP_ENV=development docker compose config --quiet

compose-config-release:
	sh scripts/check-deployment-compose.sh

nginx-policy-check:
	sh scripts/check-nginx-policy.sh

docs-check:
	python3 scripts/check-docs.py

ocr-models-check:
	python3 scripts/check-ocr-models.py \
		--detection backend/models/onnx/PP-OCRv6_small_det \
		--recognition backend/models/onnx/PP-OCRv6_small_rec

OCR_MEMORY_PROFILE ?= standard

ocr-runtime-check:
	cd backend && PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK=1 \
		uv run --frozen --extra dev --extra ocr python ../scripts/check-ocr-runtime.py \
			--detection models/onnx/PP-OCRv6_small_det \
			--recognition models/onnx/PP-OCRv6_small_rec --fixtures tests/fixtures/ocr \
			--memory-profile $(OCR_MEMORY_PROFILE)

ocr-memory-check:
	cd backend && PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK=1 \
		uv run --frozen --extra dev --extra ocr python ../scripts/check-ocr-memory.py \
			--detection models/onnx/PP-OCRv6_small_det \
			--recognition models/onnx/PP-OCRv6_small_rec --fixtures tests/fixtures/ocr

verify: backend-test backend-lint frontend-test frontend-lint frontend-build compose-config-development nginx-policy-check docs-check ocr-models-check

deploy-check: compose-config nginx-policy-check ocr-models-check

# Remove only reproducible development artifacts. Runtime databases, uploaded
# files, OCR models, virtual environments, and installed Node dependencies are
# intentionally preserved.
clean:
	rm -rf .ruff_cache backend/.pytest_cache backend/.ruff_cache frontend/dist node_modules
	find backend/app backend/migrations backend/tests scripts -type d -name __pycache__ -prune -exec rm -rf {} +

dev:
	$(MAKE) -j2 dev-backend dev-frontend

dev-backend:
	sh scripts/dev-backend.sh

dev-frontend:
	cd frontend && npm run dev

dev-dingtalk-backend:
	sh scripts/dev-dingtalk-backend.sh

dev-dingtalk-frontend:
	sh scripts/dev-dingtalk-frontend.sh

dev-dingtalk:
	$(MAKE) -j2 dev-dingtalk-backend dev-dingtalk-frontend

dev-dingtalk-prod:
	$(MAKE) -j2 dev-dingtalk-prod-backend dev-dingtalk-prod-frontend

dev-dingtalk-prod-backend:
	sh scripts/dev-dingtalk-backend.sh prod

dev-dingtalk-prod-frontend:
	sh scripts/dev-dingtalk-frontend.sh prod

up:
	docker compose up --build

deploy: deploy-check
	docker compose up --build --detach --wait

# Self-contained production images; these checks use only disposable containers.
images-build:
	docker build --platform linux/amd64 -t expense-backend:check backend
	docker build --platform linux/amd64 -f frontend/Dockerfile -t expense-web:check .

images-check:
	bash scripts/smoke-images.sh expense-backend:check expense-web:check

logs:
	docker compose logs --follow --tail=200

down:
	docker compose down
