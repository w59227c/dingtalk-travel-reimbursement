# Ubuntu runner only. Keep local browser-smoke independent of package installation.
include Makefile

.PHONY: ci-uv ci-browser-runtime

browser-smoke: backend-install ci-browser-runtime
frontend-build ci-browser-runtime: frontend-install
backend-install: ci-uv

ci-uv:
	python -m pip install uv==0.12.9

ci-browser-runtime:
	# Playwright --with-deps updates the apt index. Keep both apt operations serial.
	npm --prefix frontend run test:browser:install -- --with-deps --only-shell
	sudo apt-get install -y --no-install-recommends libreoffice-calc fonts-noto-cjk
