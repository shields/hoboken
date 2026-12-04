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

import { describe, expect, mock, test, afterEach } from "bun:test";
import { Registry } from "prom-client";
import {
  createMetrics,
  msUntilChange,
  startMetricsServer,
} from "../src/metrics.ts";
import type { GetStatusFn, MetricsServer, StatusData } from "../src/metrics.ts";
import type { Server } from "node:http";

function addr(server: Server): number {
  const a = server.address();
  return typeof a === "object" && a ? a.port : 0;
}

async function listening(server: Server): Promise<void> {
  if (server.listening) return;
  await new Promise<void>((resolve) => {
    server.once("listening", resolve);
  });
}

describe("createMetrics", () => {
  test("registers all custom metrics", async () => {
    const register = new Registry();
    createMetrics(register);

    const names = (await register.getMetricsAsJSON()).map((m) => m.name);
    expect(names).toContain("hoboken_mqtt_connected");
    expect(names).toContain("hoboken_mqtt_messages_received_total");
    expect(names).toContain("hoboken_mqtt_messages_published_total");
    expect(names).toContain("hoboken_mqtt_errors_total");
    expect(names).toContain("hoboken_devices_configured");
    expect(names).toContain("hoboken_hap_connections_active");
    expect(names).toContain("hoboken_hap_pair_verify_total");
    expect(names).toContain("hoboken_devices_state_unknown");
    expect(names).toContain("hoboken_z2m_get_requests_total");
  });

  test("includes default process metrics", async () => {
    const register = new Registry();
    createMetrics(register);

    const names = (await register.getMetricsAsJSON()).map((m) => m.name);
    expect(names).toContain("process_cpu_seconds_total");
  });

  test("counter and gauge values update correctly", async () => {
    const register = new Registry();
    const metrics = createMetrics(register);

    metrics.mqttConnected.set(1);
    metrics.mqttErrors.inc();
    metrics.mqttErrors.inc();
    metrics.mqttMessagesPublished.inc();
    metrics.mqttMessagesReceived.labels("test_device").inc();
    metrics.devicesConfigured.set(3);

    const connected = await register.getSingleMetricAsString(
      "hoboken_mqtt_connected",
    );
    expect(connected).toContain("1");

    const errors = await register.getSingleMetricAsString(
      "hoboken_mqtt_errors_total",
    );
    expect(errors).toContain("2");

    const published = await register.getSingleMetricAsString(
      "hoboken_mqtt_messages_published_total",
    );
    expect(published).toContain("1");

    const received = await register.getSingleMetricAsString(
      "hoboken_mqtt_messages_received_total",
    );
    expect(received).toContain('device="test_device"');

    const devices = await register.getSingleMetricAsString(
      "hoboken_devices_configured",
    );
    expect(devices).toContain("3");

    metrics.hapConnectionsActive.inc();
    metrics.hapConnectionsActive.inc();
    metrics.hapConnectionsActive.dec();
    const hapConn = await register.getSingleMetricAsString(
      "hoboken_hap_connections_active",
    );
    expect(hapConn).toContain("1");

    metrics.hapPairVerify.inc();
    metrics.hapPairVerify.inc();
    const hapPv = await register.getSingleMetricAsString(
      "hoboken_hap_pair_verify_total",
    );
    expect(hapPv).toContain("2");
  });

  test("dispose clears the registry", async () => {
    const register = new Registry();
    const metrics = createMetrics(register);

    const before = (await register.getMetricsAsJSON()).length;
    expect(before).toBeGreaterThan(0);

    metrics.dispose();

    const after = (await register.getMetricsAsJSON()).length;
    expect(after).toBe(0);
  });
});

