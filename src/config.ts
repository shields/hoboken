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

import { readFileSync } from "node:fs";
import { parse as parseLegacyURL } from "node:url";
import { parseDocument } from "yaml";
import {
  COLOR_TEMP_MAX,
  COLOR_TEMP_MIN,
  type ColorTempPoint,
  colorTempRange,
} from "./convert.ts";
import {
  heatedBeddingIdentity,
  heatedBeddingTopics,
} from "./heated-bedding-profile.ts";
import { vacuumTopics, type VacuumConfig } from "./vacuum-profile.ts";
import { curtainIdentity } from "./curtain-profile.ts";
import { tucsonTopic } from "./tucson-profile.ts";
import type { CurtainConfig } from "./curtain-source.ts";
import type { TucsonEndpointConfig } from "./tucson-source.ts";
import type {
  HeatedBeddingConfig,
  HeatedBeddingGroupConfig,
  HeatedBeddingZoneConfig,
} from "./heated-bedding-source.ts";

export type Capability =
  "on_off" | "brightness" | "color_temp" | "color_hs" | "fan" | "fan_speed";
export type DeviceType = "z2m" | "wled";

const VALID_CAPABILITIES = new Set<Capability>([
  "on_off",
  "brightness",
  "color_temp",
  "color_hs",
  "fan",
  "fan_speed",
]);

const LIGHT_CAPABILITIES = new Set<Capability>([
  "on_off",
  "brightness",
  "color_temp",
  "color_hs",
]);

const FAN_CAPABILITIES = new Set<Capability>(["fan", "fan_speed"]);

const VALID_DEVICE_TYPES = new Set<DeviceType>(["z2m", "wled"]);

export interface SceneConfig {
  name: string;
  id: number;
}

// The color temperature, in kelvins, of the white strip on each channel of a
// WLED device's white segments.
export interface WhiteChannels {
  r: number;
  g: number;
  b: number;
  w: number;
}

export interface DeviceConfig {
  name: string;
  type: DeviceType;
  topic: string;
  capabilities: Capability[];
  whiteColorTemp?: number;
  colorTempCalibration?: ColorTempPoint[];
  colorSegments?: number[];
  whiteSegments?: number[];
  whiteChannels?: WhiteChannels;
  gamma?: number;
  scenes?: SceneConfig[];
}

export interface BridgeConfig {
  name: string;
  mac: string;
  pincode: string;
  port: number;
  bind?: string;
}

export interface MqttConfig {
  url: string;
  username?: string;
  passwordFile?: string;
}

export interface MQTTCredentials {
  username: string;
  password: string;
}

export interface MetricsConfig {
  port: number;
  bind?: string;
}

export interface Config {
  bridge: BridgeConfig;
  mqtt: MqttConfig;
  devices: DeviceConfig[];
  heatedBedding?: HeatedBeddingConfig[];
  curtains?: CurtainConfig[];
  vacuums?: VacuumConfig[];
  metrics?: MetricsConfig;
}

// An MQTT string, such as the username or password in a CONNECT packet, carries
// a two-byte length.
const MQTT_STRING_MAX_BYTES = 65535;
// A key missing from its allowlist is rejected as unknown, so the type demands
// every key of the interface.
type Fields<T> = Record<keyof T, true>;
const CONFIG_FIELDS: Fields<Config> = {
  bridge: true,
  mqtt: true,
  devices: true,
  heatedBedding: true,
  curtains: true,
  vacuums: true,
  metrics: true,
};
const BRIDGE_FIELDS: Fields<BridgeConfig> = {
  name: true,
  mac: true,
  pincode: true,
  port: true,
  bind: true,
};
const MQTT_FIELDS: Fields<MqttConfig> = {
  url: true,
  username: true,
  passwordFile: true,
};
const METRICS_FIELDS: Fields<MetricsConfig> = { port: true, bind: true };
const DEVICE_FIELDS: Fields<DeviceConfig> = {
  name: true,
  type: true,
  topic: true,
  capabilities: true,
  whiteColorTemp: true,
  colorTempCalibration: true,
  colorSegments: true,
  whiteSegments: true,
  whiteChannels: true,
  gamma: true,
  scenes: true,
};
const COLOR_TEMP_POINT_FIELDS: Fields<ColorTempPoint> = {
  sent: true,
  kelvins: true,
};
const WHITE_CHANNEL_FIELDS: Fields<WhiteChannels> = {
  r: true,
  g: true,
  b: true,
  w: true,
};
const KELVINS_MIN = 1000;
const KELVINS_MAX = 20000;
// WLED has at most 32 segments.
const WLED_SEGMENT_MAX = 31;
const SCENE_FIELDS: Fields<SceneConfig> = { name: true, id: true };
const HEATED_BEDDING_FIELDS: Fields<
  HeatedBeddingZoneConfig & HeatedBeddingGroupConfig
