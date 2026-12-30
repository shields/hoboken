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

import type { vacuumStatus } from "./vacuum-profile.ts";
import { curtainMotion, type CurtainState } from "./curtain-profile.ts";
import { createServer } from "node:http";
import type { Server, ServerResponse } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { Counter, Gauge, Registry, collectDefaultMetrics } from "prom-client";
import type { ActiveAdaptiveLightingTransition } from "@homebridge/hap-nodejs";
import {
  ADAPTIVE_TRANSITION_SECONDS,
  type AdaptiveRequest,
  isDailyLoop,
  knots,
  showsColor,
} from "./adaptive-lighting.ts";
import type { SavedSchedule } from "./adaptive-lighting-restore.ts";
import { BRIGHTNESS_SETTLE_MS } from "./brightness-hold.ts";
import { CONFIRMATION_MS, type Unconfirmed } from "./write-confirmation.ts";
import type { Capability, DeviceType } from "./config.ts";
import {
  aggregateHeatedBeddingStates,
  type HeatedBeddingSummary,
} from "./heated-bedding-profile.ts";
import type { UsableHeatedBeddingState } from "./heated-bedding-source.ts";
import {
  clampColorTemp,
  COLOR_TEMP_MAX,
  COLOR_TEMP_MIN,
  colorTempRange,
  DEFAULT_WHITE_COLOR_TEMP,
  type HomeKitState,
  type WledLight,
  wledBrightnessToHomeKit,
  wledRgb,
  wledToHomeKit,
  type Z2mLight,
  z2mBrightnessToHomeKit,
  z2mFanModeToHomeKit,
  z2mToHomeKit,
} from "./convert.ts";
import * as log from "./log.ts";

export interface Metrics {
  mqttConnected: Gauge;
  mqttMessagesReceived: Counter;
  mqttMessagesPublished: Counter;
  mqttErrors: Counter;
  devicesConfigured: Gauge;
  hapConnectionsActive: Gauge;
  hapPairVerify: Counter;
  devicesStateUnknown: Gauge;
  z2mGetRequestsTotal: Counter;
  dispose: () => void;
}

export function createMetrics(register: Registry): Metrics {
  // prom-client v15: collectDefaultMetrics() returns void (not a stop function).
  // It registers pull-based metrics whose collect() callbacks run on scrape; the
  // metrics are removed by register.clear() in dispose() below.
  collectDefaultMetrics({ register });

  const mqttConnected = new Gauge({
    name: "hoboken_mqtt_connected",
    help: "Whether the MQTT client is currently connected (1=connected, 0=disconnected)",
    registers: [register],
  });

  const mqttMessagesReceived = new Counter({
    name: "hoboken_mqtt_messages_received_total",
    help: "Total MQTT messages received from device topics",
    labelNames: ["device"] as const,
    registers: [register],
  });

  const mqttMessagesPublished = new Counter({
    name: "hoboken_mqtt_messages_published_total",
    help: "Total MQTT messages published",
    registers: [register],
  });

  const mqttErrors = new Counter({
    name: "hoboken_mqtt_errors_total",
    help: "Total MQTT errors",
    registers: [register],
  });

  const devicesConfigured = new Gauge({
    name: "hoboken_devices_configured",
    help: "Number of devices configured",
    registers: [register],
  });

  const hapConnectionsActive = new Gauge({
    name: "hoboken_hap_connections_active",
    help: "Number of active HAP connections from HomeKit controllers",
    registers: [register],
  });

  const hapPairVerify = new Counter({
    name: "hoboken_hap_pair_verify_total",
    help: "Total successful HAP pair-verify handshakes",
    registers: [register],
  });

  const devicesStateUnknown = new Gauge({
    name: "hoboken_devices_state_unknown",
    help: "Number of configured devices with no cached state",
    registers: [register],
  });

  const z2mGetRequestsTotal = new Counter({
    name: "hoboken_z2m_get_requests_total",
    help: "Total state request messages published to Z2M device /get topics",
    registers: [register],
  });

  return {
    mqttConnected,
    mqttMessagesReceived,
    mqttMessagesPublished,
    mqttErrors,
    devicesConfigured,
    hapConnectionsActive,
    hapPairVerify,
    devicesStateUnknown,
    z2mGetRequestsTotal,
    dispose() {
      register.clear();
    },
  };
}

export interface HapConnection {
  remoteAddress: string;
  authenticated: boolean;
}

export interface AdaptiveLightingStatus {
  active?: ActiveAdaptiveLightingTransition | undefined;
  saved?: SavedSchedule | undefined;
  homeKit: HomeKitState;
  target?: { temperature: number; at: number } | undefined;
  request?: AdaptiveRequest | undefined;
  sentWhileOff?: number | undefined;
  heldBrightness?: number | undefined;
  unconfirmed?: Unconfirmed | undefined;
}

export interface DeviceStatus {
  name: string;
  topic: string;
  type: DeviceType;
  capabilities: Capability[];
  scenes?: { name: string; id: number }[];
  light?: WledLight & Z2mLight;
  adaptiveLighting?: AdaptiveLightingStatus;
  requested?: Pick<HomeKitState, "on" | "brightness">;
  state: Record<string, unknown> | null;
  availability?: string;
}

export interface HeatedBeddingZoneStatus {
  topic: string;
  state: UsableHeatedBeddingState | null;
  pending: number;
}

export type HeatedBeddingStatus =
  | ({ name: string } & HeatedBeddingZoneStatus)
  | { name: string; zones: HeatedBeddingZoneStatus[] };

export interface StatusData {
  mqtt: {
    url: string;
    connections: {
      shared?: boolean;
      heatedBedding?: boolean;
      curtains?: boolean;
    };
  };
  hap: { connections: HapConnection[] };
  bridge: { name: string; version: string };
  devices: DeviceStatus[];
  vacuums?: ReturnType<typeof vacuumStatus>[];
  curtains?: {
    name: string;
    topic: string;
    state: CurtainState | null;
    pending: number;
  }[];
  heatedBedding?: HeatedBeddingStatus[];
}

export type GetStatusFn = () => StatusData;

export interface MetricsServer {
  server: Server;
  setReady: () => void;
  notifyStateChange: () => void;
  close: () => Promise<void>;
}

export interface MetricsServerOptions {
  heartbeatMs?: number;
}

export function startMetricsServer(
  port: number,
  register: Registry,
  // Keep test servers on loopback. startBridge supplies the deployment address.
  host = "127.0.0.1",
  getStatus?: GetStatusFn,
  options?: MetricsServerOptions,
): MetricsServer {
  let ready = false;
  const sseClients = new Set<ServerResponse>();
  const heartbeatMs = options?.heartbeatMs ?? 30000;

  const server = createServer((req, res) => {
    if (req.url === "/events" && req.method === "GET" && getStatus) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.flushHeaders();
      // No explicit error handler needed: Node's HTTP server catches response
      // stream errors internally. The req "close" event reliably fires on
      // disconnect and removes the client from sseClients.
      sendSseEvent(res, renderStatusContent(getStatus()));
      sseClients.add(res);
      req.on("close", () => {
        sseClients.delete(res);
      });
    } else if (req.url === "/" && req.method === "GET" && getStatus) {
      const html = renderStatusPage(getStatus());
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(html);
    } else if (req.url === "/healthz" && req.method === "GET") {
      res.writeHead(200);
      res.end("ok");
    } else if (req.url === "/readyz" && req.method === "GET") {
      res.writeHead(ready ? 200 : 503);
      res.end(ready ? "ok" : "not ready");
    } else if (req.url === "/metrics" && req.method === "GET") {
      void register
        .metrics()
        .then((body) => {
          res.writeHead(200, { "Content-Type": register.contentType });
          res.end(body);
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : "Unknown error";
          res.writeHead(500);
          res.end(message);
        });
    } else {
      res.writeHead(404);
      res.end("Not Found");
    }
  });

  const heartbeatInterval = setInterval(() => {
    for (const client of sseClients) {
      if (!client.destroyed) client.write(":heartbeat\n\n");
    }
  }, heartbeatMs);

  server.on("close", () => {
    clearInterval(heartbeatInterval);
  });

  // Fail fast: if the configured metrics port is unavailable, the process
  // should exit rather than silently running without observability.
  server.on("error", (err) => {
    log.error(`Metrics server error: ${err.message}`);
    // eslint-disable-next-line unicorn/no-process-exit -- fail-fast in async event handler
    process.exit(1);
  });

  server.listen(port, host, () => {
    const addr = server.address();
    const boundPort = typeof addr === "object" && addr ? addr.port : port;
    log.log(`Metrics server listening on ${host}:${String(boundPort)}`);
  });

  return {
    server,
    setReady: () => {
      ready = true;
    },
    notifyStateChange: () => {
      if (!getStatus || sseClients.size === 0) return;
      const content = renderStatusContent(getStatus());
      for (const client of sseClients) {
        sendSseEvent(client, content);
      }
    },
    close: () => {
      if (!server.listening) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        for (const client of sseClients) {
          client.destroy();
        }
        server.close((err?: Error) => {
          if (err) reject(err);
          else resolve();
        });
        server.closeAllConnections();
      });
    },
  };
}