describe("startMetricsServer", () => {
  let ms: MetricsServer | undefined;

  afterEach(async () => {
    if (!ms) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      ms!.server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
    ms = undefined;
  });

  test("serves metrics on GET /metrics", async () => {
    const register = new Registry();
    createMetrics(register);
    ms = startMetricsServer(0, register);

    await listening(ms.server);
    const port = addr(ms.server);

    const res = await fetch(`http://127.0.0.1:${String(port)}/metrics`);
    expect(res.status).toBe(200);

    const body = await res.text();
    expect(body).toContain("hoboken_mqtt_connected");
    expect(body).toContain("process_cpu_seconds_total");
  });

  test("returns 404 for other paths", async () => {
    const register = new Registry();
    ms = startMetricsServer(0, register);

    await listening(ms.server);
    const port = addr(ms.server);

    const res = await fetch(`http://127.0.0.1:${String(port)}/other`);
    expect(res.status).toBe(404);
  });

  test("returns 404 for non-GET requests to /metrics", async () => {
    const register = new Registry();
    ms = startMetricsServer(0, register);

    await listening(ms.server);
    const port = addr(ms.server);

    const res = await fetch(`http://127.0.0.1:${String(port)}/metrics`, {
      method: "POST",
    });
    expect(res.status).toBe(404);
  });

  test("returns 500 when registry.metrics() rejects", async () => {
    const register = new Registry();
    register.metrics = () => Promise.reject(new Error("boom"));
    ms = startMetricsServer(0, register);

    await listening(ms.server);
    const port = addr(ms.server);

    const res = await fetch(`http://127.0.0.1:${String(port)}/metrics`);
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(body).toBe("boom");
  });

  test("accepts explicit bind address", async () => {
    const register = new Registry();
    createMetrics(register);
    ms = startMetricsServer(0, register, "127.0.0.1");

    await listening(ms.server);
    const port = addr(ms.server);

    const res = await fetch(`http://127.0.0.1:${String(port)}/metrics`);
    expect(res.status).toBe(200);
  });

  test("exits on server error", async () => {
    const origExit = process.exit.bind(process);
    let exitCode: number | undefined;
    process.exit = ((code: number) => {
      exitCode = code;
    }) as never;

    const origError = console.error;
    console.error = () => {
      /* suppress */
    };

    try {
      const register = new Registry();
      ms = startMetricsServer(0, register);

      await listening(ms.server);

      ms.server.emit("error", new Error("EADDRINUSE"));
      expect(exitCode).toBe(1);
    } finally {
      process.exit = origExit;
      console.error = origError;
    }
  });

  test("healthz returns 200", async () => {
    const register = new Registry();
    ms = startMetricsServer(0, register);

    await listening(ms.server);
    const port = addr(ms.server);

    const res = await fetch(`http://127.0.0.1:${String(port)}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });

  test("readyz returns 503 before setReady, 200 after", async () => {
    const register = new Registry();
    ms = startMetricsServer(0, register);

    await listening(ms.server);
    const port = addr(ms.server);

    const before = await fetch(`http://127.0.0.1:${String(port)}/readyz`);
    expect(before.status).toBe(503);
    expect(await before.text()).toBe("not ready");

    ms.setReady();

    const after = await fetch(`http://127.0.0.1:${String(port)}/readyz`);
    expect(after.status).toBe(200);
    expect(await after.text()).toBe("ok");
  });
});

function makeStatus(overrides?: Partial<StatusData>): StatusData {
  return {
    mqtt: { url: "mqtt://localhost:1883", connected: true },
    hap: {
      connections: [
        { remoteAddress: "192.168.1.10", authenticated: true },
        { remoteAddress: "192.168.1.20", authenticated: false },
      ],
    },
    bridge: { name: "Test Bridge", version: "1.0.0" },
    devices: [
      {
        name: "Desk Lamp",
        topic: "desk_lamp",
        type: "z2m",
        capabilities: ["on_off", "brightness"],
        state: { state: "ON", brightness: 200 },
      },
    ],
    ...overrides,
  };
}

describe("SSE (GET /events)", () => {
  let ms: MetricsServer | undefined;

  afterEach(async () => {
    if (!ms) {
      return;
    }

    const ref = ms;
    ms = undefined;
    await ref.close();
  });

  test("startMetricsServer returns notifyStateChange function", () => {
    const register = new Registry();
    ms = startMetricsServer(0, register);
    expect(typeof ms.notifyStateChange).toBe("function");
  });

  test("notifyStateChange skips rendering while no dashboard is connected", () => {
    const getStatus = mock(() => makeStatus());
    ms = startMetricsServer(0, new Registry(), undefined, getStatus);
    ms.notifyStateChange();
    expect(getStatus).not.toHaveBeenCalled();
  });

  test("GET /events returns SSE headers", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () => makeStatus();
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${String(port)}/events`, {
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    controller.abort();
  });

  test("GET /events returns 404 without getStatus", async () => {
    const register = new Registry();
    ms = startMetricsServer(0, register);

    await listening(ms.server);
    const port = addr(ms.server);

    const res = await fetch(`http://127.0.0.1:${String(port)}/events`);
    expect(res.status).toBe(404);
  });

  test("initial SSE event contains current state", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () => makeStatus();
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${String(port)}/events`, {
      signal: controller.signal,
    });
    const reader = res.body!.getReader();
    const { value } = await reader.read();
    const text = new TextDecoder().decode(value);
    expect(text).toContain("data:");
    expect(text).toContain("Desk Lamp");
    expect(text).toContain("mqtt://localhost:1883");
    controller.abort();
  });

  test("notifyStateChange pushes events to connected clients", async () => {
    const register = new Registry();
    let state: Record<string, unknown> = { state: "ON", brightness: 200 };
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Desk Lamp",
            topic: "desk_lamp",
            type: "z2m",
            capabilities: ["on_off", "brightness"],
            state,
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${String(port)}/events`, {
      signal: controller.signal,
    });
    const reader = res.body!.getReader();
    // Read and discard initial event
    await reader.read();

    // Update state and notify
    state = { state: "OFF", brightness: 100 };
    ms.notifyStateChange();

    const { value } = await reader.read();
    const text = new TextDecoder().decode(value);
    expect(text).toContain("data:");
    expect(text).toContain("OFF");
    controller.abort();
  });

  test("disconnected clients are cleaned up without error", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () => makeStatus();
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${String(port)}/events`, {
      signal: controller.signal,
    });
    const reader = res.body!.getReader();
    await reader.read();

    // Disconnect
    controller.abort();
    // Small delay for close event to propagate
    await new Promise((r) => setTimeout(r, 50));

    // Should not throw
    ms.notifyStateChange();
  });

  test("sends heartbeat comments to SSE clients", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () => makeStatus();
    ms = startMetricsServer(0, register, undefined, getStatus, {
      heartbeatMs: 100,
    });

    await listening(ms.server);
    const port = addr(ms.server);

    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${String(port)}/events`, {
      signal: controller.signal,
    });
    const reader = res.body!.getReader();
    // Consume initial SSE event
    await reader.read();

    // Wait long enough for at least one heartbeat
    await new Promise((r) => setTimeout(r, 250));

    const { value } = await reader.read();
    const text = new TextDecoder().decode(value);
    expect(text).toContain(":heartbeat");
    controller.abort();
  });

  test("close() completes with active SSE connections", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () => makeStatus();
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    // Connect SSE client using raw http to avoid fetch stream errors
    const http = await import("node:http");
    await new Promise<void>((resolve) => {
      const req = http.get(`http://127.0.0.1:${String(port)}/events`, (res) => {
        res.once("data", () => {
          resolve();
        });
        res.on("error", (error) => {
          expect(error).toBeInstanceOf(Error);
        });
      });
      req.on("error", () => {
        // Expected: socket hang up during close()
      });
    });

    // close() destroys SSE clients so server.close() doesn't hang
    await ms.close();
    ms = undefined; // already closed, skip afterEach close
  });

  test("carriage returns in values do not break SSE framing", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Sensor",
            topic: "sensor",
            type: "z2m",
            capabilities: ["on_off"],
            state: { note: "foo\rbar" },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${String(port)}/events`, {
      signal: controller.signal,
    });
    const reader = res.body!.getReader();
    const text = new TextDecoder().decode((await reader.read()).value);
    // A lone CR must be turned into a line break with a data: prefix, never
    // left inside a data: line where the client would treat it as a line end.
    expect(text).not.toContain("foo\rbar");
    expect(text).toContain("foo\ndata: bar");
    controller.abort();
  });

  test("POST /events returns 404", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () => makeStatus();
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const res = await fetch(`http://127.0.0.1:${String(port)}/events`, {
      method: "POST",
    });
    expect(res.status).toBe(404);
  });
});

