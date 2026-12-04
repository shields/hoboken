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

export type Availability = "online" | "offline";

// "cleared" is the empty payload that Zigbee2MQTT retains to remove an
// availability topic, as it does when a device is renamed.
export type AvailabilityMessage = Availability | "cleared" | "invalid";

const isAvailability = (value: unknown): value is Availability =>
  value === "online" || value === "offline";

// Zigbee2MQTT 2.x publishes {"state":"online"} or {"state":"offline"}; the
// plain words are its legacy form. Anything else is invalid, never online.
export function parseAvailability(payload: string): AvailabilityMessage {
  if (payload === "") return "cleared";
  if (isAvailability(payload)) return payload;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return "invalid";
  }
  if (typeof parsed !== "object" || parsed === null) return "invalid";
  const state = (parsed as { state?: unknown }).state;
  return isAvailability(state) ? state : "invalid";
}