// No res.writable guard needed: res.write() never throws — it returns false
// on a broken connection. The req "close" handler removes clients from
// sseClients, so stale entries are short-lived (one event loop tick at most).
//
// Split on every SSE line terminator (CR, LF, CRLF), not just LF: a lone CR
// embedded in a raw Z2M value would otherwise be sent inside a data: line and
// the client's EventSource parser would treat it as an early line break,
// truncating the payload. Prefixing each line keeps the HTML intact.
function sendSseEvent(res: ServerResponse, content: string): void {
  const lines = content.split(/\r\n|\r|\n/).map((line) => `data: ${line}`);
  res.write(`${lines.join("\n")}\n\n`);
}

function escapeHtml(str: string): string {
  return str
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

type HintPlacement = "key" | "value";

interface Hint {
  html: string;
  placement: HintPlacement;
}

function formatHint(
  key: string,
  value: unknown,
  capabilities: Capability[],
  device?: Pick<DeviceStatus, "state" | "light">,
): Hint | null {
  if (
    key === "brightness" &&
    typeof value === "number" &&
    capabilities.includes("brightness")
  ) {
    return {
      html: `<span class="hint">\u{2192} ${String(z2mBrightnessToHomeKit(value))}%</span>`,
      placement: "value",
    };
  }
  if (
    key === "bri" &&
    typeof value === "number" &&
    capabilities.includes("brightness")
  ) {
    return {
      html: `<span class="hint">\u{2192} ${String(wledBrightnessToHomeKit(value))}%</span>`,
      placement: "value",
    };
  }
  if (
    key === "color" &&
    typeof value === "object" &&
    value !== null &&
    "hue" in value &&
    "saturation" in value &&
    capabilities.includes("color_hs")
  ) {
    const h = (value as Record<string, unknown>).hue;
    const s = (value as Record<string, unknown>).saturation;
    if (typeof h !== "number" || typeof s !== "number") return null;
    return {
      html: `<span class="swatch" style="background:hsl(${String(h)},${String(s)}%,50%)"></span>`,
      placement: "key",
    };
  }
  if (
    key === "col" &&
    Array.isArray(value) &&
    value.length >= 3 &&
    capabilities.includes("color_hs")
  ) {
    const [r, g, b, w = 0] = value as unknown[];
    if (
      typeof r !== "number" ||
      typeof g !== "number" ||
      typeof b !== "number" ||
      typeof w !== "number"
    )
      return null;
    // The channels of a device with white strips are not red, green, and
    // blue, so its swatch is the color that HomeKit is given.
    const hk =
      device?.light?.whiteChannels && device.state
        ? wledToHomeKit(device.state, device.state, device.light)
        : undefined;
    return {
      html:
        hk?.hue === undefined || hk.saturation === undefined
          ? `<span class="swatch" style="background:rgb(${wledRgb(r, g, b, w).join(",")})"></span>`
          : `<span class="swatch" style="background:hsl(${String(hk.hue)},${String(hk.saturation)}%,50%)"></span>`,
      placement: "key",
    };
  }
  if (key === "fan_state" && typeof value === "string") {
    return {
      html: `<span class="hint">\u{2192} ${value === "ON" ? "active" : "inactive"}</span>`,
      placement: "value",
    };
  }
  if (key === "fan_mode" && typeof value === "string") {
    const fanHk = z2mFanModeToHomeKit(value);
    const parts: string[] = [];
    if (fanHk.rotation_speed !== undefined)
      parts.push(`${String(fanHk.rotation_speed)}%`);
    if (fanHk.target_fan_state === 1) parts.push("auto");
    if (parts.length === 0 && value === "on") parts.push("resume");
    if (parts.length > 0) {
      return {
        html: `<span class="hint">\u{2192} ${parts.join(", ")}</span>`,
        placement: "value",
      };
    }
  }
  if (key === "last_seen" && typeof value === "string") {
    const ms = Date.now() - new Date(value).getTime();
    if (!Number.isFinite(ms) || ms < 0) return null;
    return {
      html: `<span class="hint" data-ts="${escapeHtml(value)}">\u{2192} ${formatDuration(ms)} ago</span>`,
      placement: "value",
    };
  }
  return null;
}

function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${String(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${String(minutes)}m`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  if (hours < 24) {
    return remainingMinutes > 0
      ? `${String(hours)}h ${String(remainingMinutes)}m`
      : `${String(hours)}h`;
  }
  const days = Math.floor(hours / 24);
  const remainingHours = hours % 24;
  return remainingHours > 0
    ? `${String(days)}d ${String(remainingHours)}h`
    : `${String(days)}d`;
}

export function msUntilChange(elapsedMs: number): number {
  const seconds = Math.floor(elapsedMs / 1000);
  if (seconds < 60) return 1000 - (elapsedMs % 1000);
  const hours = Math.floor(seconds / 3600);
  return hours < 24
    ? 60000 - (elapsedMs % 60000)
    : 3_600_000 - (elapsedMs % 3_600_000);
}

function formatValue(v: unknown): string {
  if (typeof v === "string") return v;
  // JSON.stringify(undefined) yields the value `undefined`, not a string, which
  // would make the caller's escapeHtml throw; render it literally instead.
  if (v === undefined) return "undefined";
  return typeof v !== "object" || v === null || Array.isArray(v)
    ? JSON.stringify(v)
    : Object.entries(v as Record<string, unknown>)
        .map(([k, val]) => `${k}: ${JSON.stringify(val)}`)
        .join("\n");
}

function renderConnectionsList(connections: HapConnection[]): string {
  if (connections.length === 0) {
    return '<span class="na">none</span>';
  }
  const items = connections
    .map((c) => {
      const auth = c.authenticated
        ? '<span class="check">✓ authenticated</span>'
        : "<span>pairing</span>";
      return `<li><code>${escapeHtml(c.remoteAddress)}</code> ${auth}</li>`;
    })
    .join("");
  return `<ul class="conn-list">${items}</ul>`;
}

function kelvin(mireds: number): number {
  return Math.round(1_000_000 / mireds);
}

function temperature(mireds: number | undefined, stacked = false): string {
  if (mireds === undefined) return "—";
  const k = kelvin(mireds);
  if (!Number.isFinite(k) || k <= 0) return String(mireds);
  const raw = `(${String(mireds)} mireds)`;
  return `${String(k)} K ${stacked ? `<small>${raw}</small>` : raw}`;
}

interface HomeKitRow {
  capability: string;
  name: string;
  value: string;
}

function reportedState(
  state: Record<string, unknown>,
  capabilities: Capability[],
  type: DeviceType,
  light?: WledLight & Z2mLight,
): HomeKitState {
  switch (type) {
    case "z2m":
      return z2mToHomeKit(state, state, { ...light, capabilities });
    case "wled":
      return wledToHomeKit(state, state, light);
  }
}

function computeHomeKitValues(
  hk: HomeKitState,
  capabilities: Capability[],
): HomeKitRow[] {
  const rows: HomeKitRow[] = [];
  for (const cap of capabilities) {
    switch (cap) {
      case "on_off":
        rows.push({
          capability: "on_off",
          name: "On",
          value: hk.on === undefined ? "—" : String(hk.on),
        });
        break;
      case "brightness": {
        const b = hk.brightness;
        rows.push({
          capability: "brightness",
          name: "Brightness",
          value: typeof b === "number" ? `${String(b)}%` : "\u{2014}",
        });
        break;
      }
      case "color_temp": {
        const ct = hk.color_temp;
        const clamped = typeof ct === "number" ? clampColorTemp(ct) : undefined;
        rows.push({
          capability: "color_temp",
          name: "ColorTemperature",
          value: temperature(clamped),
        });
        break;
      }
      case "color_hs": {
        const h = hk.hue;
        const s = hk.saturation;
        rows.push(
          {
            capability: "color_hs",
            name: "Hue",
            value: typeof h === "number" ? `${String(h)}\u{B0}` : "\u{2014}",
          },
          {
            capability: "color_hs",
            name: "Saturation",
            value: typeof s === "number" ? `${String(s)}%` : "\u{2014}",
          },
        );
        break;
      }
      case "fan":
        rows.push({
          capability: "fan",
          name: "Active",
          value:
            hk.active === 1 ? "true" : hk.active === 0 ? "false" : "\u{2014}",
        });
        break;
      case "fan_speed": {
        const rs = hk.rotation_speed;
        const tfs = hk.target_fan_state;
        rows.push(
          {
            capability: "fan_speed",
            name: "RotationSpeed",
            value: typeof rs === "number" ? `${String(rs)}%` : "\u{2014}",
          },
          {
            capability: "fan_speed",
            name: "TargetFanState",
            value: tfs === 1 ? "AUTO" : tfs === 0 ? "MANUAL" : "\u{2014}",
          },
        );
        break;
      }
    }
  }
  return rows;
}

function renderHomeKitSection(
  state: HomeKitState | null,
  capabilities: Capability[],
  vtPrefix: string,
  offline: boolean,
): string {
  if (offline) {
    return `<div class="label">HomeKit</div>\n<span class="na">No Response</span>`;
  }
  if (state === null) {
    return `<div class="label">HomeKit</div>\n<span class="na">No state received</span>`;
  }
  const rows = computeHomeKitValues(state, capabilities);
  const rowsHtml = rows
    .map((r) => {
      const vtName = `${vtPrefix}-hk-${r.name}`;
      const valClass = r.value === "\u{2014}" ? ' class="na"' : "";
      return `<tr><td class="key">${escapeHtml(r.capability)}</td><td>${escapeHtml(r.name)}</td><td${valClass} data-vt="${vtName}">${escapeHtml(r.value)}</td></tr>`;
    })
    .join("");
  return `<div class="label">HomeKit</div>\n<table><tbody>${rowsHtml}</tbody></table>`;
}

function renderHeatedBeddingHomeKit(
  summary: HeatedBeddingSummary | null,
): string {
  return summary === null
    ? '<span class="na">No Response</span>'
    : `<table><tbody>${(
        [
          ["Active", String(Number(summary.power))],
          ["RotationSpeed", String(summary.heat_level * 10)],
          ["Preheat On", String(summary.preheat)],
        ] as const
      )
        .map(
          ([name, value]) =>
            `<tr><td class="key">${name}</td><td>${value}</td></tr>`,
        )
        .join("")}</tbody></table>`;
}

function renderTucsonState(zone: {
  topic: string;
  state: object | null;
  pending: number;
}): string {
  const rows =
    zone.state === null
      ? '<span class="na">No Response</span>'
      : `<table><tbody>${Object.entries(zone.state)
          .map(
            ([key, value]) =>
              `<tr><td class="key">${escapeHtml(key)}</td><td>${escapeHtml(formatValue(value))}</td></tr>`,
          )
          .join("")}</tbody></table>`;
  return `<div class="label">MQTT state <span class="topic">${escapeHtml(zone.topic)}</span></div>${rows}<div class="label">Pending callers: ${String(zone.pending)}</div>`;
}

interface AdaptiveLight {
  device: DeviceStatus;
  status: AdaptiveLightingStatus;
}

function utc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

function scheduleSeries({ device, status }: AdaptiveLight) {
  const schedule = status.active ?? status.saved?.schedule;
  if (!schedule) return;
  const { transitionStartMillis: start, brightnessAdjustmentRange: range } =
    schedule;
  const [cool, warm] = colorTempRange(device.light ?? {});
  const points = knots(schedule.transitionCurve).map(
    ({ time, temperature, factor }) => {
      const at = (brightness: number) =>
        Math.max(
          cool,
          Math.min(warm, Math.round(temperature + factor * brightness)),
        );
      return {
        time: start + time,
        temperature,
        factor,
        low: at(range.minBrightnessValue),
        high: at(range.maxBrightnessValue),
      };
    },
  );
  const end = points.at(-1)?.time ?? start;
  if (
    end <= start ||
    !Number.isFinite(new Date(start).getTime()) ||
    !Number.isFinite(new Date(end).getTime())
  )
    return;
  const target = status.active && status.target;
  const at = target && target.at - schedule.timeMillisOffset;
  return {
    name: device.name,
    start,
    end,
    points,
    cool,
    warm,
    range,
    active: !!status.active,
    target:
      target && at !== undefined && at >= start && at <= end
        ? { at, mireds: target.temperature }
        : undefined,
  };
}

function renderSchedule(lights: AdaptiveLight[]): string {
  const series = lights.map(scheduleSeries).filter((s) => s !== undefined);
  const active = series.filter((s) => s.active);
  const plotted = active.length
    ? active
    : series.toSorted((a, b) => b.start - a.start).slice(0, 1);
  const first = plotted[0];
  if (!first) return '<p class="label">No schedule to plot</p>';
  const start = Math.min(...plotted.map((s) => s.start));
  const end = Math.max(...plotted.map((s) => s.end));
  const x = (ms: number) => (ms - start) / (end - start);
  const targets = plotted.flatMap(({ name, target }) =>
    target ? [{ name, ...target }] : [],
  );
  const top =
    Math.ceil(
      Math.max(
        5000,
        ...plotted.flatMap((s) =>
          s.points.map((p) => kelvin(Math.min(p.low, p.high))),
        ),
        ...targets.map((t) => kelvin(t.mireds)),
      ) / 1000,
    ) * 1000;
  const span = top - 2000;
  const ticks = Array.from(
    { length: span / 1000 + 1 },
    (_, i) => top - 1000 * i,
  );
  const y = (mireds: number) => top - kelvin(mireds);
  const bands: string[] = [];
  const lines: string[] = [];
  const limitKeys = new Set<string>();
  for (const { name, points, range, cool, warm } of plotted) {
    const label = escapeHtml(name);
    lines.push(
      `<g data-light="${label}" data-cool="${String(cool)}" data-warm="${String(warm)}">`,
    );
    const line = (level: "low" | "high") => {
      const brightness =
        level === "low" ? range.minBrightnessValue : range.maxBrightnessValue;
      const coords = points.map(
        (p) => `${String(1000 * x(p.time))},${String(y(p[level]))}`,
      );
      const holds = points.map((p, i) => {
        if (p[level] !== points[i + 1]?.[level]) return;
        if (p[level] === warm && warm < COLOR_TEMP_MAX) return "low";
        if (p[level] === cool && cool > COLOR_TEMP_MIN) return "high";
        return;
      });
      const segments = points.slice(0, -1).map((a, i) => {
        const hold = holds[i] ?? holds[i - 1] ?? holds[i + 1];
        if (!hold) return "solid";
        const b = points[i + 1];
        return level !== hold && a.low === a.high && b?.low === b?.high
          ? "skip"
          : "limit";
      });
      let from = 0;
      for (const [i, kind] of segments.entries()) {
        if (kind === segments[i + 1]) continue;
        if (kind !== "skip") {
          if (kind === "limit") limitKeys.add(`<i class="${level}"></i>`);
          const values = points
            .slice(from, i + 2)
            .map((p) => p.temperature + p.factor * brightness);
          lines.push(
            `<polyline points="${coords.slice(from, i + 2).join(" ")}" class="${kind} ${level}" data-brightness="${String(brightness)}" data-mireds="${values.join(",")}" vector-effect="non-scaling-stroke"/>`,
          );
        }
        from = i + 1;
      }
      return coords;
    };
    const high = line("high");
    const low = line("low");
    lines.push("</g>");
    bands.push(
      `<polygon points="${[...low, ...high.toReversed()].join(" ")}" fill="url(#band)"/>`,
    );
  }
  const markers = targets
    .map(
      ({ name, at, mireds }) =>
        `<i class="target" style="left:${String(100 * x(at))}%;top:${String((100 * y(mireds)) / span)}%" title="${escapeHtml(name)} · ${temperature(mireds)} · ${utc(at)} UTC"></i>`,
    )
    .join("");
  const latest = Math.max(...targets.map((t) => t.at));
  const times = [0, 1, 2, 3, 4]
    .map(
      (i) =>
        `<span>${utc(start + ((end - start) * i) / 4).slice(11, 16)}</span>`,
    )
    .join("");
  const brightness = (key: "minBrightnessValue" | "maxBrightnessValue") =>
    [...new Set(plotted.map((s) => `${String(s.range[key])}%`))].join(" / ");
  return `<div class="schedule-range">${active.length ? "" : `Saved · ${escapeHtml(first.name)} · `}${utc(start)} → ${utc(end)} UTC</div>
  <div class="schedule">
    <div class="scale">${ticks.map((k) => `<span>${String(k)} K</span>`).join("")}</div>
    <div class="plot" data-start="${String(start)}" data-end="${String(end)}">
      <svg viewBox="0 0 1000 ${String(span)}" preserveAspectRatio="none" role="img" aria-label="Adaptive Lighting schedules in kelvins, UTC">
        <linearGradient id="band" gradientUnits="userSpaceOnUse" x2="0" y1="${String(top - 5000)}" y2="${String(span)}"><stop stop-color="#88c8fa"/><stop offset=".55" stop-color="#ffe3a6"/><stop offset="1" stop-color="#f9a467"/></linearGradient>
        <path d="${ticks.map((k) => `M0 ${String(top - k)}H1000`).join("")}${[250, 500, 750].map((v) => `M${String(v)} 0V${String(span)}`).join("")}" stroke="var(--line)" vector-effect="non-scaling-stroke"/>
        <g class="bands">${bands.join("")}</g>${lines.join("")}
      </svg>
      ${markers ? `<i class="latest" style="left:${String(100 * x(latest))}%"></i>${markers}` : ""}
      <div class="reading" role="tooltip" hidden></div>
    </div>
    <div class="times">${times}</div>
  </div>
  <div class="legend"><span class="high">${brightness("maxBrightnessValue")} brightness</span><span class="low">${brightness("minBrightnessValue")} brightness</span>${limitKeys.size ? `<span class="limit-key">${[...limitKeys].join("")}Light limit</span>` : ""}${markers ? `<span>● Targets</span><span class="clock">Latest ${utc(latest).slice(11)} UTC</span>` : ""}</div>`;
}

function lightingFields(fields: Record<string, unknown>): string {
  return `<dl>${Object.entries(fields)
    .map(([name, value]) => {
      const text =
        value instanceof Date
          ? Number.isFinite(value.getTime())
            ? `<time datetime="${value.toISOString()}">${utc(value.getTime())} UTC</time>`
            : "—"
          : escapeHtml(formatValue(value ?? "—"));
      return `<dt>${escapeHtml(name)}</dt><dd>${text}</dd>`;
    })
    .join("")}</dl>`;
}

function scheduleDetails(
  name: string,
  schedule: ActiveAdaptiveLightingTransition,
): string {
  const { transitionCurve, ...settings } = schedule;
  const start = schedule.transitionStartMillis;
  const end = start + (knots(transitionCurve).at(-1)?.time ?? 0);
  const rows = transitionCurve
    .map(
      ({ transitionTime, duration, temperature, brightnessAdjustmentFactor }) =>
        [
          transitionTime,
          duration ?? "—",
          temperature,
          brightnessAdjustmentFactor,
        ]
          .map((value, i) => String(value).padStart(i < 2 ? 12 : 22))
          .join(" "),
    )
    .join("\n");
  return `<h4>${name}</h4>
    ${lightingFields({ Start: new Date(start), End: new Date(end), ...settings })}
    <h4>Transition curve · ${String(transitionCurve.length)} entries</h4>
    <pre>   Move (ms)    Hold (ms)    Temperature (mireds)     Adjustment per 1%\n${escapeHtml(rows)}</pre>`;
}

function reportedPower(
  device: DeviceStatus,
  reported: HomeKitState | null,
): string {
  if (device.availability === "offline") return "Offline";
  const fan = device.capabilities.includes("fan");
  const power = fan ? reported?.active : reported?.on;
  if (power === undefined) return "Unknown";
  if (!power) return "Off";
  return fan ? "Running" : "On";
}

function renderAdaptiveLight(
  { device, status }: AdaptiveLight,
  index: number,
): string {
  const { active, saved, target, homeKit } = status;
  const restored = active && active.transitionStartBuffer === saved?.restored;
  const source = active
    ? restored
      ? "Restored"
      : "Home hub"
    : saved
      ? "Saved schedule"
      : "No schedule";
  const range = colorTempRange(device.light ?? {});
  const schedule = active ?? saved?.schedule;
  const reported =
    device.state &&
    reportedState(device.state, device.capabilities, device.type, device.light);
  const reportedTemperature =
    reported &&
    showsColor(reported, { ...device.light, capabilities: device.capabilities })
      ? "color"
      : temperature(
          typeof reported?.color_temp === "number"
            ? reported.color_temp
            : undefined,
          true,
        );
  const power = reportedPower(device, reported);
  const brightness = homeKit.brightness;
  const white = device.capabilities.includes("color_hs");
  const savedState = saved
    ? isDailyLoop(knots(saved.schedule.transitionCurve))
      ? "Daily loop"
      : "Cannot restore"
    : "None";
  const fields = lightingFields({
    Mode: "Automatic",
    Device: device.type,
    Topic: device.topic,
    Capabilities: device.capabilities.join(", "),
    "Temperature range": `${String(kelvin(range[1]))}–${String(kelvin(range[0]))} K (${range.join("–")} mireds)`,
    "Siri’s white": white
      ? `${temperature(device.light?.whiteColorTemp ?? DEFAULT_WHITE_COLOR_TEMP)} without a restorable schedule`
      : "Unavailable",
    "Saved hub schedule": savedState,
    "Restored start buffer": saved?.restored,
    "Update interval":
      schedule && `${String(schedule.updateInterval / 1000)} s`,
    "Notification threshold":
      schedule && `${String(schedule.notifyIntervalThreshold / 1000)} s`,
    ...(device.type === "z2m"
      ? {
          "Fade while on": `${String(ADAPTIVE_TRANSITION_SECONDS)} s`,
          "Brightness settling": `${String(BRIGHTNESS_SETTLE_MS)} ms`,
          ...(device.light?.colorTempCalibration
            ? {
                "Color temperature calibration":
                  device.light.colorTempCalibration,
              }
            : {}),
        }
      : {
          "White channels (K)": device.light?.whiteChannels,
          "White segments": device.light?.whiteSegments,
          "Color segments": device.light?.colorSegments,
          Gamma: device.light?.gamma ?? 1,
        }),
    "HomeKit values": homeKit,
    "Last target": temperature(target?.temperature),
    "Calculated at": target && new Date(target.at),
    "Last request": temperature(status.request?.temperature),
    "Shown on retry": temperature(status.request?.shown),
    "Sent while off": temperature(status.sentWhileOff),
    "Held brightness (%)": status.heldBrightness,
    "Write confirmation": `${String(CONFIRMATION_MS)} ms`,
    "Unconfirmed writes":
      status.unconfirmed && JSON.stringify(status.unconfirmed),
  });
  const details = active ? scheduleDetails("Active schedule", active) : "";
  const savedDetails =
    saved && !isDeepStrictEqual(saved.schedule, active)
      ? scheduleDetails("Saved hub schedule", saved.schedule)
      : "";
  const id = `schedule-${String(index)}`;
  return `<tbody>
    <tr class="light">
      <th scope="row"><details id="${id}"><summary aria-controls="${id}-details">${escapeHtml(device.name)}</summary></details></th>
      <td><strong class="power ${power.toLowerCase()}">${power}</strong></td>
      <td class="brightness">${brightness === undefined ? "—" : `${String(brightness)}%`}</td>
      <td class="mode">${active ? "<b>Adaptive</b>" : "Inactive"}<small>${source}</small></td>
      <td class="target-temp">${temperature(active ? target?.temperature : undefined, true)}</td>
      <td class="reported">${reportedTemperature}</td>
    </tr>
    <tr class="settings" id="${id}-details"><td colspan="6">${fields}${details}${savedDetails}</td></tr>
  </tbody>`;
}

function renderAdaptiveLighting(data: StatusData): string {
  const lights = data.devices
    .flatMap((device) =>
      device.adaptiveLighting
        ? [{ device, status: device.adaptiveLighting }]
        : [],
    )
    .toSorted((a, b) => a.device.name.localeCompare(b.device.name));
  if (!lights.length) return "";
  const active = lights.filter(({ status }) => status.active).length;
  const cached =
    data.mqtt.connections.shared === false ? "<small>Cached</small>" : "";
  return `<section class="device lighting">
    <div class="lighting-head"><h2>Adaptive Lighting</h2><span>${String(active)} of ${String(lights.length)} adaptive</span></div>
    ${renderSchedule(lights)}
    <table class="overview" aria-label="Adaptive Lighting by light">
      <thead><tr><th scope="col">Light</th><th scope="col">Power</th><th scope="col">Brightness</th><th scope="col">Mode</th><th scope="col">Target</th><th scope="col">Reported${cached}</th></tr></thead>
      ${lights.map(renderAdaptiveLight).join("")}
    </table>
  </section>`;
}

interface DeviceRow {
  name: string;
  type: string;
  connection: keyof StatusData["mqtt"]["connections"];
  state: string;
  reported?: string | undefined;
  percent?: number | undefined;
  targetPercent?: number | undefined;
  targetPower?: boolean | undefined;
  timers?: string;
  note?: string;
  issue: string | undefined;
  details: string;
}

function deviceRow(device: DeviceStatus): DeviceRow {
  const vtPrefix = `v-${device.topic.replaceAll(/[^a-zA-Z0-9]/g, "-")}`;

  let scenesHtml = "";
  if (device.scenes?.length) {
    const items = device.scenes
      .map((s) => `<li>${escapeHtml(s.name)} (id: ${String(s.id)})</li>`)
      .join("");
    scenesHtml = `<div class="label">Scenes</div><ul>${items}</ul>`;
  }

  const { state, capabilities, type, light, requested } = device;
  const offline = device.availability === "offline";
  const hk = state && reportedState(state, capabilities, type, light);
  const homeKitHtml = renderHomeKitSection(hk, capabilities, vtPrefix, offline);

  let mqttStateHtml: string;
  if (state === null) {
    mqttStateHtml = '<span class="na">No state received</span>';
  } else {
    const rows = Object.entries(state)
      .map(([k, v]) => {
        // A calibrated light's color_temp is not the temperature it gives.
        const display =
          k === "color_temp" &&
          typeof v === "number" &&
          !light?.colorTempCalibration
            ? temperature(v)
            : formatValue(v);
        const hint = formatHint(k, v, capabilities, device);
        const keyHint = hint?.placement === "key" ? hint.html : "";
        const valueHint = hint?.placement === "value" ? hint.html : "";
        const vtName = `${vtPrefix}-${k.replaceAll(/[^a-zA-Z0-9]/g, "-")}`;
        return `<tr><td class="key">${escapeHtml(k)}${keyHint}</td><td data-vt="${vtName}">${escapeHtml(display)}${valueHint}</td></tr>`;
      })
      .join("");
    mqttStateHtml = rows
      ? `<table><tbody>${rows}</tbody></table>`
      : '<span class="na">Empty state</span>';
  }

  const availabilityHtml =
    device.availability === undefined
      ? ""
      : `<div class="label">Availability <span class="topic">${escapeHtml(device.topic)}/availability</span></div>${escapeHtml(device.availability)}`;

  const speed = capabilities.includes("fan_speed");
  const percent = speed
    ? hk?.rotation_speed
    : capabilities.includes("brightness")
      ? hk?.brightness
      : undefined;
  return {
    name: device.name,
    type,
    connection: "shared",
    state: reportedPower(device, hk),
    note: offline && state ? "Cached" : requested ? "Pending" : "",
    reported: speed && hk?.target_fan_state === 1 ? "Auto" : undefined,
    percent,
    targetPercent: requested?.brightness,
    targetPower: requested?.on,
    issue: offline
      ? "Offline"
      : state === null
        ? "No state received"
        : undefined,
    details: `${scenesHtml}${homeKitHtml}
        <div class="label">MQTT state <span class="topic">${escapeHtml(device.topic)}</span></div>
        ${mqttStateHtml}
        ${availabilityHtml}`,
  };
}

function gauge(value: number | undefined, target?: number): string {
  if (value === undefined) return "";
  const position = (n: number) => `${String(Math.max(0, Math.min(n, 100)))}%`;
  const marker =
    target === undefined ? "" : `<b style="left:${position(target)}"></b>`;
  return `<span class="gauge" aria-hidden="true"><i style="width:${position(value)}"></i>${marker}</span>`;
}

function beddingTimers({ state }: HeatedBeddingZoneStatus): string {
  if (!state) return "";
  const {
    power,
    preheat,
    preheat_remaining_seconds: preheatRemaining,
    remaining_seconds: remaining,
    auto_off_seconds: total,
  } = state;
  let timers = "";
  if (preheat && preheatRemaining !== null)
    timers += `<small>${formatDuration(preheatRemaining * 1000)} of preheat left</small>`;
  if (power && remaining !== null) {
    timers += `<small>${formatDuration(remaining * 1000)} to auto-off</small>`;
    if (total !== null) timers += gauge((100 * remaining) / total);
  }
  return timers;
}

function deviceRows(data: StatusData): DeviceRow[] {
  const devices = data.devices.map(deviceRow);
  for (const entry of data.heatedBedding ?? []) {
    const group = "zones" in entry;
    const zones = group ? entry.zones : [entry];
    const states = zones.map((zone) => zone.state);
    const summary = states.every((state) => state !== null)
      ? aggregateHeatedBeddingStates(states)
      : null;
    const reports = zones
      .map(
        (zone) => renderTucsonState(zone) + (group ? beddingTimers(zone) : ""),
      )
      .join("");
    devices.push({
      name: entry.name,
      type: group ? "heated bedding group" : "heated bedding",
      connection: "heatedBedding",
      state:
        summary === null
          ? "No Response"
          : summary.preheat
            ? "Preheating"
            : summary.power
              ? "On"
              : "Off",
      reported: summary ? `Level ${String(summary.heat_level)}/10` : undefined,
      percent: summary ? summary.heat_level * 10 : undefined,
      timers: group ? "" : beddingTimers(entry),
      issue: summary ? undefined : "No Response",
      note: zones.some((zone) => zone.pending > 0) ? "Pending" : "",
      details: `<div class="label">HomeKit</div>${renderHeatedBeddingHomeKit(summary)}${reports}`,
    });
  }

  for (const vacuum of data.vacuums ?? []) {
    const rows = (["state", "availability", "bridgeAvailability"] as const)
      .map(
        (key) =>
          `<tr><td class="key">${escapeHtml(vacuum.topics[key])}</td><td>${escapeHtml(vacuum[key] ?? "No report")}</td></tr>`,
      )
      .join("");
    const homeKit =
      vacuum.on === undefined
        ? '<span class="na">No Response</span>'
        : `<table><tbody><tr><td class="key">On</td><td>${String(vacuum.on)}</td></tr></tbody></table>`;
    const offline =
      vacuum.availability === "offline" ||
      vacuum.bridgeAvailability === "offline";
    const issue =
      vacuum.on === undefined
        ? offline
          ? "Offline"
          : "No Response"
        : undefined;
    devices.push({
      name: vacuum.name,
      type: "vacuum",
      connection: "shared",
      state: issue ?? (vacuum.on ? "Cleaning" : "Not cleaning"),
      reported: vacuum.state,
      note: offline && vacuum.state ? "Cached" : "",
      issue,
      details: `<div class="label">HomeKit</div>${homeKit}<div class="label">MQTT</div><table><tbody>${rows}</tbody></table>`,
    });
  }

  for (const curtain of data.curtains ?? []) {
    const { state } = curtain;
    const motion = state && curtainMotion(state);
    const homeKit =
      state === null
        ? '<span class="na">No Response</span>'
        : `<table><tbody>${[
            ["CurrentPosition", state.current_position],
            ["TargetPosition", state.target_position],
            ["PositionState", motion],
          ]
            .map(
              ([key, value]) =>
                `<tr><td class="key">${String(key)}</td><td>${String(value)}</td></tr>`,
            )
            .join("")}</tbody></table>`;
    devices.push({
      name: curtain.name,
      type: "curtain",
      connection: "curtains",
      state: motion
        ? motion.charAt(0).toUpperCase() + motion.slice(1)
        : "No Response",
      percent: state?.current_position,
      targetPercent: state?.target_position,
      note: [
        state?.motion === null && "Inferred",
        curtain.pending > 0 && "Pending",
      ]
        .filter(Boolean)
        .join(" · "),
      issue: state ? undefined : "No Response",
      details: `<div class="label">HomeKit</div>${homeKit}${renderTucsonState(curtain)}`,
    });
  }
  return devices;
}

function renderDevices(data: StatusData): string {
  const issues: string[] = [];
  const rows = deviceRows(data)
    .map((row, index) => ({ ...row, id: `device-${String(index)}` }))
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .map((row) => {
      const { id, state, issue, percent, targetPercent, targetPower } = row;
      const reported =
        row.reported ?? (percent === undefined ? "—" : `${String(percent)}%`);
      const target =
        [
          targetPower === undefined ? "" : targetPower ? "On" : "Off",
          targetPercent === undefined ? "" : `${String(targetPercent)}%`,
        ]
          .filter(Boolean)
          .join(" · ") || "—";
      const name = escapeHtml(row.name);
      const disconnected = data.mqtt.connections[row.connection] === false;
      if (issue && !disconnected) {
        issues.push(
          `<li><a id="link-${id}" href="#${id}">${name}</a><span>${issue}</span></li>`,
        );
      }
      const warning =
        disconnected || issue !== undefined || state === "Unknown";
      const annotation = disconnected && !issue ? "Cached" : row.note;
      const active = [
        "On",
        "Running",
        "Opening",
        "Closing",
        "Preheating",
        "Cleaning",
      ].includes(state);
      return `<tbody>
        <tr class="readout">
          <th scope="row"><details id="${id}"><summary aria-controls="${id}-details"><span>${name} <span class="type-badge">${escapeHtml(row.type)}</span></span></summary></details></th>
          <td data-vt="${id}-state"><strong class="power${warning ? " unknown" : active ? " on" : ""}">${state}</strong>${annotation ? `<small>${annotation}</small>` : ""}</td>
          <td data-vt="${id}-reported">${escapeHtml(reported)}${gauge(percent, targetPercent)}${row.timers ?? ""}</td>
          <td data-vt="${id}-target">${target}</td>
        </tr>
        <tr class="settings" id="${id}-details"><td colspan="4">${row.details}</td></tr>
      </tbody>`;
    })
    .join("");
  const count = issues.length;
  const attention = count
    ? `<section class="attention">
    <h2>${String(count)} ${count === 1 ? "device needs" : "devices need"} attention</h2>
    <ul>${issues.join("")}</ul>
  </section>`
    : "";
  return `${attention}
  <section class="device devices">
    <h2>Devices</h2>
    <table class="overview" aria-label="Devices">
      <thead><tr><th scope="col">Device</th><th scope="col">State</th><th scope="col">Reported</th><th scope="col">Target</th></tr></thead>
      ${rows}
    </table>
  </section>`;
}

function renderMQTTConnection(
  label: string,
  connected: boolean | undefined,
): string {
  if (connected === undefined) return "";
  return `<li>${label} ${connected ? '<span class="check">✓ connected</span>' : '<span class="err">disconnected</span>'}</li>`;
}

function renderStatusContent(data: StatusData): string {
  const { shared, heatedBedding, curtains } = data.mqtt.connections;
  return `<header><h1>${escapeHtml(data.bridge.name)}</h1>
<span class="version">Version ${escapeHtml(data.bridge.version)}</span></header>
<div class="status">
  <div>
    <h2>MQTT</h2>
    <code>${escapeHtml(data.mqtt.url)}</code>
    <ul class="conn-list">
      ${renderMQTTConnection("Shared", shared)}
      ${renderMQTTConnection("Heated bedding", heatedBedding)}
      ${renderMQTTConnection("Curtains", curtains)}
    </ul>
  </div>
  <div>
    <h2>HAP</h2>
    ${renderConnectionsList(data.hap.connections)}
  </div>
</div>
${renderDevices(data)}
${renderAdaptiveLighting(data)}`;
}

function renderStatusPage(data: StatusData): string {
  const content = renderStatusContent(data);

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(data.bridge.name)}</title>
<style>
  :root {
    color-scheme: light dark;
    --page: #eef2f5; --panel: #fff; --subtle: #f2f6f9; --line: #dbe3e9; --track: #d4dfe7;
    --ink: #182f43; --muted: #4c6275; --blue: #1269a2; --orange: #b75011;
    --ok: #11623f; --error: #b21d26;
    --warning: #804600; --warning-bg: #fff6e4; --warning-edge: #dca44e;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --page: #0c141c; --panel: #16222d; --subtle: #1e2e3c; --line: #334555; --track: #415565;
      --ink: #e1ebf3; --muted: #adbfce; --blue: #78c7ff; --orange: #ffad74;
      --ok: #7adeb5; --error: #ff928e;
      --warning: #ffd58e; --warning-bg: #332a1e; --warning-edge: #aa7b37;
    }
    .bands { opacity: 0.28; }
  }
  body { font-family: system-ui, sans-serif; font-variant-numeric: tabular-nums; max-width: 800px; margin: 0 auto; padding: 1rem; background: var(--page); color: var(--ink); overflow-wrap: anywhere; }
  header { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 0.25rem; margin-bottom: 1rem; }
  h1, h2 { margin: 0; font-size: 1.2rem; font-weight: 650; letter-spacing: -0.015em; }
  h1 { font-size: 1.65rem; letter-spacing: -0.03em; }
  :focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
  .version, .status code { color: var(--muted); font: 0.85rem monospace; }
  .status, .device, .attention { padding: 1rem; margin-bottom: 1rem; background: var(--panel); border-radius: 8px; border: 1px solid var(--line); }
  .status { display: grid; grid-template-columns: 1fr 1fr; gap: 1rem 2.5rem; }
  .status h2, .attention h2 { font-size: 0.95rem; }
  .status h2, .overview thead { letter-spacing: 0.05em; text-transform: uppercase; }
  .status .err { color: var(--error); font-weight: bold; }
  .conn-list, .attention ul { list-style: none; margin: 0.35rem 0 0; padding: 0; font-size: 0.875rem; }
  .conn-list li, .attention li { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 0 0.5rem; padding: 0.22rem 0; }
  .check { color: var(--ok); font-weight: 550; }
  .attention { background: var(--warning-bg); border-color: var(--warning-edge); border-left: 4px solid var(--warning-edge); color: var(--warning); }
  .attention a { color: inherit; text-underline-offset: 0.18em; font-weight: 500; }
  .attention a:hover { text-decoration-thickness: 2px; }
  .lighting-head, .legend { display: flex; flex-wrap: wrap; gap: 0.4rem 1rem; align-items: center; }
  .lighting-head span { color: var(--muted); font-size: 0.875rem; }
  .lighting-head span, .clock { margin-left: auto; }
  .schedule-range { font-size: 0.85rem; color: var(--muted); overflow-wrap: anywhere; }
  .schedule { display: grid; grid-template-columns: auto minmax(0,1fr); gap: 0.55rem 1rem; margin: 1.5rem 1.2rem 0.75rem 0; font-size: 0.78rem; text-align: right; color: var(--muted); }
  .scale, .times { display: flex; justify-content: space-between; }
  .scale { flex-direction: column; margin: -0.55rem 0; }
  .times { grid-column: 2; margin: 0 -1.4em; }
  .plot { position: relative; height: 9rem; cursor: crosshair; }
  .plot svg { display: block; width: 100%; height: 100%; overflow: visible; }
  .plot polyline { fill: none; stroke: currentColor; stroke-width: 2px; }
  .latest { position: absolute; top: 0; bottom: 0; border-left: 1px dashed var(--ink); }
  .target { position: absolute; transform: translate(-50%, -50%); width: 0.55rem; height: 0.55rem; border: 2px solid var(--panel); border-radius: 50%; background: var(--ink); }
  .legend { margin-bottom: 1rem; font-size: 0.82rem; color: var(--ink); }
  .legend span.high::before, .legend span.low::before, .limit-key i { content: ""; display: inline-block; width: 1.3em; vertical-align: middle; border-top: 3px solid currentColor; margin-right: 0.45em; }
  .solid.high, .legend span.high::before { color: var(--blue); }
  .solid.low, .legend span.low::before { color: var(--orange); }
  .limit.high, .limit-key .high { color: #5998c9; }
  .limit.low, .limit-key .low { color: #d67549; }
  .limit { stroke-dasharray: 0.1 4; stroke-linecap: round; }
  .limit-key i { border-top: 2px dotted currentColor; }
  .reading { position: absolute; z-index: 1; pointer-events: none; box-sizing: border-box; width: max-content; max-width: min(100%, 18rem); padding: 0.45rem 0.65rem; border-radius: 6px; background: var(--ink); color: var(--panel); text-align: left; line-height: 1.5; white-space: pre-line; overflow-wrap: anywhere; }
  .overview { table-layout: fixed; width: 100%; text-align: left; font: inherit; font-size: 0.925rem; margin-top: 0.75rem; }
  .overview thead { color: var(--muted); background: var(--subtle); font-size: 0.72rem; }
  .overview th, .overview > tbody > tr > td { padding: 0.65rem 0.4rem; border: 0; white-space: normal; }
  .devices thead th:first-child { width: 40%; }
  .devices thead th:nth-child(2) { width: 20%; }
  .devices thead th:last-child { width: 15%; }
  .devices thead th:nth-child(n+3), .readout td:nth-child(n+3) { text-align: right; }
  .readout td:nth-child(n+3) { font-weight: 600; }
  .readout td:last-child { color: var(--muted); }
  .devices thead th:last-child::before, .gauge b { content: ""; width: 3px; height: 0.8rem; background: var(--ink); }
  .devices thead th:last-child::before { display: inline-block; vertical-align: -0.1rem; margin-right: 0.35rem; }
  .gauge { display: block; position: relative; height: 0.32rem; margin: 0.3rem 0; background: var(--track); pointer-events: none; }
  .gauge i { display: block; height: 100%; background: var(--blue); }
  .gauge b { position: absolute; top: 50%; transform: translate(-50%, -50%); box-shadow: 0 0 0 1px var(--panel); }
  .readout:has(.unknown) .gauge i { background: var(--muted); }
  .settings .gauge { max-width: 12rem; }
  .lighting thead th:first-child { width: 26%; }
  .lighting thead th:nth-child(2) { width: 5rem; }
  .lighting thead th:nth-child(3), .brightness { text-align: center; }
  .light, .readout { position: relative; border-top: 1px solid var(--line); }
  .light:hover, .readout:hover, .readout:has(details[open]) { background: var(--subtle); }
  .overview summary { display: flex; align-items: center; gap: 0.7rem; cursor: pointer; font-size: 0.95rem; font-weight: 600; scroll-margin-top: 1rem; }
  .overview summary::-webkit-details-marker { display: none; }
  .overview summary::before { content: ""; flex: none; width: 0.4rem; height: 0.4rem; border: solid var(--muted); border-width: 0 2px 2px 0; transform: rotate(-45deg); }
  .overview summary::after { content: ""; position: absolute; inset: 0; }
  .overview details[open] summary::before { transform: rotate(45deg); }
  .overview > tbody:not(:has(details[open])) .settings { display: none; }
  .overview small { display: block; color: var(--muted); font-size: 0.78rem; font-weight: 450; margin-top: 0.1rem; }
  .power { display: inline-flex; gap: 0.35rem; align-items: center; padding: 0.2rem 0.45rem; border-radius: 4px; font-size: 0.82rem; font-weight: 600; color: var(--muted); background: var(--subtle); }
  .power.on { color: var(--blue); }
  .power::before { content: ""; flex: none; width: 0.42rem; height: 0.42rem; border: 1px solid; border-radius: 50%; }
  .power.on::before { background: currentColor; }
  .power.offline, .power.unknown { color: var(--warning); background: var(--warning-bg); }
  .power.offline::before, .power.unknown::before { display: none; }
  .mode b { color: var(--blue); }
  .lighting dl { display: grid; grid-template-columns: minmax(0, 14rem) minmax(0, 1fr); font-size: 0.85rem; overflow-wrap: anywhere; }
  .lighting dt, .lighting dd { padding: 0.22rem 0; margin: 0; border-bottom: 1px solid var(--line); }
  .lighting dt { color: var(--muted); padding-right: 0.5rem; }
  .lighting dd, .lighting pre { font: 0.85rem monospace; white-space: pre-wrap; }
  .lighting pre { white-space: pre; overflow: auto; padding: 0.5rem; background: var(--subtle); line-height: 1.5; }
  @media (max-width: 680px) {
    body { padding: 0.5rem; }
    .status, .device, .attention { padding: 0.75rem; }
    .status { grid-template-columns: 1fr; }
    .overview thead { font-size: 0.68rem; letter-spacing: 0.02em; }
    .devices thead th:last-child::before { margin-right: 0.2rem; }
    .overview, .overview thead, .overview > tbody, .settings, .settings > td { display: block; }
    .devices thead tr, .readout { display: grid; grid-template-columns: 48% 31% 21%; align-items: center; padding: 0.4rem 0; }
    .devices thead th:nth-child(n) { width: auto; }
    .devices thead th:nth-child(2) { position: absolute; clip-path: inset(50%); }
    .readout td:nth-child(2) { grid-column: 1; padding-left: 1.2rem; }
    .readout td:nth-child(3) { grid-column: 2; grid-row: 1 / 3; }
    .readout td:nth-child(4) { grid-column: 3; grid-row: 1 / 3; }
    .readout .type-badge { display: block; width: fit-content; margin: 0.2rem 0; }
    .lighting thead tr, .light { display: grid; grid-template-columns: auto 1fr 28% 28%; align-items: center; padding: 0.45rem 0; }
    .overview th, .overview > tbody > tr > td { padding: 0.15rem 0.2rem; }
    .lighting thead th:first-child, .light th, .light .mode { grid-column: 1 / 3; width: auto; }
    .lighting thead th:nth-child(n+2):nth-child(-n+4) { position: absolute; clip-path: inset(50%); }
    .light .target-temp { grid-column: 3; grid-row: 1 / 4; }
    .light .reported { grid-column: 4; grid-row: 1 / 4; }
    .light .brightness { text-align: left; }
    .light small { font-size: 0.73rem; }
    .light .mode { font-size: 0.8rem; }
    .legend { justify-content: space-between; gap: 0.4rem; }
    .clock { margin: 0; }
    .lighting dl { grid-template-columns: 40% 60%; }
    .times span:nth-child(even) { visibility: hidden; }
  }
  .topic { font-weight: normal; font-family: monospace; color: var(--muted); font-size: 0.85em; margin-left: 0.4em; }
  .type-badge { display: inline-block; font-size: 0.75rem; font-weight: normal; color: var(--muted); background: var(--subtle); padding: 0.05em 0.4em; border-radius: 3px; vertical-align: middle; margin-left: 0.3em; }
  .label { font-weight: bold; margin-top: 0.5rem; }
  .key, .hint, .na { color: var(--muted); }
  .na { font-style: italic; }
  table { border-collapse: collapse; width: auto; margin-top: 0.25rem; font-family: monospace; font-size: 0.9rem; }
  td { text-align: left; padding: 0.15rem 0.5rem; border-bottom: 1px solid var(--line); white-space: pre-line; }
  td:first-child { min-width: 10ch; }
  .hint { margin-left: 0.5em; }
  .swatch { display: inline-block; width: 1em; height: 1em; border-radius: 2px; vertical-align: middle; border: 1px solid var(--track); margin-left: 0.5em; }
  #disconnected { background: #c22; color: #fff; text-align: center; padding: 0.5rem; border-radius: 8px; margin-bottom: 1rem; font-weight: bold; }
  #disconnected.reconnected { background: #11623f; }
  ul { margin: 0.25rem 0; padding-left: 1.5rem; }
  /* root has higher specificity (0,0,1) than * (0,0,0) per View Transitions spec */
  ::view-transition-old(root), ::view-transition-new(root) { animation: none; }
  @keyframes flash-out { from { background: var(--track); } }
  ::view-transition-old(*) { display: none; }
  ::view-transition-new(*) { animation: flash-out 1s ease-out; }
  @media (prefers-reduced-motion: reduce) {
    ::view-transition-group(*), ::view-transition-old(*), ::view-transition-new(*) { animation-duration: 0s; }
  }
</style>
</head>
<body>
<div id="disconnected" hidden>Connection lost. Reconnecting&hellip;</div>
<div id="content">${content}</div>
<script>
function formatDuration(ms) {
  var s = Math.floor(ms / 1000);
  if (s < 60) return s + "s";
  var m = Math.floor(s / 60);
  if (m < 60) return m + "m";
  var h = Math.floor(m / 60), rm = m % 60;
  if (h < 24) return rm > 0 ? h + "h " + rm + "m" : h + "h";
  var d = Math.floor(h / 24), rh = h % 24;
  return rh > 0 ? d + "d " + rh + "h" : d + "d";
}
function msUntilChange(ms) {
  var s = Math.floor(ms / 1000);
  if (s < 60) return 1000 - (ms % 1000);
  if (Math.floor(s / 3600) < 24) return 60000 - (ms % 60000);
  return 3600000 - (ms % 3600000);
}
function scheduleHover(plot) {
  const tip = plot.querySelector(".reading");
  const view = plot.querySelector("svg").viewBox.baseVal;
  const start = Number(plot.dataset.start);
  const end = Number(plot.dataset.end);
  const lines = Array.from(plot.querySelectorAll("polyline"), line => ({
    points: Array.from(line.points),
    mireds: line.dataset.mireds.split(",").map(Number),
    brightness: line.dataset.brightness,
    limited: line.classList.contains("limit"),
    ...line.parentElement.dataset,
  }));
  plot.onpointerleave = () => { tip.hidden = true; };
  plot.onpointerenter = plot.onpointermove = ({clientX, clientY, target}) => {
    const box = plot.getBoundingClientRect();
    const left = clientX - box.left;
    const top = clientY - box.top;
    const fraction = Math.max(0, Math.min(1, left / box.width));
    const x = fraction * view.width;
    let reading;
    let distance = 8;
    for (const line of lines) {
      const { points, mireds } = line;
      if (x < points[0].x) continue;
      const i = points.findIndex((p, index) => index > 0 && p.x >= x);
      if (i < 0) continue;
      const a = points[i - 1], b = points[i];
      const t = a.x === b.x ? 1 : (x - a.x) / (b.x - a.x);
      const y = (a.y + t * (b.y - a.y)) * box.height / view.height;
      if (Math.abs(top - y) >= distance) continue;
      distance = Math.abs(top - y);
      const value = Math.round(mireds[i - 1] + t * (mireds[i] - mireds[i - 1]));
      const m = Math.max(line.cool, Math.min(line.warm, value));
      const label = line.limited && (m === Number(line.cool) || m === Number(line.warm))
        ? "Light limit" : line.brightness + "% brightness";
      reading = line.light + " · " + label + "\\n" +
        Math.round(1000000 / m) + " K (" + m + " mireds)";
    }
    tip.hidden = !reading || target.matches(".target");
    if (tip.hidden) return;
    const time = new Date(start + fraction * (end - start)).toISOString().slice(0, 19).replace("T", " ");
    tip.textContent = reading + "\\n" + time + " UTC";
    tip.style.left = Math.max(0, Math.min(left - tip.offsetWidth / 2, box.width - tip.offsetWidth)) + "px";
    tip.style.top = (top < tip.offsetHeight + 12 ? top + 12 : top - tip.offsetHeight - 12) + "px";
  };
}
var timers = []; // declared here, cleared in scheduleUpdates below
function scheduleUpdates() {
  for (var i = 0; i < timers.length; i++) clearTimeout(timers[i]); // clear all pending
  timers = [];
  const plot = document.querySelector(".plot");
  if (plot) scheduleHover(plot);
  var els = document.querySelectorAll("[data-ts]");
  for (var j = 0; j < els.length; j++) {
    (function(el) {
      var ts = new Date(el.getAttribute("data-ts")).getTime();
      var update = function() {
        var elapsed = Date.now() - ts;
        if (elapsed < 0 || !isFinite(elapsed)) return;
        el.textContent = "\u{2192} " + formatDuration(elapsed) + " ago";
        timers.push(setTimeout(update, msUntilChange(elapsed)));
      };
      var elapsed = Date.now() - ts;
      if (elapsed >= 0 && isFinite(elapsed))
        timers.push(setTimeout(update, msUntilChange(elapsed)));
    })(els[j]);
  }
}
scheduleUpdates();
document.getElementById("content").addEventListener("click", e => {
  const link = e.target.closest(".attention a");
  if (!link) return;
  e.preventDefault();
  const details = document.getElementById(link.hash.slice(1));
  details.open = true;
  const summary = details.querySelector("summary");
  summary.focus();
  summary.scrollIntoView();
});
var src = new EventSource("/events");
var wasDisconnected = false;
var hideTimer;
src.onerror = function() {
  if (hideTimer) clearTimeout(hideTimer);
  wasDisconnected = true;
  var el = document.getElementById("disconnected");
  el.textContent = "Connection lost. Reconnecting\u{2026}";
  el.className = "";
  el.removeAttribute("hidden");
};
src.onopen = function() {
  if (!wasDisconnected) return;
  if (hideTimer) clearTimeout(hideTimer);
  var el = document.getElementById("disconnected");
  el.textContent = "Reconnected";
  el.className = "reconnected";
  el.removeAttribute("hidden");
  hideTimer = setTimeout(function() { el.setAttribute("hidden", ""); }, 3000);
};
src.onmessage = function(e) {
  var content = document.getElementById("content");
  function replaceContent() {
    var open = Array.from(content.querySelectorAll("details[open]"), el => el.id);
    const focus = document.activeElement.closest("details, .attention a")?.id;
    content.innerHTML = e.data;
    open.forEach(id => {
      var details = document.getElementById(id);
      if (details) details.open = true;
    });
    if (focus) {
      const element = document.getElementById(focus);
      if (element) (element.querySelector("summary") || element).focus({ preventScroll: true });
    }
    scheduleUpdates();
  }
  if (!document.startViewTransition) {
    replaceContent();
    return;
  }
  var oldVals = {};
  content.querySelectorAll("[data-vt]").forEach(function(el) {
    oldVals[el.getAttribute("data-vt")] = el.textContent;
  });
  var temp = document.createElement("div");
  temp.innerHTML = e.data;
  var changed = {};
  temp.querySelectorAll("[data-vt]").forEach(function(el) {
    var name = el.getAttribute("data-vt");
    if (oldVals[name] !== el.textContent) changed[name] = true;
  });
  content.querySelectorAll("[data-vt]").forEach(function(el) {
    var name = el.getAttribute("data-vt");
    el.style.viewTransitionName = changed[name] ? name : "";
  });
  document.startViewTransition(function() {
    replaceContent();
    content.querySelectorAll("[data-vt]").forEach(function(el) {
      var name = el.getAttribute("data-vt");
      el.style.viewTransitionName = changed[name] ? name : "";
    });
  });
};
</script>
</body>
</html>`;
}
