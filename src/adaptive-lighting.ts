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

import type { AdaptiveLightingTransitionCurveEntry } from "@homebridge/hap-nodejs";
import type { Capability } from "./config.ts";
import {
  colorTempRange,
  colorTempToHueSaturation,
  type HomeKitState,
  isSiriWhite,
  type WledLight,
  wledUnrememberedWhite,
} from "./convert.ts";

// HomeKit offers Adaptive Lighting only for a light that can change both its
// brightness and its color temperature.
export function hasAdaptiveLighting(device: {
  capabilities: readonly Capability[];
}): boolean {
  return (
    device.capabilities.includes("brightness") &&
    device.capabilities.includes("color_temp")
  );
}

export const DAY = 86_400_000;

export interface Knot {
  time: number;
  temperature: number;
  factor: number;
}

// A hold needs two equal points. A hold on the last entry falls past the
// end of the curve that HomeKit runs.
export function knots(curve: AdaptiveLightingTransitionCurveEntry[]): Knot[] {
  const result: Knot[] = [];
  let time = 0;
  for (const [i, entry] of curve.entries()) {
    time += entry.transitionTime;
    const knot = {
      temperature: entry.temperature,
      factor: entry.brightnessAdjustmentFactor,
    };
    result.push({ time, ...knot });
    if (entry.duration && i < curve.length - 1) {
      time += entry.duration;
      result.push({ time, ...knot });
    }
  }
  return result;
}

// The home hub's schedule wraps around to the point it started from after a
// day, and is the same every day by the local clock, so it can be started over
// at any point.
export function isDailyLoop(points: Knot[]): boolean {
  const first = points[0];
  const last = points.at(-1);
  return (
    first !== undefined &&
    last !== undefined &&
    first.time === 0 &&
    last.time === DAY &&
    first.temperature === last.temperature &&
    first.factor === last.factor
  );
}

// The temperature that Adaptive Lighting last asked a light for, and the one
// the light showed when it was asked for that same temperature again.
export interface AdaptiveRequest {
  temperature: number;
  shown: number | undefined;
}

// A light that is on is sent a temperature that it does not show. A light that
// takes a temperature while off (`whileOff`) is sent one when it is known to be
// off as well; a light of unknown power is sent nothing. The temperature that
// the device shows is not sent again. The device's own state is the only record
// of that: a remembered value goes stale when the light turns off or changes
// outside HomeKit. A bulb whose range is narrower than the characteristic's
// clamps a temperature to its own limit and never shows the one asked for, so a
// temperature that it showed the same value for twice is left alone until
// something changes what it shows.
export function shouldPublishAdaptiveTemperature(
  state: HomeKitState,
  temperature: number,
  last?: AdaptiveRequest,
  whileOff = false,
): boolean {
  return (
    (state.on === true || (whileOff && state.on === false)) &&
    state.color_temp !== temperature &&
    !(
      last?.temperature === temperature &&
      typeof last.shown === "number" &&
      last.shown === state.color_temp
    )
  );
}

// A bulb that is off ignores moveToColorTemp unless the command carries the
// "execute if off" option, and then stores the temperature and stays off.
// Zigbee2MQTT does not reflect a raw command in its state.
export function zigbeeOffTemperatureMessage(
  temperature: number,
): Record<string, unknown> {
  return {
    command: {
      cluster: "lightingColorCtrl",
      command: "moveToColorTemp",
      payload: {
        colortemp: temperature,
        transtime: 0,
        optionsMask: 1,
        optionsOverride: 1,
      },
    },
  };
}

export const ADAPTIVE_TRANSITION_SECONDS = 5;

// The controller updates a lit light about once a minute, and a switch's
// brightness reaches HomeKit 3 s late, so a temperature that steps is visible;
// a fade makes the shift gradual.
export function fadeTemperature(
  message: Record<string, unknown>,
): Record<string, unknown> {
  return "state" in message ||
    "brightness" in message ||
    !("color_temp" in message)
    ? message
    : { ...message, transition: ADAPTIVE_TRANSITION_SECONDS };
}

// Zigbee2MQTT and WLED turn a light on for a brightness above zero, so a write
// that gives one and no power state turns a light on as On does.
function setsPositiveBrightness(payload: Record<string, unknown>): boolean {
  return (
    !("on" in payload) &&
    typeof payload.brightness === "number" &&
    payload.brightness > 0
  );
}

// Whether a write turns on a light that is not on. A light of unknown state
// counts as off.
export function turnsLightOn(
  payload: Record<string, unknown>,
  state: HomeKitState,
): boolean {
  return (
    state.on !== true &&
    (payload.on === true || setsPositiveBrightness(payload))
  );
}

// The power and temperature that a write gives a light. They stand in for the
// cached state until the device has had time to report them: a light just
// turned off must not be sent a temperature, and one just turned on must be.
export function writtenState(payload: Record<string, unknown>): HomeKitState {
  const { on, color_temp: colorTemp } = payload;
  return {
    ...(typeof on === "boolean"
      ? { on }
      : setsPositiveBrightness(payload)
        ? { on: true }
        : payload.brightness === 0
          ? { on: false }
          : {}),
    ...(typeof colorTemp === "number" ? { color_temp: colorTemp } : {}),
  };
}

// A write that turns a light on and asks for no color or temperature of its own
// gets the temperature that Adaptive Lighting last asked for, because the light
// was not sent it while off. A light that is already on has it, and a change of
// its Brightness brings a new one. Returns `payload` itself when nothing is
// added.
export function withAdaptiveTemperature(
  payload: Record<string, unknown>,
  temperature: number | undefined,
  active: boolean,
  state: HomeKitState,
): Record<string, unknown> {
  return !active ||
    temperature === undefined ||
    !turnsLightOn(payload, state) ||
    "hue" in payload ||
    "saturation" in payload ||
    "color_temp" in payload
    ? payload
    : { ...payload, color_temp: temperature };
}

// Siri's white while Adaptive Lighting is on is its temperature, sent even to
// a light that seems to show it already: a light with white strips reports a
// color as the minimum temperature, where Adaptive Lighting may be at midday.
export function withAdaptiveWhite(
  payload: Record<string, unknown>,
  temperature: number | undefined,
  active: boolean,
): Record<string, unknown> {
  if (!active || temperature === undefined || !isSiriWhite(payload))
    return payload;
  const white: Record<string, unknown> = {
    ...payload,
    color_temp: temperature,
  };
  delete white.hue;
  delete white.saturation;
  return white;
}

// A color set at the device or in Zigbee2MQTT ends Adaptive Lighting, as a
// color written by a controller does. A light that shows a color reports the
// minimum ColorTemperature, and a white at the minimum, where Adaptive Lighting
// clamps at midday, reports the hue and saturation of that temperature. A
// light with white strips reports the white at its end without a lit w channel
// as a color, unless the bridge remembers writing it.
export function showsColor(
  state: HomeKitState,
  device: WledLight & { capabilities: readonly Capability[] },
): boolean {
  const [minimum] = colorTempRange(device);
  if (
    !device.capabilities.includes("color_hs") ||
    state.color_temp === undefined ||
    state.color_temp > minimum
  )
    return false;
  const white = colorTempToHueSaturation(minimum);
  const unremembered = wledUnrememberedWhite(device);
  const isHueSaturation = (hue: number, saturation: number) =>
    state.hue === hue && state.saturation === saturation;
  return !(
    isHueSaturation(Math.round(white.hue), Math.round(white.saturation)) ||
    (unremembered && isHueSaturation(unremembered.hue, unremembered.saturation))
  );
}
