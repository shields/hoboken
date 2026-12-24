# Copyright © 2026 Michael Shields
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

NODE ?= node

TEST_BROKER_VERSION = v2.1.4
TEST_BROKER_REVISION = d69b6b757d05857fc54fd3c12628f22cf4b1540d
TEST_BROKER_SOURCE = .build/mosquitto-source
TEST_BROKER_BUILD = .build/mosquitto-build/$(TEST_BROKER_REVISION)
TEST_BROKER_BIN = $(abspath $(TEST_BROKER_BUILD)/src/mosquitto)

.PHONY: setup fmt lint test test-integration test-broker test-broker-deps test-screenshot golden-screenshot run demo

setup: bun-install
	$(BUN) x --no-install lefthook install

# package.json pins Bun as its platform builds. Recipes run this machine's as
# $(BUN) because GNU Make 3.81, which macOS ships, finds a recipe's command on
# the PATH it started with; the scripts that recipes run get the exported PATH.
BUN_BUILD := bun-$(shell uname -sm | LC_ALL=C tr 'A-Z ' 'a-z-' | sed 's/arm64/aarch64/; s/x86_64/x64/')
BUN := $(CURDIR)/node_modules/@oven/$(BUN_BUILD)/bin/bun
BUN_VERSION := $(or $(shell sed -n 's/.*"@oven\/$(BUN_BUILD)":[[:space:]]*"\([^"]*\)".*/\1/p' package.json),none)
export PATH := $(dir $(BUN)):$(PATH)

# Every target that runs Bun depends on bun-install, which runs on every make:
# bun install finds what is out of date and changes nothing otherwise. bun.lock
# is a prerequisite because, with no lockfile, bun install --frozen-lockfile
# installs whatever it resolves and succeeds. CI bootstraps from packageManager,
# so it must equal the pinned version. The install runs the pinned build when it
# is current and otherwise a Bun from outside node_modules, since the build it
# replaces may be broken or too old to read bun.lock. Its report goes to stderr
# so that stdout carries only the output of the targets that depend on it. bun
# install only warns when a download fails and keeps an older build, so the
# version is checked afterwards. The recipe deletes nothing in node_modules,
# since another make's install may be writing the build.
.PHONY: bun-install
bun-install: bun.lock
	@grep -q '"packageManager":[[:space:]]*"bun@$(BUN_VERSION)"' package.json || { echo "package.json must pin @oven/$(BUN_BUILD) and set packageManager to bun@ that version." >&2; exit 1; }
	@if test "$$($(BUN) --version 2>/dev/null)" = "$(BUN_VERSION)"; then $(BUN) install --frozen-lockfile >&2; else PATH='$(subst ','\'',$(subst $(dir $(BUN)):,,$(PATH)))' bun install --frozen-lockfile >&2; fi
	@test "$$($(BUN) --version 2>/dev/null)" = "$(BUN_VERSION)" || { echo "bun install did not install Bun $(BUN_VERSION) at $(BUN). Remove node_modules/@oven/$(BUN_BUILD)/package.json and run make again; if that fails, run bun pm cache rm first." >&2; exit 1; }

fmt: bun-install
	$(BUN) run eslint --fix .
	$(BUN) fmt --no-config

lint: bun-install actions-lock-verify-local
	$(BUN) check
	$(BUN) run eslint .
	RENOVATE_X_IGNORE_RE2=true $(BUN) run --bun --no-install renovate-config-validator --strict
	$(BUN) fmt --no-config --check

test: bun-install
	$(BUN) test --coverage

test-integration: bun-install test-broker
	HOBOKEN_TEST_BROKER="$(TEST_BROKER_BIN)" "$(NODE)" --test integration/wled-roundtrip.ts integration/vacuum-roundtrip.ts integration/heated-bedding-roundtrip.ts integration/z2m-availability-roundtrip.ts integration/mqtt-auth-roundtrip.ts integration/mqtt-subscribe-roundtrip.ts integration/mqtt-drop-roundtrip.ts integration/mqtt-url-rejection.ts

test-broker-deps:
	sudo apt-get update
	sudo apt-get install --yes --no-install-recommends build-essential cmake libssl-dev libcjson-dev

test-broker: $(TEST_BROKER_BIN)

$(TEST_BROKER_BIN):
	mkdir -p $(TEST_BROKER_SOURCE)
	git -C $(TEST_BROKER_SOURCE) init
	git -C $(TEST_BROKER_SOURCE) fetch --depth 1 https://github.com/eclipse-mosquitto/mosquitto.git $(TEST_BROKER_REVISION)
	git -C $(TEST_BROKER_SOURCE) checkout --detach FETCH_HEAD
	test "$$(git -C $(TEST_BROKER_SOURCE) rev-parse HEAD)" = "$(TEST_BROKER_REVISION)"
	git -C $(TEST_BROKER_SOURCE) diff --exit-code HEAD
	cmake -S $(TEST_BROKER_SOURCE) -B $(TEST_BROKER_BUILD) -DWITH_TESTS=OFF -DWITH_DOCS=OFF -DWITH_APPS=OFF -DWITH_PLUGINS=OFF -DWITH_CLIENTS=OFF -DWITH_CTRL_SHELL=OFF
	cmake --build $(TEST_BROKER_BUILD) --target mosquitto --parallel

test-screenshot:
	demo/docker-screenshot.sh test

golden-screenshot:
	demo/docker-screenshot.sh

run: bun-install
	node src/main.ts

demo: bun-install
	node demo/status-page.ts

.PHONY: actions-lock-install actions-lock actions-lock-verify-local actions-lock-verify

# `gh extension install` leaves an installed extension unchanged, and `--force`
# upgrades an out-of-date one to the latest release, unpinned. Remove it first.
actions-lock-install:
	installed=$$(gh extension list) && \
		if printf '%s\n' "$$installed" | grep -q '^gh actions-lock[[:space:]]'; then gh extension remove actions-lock; fi
	gh extension install github/gh-actions-lock --pin v0.5.1

actions-lock:
	gh actions-lock --no-interactive

actions-lock-verify-local:
	gh actions-lock --verify-local

actions-lock-verify:
	gh actions-lock --verify
