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

import { vacuumStatus } from "../src/vacuum-profile.ts";
import type { ActiveAdaptiveLightingTransition } from "@homebridge/hap-nodejs";
import type { StatusData } from "../src/metrics.ts";

const hour = 3_600_000;
const point = (
  temperature: number,
  brightnessAdjustmentFactor: number,
  moveHours: number,
  holdHours = 0,
) => ({
  temperature,
  brightnessAdjustmentFactor,
  transitionTime: moveHours * hour,
  duration: holdHours * hour,
});

const schedule: ActiveAdaptiveLightingTransition = {
  iid: 12,
  brightnessCharacteristicIID: 11,
  transitionId: "6f258a90-51bb-42b0-b272-aebda88334fb",
  transitionStartMillis: Date.UTC(2026, 10, 25, 8),
  transitionStartBuffer: "00c8104abe000000",
  timeMillisOffset: 0,
  brightnessAdjustmentRange: {
    minBrightnessValue: 10,
    maxBrightnessValue: 100,
  },
  updateInterval: 60000,
  notifyIntervalThreshold: 600000,
  transitionCurve: [
    point(506, -0.62, 0, 2.5),
    point(422, -0.1, 3.5),
    point(375, -0.35, 2),
    point(352, -1.27, 2),
    point(348, -1.46, 1.5, 3),
    point(353, -1.3, 1.5),
    point(379, -0.91, 2),
    point(455, -0.78, 2),
    point(509, -0.93, 1.5),
    point(506, -0.62, 2.5),
  ],
};

export const fixtureData: StatusData = {
  mqtt: {
    url: "mqtt://zigbee-hub.local:1883",
    connections: { shared: true, heatedBedding: true, curtains: true },
  },
  hap: {
    connections: [
      { remoteAddress: "192.168.1.42", authenticated: true },
      { remoteAddress: "192.168.1.55", authenticated: false },
    ],
  },
  bridge: { name: "Hoboken Bridge", version: "0ae07fd" },
  devices: [
    {
      name: "Living Room",
      topic: "living_room",
      type: "z2m",
      capabilities: ["on_off", "brightness", "color_temp"],
      scenes: [
        { name: "Movie Mode", id: 1 },
        { name: "Relax", id: 2 },
      ],
      state: {
        state: "ON",
        brightness: 200,
        color_temp: 250,
      },
      adaptiveLighting: {
        active: schedule,
        homeKit: { on: true, brightness: 79, color_temp: 250 },
        target: {
          temperature: 250,
          at: schedule.transitionStartMillis + 16 * hour,
        },
      },
    },
    {
      name: "Bedroom",
      topic: "bedroom",
      type: "z2m",
      capabilities: ["on_off", "brightness", "color_hs"],
      requested: { on: true, brightness: 65 },
      state: {
        state: "OFF",
        brightness: 0,
        color: { hue: 240, saturation: 80 },
        color_temp: 370,
      },
    },
    {
      name: "Desk Lamp",
      topic: "desk_lamp",
      type: "z2m",
      capabilities: ["on_off", "brightness", "color_temp"],
      state: { state: "OFF", brightness: 127 },
      adaptiveLighting: { homeKit: { on: false, brightness: 50 } },
    },
    {
      name: "Kitchen Pendant",
      topic: "kitchen_pendant",
      type: "z2m",
      capabilities: ["on_off"],
      state: null,
    },
    {
      name: "LED Strip",
      topic: "wled/living-room",
      type: "wled",
      capabilities: ["on_off", "brightness", "color_temp", "color_hs"],
      light: {
        colorSegments: [0],
        whiteSegments: [1, 2],
        whiteChannels: { r: 5500, g: 2400, b: 5500, w: 2400 },
      },
      state: { on: false, bri: 26, col: [166, 255, 166, 255] },
      adaptiveLighting: {
        active: {
          ...schedule,
          transitionCurve: [
            point(416, 0, 0, 5.5),
            point(416.44, -0.044, 0.5),
            ...schedule.transitionCurve.slice(2, 7),
            point(420.33, -0.433, 2),
            point(416, 0, 1.5),
            point(416, 0, 2.5),
          ],
        },
        homeKit: { on: false, brightness: 10, color_temp: 340 },
        target: {
          temperature: 340,
          at: schedule.transitionStartMillis + 16 * hour,
        },
      },
    },
    {
      name: "Ceiling Fan",
      topic: "zigbee2mqtt/ceiling_fan",
      type: "z2m",
      capabilities: ["fan", "fan_speed"],
      state: { fan_state: "ON", fan_mode: "medium" },
    },
  ],
  vacuums: [
    vacuumStatus(
      { name: "Downstairs Vacuum", prefix: "rockville", device: "downstairs" },
      new Map([
        ["rockville/downstairs/state", "segment_cleaning"],
        ["rockville/downstairs/availability", "online"],
        ["rockville/bridge/availability", "online"],
      ]),
    ),
  ],
  curtains: [
    {
      name: "Living Room Curtain",
      topic: "tuya/living_room",
      state: {
        session_id: "demo-session",
        current_position: 40,
        target_position: 80,
        motion: null,
      },
      pending: 0,
    },
  ],
  heatedBedding: [
    {
      name: "Bed Side A",
      topic: "tuya/bed/side_a",
      state: {
        session_id: "demo-session",
        power: true,
        heat_level: 4,
        preheat: true,
        auto_off_seconds: 3600,
        remaining_seconds: 3300,
        preheat_remaining_seconds: 600,
      },
      pending: 1,
    },
    { name: "Bed Side B", topic: "tuya/bed/side_b", state: null, pending: 0 },
  ],
};