> = {
  name: true,
  prefix: true,
  controller: true,
  zone: true,
  zones: true,
};
const VACUUM_FIELDS: Fields<VacuumConfig> = {
  name: true,
  device: true,
  prefix: true,
};
const CURTAIN_FIELDS: Fields<CurtainConfig> = {
  name: true,
  prefix: true,
  controller: true,
};
const TUCSON_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;
const MAC_RE = /^[\dA-Fa-f]{2}(:[\dA-Fa-f]{2}){5}$/;
const PIN_RE = /^\d{3}-\d{2}-\d{3}$/;
// The schemes for which mqtt.js builds a Node.js stream. It connects over plain
// mqtt, never mqtts, for any other scheme, and rejects a URL without one.
const MQTT_URL_PROTOCOLS = new Set([
  "mqtt:",
  "mqtts:",
  "tcp:",
  "ssl:",
  "tls:",
  "ws:",
  "wss:",
]);
// mqtt.js writes the host of a ws or wss URL without its brackets, which no
// WebSocket accepts for an IPv6 address.
const WEBSOCKET_PROTOCOLS = new Set(["ws:", "wss:"]);

// The message omits values, which can be secrets. Callers run this before a
// section's required-field checks so that a misspelled required field is named
// rather than reported missing.
function rejectUnknownFields(
  section: string,
  value: object,
  allowed: Readonly<Record<string, true>>,
): void {
  const fields = Object.keys(allowed);
  const unknown = Object.keys(value).find((key) => !fields.includes(key));
  if (unknown !== undefined) {
    throw new Error(
      `${section}: unknown field ${JSON.stringify(unknown)}; supported fields are ${new Intl.ListFormat("en-US").format(fields)}`,
    );
  }
}

