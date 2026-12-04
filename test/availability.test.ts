// Copyright © 2026 Michael Shields
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { describe, expect, test } from "bun:test";
import { parseAvailability } from "../src/availability.ts";

describe("parseAvailability", () => {
  test.each([
    ['{"state":"online"}', "online"],
    ['{"state":"offline"}', "offline"],
    ['{"state":"online","extra":1}', "online"],
    ["online", "online"],
    ["offline", "offline"],
    ["", "cleared"],
    ['{"state":"unknown"}', "invalid"],
    ['{"state":"Online"}', "invalid"],
    ['{"state":1}', "invalid"],
    ["{}", "invalid"],
    ["[]", "invalid"],
    ["null", "invalid"],
    ["true", "invalid"],
    ['"online"', "invalid"],
    ["ONLINE", "invalid"],
    [" online", "invalid"],
    ["{", "invalid"],
  ] as const)("%j is %s", (payload, expected) => {
    expect(parseAvailability(payload)).toBe(expected);
  });
});
