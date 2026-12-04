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

PRETTIER = bunx --no-install prettier --no-error-on-unmatched-pattern
FORMAT_PATHS = "**/*.ts" "**/*.md" "**/*.json" "**/*.json5" "**/*.yaml" "**/*.yml" "**/*.toml"
NODE ?= node
TEST_BROKER_VERSION = v2.1.4
TEST_BROKER_REVISION = d69b6b757d05857fc54fd3c12628f22cf4b1540d
TEST_BROKER_SOURCE = .build/mosquitto-source
TEST_BROKER_BUILD = .build/mosquitto-build/$(TEST_BROKER_REVISION)
TEST_BROKER_BIN = $(abspath $(TEST_BROKER_BUILD)/src/mosquitto)

.PHONY: setup fmt lint test test-integration test-broker test-broker-deps test-screenshot golden-screenshot run demo

setup:
	bun install --frozen-lockfile
	bunx --no-install lefthook install

fmt:
	bun run eslint --fix .
	$(PRETTIER) --write $(FORMAT_PATHS)

lint: actions-lock-verify-local
	bun run tsc
	bun run eslint .
	RENOVATE_X_IGNORE_RE2=true bun run --bun --no-install renovate-config-validator --strict
	$(PRETTIER) --check $(FORMAT_PATHS)

test:
	bun test --coverage

test-integration: test-broker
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

run:
	node src/main.ts

demo:
	node demo/status-page.ts

.PHONY: actions-lock-install actions-lock actions-lock-verify-local actions-lock-verify

actions-lock-install:
	gh extension install github/gh-actions-lock --pin v0.5.1 --force

actions-lock:
	gh actions-lock --no-interactive

actions-lock-verify-local:
	gh actions-lock --verify-local

actions-lock-verify:
	gh actions-lock --verify
