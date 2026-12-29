# Ubuntu runner only. Keep local browser-smoke independent of package installation.
include Makefile

.PHONY: ci-uv ci-browser-runtime

browser-smoke: backend-install ci-browser-runtime
frontend-build ci-browser-runtime: frontend-install
backend-install: ci-uv

ci-uv:
	python -m pip install uv==0.12.9

ifeq ($(GITHUB_ACTIONS),true)
ci-browser-runtime: install_timeout := timeout --verbose --kill-after=10s 5m
endif

ci-browser-runtime:
	# Playwright updates the apt index. Run both installs in order under one deadline.
	# Keep the shell waiting for npm so timeout can still kill it if it ignores TERM.
	$(install_timeout) sh -c '\
		trap "exit 124" TERM; \
		npm --prefix frontend run test:browser:install -- --with-deps --only-shell && \
		exec sudo apt-get install -y --no-install-recommends libreoffice-calc fonts-noto-cjk'