export function validateConfig(data: unknown): Config {
  if (typeof data !== "object" || data === null) {
    throw new Error("Config must be an object");
  }

  const obj = data as Record<string, unknown>;
  rejectUnknownFields("config", obj, CONFIG_FIELDS);

  if (typeof obj.bridge !== "object" || obj.bridge === null) {
    throw new Error("Missing required field: bridge");
  }

  const bridge = obj.bridge as Record<string, unknown>;
  rejectUnknownFields("bridge", bridge, BRIDGE_FIELDS);

  if (typeof bridge.name !== "string" || bridge.name.length === 0) {
    throw new Error("bridge.name must be a non-empty string");
  }
  if (typeof bridge.mac !== "string" || !MAC_RE.test(bridge.mac)) {
    throw new Error(
      "bridge.mac must be a MAC address (e.g. AA:BB:CC:DD:EE:FF)",
    );
  }
  if (typeof bridge.pincode !== "string" || !PIN_RE.test(bridge.pincode)) {
    throw new Error("bridge.pincode must match format XXX-XX-XXX");
  }
  if (
    typeof bridge.port !== "number" ||
    bridge.port <= 0 ||
    bridge.port > 65535 ||
    !Number.isInteger(bridge.port)
  ) {
    throw new Error("bridge.port must be an integer between 1 and 65535");
  }

  if (typeof obj.mqtt !== "object" || obj.mqtt === null) {
    throw new Error("Missing required field: mqtt");
  }

  const mqtt = obj.mqtt as Record<string, unknown>;
  if ("password" in mqtt) {
    throw new Error("mqtt.password is not supported; use mqtt.passwordFile");
  }
  rejectUnknownFields("mqtt", mqtt, MQTT_FIELDS);

  if (typeof mqtt.url !== "string" || mqtt.url.length === 0) {
    throw new Error("mqtt.url must be a non-empty string");
  }
  const { hasUserinfo } = assertMQTTURL(mqtt.url);
  if (
    mqtt.username !== undefined &&
    (typeof mqtt.username !== "string" || mqtt.username.length === 0)
  ) {
    throw new Error("mqtt.username must be a non-empty string");
  }
  if (
    typeof mqtt.username === "string" &&
    Buffer.byteLength(mqtt.username) > MQTT_STRING_MAX_BYTES
  ) {
    throw new Error(
      `mqtt.username must be at most ${String(MQTT_STRING_MAX_BYTES)} bytes`,
    );
  }
  if (
    mqtt.passwordFile !== undefined &&
    (typeof mqtt.passwordFile !== "string" || mqtt.passwordFile.length === 0)
  ) {
    throw new Error("mqtt.passwordFile must be a non-empty string");
  }
  if (mqtt.username !== undefined && hasUserinfo) {
    throw new Error(
      "mqtt.username cannot be combined with credentials in mqtt.url; use one or the other",
    );
  }

  const heatedBedding =
    obj.heatedBedding === undefined
      ? undefined
      : validateHeatedBedding(obj.heatedBedding);
  const curtains =
    obj.curtains === undefined ? undefined : validateCurtains(obj.curtains);
  const vacuums =
    obj.vacuums === undefined ? undefined : validateVacuums(obj.vacuums);
  const hasEndpoints =
    (heatedBedding?.length ?? 0) +
      (curtains?.length ?? 0) +
      (vacuums?.length ?? 0) >
    0;
  const rawDevices =
    obj.devices === undefined && hasEndpoints ? [] : obj.devices;
  if (
    !Array.isArray(rawDevices) ||
    (rawDevices.length === 0 && !hasEndpoints)
  ) {
    throw new Error("devices must be a non-empty array");
  }

  const devices = rawDevices.map((d: unknown, i: number) =>
    validateDevice(d, i),
  );
  if (hasEndpoints)
    validateEndpointTopics(
      devices,
      heatedBedding ?? [],
      curtains ?? [],
      vacuums ?? [],
    );

  const topics = new Set<string>();
  for (const device of devices) {
    if (topics.has(device.topic)) {
      throw new Error(`duplicate device topic "${device.topic}"`);
    }
    topics.add(device.topic);
  }

  // WLED devices subscribe to the derived sub-topics `${topic}/g` and
  // `${topic}/c`, which the bridge router resolves before raw device topics.
  // If another device's topic equals one of them, that device's messages are
  // silently routed to the WLED device instead, so reject the collision.
  for (const device of devices) {
    if (device.type !== "wled") continue;
    const gTopic = `${device.topic}/g`;
    const cTopic = `${device.topic}/c`;
    if (topics.has(gTopic)) {
      throw new Error(
        `WLED device "${device.topic}" sub-topic "${gTopic}" collides with another device topic`,
      );
    }
    if (topics.has(cTopic)) {
      throw new Error(
        `WLED device "${device.topic}" sub-topic "${cTopic}" collides with another device topic`,
      );
    }
  }

  if (bridge.bind !== undefined && typeof bridge.bind !== "string") {
    throw new Error("bridge.bind must be a string (interface name or IP)");
  }

  let metrics: MetricsConfig | undefined;
  if (obj.metrics !== undefined) {
    if (typeof obj.metrics !== "object" || obj.metrics === null) {
      throw new Error("metrics must be an object");
    }
    const m = obj.metrics as Record<string, unknown>;
    rejectUnknownFields("metrics", m, METRICS_FIELDS);
    if (
      typeof m.port !== "number" ||
      !Number.isInteger(m.port) ||
      m.port < 1 ||
      m.port > 65535
    ) {
      throw new Error("metrics.port must be an integer between 1 and 65535");
    }
    if (m.bind !== undefined && typeof m.bind !== "string") {
      throw new Error("metrics.bind must be a string (IP address or hostname)");
    }
    metrics = {
      port: m.port,
      ...(typeof m.bind === "string" ? { bind: m.bind } : {}),
    };
  }

  return {
    bridge: {
      name: bridge.name,
      mac: bridge.mac.toUpperCase(),
      pincode: bridge.pincode,
      port: bridge.port,
      ...(typeof bridge.bind === "string" ? { bind: bridge.bind } : {}),
    },
    mqtt: {
      url: mqtt.url,
      ...(typeof mqtt.username === "string" ? { username: mqtt.username } : {}),
      ...(typeof mqtt.passwordFile === "string"
        ? { passwordFile: mqtt.passwordFile }
        : {}),
    },
    devices,
    ...(heatedBedding ? { heatedBedding } : {}),
    ...(curtains ? { curtains } : {}),
    ...(vacuums ? { vacuums } : {}),
    ...(metrics ? { metrics } : {}),
  };
}

function validateEntries<T>(
  data: unknown,
  field: string,
  fields: Readonly<Record<string, true>>,
  validate: (value: Record<string, unknown>, label: string) => T,
): T[] {
  if (!Array.isArray(data)) throw new TypeError(`${field} must be an array`);
  return data.map((entry: unknown, index: number) => {
    const label = `${field}[${String(index)}]`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new TypeError(`${label} must be an object`);
    }
    const value = entry as Record<string, unknown>;
    rejectUnknownFields(label, value, fields);
    return validate(value, label);
  });
}

function displayName(name: unknown, label: string): string {
  if (
    typeof name !== "string" ||
    name.trim().length === 0 ||
    name.length > 256 ||
    name.includes("\0")
  )
    throw new Error(
      `${label}.name must be a non-empty display name of at most 256 characters`,
    );
  return name;
}