describe("status page (GET /)", () => {
  let ms: MetricsServer | undefined;

  afterEach(async () => {
    if (!ms) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      ms!.server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
    ms = undefined;
  });

  test("returns HTML status page", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () => makeStatus();
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const res = await fetch(`http://127.0.0.1:${String(port)}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html");

    const body = await res.text();
    expect(body).toContain("Test Bridge");
    expect(body).toContain("Version 1.0.0");
    expect(body).toContain("mqtt://localhost:1883");
    expect(body).toContain("\u{2713}");
    expect(body).toContain("Desk Lamp");
    expect(body).toContain("desk_lamp");
  });

  test("shows type badge for z2m device", async () => {
    const body = await renderDevice({
      name: "Lamp",
      topic: "lamp",
      type: "z2m",
      capabilities: ["on_off"],
      state: { state: "ON" },
    });
    expect(body).toContain('<span class="type-badge">z2m</span>');
  });

  test("shows type badge for wled device", async () => {
    const body = await renderDevice({
      name: "LED Strip",
      topic: "wled/strip",
      type: "wled",
      capabilities: ["on_off"],
      state: { on: true },
    });
    expect(body).toContain('<span class="type-badge">wled</span>');
  });

  test("shows 'MQTT state' label", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () => makeStatus();
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("MQTT state");
  });

  test("does not render capabilities subtitle", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () => makeStatus();
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).not.toContain('class="subtitle"');
  });

  test("HomeKit section shows on_off capability with On characteristic", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Lamp",
            topic: "lamp",
            type: "z2m",
            capabilities: ["on_off"],
            state: { state: "ON" },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("HomeKit");
    expect(body).toContain("on_off");
    expect(body).toContain("On");
    expect(body).toContain("true");
  });

  test("HomeKit On shows false when state is OFF", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Lamp",
            topic: "lamp",
            type: "z2m",
            capabilities: ["on_off"],
            state: { state: "OFF" },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("false");
  });

  test("HomeKit section appears before MQTT state", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () => makeStatus();
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    const hkIndex = body.indexOf("HomeKit");
    const mqttIndex = body.indexOf("MQTT state");
    expect(hkIndex).toBeGreaterThan(-1);
    expect(mqttIndex).toBeGreaterThan(-1);
    expect(hkIndex).toBeLessThan(mqttIndex);
  });

  test("HomeKit value cells have data-vt attributes with hk- infix", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Lamp",
            topic: "desk/lamp",
            type: "z2m",
            capabilities: ["on_off", "brightness"],
            state: { state: "ON", brightness: 200 },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain('data-vt="v-desk-lamp-hk-On"');
    expect(body).toContain('data-vt="v-desk-lamp-hk-Brightness"');
  });

  test("HomeKit shows em-dash for missing state fields", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Lamp",
            topic: "lamp",
            type: "z2m",
            capabilities: ["on_off", "brightness", "color_hs"],
            state: { state: "ON" },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    // brightness, hue, saturation should all show em-dash
    const emDashCount = (body.match(/\u{2014}/gu) ?? []).length;
    expect(emDashCount).toBeGreaterThanOrEqual(3);
  });

  test("HomeKit missing values are styled gray", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Lamp",
            topic: "lamp",
            type: "z2m",
            capabilities: ["on_off", "brightness"],
            state: { state: "ON" },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain('class="na"');
    expect(body).toMatch(/class="na"[^>]*>\u{2014}</u);
  });

  test("an empty state shows unavailable HomeKit color temperature without a Kelvin hint", async () => {
    const body = await renderDevice({
      name: "Lamp",
      topic: "lamp",
      type: "z2m",
      capabilities: ["color_temp"],
      state: {},
    });
    expect(body).toContain("ColorTemperature");
    expect(body).toMatch(/class="na"[^>]*>\u{2014}</u);
    expect(body).not.toContain('class="hint"');
    expect(body).toContain('<span class="na">Empty state</span>');
    expect(body).not.toContain("No state received");
  });

  test("HomeKit Hue and Saturation from color_hs capability", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Lamp",
            topic: "lamp",
            type: "z2m",
            capabilities: ["on_off", "color_hs"],
            state: { state: "ON", color: { hue: 240, saturation: 80 } },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("Hue");
    expect(body).toContain("240\u{B0}");
    expect(body).toContain("Saturation");
    expect(body).toContain("80%");
  });

  test("HomeKit ColorTemperature shows mireds", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Lamp",
            topic: "lamp",
            type: "z2m",
            capabilities: ["on_off", "color_temp"],
            state: { state: "ON", color_temp: 370 },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("ColorTemperature");
    expect(body).toContain("370 mireds");
    expect(body).toContain("\u{2192} 2703 K");
  });

  test("HomeKit ColorTemperature clamps out-of-range values", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Lamp",
            topic: "lamp",
            type: "z2m",
            capabilities: ["on_off", "color_temp"],
            state: { state: "ON", color_temp: 50 },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("140 mireds");
    expect(body).toContain("\u{2192} 7143 K");
  });

  test("HomeKit Brightness shows percentage", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Lamp",
            topic: "lamp",
            type: "z2m",
            capabilities: ["on_off", "brightness"],
            state: { state: "ON", brightness: 200 },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    // HomeKit table should show brightness row
    expect(body).toContain("Brightness");
    expect(body).toContain("79%");
  });

  test("HomeKit shows 'No state received' when state is null", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "New Bulb",
            topic: "new_bulb",
            type: "z2m",
            capabilities: ["on_off"],
            state: null,
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    // Both HomeKit and MQTT state sections show "No state received"
    const matches = body.match(/No state received/g);
    expect(matches?.length).toBe(2);
  });

  test("returns 404 when no getStatus provided", async () => {
    const register = new Registry();
    ms = startMetricsServer(0, register);

    await listening(ms.server);
    const port = addr(ms.server);

    const res = await fetch(`http://127.0.0.1:${String(port)}/`);
    expect(res.status).toBe(404);
  });

  test("includes device state values", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Bulb",
            topic: "bulb",
            type: "z2m",
            capabilities: ["on_off"],
            state: { state: "OFF", brightness: 128 },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("OFF");
    expect(body).toContain("128");
  });

  test("shows null state for uncached devices", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "New Bulb",
            topic: "new_bulb",
            type: "z2m",
            capabilities: ["on_off"],
            state: null,
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("No state received");
  });

  test("contains hidden disconnected banner", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () => makeStatus();
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain('<div id="disconnected"');
    expect(body).toContain("hidden");
    expect(body).toContain("Connection lost");
  });

  test("contains onerror handler that shows disconnected banner", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () => makeStatus();
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("src.onerror");
    expect(body).toContain("disconnected");
    expect(body).toContain("removeAttribute");
  });

  test("contains onopen handler with reconnection logic", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () => makeStatus();
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("src.onopen");
    expect(body).toContain("wasDisconnected");
    expect(body).toContain("Reconnected");
  });

  test("CSS contains #disconnected rule", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () => makeStatus();
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("#disconnected");
    expect(body).toContain("#c22");
  });

  test("includes EventSource script and content wrapper", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () => makeStatus();
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain('id="content"');
    expect(body).toContain('EventSource("/events")');
  });

  test("POST / returns 404", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () => makeStatus();
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const res = await fetch(`http://127.0.0.1:${String(port)}/`, {
      method: "POST",
    });
    expect(res.status).toBe(404);
  });

  test("escapes HTML in state values", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Evil",
            topic: "evil",
            type: "z2m",
            capabilities: ["on_off"],
            state: { xss: '<script>alert("xss")</script>' },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).not.toContain('<script>alert("xss")</script>');
    expect(body).toContain("&lt;script&gt;");
  });

  test("escapes HTML in a device's availability and its topic", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Evil",
            topic: "<b>evil",
            type: "z2m",
            capabilities: ["on_off"],
            state: null,
            availability: "<i>offline",
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain(
      'Availability <span class="topic">&lt;b&gt;evil/availability</span></div>&lt;i&gt;offline',
    );
    expect(body).not.toContain("<i>offline");
    expect(body).not.toContain("<b>evil/availability");
  });

  test("renders No Response in the HomeKit section for a device reported offline, beside its raw state", async () => {
    const register = new Registry();
    const device = (name: string, availability: string) => ({
      name,
      topic: `zigbee2mqtt/${name}`,
      type: "z2m" as const,
      capabilities: ["on_off" as const, "brightness" as const],
      state: { state: "ON", brightness: 254 },
      availability,
    });
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [device("down", "offline"), device("up", "online")],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    const section = (name: string) =>
      body
        .slice(body.indexOf(`<h2>${name} `))
        .split('<div class="device">', 1)[0]!;
    const down = section("down");
    expect(down).toContain(
      '<div class="label">HomeKit</div>\n<span class="na">No Response</span>',
    );
    expect(down).not.toContain("-hk-");
    expect(down).toContain('<td class="key">brightness</td>');
    expect(down).toContain(
      'Availability <span class="topic">zigbee2mqtt/down/availability</span></div>offline',
    );
    const up = section("up");
    expect(up).not.toContain("No Response");
    expect(up).toContain("-hk-Brightness");
  });

  test("renders No Response for a device reported offline that has no state", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Gone",
            topic: "zigbee2mqtt/gone",
            type: "z2m",
            capabilities: ["on_off"],
            state: null,
            availability: "offline",
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain(
      '<div class="label">HomeKit</div>\n<span class="na">No Response</span>',
    );
    expect(body).toContain("No state received");
  });

  test("shows scenes when present", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Lamp",
            topic: "lamp",
            type: "z2m",
            capabilities: ["on_off"],
            scenes: [{ name: "Relax", id: 1 }],
            state: { state: "ON" },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("Relax");
    expect(body).toContain("id: 1");
  });

  test("shows MQTT disconnected status", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({ mqtt: { url: "mqtt://localhost:1883", connected: false } });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("disconnected");
  });

  test("renders connection IPs and auth status", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () => makeStatus();
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("192.168.1.10");
    expect(body).toContain("192.168.1.20");
    expect(body).toContain("\u{2713}");
    expect(body).toContain("pairing");
  });

  test("renders 'none' when no connections", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({ hap: { connections: [] } });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("none");
  });

  test("brightness annotation shows percentage", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Lamp",
            topic: "lamp",
            type: "z2m",
            capabilities: ["on_off", "brightness"],
            state: { brightness: 200 },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("\u{2192} 79%");
  });

  test("color_temp annotation shows Kelvin", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Lamp",
            topic: "lamp",
            type: "z2m",
            capabilities: ["on_off", "color_temp"],
            state: { color_temp: 370 },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("\u{2192} 2703 K");
  });

  test("color_temp annotation shows Kelvin even with color_hs capability", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Lamp",
            topic: "lamp",
            type: "z2m",
            capabilities: ["on_off", "color_hs"],
            state: { color_temp: 370 },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("\u{2192} 2703 K");
  });

  test("color_temp annotation is suppressed for non-positive mireds", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Lamp",
            topic: "lamp",
            type: "z2m",
            capabilities: ["on_off"],
            state: { color_temp: 0 },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("color_temp");
    expect(body).not.toContain("Infinity");
    expect(body).not.toContain(" K</span>");
  });

  test("color_hs annotation shows swatch", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Lamp",
            topic: "lamp",
            type: "z2m",
            capabilities: ["on_off", "color_hs"],
            state: { color: { hue: 240, saturation: 80 } },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("hsl(240,80%,50%)");
    expect(body).toContain('class="swatch"');
  });

  test("last_seen annotation shows time ago", async () => {
    const register = new Registry();
    const recent = new Date(Date.now() - 3 * 60000).toISOString();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Lamp",
            topic: "lamp",
            type: "z2m",
            capabilities: ["on_off"],
            state: { last_seen: recent },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("\u{2192} 3m ago");
  });

  test("last_seen annotation with hours", async () => {
    const register = new Registry();
    const hoursAgo = new Date(
      Date.now() - (2 * 3_600_000 + 15 * 60000),
    ).toISOString();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Lamp",
            topic: "lamp",
            type: "z2m",
            capabilities: ["on_off"],
            state: { last_seen: hoursAgo },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("\u{2192} 2h 15m ago");
  });

  test("last_seen annotation with exact hours", async () => {
    const register = new Registry();
    const exactHours = new Date(Date.now() - 5 * 3_600_000).toISOString();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Lamp",
            topic: "lamp",
            type: "z2m",
            capabilities: ["on_off"],
            state: { last_seen: exactHours },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("\u{2192} 5h ago");
    expect(body).not.toContain("5h 0m");
  });

  test("last_seen annotation with days", async () => {
    const register = new Registry();
    const daysAgo = new Date(
      Date.now() - (3 * 86_400_000 + 7 * 3_600_000),
    ).toISOString();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Lamp",
            topic: "lamp",
            type: "z2m",
            capabilities: ["on_off"],
            state: { last_seen: daysAgo },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("\u{2192} 3d 7h ago");
  });

  test("last_seen annotation with exact days", async () => {
    const register = new Registry();
    const exactDays = new Date(Date.now() - 2 * 86_400_000).toISOString();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Lamp",
            topic: "lamp",
            type: "z2m",
            capabilities: ["on_off"],
            state: { last_seen: exactDays },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("\u{2192} 2d ago");
    expect(body).not.toContain("2d 0h");
  });

  test("last_seen annotation ignores invalid dates", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Lamp",
            topic: "lamp",
            type: "z2m",
            capabilities: ["on_off"],
            state: { last_seen: "not-a-date" },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).not.toContain("data-ts=");
    expect(body).not.toContain('class="hint"');
  });

  async function renderDevice(
    device: StatusData["devices"][number],
  ): Promise<string> {
    const register = new Registry();
    const getStatus: GetStatusFn = () => makeStatus({ devices: [device] });
    ms = startMetricsServer(0, register, undefined, getStatus);
    await listening(ms.server);
    return (await fetch(`http://127.0.0.1:${String(addr(ms.server))}/`)).text();
  }

  describe("heated bedding", () => {
    const reported = (power: boolean, heatLevel: number, preheat = false) => ({
      session_id: "live",
      power,
      heat_level: heatLevel,
      preheat,
      auto_off_seconds: 3600,
      remaining_seconds: 3300,
      preheat_remaining_seconds: null,
    });

    async function renderHeatedBedding(
      heatedBedding: NonNullable<StatusData["heatedBedding"]>,
    ): Promise<string> {
      const register = new Registry();
      const getStatus: GetStatusFn = () => makeStatus({ heatedBedding });
      ms = startMetricsServer(0, register, undefined, getStatus);
      await listening(ms.server);
      return (
        await fetch(`http://127.0.0.1:${String(addr(ms.server))}/`)
      ).text();
    }

    const rows = (active: number, speed: number, preheat: boolean): string =>
      `<table><tbody><tr><td class="key">Active</td><td>${String(active)}</td></tr>` +
      `<tr><td class="key">RotationSpeed</td><td>${String(speed)}</td></tr>` +
      `<tr><td class="key">Preheat On</td><td>${String(preheat)}</td></tr></tbody></table>`;

    test("a zone shows its HomeKit values, reported state, and pending callers", async () => {
      const body = await renderHeatedBedding([
        {
          name: "Bed Side A",
          topic: "tuya/bed/side_a",
          state: reported(true, 6, true),
          pending: 2,
        },
      ]);
      expect(body).toContain(
        '<h2>Bed Side A <span class="type-badge">heated bedding</span></h2>',
      );
      expect(body).toContain(
        `<div class="label">HomeKit</div>${rows(1, 60, true)}`,
      );
      expect(body).toContain(
        '<div class="label">MQTT state <span class="topic">tuya/bed/side_a</span></div><table><tbody><tr><td class="key">session_id</td>',
      );
      expect(body).toContain('<div class="label">Pending callers: 2</div>');
    });

    test("a zone without usable state shows No Response in both places", async () => {
      const body = await renderHeatedBedding([
        {
          name: "Bed Side A",
          topic: "tuya/bed/side_a",
          state: null,
          pending: 0,
        },
      ]);
      expect(body.match(/No Response/g)).toHaveLength(2);
    });

    test("a group shows the aggregate beside each zone's reported state", async () => {
      const body = await renderHeatedBedding([
        {
          name: "Bed",
          zones: [
            {
              topic: "tuya/bed/side_a",
              state: reported(true, 3),
              pending: 1,
            },
            {
              topic: "tuya/bed/side_b",
              state: reported(false, 8, true),
              pending: 0,
            },
          ],
        },
      ]);
      expect(body).toContain(
        '<h2>Bed <span class="type-badge">heated bedding group</span></h2>',
      );
      expect(body).toContain(
        `<div class="label">HomeKit</div>${rows(1, 30, true)}`,
      );
      expect(body).toContain('<span class="topic">tuya/bed/side_a</span>');
      expect(body).toContain('<span class="topic">tuya/bed/side_b</span>');
      expect(body).toContain('<div class="label">Pending callers: 1</div>');
      expect(body).toContain('<div class="label">Pending callers: 0</div>');
      expect(body).not.toContain("No Response");
    });

    test("a group with a member that has no usable state has no HomeKit values", async () => {
      const body = await renderHeatedBedding([
        {
          name: "Bed",
          zones: [
            { topic: "tuya/bed/side_a", state: reported(true, 3), pending: 0 },
            { topic: "tuya/bed/side_b", state: null, pending: 0 },
          ],
        },
      ]);
      expect(body).toContain(
        '<div class="label">HomeKit</div><span class="na">No Response</span>',
      );
      expect(body.match(/No Response/g)).toHaveLength(2);
      expect(body).toContain('<td class="key">heat_level</td><td>3</td>');
    });
  });

  test("renders an undefined state value as a literal without throwing", async () => {
    const body = await renderDevice({
      name: "Quirky",
      topic: "zigbee2mqtt/quirky",
      type: "z2m",
      capabilities: ["on_off"],
      state: { mystery: undefined },
    });
    expect(body).toContain("mystery");
    expect(body).toContain("undefined");
  });

  test("WLED bri annotation shows percentage", async () => {
    const body = await renderDevice({
      name: "LED Strip",
      topic: "wled/strip",
      type: "wled",
      capabilities: ["on_off", "brightness"],
      state: { on: true, bri: 128 },
    });
    expect(body).toContain("\u{2192} 50%");
  });

  test("WLED col annotation shows color swatch", async () => {
    const body = await renderDevice({
      name: "LED Strip",
      topic: "wled/strip",
      type: "wled",
      capabilities: ["on_off", "color_hs"],
      state: { on: true, col: [255, 0, 0] },
    });
    expect(body).toContain("rgb(255,0,0)");
    expect(body).toContain('class="swatch"');
  });

  test("the col swatch of a device with white strips is the color HomeKit is given", async () => {
    const light = {
      colorSegments: [0],
      whiteSegments: [1, 2],
      whiteChannels: { r: 5500, g: 2400, b: 5500, w: 2400 },
    };
    const device = {
      name: "Nook",
      topic: "wled/nook",
      type: "wled" as const,
      capabilities: [
        "on_off" as const,
        "color_temp" as const,
        "color_hs" as const,
      ],
      light,
    };
    const cool = [255, 0, 255, 0];
    const white = await renderDevice({
      ...device,
      state: { on: true, col: cool, white: cool },
    });
    expect(white).toContain("background:hsl(24,12%,50%)");
    expect(white).not.toContain("rgb(255,0,255)");

    const magenta = await renderDevice({
      ...device,
      state: { on: true, col: cool, white: false },
    });
    expect(magenta).toContain("background:hsl(300,100%,50%)");
  });

  test("WLED col swatch adds the white channel to the color", async () => {
    const white = await renderDevice({
      name: "LED Strip",
      topic: "wled/strip",
      type: "wled",
      capabilities: ["on_off", "color_hs"],
      state: { on: true, col: [0, 0, 0, 255] },
    });
    expect(white).toContain("rgb(255,255,255)");
    const pink = await renderDevice({
      name: "LED Strip",
      topic: "wled/strip",
      type: "wled",
      capabilities: ["on_off", "color_hs"],
      state: { on: true, col: [255, 0, 0, 128] },
    });
    expect(pink).toContain("rgb(255,128,128)");
  });

  test("col annotation does not inject HTML for a non-numeric white channel", async () => {
    const body = await renderDevice({
      name: "LED Strip",
      topic: "wled/strip",
      type: "wled",
      capabilities: ["on_off", "color_hs"],
      state: {
        on: true,
        col: [0, 0, 0, '"></span><img src=x onerror=alert(1)>'],
      },
    });
    expect(body).not.toContain("<img src=x onerror=alert(1)>");
    expect(body).not.toContain('class="swatch"');
  });

  test("col annotation does not inject HTML for non-numeric elements", async () => {
    const body = await renderDevice({
      name: "LED Strip",
      topic: "wled/strip",
      type: "wled",
      capabilities: ["on_off", "color_hs"],
      state: { on: true, col: ['"></span><img src=x onerror=alert(1)>', 0, 0] },
    });
    expect(body).not.toContain("<img src=x onerror=alert(1)>");
    expect(body).not.toContain('class="swatch"');
  });

  test("col annotation is suppressed without color_hs capability", async () => {
    const body = await renderDevice({
      name: "LED Strip",
      topic: "wled/strip",
      type: "wled",
      capabilities: ["on_off", "brightness"],
      state: { on: true, col: [255, 0, 0] },
    });
    expect(body).not.toContain("rgb(255,0,0)");
    expect(body).not.toContain('class="swatch"');
  });

  test("WLED on_off HomeKit shows true when state.on is true", async () => {
    const body = await renderDevice({
      name: "LED Strip",
      topic: "wled/strip",
      type: "wled",
      capabilities: ["on_off"],
      state: { on: true },
    });
    expect(body).toContain("on_off");
    expect(body).toContain("On");
    expect(body).toContain("true");
  });

  test("WLED on_off HomeKit shows false when state.on is false", async () => {
    const body = await renderDevice({
      name: "LED Strip",
      topic: "wled/strip",
      type: "wled",
      capabilities: ["on_off"],
      state: { on: false },
    });
    expect(body).toContain("false");
  });

  test("WLED brightness HomeKit shows percentage from bri", async () => {
    const body = await renderDevice({
      name: "LED Strip",
      topic: "wled/strip",
      type: "wled",
      capabilities: ["on_off", "brightness"],
      state: { on: true, bri: 255 },
    });
    expect(body).toContain("Brightness");
    expect(body).toContain("100%");
  });

  test("WLED brightness HomeKit shows em-dash when bri is missing", async () => {
    const body = await renderDevice({
      name: "LED Strip",
      topic: "wled/strip",
      type: "wled",
      capabilities: ["on_off", "brightness"],
      state: { on: true },
    });
    expect(body).toContain("Brightness");
    expect(body).toContain("\u{2014}");
  });

  test("WLED color_hs HomeKit shows Hue and Saturation from col", async () => {
    const body = await renderDevice({
      name: "LED Strip",
      topic: "wled/strip",
      type: "wled",
      capabilities: ["on_off", "color_hs"],
      state: { on: true, col: [255, 0, 0] },
    });
    expect(body).toContain("Hue");
    expect(body).toContain("0\u{B0}");
    expect(body).toContain("Saturation");
    expect(body).toContain("100%");
  });

  test("WLED color_hs HomeKit shows em-dash when col is missing", async () => {
    const body = await renderDevice({
      name: "LED Strip",
      topic: "wled/strip",
      type: "wled",
      capabilities: ["on_off", "color_hs"],
      state: { on: true },
    });
    expect(body).toContain("Hue");
    expect(body).toContain("Saturation");
    const emDashCount = (body.match(/\u{2014}/gu) ?? []).length;
    expect(emDashCount).toBeGreaterThanOrEqual(2);
  });

  test("fan HomeKit shows Active true when fan_state ON", async () => {
    const body = await renderDevice({
      name: "Ceiling Fan",
      topic: "ceiling_fan",
      type: "z2m",
      capabilities: ["fan"],
      state: { fan_state: "ON" },
    });
    expect(body).toContain("fan");
    expect(body).toContain("Active");
    expect(body).toContain("true");
  });

  test("fan HomeKit shows Active false when fan_state OFF", async () => {
    const body = await renderDevice({
      name: "Ceiling Fan",
      topic: "ceiling_fan",
      type: "z2m",
      capabilities: ["fan"],
      state: { fan_state: "OFF" },
    });
    expect(body).toContain("false");
  });

  test("fan_speed HomeKit shows RotationSpeed and TargetFanState", async () => {
    const body = await renderDevice({
      name: "Ceiling Fan",
      topic: "ceiling_fan",
      type: "z2m",
      capabilities: ["fan", "fan_speed"],
      state: { fan_state: "ON", fan_mode: "medium" },
    });
    expect(body).toContain("RotationSpeed");
    expect(body).toContain("67%");
    expect(body).toContain("TargetFanState");
    expect(body).toContain("MANUAL");
  });

  test("fan_speed HomeKit shows AUTO for smart mode", async () => {
    const body = await renderDevice({
      name: "Ceiling Fan",
      topic: "ceiling_fan",
      type: "z2m",
      capabilities: ["fan", "fan_speed"],
      state: { fan_state: "ON", fan_mode: "smart" },
    });
    expect(body).toContain("AUTO");
  });

  test("fan_speed HomeKit shows em-dash when no fan_mode", async () => {
    const body = await renderDevice({
      name: "Ceiling Fan",
      topic: "ceiling_fan",
      type: "z2m",
      capabilities: ["fan", "fan_speed"],
      state: { fan_state: "ON" },
    });
    expect(body).toContain("RotationSpeed");
    const emDashCount = (body.match(/\u{2014}/gu) ?? []).length;
    expect(emDashCount).toBeGreaterThanOrEqual(2);
  });

  test("fan_state annotation shows active/inactive hint", async () => {
    const body = await renderDevice({
      name: "Ceiling Fan",
      topic: "ceiling_fan",
      type: "z2m",
      capabilities: ["fan"],
      state: { fan_state: "ON" },
    });
    expect(body).toContain("\u{2192} active");
  });

  test("fan_state OFF annotation shows inactive hint", async () => {
    const body = await renderDevice({
      name: "Ceiling Fan",
      topic: "ceiling_fan",
      type: "z2m",
      capabilities: ["fan"],
      state: { fan_state: "OFF" },
    });
    expect(body).toContain("\u{2192} inactive");
  });

  test("fan_mode annotation shows speed percentage", async () => {
    const body = await renderDevice({
      name: "Ceiling Fan",
      topic: "ceiling_fan",
      type: "z2m",
      capabilities: ["fan", "fan_speed"],
      state: { fan_mode: "high" },
    });
    expect(body).toContain("\u{2192} 100%");
  });

  test("fan_mode smart annotation shows auto", async () => {
    const body = await renderDevice({
      name: "Ceiling Fan",
      topic: "ceiling_fan",
      type: "z2m",
      capabilities: ["fan", "fan_speed"],
      state: { fan_mode: "smart" },
    });
    expect(body).toContain("\u{2192} auto");
  });

  test("fan_mode on annotation shows resume", async () => {
    const body = await renderDevice({
      name: "Ceiling Fan",
      topic: "ceiling_fan",
      type: "z2m",
      capabilities: ["fan"],
      state: { fan_mode: "on" },
    });
    expect(body).toContain("\u{2192} resume");
  });

  test("fan_mode unknown value shows no hint", async () => {
    const body = await renderDevice({
      name: "Ceiling Fan",
      topic: "ceiling_fan",
      type: "z2m",
      capabilities: ["fan"],
      state: { fan_mode: "turbo" },
    });
    expect(body).toContain("turbo");
    // The fan_mode cell itself should have no hint annotation
    const fanModeCell = /turbo[^<]*/.exec(body)?.[0] ?? "";
    expect(fanModeCell).not.toContain("\u{2192}");
  });

  test("no annotations for unrecognized keys", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Lamp",
            topic: "lamp",
            type: "z2m",
            capabilities: ["on_off"],
            state: { state: "ON", custom_key: 42 },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).not.toContain('class="hint"');
    expect(body).not.toContain('class="swatch"');
  });

  test("value cells have data-vt attributes for view transitions", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Lamp",
            topic: "desk/lamp",
            type: "z2m",
            capabilities: ["on_off", "brightness"],
            state: { state: "ON", brightness: 200 },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain('data-vt="v-desk-lamp-state"');
    expect(body).toContain('data-vt="v-desk-lamp-brightness"');
  });

  test("does not render Key/Value table header", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () => makeStatus();
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).not.toContain("<thead>");
    expect(body).not.toContain("<th>");
  });

  test("includes flip animation CSS keyframes", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () => makeStatus();
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("@keyframes flash-out");
    expect(body).toContain("background: #f0f0f0");
  });

  test("includes prefers-reduced-motion media query", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () => makeStatus();
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("prefers-reduced-motion: reduce");
    expect(body).toContain("animation-duration: 0s");
  });

  test("wraps SSE update in startViewTransition with fallback", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () => makeStatus();
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain("startViewTransition");
  });

  test("SSE content diff detects only changed values across updates", async () => {
    const register = new Registry();
    let state: Record<string, unknown> = { state: "ON", brightness: 200 };
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Lamp",
            topic: "lamp",
            type: "z2m",
            capabilities: ["on_off", "brightness"],
            state,
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${String(port)}/events`, {
      signal: controller.signal,
    });
    const reader = res.body!.getReader();
    const event1 = new TextDecoder().decode((await reader.read()).value);

    // Update 1: only brightness changes
    state = { state: "ON", brightness: 100 };
    ms.notifyStateChange();
    const event2 = new TextDecoder().decode((await reader.read()).value);

    // Update 2: only state changes
    state = { state: "OFF", brightness: 100 };
    ms.notifyStateChange();
    const event3 = new TextDecoder().decode((await reader.read()).value);

    controller.abort();

    // Parse data-vt → cell text from SSE payloads
    const parse = (raw: string): Map<string, string> => {
      const html = raw.replaceAll(/^data: /gm, "");
      const map = new Map<string, string>();
      for (const m of html.matchAll(/data-vt="([^"]+)"[^>]*>([^<]*)/g)) {
        if (m[1] && m[2] !== undefined) map.set(m[1], m[2]);
      }
      return map;
    };
    const vals1 = parse(event1);
    const vals2 = parse(event2);
    const vals3 = parse(event3);

    // Between event1 and event2: brightness changed, state did not
    expect(vals1.get("v-lamp-state")).toBe(vals2.get("v-lamp-state"));
    expect(vals1.get("v-lamp-brightness")).not.toBe(
      vals2.get("v-lamp-brightness"),
    );

    // Between event2 and event3: state changed, brightness did not
    expect(vals2.get("v-lamp-state")).not.toBe(vals3.get("v-lamp-state"));
    expect(vals2.get("v-lamp-brightness")).toBe(vals3.get("v-lamp-brightness"));
  });

  test("client JS clears stale viewTransitionName on unchanged cells", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () => makeStatus();
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    // Regression: the buggy version only set viewTransitionName on changed cells
    // (if (changed[name]) set), leaving stale names from previous transitions.
    // The fix assigns to ALL cells, clearing unchanged ones.
    expect(body).toContain('changed[name] ? name : ""');
  });

  test("last_seen hint includes data-ts attribute", async () => {
    const register = new Registry();
    const ts = new Date(Date.now() - 120000).toISOString();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Sensor",
            topic: "sensor",
            type: "z2m",
            capabilities: ["on_off"],
            state: { last_seen: ts },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain(`data-ts="${ts}"`);
    expect(body).toContain("2m ago");
  });

  test("last_seen data-ts attribute escapes HTML in timestamp", async () => {
    const register = new Registry();
    const getStatus: GetStatusFn = () =>
      makeStatus({
        devices: [
          {
            name: "Sensor",
            topic: "sensor",
            type: "z2m",
            capabilities: ["on_off"],
            state: { last_seen: '<script>"xss"</script>' },
          },
        ],
      });
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).not.toContain('<script>"xss"</script>');
  });
});

describe("msUntilChange", () => {
  test("seconds range: next change in ~1s", () => {
    expect(msUntilChange(0)).toBe(1000);
    expect(msUntilChange(500)).toBe(500);
    expect(msUntilChange(30000)).toBe(1000);
    expect(msUntilChange(59000)).toBe(1000);
    expect(msUntilChange(59500)).toBe(500);
  });

  test("minutes range: next change at minute boundary", () => {
    expect(msUntilChange(60000)).toBe(60000);
    expect(msUntilChange(90000)).toBe(30000);
    expect(msUntilChange(3_540_000)).toBe(60000);
    expect(msUntilChange(3_599_000)).toBe(1000);
  });

  test("hours range: next change at minute boundary", () => {
    expect(msUntilChange(3_600_000)).toBe(60000);
    expect(msUntilChange(7_200_000)).toBe(60000);
    expect(msUntilChange(86_340_000)).toBe(60000);
    expect(msUntilChange(86_399_000)).toBe(1000);
  });

  test("days range: next change at hour boundary", () => {
    expect(msUntilChange(86_400_000)).toBe(3_600_000);
    expect(msUntilChange(91_800_000)).toBe(1_800_000);
    expect(msUntilChange(172_800_000)).toBe(3_600_000);
  });
});