function validateVacuums(data: unknown): VacuumConfig[] {
  const devices = new Set<string>();
  return validateEntries(data, "vacuums", VACUUM_FIELDS, (value, label) => {
    const name = displayName(value.name, label);
    const prefix = value.prefix === undefined ? "rockville" : value.prefix;
    if (typeof prefix !== "string" || !prefix || /[+#\s\0]/u.test(prefix))
      throw new Error(`${label}.prefix must be a Rockville topic prefix`);
    const device = value.device;
    if (typeof device !== "string" || !device || /[+/\s#\0]/u.test(device))
      throw new Error(`${label}.device must be a Rockville device name`);
    const config = { name, prefix, device };
    const { base } = vacuumTopics(config);
    if (devices.has(base))
      throw new Error(`${label}: duplicate vacuum "${base}"`);
    devices.add(base);
    return config;
  });
}

function validateEndpointBase(
  value: Record<string, unknown>,
  label: string,
): Pick<TucsonEndpointConfig, "name" | "prefix" | "controller"> {
  const name = displayName(value.name, label);
  if (
    typeof value.prefix !== "string" ||
    value.prefix.length > 256 ||
    !/^[a-z][a-z0-9_]*(\/[a-z][a-z0-9_]*)*$/.test(value.prefix)
  ) {
    throw new Error(`${label}.prefix must be a valid Tucson topic prefix`);
  }
  if (
    typeof value.controller !== "string" ||
    !TUCSON_NAME_RE.test(value.controller)
  ) {
    throw new Error(
      `${label}.controller must be a valid Tucson controller name`,
    );
  }
  return {
    name,
    prefix: value.prefix,
    controller: value.controller,
  };
}

function validateHeatedBedding(data: unknown): HeatedBeddingConfig[] {
  const identities = new Set<string>();
  const prefixes = new Map<string, string>();
  return validateEntries(
    data,
    "heatedBedding",
    HEATED_BEDDING_FIELDS,
    (value, label) => {
      const base = validateEndpointBase(value, label);
      if ((value.zone === undefined) === (value.zones === undefined)) {
        throw new Error(`${label}: exactly one of zone or zones is required`);
      }
      let result: HeatedBeddingConfig;
      if (value.zones === undefined) {
        if (
          typeof value.zone !== "string" ||
          !TUCSON_NAME_RE.test(value.zone)
        ) {
          throw new Error(`${label}.zone must be a valid Tucson zone name`);
        }
        result = { ...base, zone: value.zone };
      } else {
        if (!Array.isArray(value.zones) || value.zones.length < 2) {
          throw new Error(
            `${label}.zones must be an array of at least two Tucson zone names`,
          );
        }
        const zones = value.zones.map((zone: unknown, zoneIndex: number) => {
          if (typeof zone !== "string" || !TUCSON_NAME_RE.test(zone)) {
            throw new Error(
              `${label}.zones[${String(zoneIndex)}] must be a valid Tucson zone name`,
            );
          }
          return zone;
        });
        if (new Set(zones).size !== zones.length) {
          throw new Error(`${label}.zones must not repeat a zone`);
        }
        result = { ...base, zones };
      }
      const names = "zones" in result ? result.zones : [result.zone];
      if (result.controller === "bridge" || names.includes("availability")) {
        throw new Error(`${label}: reserved Tucson topic`);
      }
      const identity = heatedBeddingIdentity(result);
      if (identities.has(identity))
        throw new Error(`${label}: duplicate Tucson identity`);
      identities.add(identity);
      for (const zone of names) {
        const key = `${result.controller}/${zone}`;
        const known = prefixes.get(key);
        if (known !== undefined && known !== result.prefix) {
          throw new Error(
            `${label}: Tucson zone "${key}" is configured with more than one prefix`,
          );
        }
        prefixes.set(key, result.prefix);
      }
      return result;
    },
  );
}

function validateCurtains(data: unknown): CurtainConfig[] {
  const identities = new Set<string>();
  return validateEntries(data, "curtains", CURTAIN_FIELDS, (value, label) => {
    const curtain = validateEndpointBase(value, label);
    // A controller named "availability" would put its state on
    // <prefix>/availability, which the Tucson client reads as an availability
    // message, and one named "bridge" would put its availability on the
    // prefix's own <prefix>/bridge/availability route.
    if (
      curtain.controller === "bridge" ||
      curtain.controller === "availability"
    ) {
      throw new Error(`${label}: reserved Tucson topic`);
    }
    const identity = curtainIdentity(curtain);
    if (identities.has(identity))
      throw new Error(`${label}: duplicate Tucson identity`);
    identities.add(identity);
    return curtain;
  });
}

function validateEndpointTopics(
  devices: DeviceConfig[],
  heatedBedding: readonly HeatedBeddingConfig[],
  curtains: readonly CurtainConfig[],
  vacuums: readonly VacuumConfig[],
): void {
  const owners = new Map<string, string>();
  const claim = (route: string, owner: string): void => {
    const existing = owners.get(route);
    if (existing !== undefined && existing !== owner) {
      throw new Error(
        `MQTT topic "${route}" is used by both ${existing} and ${owner}`,
      );
    }
    owners.set(route, owner);
  };
  const claimPrefix = (prefix: string): void => {
    claim(`${prefix}/bridge/availability`, `prefix ${prefix}`);
    claim(`${prefix}/bridge/heartbeat`, `prefix ${prefix}`);
  };
  const claimEndpoint = (topic: string, owner: string): void => {
    for (const route of [
      topic,
      `${topic}/result`,
      `${topic}/set`,
      `${topic}/get`,
    ])
      claim(route, owner);
  };
  for (const entry of heatedBedding) {
    const { prefix, controller } = entry;
    claimPrefix(prefix);
    claim(
      `${prefix}/${controller}/availability`,
      `controller ${prefix}/${controller}`,
    );
    for (const topic of heatedBeddingTopics(entry))
      claimEndpoint(topic, `zone ${topic}`);
  }
  for (const curtain of curtains) {
    const topic = tucsonTopic(curtain);
    claimPrefix(curtain.prefix);
    claim(`${topic}/availability`, `curtain ${topic}`);
    claimEndpoint(topic, `curtain ${topic}`);
  }
  for (const vacuum of vacuums) {
    const { base, state, availability, bridgeAvailability, command } =
      vacuumTopics(vacuum);
    claim(bridgeAvailability, `Rockville bridge ${vacuum.prefix}`);
    for (const route of [state, availability, command])
      claim(route, `vacuum ${base}`);
  }
  for (const device of devices) {
    if (device.topic.includes("+") || device.topic.includes("#")) {
      throw new Error(
        "wildcard device topics cannot accompany configured endpoints",
      );
    }
    const routes =
      device.type === "wled"
        ? [
            device.topic,
            `${device.topic}/g`,
            `${device.topic}/c`,
            `${device.topic}/api`,
          ]
        : [
            device.topic,
            `${device.topic}/availability`,
            `${device.topic}/set`,
            `${device.topic}/get`,
          ];
    if (routes.some((topic) => owners.has(topic))) {
      throw new Error("device route collides with an endpoint topic");
    }
  }
}

function validateDevice(data: unknown, index: number): DeviceConfig {
  if (typeof data !== "object" || data === null) {
    throw new Error(`devices[${String(index)}] must be an object`);
  }

  const d = data as Record<string, unknown>;
  rejectUnknownFields(`devices[${String(index)}]`, d, DEVICE_FIELDS);

  if (typeof d.name !== "string" || d.name.length === 0) {
    throw new Error(
      `devices[${String(index)}].name must be a non-empty string`,
    );
  }
  const type: DeviceType =
    d.type === undefined ? "z2m" : (d.type as DeviceType);
  if (!VALID_DEVICE_TYPES.has(type)) {
    throw new Error(`devices[${String(index)}].type must be "z2m" or "wled"`);
  }

  if (typeof d.topic !== "string" || d.topic.length === 0) {
    throw new Error(
      `devices[${String(index)}].topic must be a non-empty string`,
    );
  }

  if (!Array.isArray(d.capabilities) || d.capabilities.length === 0) {
    throw new Error(
      `devices[${String(index)}].capabilities must be a non-empty array`,
    );
  }

  const seen = new Set<string>();
  for (const cap of d.capabilities) {
    if (!VALID_CAPABILITIES.has(cap as Capability)) {
      throw new Error(
        `devices[${String(index)}]: unknown capability "${String(cap)}"`,
      );
    }
    if (seen.has(cap as string)) {
      throw new Error(
        `devices[${String(index)}]: duplicate capability "${String(cap)}"`,
      );
    }
    seen.add(cap as string);
  }

  const capabilities = d.capabilities as Capability[];

  if (capabilities.includes("fan_speed") && !capabilities.includes("fan")) {
    throw new Error(`devices[${String(index)}]: fan_speed requires fan`);
  }

  const hasLight = capabilities.some((c) => LIGHT_CAPABILITIES.has(c));
  const hasFan = capabilities.some((c) => FAN_CAPABILITIES.has(c));
  if (hasLight && hasFan) {
    throw new Error(
      `devices[${String(index)}]: fan and light capabilities are mutually exclusive`,
    );
  }

  if (type === "wled" && hasFan) {
    throw new Error(
      `devices[${String(index)}]: fan capabilities are not supported for WLED devices`,
    );
  }

  const white = validateWhiteSegments(d, index, type);
  if (type === "wled" && capabilities.includes("color_temp") && !white) {
    throw new Error(
      `devices[${String(index)}]: color_temp on a WLED device requires whiteChannels`,
    );
  }

  const { whiteColorTemp } = d;
  if (whiteColorTemp !== undefined) {
    if (type === "wled" && !white) {
      throw new Error(
        `devices[${String(index)}]: whiteColorTemp on a WLED device requires whiteChannels`,
      );
    }
    if (!capabilities.includes("color_hs")) {
      throw new Error(
        `devices[${String(index)}]: whiteColorTemp requires color_hs`,
      );
    }
    if (
      typeof whiteColorTemp !== "number" ||
      !Number.isInteger(whiteColorTemp) ||
      whiteColorTemp < COLOR_TEMP_MIN ||
      whiteColorTemp > COLOR_TEMP_MAX
    ) {
      throw new Error(
        `devices[${String(index)}].whiteColorTemp must be an integer from ${String(COLOR_TEMP_MIN)} to ${String(COLOR_TEMP_MAX)} mireds`,
      );
    }
  }

  let scenes: SceneConfig[] | undefined;
  if (d.scenes !== undefined) {
    if (!Array.isArray(d.scenes)) {
      throw new TypeError(`devices[${String(index)}].scenes must be an array`);
    }
    if (type === "wled") {
      throw new Error(
        `devices[${String(index)}]: scenes are not supported for WLED devices`,
      );
    }
    scenes = d.scenes.map((s: unknown, si: number) =>
      validateScene(s, index, si),
    );
  }

  const colorTempCalibration = validateColorTempCalibration(
    d.colorTempCalibration,
    index,
    type,
    capabilities,
  );

  return {
    name: d.name,
    type,
    topic: d.topic,
    capabilities,
    ...(whiteColorTemp === undefined ? {} : { whiteColorTemp }),
    ...(colorTempCalibration ? { colorTempCalibration } : {}),
    ...white,
    ...(scenes ? { scenes } : {}),
  };
}

function validateColorTempCalibration(
  value: unknown,
  index: number,
  type: DeviceType,
  capabilities: readonly Capability[],
): ColorTempPoint[] | undefined {
  if (value === undefined) return undefined;
  const label = `devices[${String(index)}]`;
  if (type !== "z2m") {
    throw new Error(
      `${label}: colorTempCalibration is only supported for z2m devices`,
    );
  }
  if (!capabilities.includes("color_temp")) {
    throw new Error(`${label}: colorTempCalibration requires color_temp`);
  }
  if (capabilities.includes("color_hs")) {
    throw new Error(
      `${label}: colorTempCalibration is not supported with color_hs`,
    );
  }
  const field = `${label}.colorTempCalibration`;
  if (!Array.isArray(value) || value.length < 2) {
    throw new Error(`${field} must be an array of at least two points`);
  }
  const points = value.map((data: unknown, i) => {
    const point = `${field}[${String(i)}]`;
    if (typeof data !== "object" || data === null) {
      throw new Error(`${point} must be an object`);
    }
    rejectUnknownFields(point, data, COLOR_TEMP_POINT_FIELDS);
    const { sent, kelvins } = data as Record<string, unknown>;
    if (
      typeof sent !== "number" ||
      !Number.isInteger(sent) ||
      sent < 1 ||
      sent > 1000
    ) {
      throw new Error(`${point}.sent must be an integer from 1 to 1000 mireds`);
    }
    if (
      typeof kelvins !== "number" ||
      !(kelvins >= KELVINS_MIN && kelvins <= KELVINS_MAX)
    ) {
      throw new Error(
        `${point}.kelvins must be a number from ${String(KELVINS_MIN)} to ${String(KELVINS_MAX)}`,
      );
    }
    return { sent, kelvins };
  });
  for (const [i, point] of points.entries()) {
    const before = points[i - 1];
    if (
      before &&
      !(point.sent > before.sent && point.kelvins < before.kelvins)
    ) {
      throw new Error(
        `${field} must be in increasing order of sent and decreasing order of kelvins`,
      );
    }
  }
  checkColorTempRange(field, colorTempRange({ colorTempCalibration: points }));
  return points;
}

function checkColorTempRange(
  field: string,
  [cool, warm]: [number, number],
): void {
  if (cool < COLOR_TEMP_MIN || warm > COLOR_TEMP_MAX || cool >= warm) {
    throw new Error(
      `${field} must span at least one whole mired within ${String(COLOR_TEMP_MIN)} to ${String(COLOR_TEMP_MAX)} mireds, the range of ColorTemperature`,
    );
  }
}

function validateSegments(value: unknown, field: string): number[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some(
      (id) =>
        typeof id !== "number" ||
        !Number.isInteger(id) ||
        id < 0 ||
        id > WLED_SEGMENT_MAX,
    ) ||
    new Set(value).size !== value.length
  ) {
    throw new Error(
      `${field} must be a non-empty array of distinct segment ids from 0 to ${String(WLED_SEGMENT_MAX)}`,
    );
  }
  return value as number[];
}

// A WLED device whose white light comes from segments of its own: strips of
// two color temperatures on the channels of whiteSegments, and color from
// colorSegments.
function validateWhiteSegments(
  d: Record<string, unknown>,
  index: number,
  type: DeviceType,
): Pick<
  DeviceConfig,
  "colorSegments" | "whiteSegments" | "whiteChannels" | "gamma"
> | null {
  const label = `devices[${String(index)}]`;
  const fields = [
    "colorSegments",
    "whiteSegments",
    "whiteChannels",
    "gamma",
  ] as const;
  const present = fields.filter((field) => d[field] !== undefined);
  if (present.length === 0) return null;
  if (type !== "wled") {
    throw new Error(
      `${label}: ${String(present[0])} is only supported for WLED devices`,
    );
  }
  if (fields.slice(0, 3).some((field) => d[field] === undefined)) {
    throw new Error(
      `${label}: colorSegments, whiteSegments, and whiteChannels must be configured together`,
    );
  }

  const colorSegments = validateSegments(
    d.colorSegments,
    `${label}.colorSegments`,
  );
  const whiteSegments = validateSegments(
    d.whiteSegments,
    `${label}.whiteSegments`,
  );
  if (whiteSegments.some((id) => colorSegments.includes(id))) {
    throw new Error(
      `${label}: a segment cannot be in both colorSegments and whiteSegments`,
    );
  }

  const channels = d.whiteChannels;
  if (typeof channels !== "object" || channels === null) {
    throw new Error(`${label}.whiteChannels must be an object`);
  }
  rejectUnknownFields(`${label}.whiteChannels`, channels, WHITE_CHANNEL_FIELDS);
  const kelvins = Object.keys(WHITE_CHANNEL_FIELDS).map(
    (channel) => (channels as Record<string, unknown>)[channel],
  );
  if (
    kelvins.some(
      (k) => typeof k !== "number" || !(k >= KELVINS_MIN && k <= KELVINS_MAX),
    ) ||
    new Set(kelvins).size !== 2
  ) {
    throw new Error(
      `${label}.whiteChannels must give r, g, b, and w each one of two color temperatures from ${String(KELVINS_MIN)} to ${String(KELVINS_MAX)} kelvins`,
    );
  }

  checkColorTempRange(
    `${label}.whiteChannels`,
    colorTempRange({
      colorSegments,
      whiteSegments,
      whiteChannels: channels as WhiteChannels,
    }),
  );

  const { gamma } = d;
  if (
    gamma !== undefined &&
    (typeof gamma !== "number" || !(gamma >= 1 && gamma <= 3))
  ) {
    throw new Error(`${label}.gamma must be a number from 1 to 3`);
  }

  return {
    colorSegments,
    whiteSegments,
    whiteChannels: channels as WhiteChannels,
    ...(gamma === undefined ? {} : { gamma }),
  };
}

function validateScene(
  data: unknown,
  deviceIndex: number,
  sceneIndex: number,
): SceneConfig {
  if (typeof data !== "object" || data === null) {
    throw new Error(
      `devices[${String(deviceIndex)}].scenes[${String(sceneIndex)}] must be an object`,
    );
  }

  const s = data as Record<string, unknown>;
  rejectUnknownFields(
    `devices[${String(deviceIndex)}].scenes[${String(sceneIndex)}]`,
    s,
    SCENE_FIELDS,
  );

  if (typeof s.name !== "string" || s.name.length === 0) {
    throw new Error(
      `devices[${String(deviceIndex)}].scenes[${String(sceneIndex)}].name must be a non-empty string`,
    );
  }
  if (typeof s.id !== "number" || s.id <= 0 || !Number.isInteger(s.id)) {
    throw new Error(
      `devices[${String(deviceIndex)}].scenes[${String(sceneIndex)}].id must be a positive integer`,
    );
  }

  return { name: s.name, id: s.id };
}

// The parser's messages, for errors and for warnings such as an unresolved tag,
// quote the offending line, which can be an mqtt.url with a password in it. So
// does the conversion to JavaScript: an alias with no anchor throws its name,
// and a key that is a list or a mapping becomes a process warning and the
// unknown-field message. stringKeys makes such a key a parse error. The
// replacement error has no cause because Node prints the cause of an uncaught
// error.
function parseYAML(path: string, content: string): unknown {
  const document = parseDocument(content, { stringKeys: true });
  const [problem] = [...document.errors, ...document.warnings];
  if (problem) {
    const { line, col } = problem.linePos?.[0] ?? { line: 0, col: 0 };
    throw new Error(
      `${path}: invalid YAML (${problem.code} at line ${String(line)}, column ${String(col)})`,
    );
  }
  try {
    return document.toJS();
  } catch {
    throw new Error(`${path}: invalid YAML (alias error)`);
  }
}

export function loadConfig(path: string): Config {
  const content = readFileSync(path, "utf8");
  return validateConfig(parseYAML(path, content));
}

// The legacy parser can warn, or throw an error, that quotes the whole URL,
// userinfo included, and warns once per process that it is deprecated. Node
// makes noDeprecation read-only, and already true, under --no-deprecation.
function parseLegacy(url: string) {
  if (process.noDeprecation === true) return parseLegacyURL(url, true);
  const previous = process.noDeprecation;
  process.noDeprecation = true;
  try {
    return parseLegacyURL(url, true);
  } finally {
    if (previous === undefined) delete process.noDeprecation;
    else process.noDeprecation = previous;
  }
}

interface MQTTEndpoint {
  protocol: string;
  host: string;
  // mqtt.js takes the login from the URL when url.parse finds userinfo.
  hasUserinfo: boolean;
}

// mqtt.js parses with the legacy url.parse, so the URL is parsed that way and
// again as a WHATWG URL. Both must find the same host, which rejects what
// url.parse alone accepts: a port above 65535, and characters that it ends a
// host at and moves into the path. An "@" after the authority is refused too,
// because a "/", "?", or "#" in a password ends the authority early, and both
// parsers then read the username, or the part of the password after an "@", as
// the host: that cannot be told from a path, query, or fragment that holds an
// "@". A control character in the host is refused because the comparison cannot
// see it: WHATWG percent-encodes one in the host of a non-special scheme and
// strips a leading or trailing one from the whole URL. Neither the URL nor an
// error about it leaves this function.
function parseMQTTURL(url: string): MQTTEndpoint | undefined {
  try {
    const strict = new URL(url);
    const legacy = parseLegacy(url);
    const { protocol, host, hostname } = legacy;
    return protocol !== null &&
      MQTT_URL_PROTOCOLS.has(protocol) &&
      host !== null &&
      hostname !== null &&
      hostname !== "" &&
      Number(legacy.port ?? 1) >= 1 &&
      !(WEBSOCKET_PROTOCOLS.has(protocol) && hostname.includes(":")) &&
      !`${legacy.path ?? ""}${legacy.hash ?? ""}`.includes("@") &&
      !/\p{Cc}/u.test(host) &&
      new URL(`${protocol}//${host}`).host === strict.host.toLowerCase()
      ? { protocol, host, hasUserinfo: Boolean(legacy.auth) }
      : undefined;
  } catch {
    return undefined;
  }
}

export function isMQTTURL(url: string): boolean {
  return parseMQTTURL(url) !== undefined;
}

export function assertMQTTURL(url: string): MQTTEndpoint {
  const endpoint = parseMQTTURL(url);
  if (!endpoint) throw new Error("mqtt.url is not a valid MQTT URL");
  return endpoint;
}

// Only the scheme, host, and port, because the path, query, and fragment can
// carry a token.
export function displayMQTTURL(url: string): string {
  const endpoint = parseMQTTURL(url);
  return endpoint ? `${endpoint.protocol}//${endpoint.host}` : "(not shown)";
}

// Node and mqtt.js quote the URL, userinfo included, in the errors that they
// throw for a URL that they reject.
export function withoutErrorMessage<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error: unknown) {
    const failure: Error & { code?: string } = new Error(
      "MQTT client could not be started",
    );
    const code = (error as { code?: unknown } | null | undefined)?.code;
    if (typeof code === "string") failure.code = code;
    throw failure;
  }
}

function decodePasswordFile(bytes: Uint8Array): string {
  try {
    // TextDecoder drops a leading byte order mark unless ignoreBOM is set.
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error: unknown) {
    throw new Error("mqtt.passwordFile is not valid UTF-8", { cause: error });
  }
}

export function resolveMQTTCredentials(
  mqtt: MqttConfig,
): MQTTCredentials | undefined {
  const { username, passwordFile } = mqtt;
  if (username === undefined) {
    if (passwordFile !== undefined) {
      throw new Error("mqtt.passwordFile requires mqtt.username");
    }
    return undefined;
  }
  if (passwordFile === undefined) {
    throw new Error("mqtt.username requires mqtt.passwordFile");
  }
  const password = decodePasswordFile(readFileSync(passwordFile)).replace(
    /\r?\n$/,
    "",
  );
  if (password.length === 0) throw new Error("mqtt.passwordFile is empty");
  if (Buffer.byteLength(password) > MQTT_STRING_MAX_BYTES) {
    throw new Error(
      `mqtt.passwordFile must be at most ${String(MQTT_STRING_MAX_BYTES)} bytes`,
    );
  }
  return { username, password };
}

// mqtt.js lets userinfo in the broker URL replace the username and password
// options unless auth is empty.
export function credentialOptions(
  credentials: MQTTCredentials,
): MQTTCredentials & { auth: string } {
  return { ...credentials, auth: "" };
}
