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
import type { ActiveAdaptiveLightingTransition } from "@homebridge/hap-nodejs";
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
    expect(ms.server.address()).toMatchObject({ address: "127.0.0.1" });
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
    mqtt: { url: "mqtt://localhost:1883", connections: { shared: true } },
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
    expect(body).not.toContain("Adaptive Lighting");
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

  test("HomeKit ColorTemperature shows kelvins first and keeps the mireds", async () => {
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
    expect(body).toContain(
      'data-vt="v-lamp-hk-ColorTemperature">2703 K (370 mireds)',
    );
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
    expect(body).toContain("7143 K (140 mireds)");
    expect(body).toContain("20000 K (50 mireds)");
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
    expect(body).toContain("1 device needs attention");
    expect(body).toContain(
      'href="#device-0">New Bulb</a><span>No state received</span>',
    );
    expect(
      body.match(/<span class="na">No state received<\/span>/g),
    ).toHaveLength(2);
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
        .slice(body.indexOf(`<span>${name} `))
        .split('<tr class="readout">', 1)[0]!;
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
    expect(body).toContain("Gone</a><span>Offline</span>");
    expect(body).not.toContain("<small>Cached</small>");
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
    const data = makeStatus();
    data.mqtt.connections.shared = false;
    data.devices[0]!.adaptiveLighting = { homeKit: {} };
    const getStatus: GetStatusFn = () => data;
    ms = startMetricsServer(0, register, undefined, getStatus);

    await listening(ms.server);
    const port = addr(ms.server);

    const body = await (
      await fetch(`http://127.0.0.1:${String(port)}/`)
    ).text();
    expect(body).toContain('Shared <span class="err">disconnected</span>');
    expect(body).toContain("On</strong><small>Cached</small>");
    expect(body).toContain("Reported<small>Cached</small>");
    expect(body).not.toContain('<section class="attention">');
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
    expect(body).toContain('data-vt="v-lamp-color-temp">2703 K (370 mireds)');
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
    expect(body).toContain('data-vt="v-lamp-color-temp">2703 K (370 mireds)');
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
    expect(body).toContain('data-vt="v-lamp-color-temp">0</td>');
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
    ...devices: StatusData["devices"]
  ): Promise<string> {
    const register = new Registry();
    const getStatus: GetStatusFn = () => makeStatus({ devices });
    ms = startMetricsServer(0, register, undefined, getStatus);
    await listening(ms.server);
    return (await fetch(`http://127.0.0.1:${String(addr(ms.server))}/`)).text();
  }

  test("readouts use configured capabilities and keep missing power distinct from off", async () => {
    const lamp = makeStatus().devices[0]!;
    const page = await renderDevice(
      { ...lamp, state: { brightness: 127 } },
      {
        ...lamp,
        topic: "plug",
        capabilities: ["on_off"],
        state: { state: "OFF", brightness: 100 },
      },
      {
        ...lamp,
        topic: "fan",
        capabilities: ["fan", "fan_speed"],
        state: { fan_state: "ON", fan_mode: "smart" },
      },
      {
        ...lamp,
        topic: "other",
        capabilities: ["fan"],
        state: { fan_state: "OFF", fan_mode: "high" },
      },
    );
    expect(page).toContain(
      'device-0-state"><strong class="power unknown">Unknown',
    );
    expect(page).toContain('device-0-reported">50%');
    expect(page).toContain('class="na" data-vt="v-desk-lamp-hk-On">—');
    expect(page).toContain('device-1-state"><strong class="power">Off');
    expect(page).toContain('device-1-reported">—');
    expect(page).toContain('device-2-state"><strong class="power on">Running');
    expect(page).toContain('device-2-reported">Auto</td>');
    expect(page.match(/class="gauge"/g)).toHaveLength(1);
    expect(page).toContain('<i style="width:50%">');
    expect(page).toContain('device-3-state"><strong class="power">Off');
    expect(page).toContain('device-3-reported">—');
    expect(page).not.toContain('<section class="attention">');
  });

  test("a brightness target has a marker at zero but needs a report for a bar", async () => {
    const lamp = makeStatus().devices[0]!;
    const page = await renderDevice(
      { ...lamp, state: { brightness: 0 }, requested: { brightness: 0 } },
      { ...lamp, topic: "other", state: null, requested: { brightness: 85 } },
    );
    expect(page).toContain('<i style="width:0%"></i><b style="left:0%">');
    expect(page).toContain('device-1-reported">—</td>');
    expect(page).toContain('device-1-target">85%</td>');
  });

  test("attention links distinguish duplicate names and escape labels", async () => {
    const device = { ...makeStatus().devices[0]!, name: "<Light>" };
    const page = await renderDevice(
      { ...device, availability: "offline" },
      { ...device, topic: "desk-lamp", state: null },
    );
    expect(page).toContain("2 devices need attention");
    expect(page).toContain('href="#device-0">&lt;Light&gt;</a><span>Offline');
    expect(page).toContain(
      'href="#device-1">&lt;Light&gt;</a><span>No state received',
    );
    expect(page).not.toContain("<Light>");
    expect(page).toContain("Offline</strong><small>Cached</small>");
    expect(page).toContain('device-0-reported">79%');
    expect(page).toContain('device-1-reported">—');
  });

  test("an offline switch labels its raw report as cached without a numeric reading", async () => {
    const page = await renderDevice({
      name: "Plug",
      topic: "plug",
      type: "z2m",
      capabilities: ["on_off"],
      state: { state: "ON" },
      availability: "offline",
    });
    expect(page).toContain("Offline</strong><small>Cached</small>");
    expect(page).toContain('device-0-reported">—');
    expect(page).toContain('data-vt="v-plug-state">ON');
  });

  describe("Adaptive Lighting", () => {
    const hour = 3_600_000;
    const schedule: ActiveAdaptiveLightingTransition = {
      iid: 19,
      transitionStartMillis: Date.UTC(2026, 11, 23),
      timeMillisOffset: hour,
      transitionId: "hub<&>",
      transitionStartBuffer: "aa01",
      brightnessCharacteristicIID: 20,
      brightnessAdjustmentRange: {
        minBrightnessValue: 20,
        maxBrightnessValue: 80,
      },
      updateInterval: 45000,
      notifyIntervalThreshold: 120000,
      transitionCurve: [
        {
          transitionTime: 0,
          temperature: 400,
          brightnessAdjustmentFactor: -1,
          duration: hour,
        },
        {
          transitionTime: hour,
          temperature: 200,
          brightnessAdjustmentFactor: -1,
        },
        {
          transitionTime: 2 * hour,
          temperature: 400,
          brightnessAdjustmentFactor: -1,
        },
      ],
    };
    const light: StatusData["devices"][number] = {
      name: "Nook <&>",
      topic: "wled/<nook>",
      type: "wled",
      capabilities: ["on_off", "color_temp", "brightness", "color_hs"],
      state: null,
      light: {
        colorSegments: [0],
        whiteSegments: [1, 2],
        whiteChannels: { r: 5500, g: 2400, b: 5500, w: 2400 },
        gamma: 2.2,
      },
    };

    test("one UTC axis aligns staggered transitions, holds and clock-adjusted targets", async () => {
      const page = await renderDevice(
        ...[0, 1].map((i) => ({
          ...light,
          name: `Nook ${String(i)}`,
          topic: `wled/nook${String(i)}`,
          adaptiveLighting: {
            homeKit: { brightness: 50 },
            active: {
              ...schedule,
              transitionStartMillis:
                Date.UTC(2026, 11, 23, 22, 17, 31) + i * hour,
              timeMillisOffset: (1 - i) * hour,
            },
            target: {
              at: Date.UTC(2026, 11, 24, 0, 17, 31),
              temperature: i === 0 ? 250 : 182,
            },
          },
        })),
      );
      expect(page).toContain("2 of 2 adaptive");
      expect(page.match(/<svg /g)).toHaveLength(1);
      expect(page.match(/class="target"/g)).toHaveLength(2);
      expect(page).toContain("<span>6000 K</span>");
      expect(page).toContain(
        'left:20%;top:50%" title="Nook 0 · 4000 K (250 mireds) · 2026-12-23 23:17:31 UTC',
      );
      expect(page).toContain(
        'left:40%;top:12.625%" title="Nook 1 · 5495 K (182 mireds) · 2026-12-24 00:17:31 UTC',
      );
      expect(page).toContain('class="latest" style="left:40%"');
      expect(page).toContain("Latest 00:17:31 UTC");
      expect(page).toContain(
        '<polyline points="0,2875 200,2875 400,505 800,2875"',
      );
      expect(page).toContain(
        '<polyline points="200,3368 400,3368 600,505 1000,3368"',
      );
      expect(page).toContain("80% brightness");
      expect(page).toContain("20% brightness");
      expect(page).toContain("2026-12-23 22:17:31 → 2026-12-24 03:17:31 UTC");
      expect(page).toContain("<span>22:17</span>");
      expect(page).toContain("<span>00:47</span>");
      expect(page).toContain("<span>03:17</span>");
      expect(page).not.toContain('class="limit ');
      expect(page).not.toContain('class="limit-key"');
    });

    const point = (
      temperature: number,
      brightnessAdjustmentFactor: number,
      transitionTime: number,
      duration = 0,
    ) => ({
      temperature,
      brightnessAdjustmentFactor,
      transitionTime,
      duration,
    });

    test("a device limit dots the approach, hold and departure, once where both curves meet", async () => {
      const page = await renderDevice({
        ...light,
        adaptiveLighting: {
          homeKit: {},
          active: {
            ...schedule,
            transitionCurve: [
              point(436, -1, 0, hour),
              point(300, 0, hour),
              point(250, 0, hour),
              point(182, 0, hour, hour),
              point(250, 0, hour),
              point(300, 0, hour),
              point(416, 0, hour, hour),
              point(300, 0, hour),
            ],
          },
        },
      });
      expect(page).toContain(
        'class="limit-key"><i class="high"></i><i class="low"></i>Light limit</span>',
      );
      expect(page).toContain(
        'points="0,3191 100,3191 200,2667 300,2000" class="solid high"',
      );
      expect(page).toContain(
        'points="0,3596 100,3596 200,2667" class="limit low"',
      );
      expect(page).toContain(
        'points="300,2000 400,505 500,505 600,2000" class="limit high"',
      );
      expect(page).toContain(
        'points="700,2667 800,3596 900,3596 1000,2667" class="limit low"',
      );
      expect(
        page.match(/<polyline points="[^"]*400,505 500,505/g),
      ).toHaveLength(1);
      expect(
        page.match(/<polyline points="[^"]*800,3596 900,3596/g),
      ).toHaveLength(1);
    });

    test("holds at the standard HomeKit limits stay solid", async () => {
      const page = await renderDevice({
        ...light,
        light: {},
        adaptiveLighting: {
          homeKit: {},
          active: {
            ...schedule,
            transitionCurve: [
              point(500, 0, 0, hour),
              point(140, 0, hour, hour),
              point(500, 0, hour),
            ],
          },
        },
      });
      expect(page).not.toContain('class="limit ');
      expect(page).not.toContain('class="limit-key"');
      expect(page).toContain(
        '<polyline points="0,6000 250,6000 500,857 750,857 1000,6000"',
      );
    });

    test("only the latest saved schedule sets the axis when all lights are inactive", async () => {
      const page = await renderDevice(
        ...[0, 1].map((i) => ({
          ...light,
          name: `Lamp ${String(i)}`,
          adaptiveLighting: {
            homeKit: {},
            saved: {
              schedule: {
                ...schedule,
                transitionStartMillis:
                  schedule.transitionStartMillis + i * hour,
              },
            },
          },
        })),
      );
      expect(page).toContain(
        "Saved · Lamp 1 · 2026-12-23 01:00:00 → 2026-12-23 05:00:00 UTC",
      );
      expect(page.match(/<polygon /g)).toHaveLength(1);
      expect(page.match(/<h4>Saved hub schedule/g)).toHaveLength(2);
    });

    test("an inactive schedule and a stale target cannot extend a running schedule", async () => {
      const page = await renderDevice(
        {
          ...light,
          adaptiveLighting: {
            homeKit: {},
            active: schedule,
            target: { at: schedule.transitionStartMillis, temperature: 350 },
          },
        },
        {
          ...light,
          name: "Idle",
          adaptiveLighting: {
            homeKit: {},
            saved: {
              schedule: {
                ...schedule,
                transitionStartMillis:
                  schedule.transitionStartMillis + 24 * hour,
              },
            },
          },
        },
      );
      expect(page).toContain("2026-12-23 00:00:00 → 2026-12-23 04:00:00 UTC");
      expect(page).not.toContain('class="target"');
      expect(page).not.toContain('class="latest"');
      expect(page).toContain("Last target</dt><dd>2857 K (350 mireds)");
    });

    test("shows the light's actual transition and target in UTC", async () => {
      const page = await renderDevice({
        ...light,
        adaptiveLighting: {
          active: schedule,
          target: {
            temperature: 380,
            at: schedule.transitionStartMillis + 1.5 * hour,
          },
          homeKit: { brightness: 5 },
          request: { temperature: 380, shown: 375 },
        },
      });
      const panel = page.split('<section class="device lighting">', 2)[1]!;
      expect(panel).toContain("Adaptive Lighting");
      expect(panel).toContain("1 of 1 adaptive");
      expect(panel).toContain("Nook &lt;&amp;&gt;");
      expect(panel).toContain("wled/&lt;nook&gt;");
      expect(panel).toContain("Mode</dt><dd>Automatic");
      expect(panel).toContain("Device</dt><dd>wled");
      expect(panel).toContain("on_off, color_temp, brightness, color_hs");
      expect(panel).toContain('<strong class="power unknown">Unknown</strong>');
      expect(panel).toContain('<td class="brightness">5%</td>');
      expect(panel).toContain("2404–5495 K (182–416 mireds)");
      expect(panel).toContain("White channels (K)</dt><dd>r: 5500");
      expect(panel).toContain("White segments</dt><dd>[1,2]");
      expect(panel).toContain("Color segments</dt><dd>[0]");
      expect(panel).toContain("Gamma</dt><dd>2.2");
      expect(panel).not.toContain("Fade while on");
      expect(panel).toContain('<td class="reported">—</td>');
      expect(panel).toContain("Shown on retry</dt><dd>2667 K (375 mireds)");
      expect(panel).toContain("Update interval</dt><dd>45 s");
      expect(panel).toContain("Notification threshold</dt><dd>120 s");
      expect(panel).toContain("minBrightnessValue: 20");
      expect(panel).toContain("maxBrightnessValue: 80");
      expect(panel).toContain("Nook &lt;&amp;&gt; · 2632 K (380 mireds)");
      expect(panel).toContain('datetime="2026-12-23T00:00:00.000Z"');
      expect(panel).toContain('datetime="2026-12-23T04:00:00.000Z"');
      expect(panel).toContain("transitionId</dt><dd>hub&lt;&amp;&gt;");
      expect(panel).toContain("brightnessCharacteristicIID</dt><dd>20");
      expect(panel).toContain("timeMillisOffset</dt><dd>3600000");
      expect(panel).toContain("transitionStartBuffer</dt><dd>aa01");
      expect(panel).toMatch(/0 +3600000 +400 +-1/);
    });

    test("keeps a saved curve in the details without marking a stale target", async () => {
      const page = await renderDevice({
        ...light,
        availability: "offline",
        state: { on: true, col: [0, 0, 255] },
        adaptiveLighting: {
          saved: { schedule },
          target: {
            temperature: 320,
            at: schedule.transitionStartMillis + hour,
          },
          homeKit: { brightness: 95 },
        },
      });
      expect(page).toContain("0 of 1 adaptive");
      expect(page).toContain(
        'class="mode">Inactive<small>Saved schedule</small>',
      );
      expect(page).toContain('<strong class="power offline">Offline</strong>');
      expect(page).toContain('<td class="brightness">95%</td>');
      expect(page).toContain('<td class="reported">color</td>');
      expect(page).toContain("<h4>Saved hub schedule</h4>");
      expect(page).toContain(
        "Saved · Nook &lt;&amp;&gt; · 2026-12-23 00:00:00",
      );
      expect(page).toContain("<polyline");
      expect(page).not.toContain('class="target"');
      expect(page).toContain('<td class="target-temp">—</td>');
    });

    test("keeps an empty saved curve diagnosable", async () => {
      const page = await renderDevice({
        ...light,
        adaptiveLighting: {
          homeKit: {},
          saved: { schedule: { ...schedule, transitionCurve: [] } },
        },
      });
      expect(page).toContain("Cannot restore");
      expect(page).toContain('<td class="brightness">—</td>');
      expect(page).toContain("0 entries");
      expect(page).toContain("No schedule to plot");
      expect(page).not.toContain("<svg");
    });

    test("omits the graph if the saved start is outside the date range", async () => {
      const page = await renderDevice({
        ...light,
        adaptiveLighting: {
          homeKit: {},
          saved: {
            schedule: {
              ...schedule,
              transitionStartMillis: Number.MAX_SAFE_INTEGER,
            },
          },
        },
      });
      expect(page).not.toContain("<svg");
      expect(page).toContain("Start</dt><dd>—");
      expect(page).not.toContain("NaN");
    });
  });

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
          state: {
            ...reported(true, 6, true),
            preheat_remaining_seconds: 600,
            remaining_seconds: 1800,
          },
          pending: 2,
        },
      ]);
      expect(body).toContain(
        '<span>Bed Side A <span class="type-badge">heated bedding</span></span>',
      );
      expect(body).toContain(
        `<div class="label">HomeKit</div>${rows(1, 60, true)}`,
      );
      expect(body).toContain(
        '<div class="label">MQTT state <span class="topic">tuya/bed/side_a</span></div><table><tbody><tr><td class="key">session_id</td>',
      );
      expect(body).toContain('<div class="label">Pending callers: 2</div>');
      expect(body).toContain("Preheating</strong><small>Pending</small>");
      expect(body).toContain('device-1-reported">Level 6/10');
      expect(body).toContain('<i style="width:60%">');
      expect(body).toContain("<small>10m of preheat left</small>");
      expect(body).toContain("<small>30m to auto-off</small>");
      expect(body).toContain('<i style="width:50%">');
      expect(body).not.toContain('<section class="attention">');
    });

    test("a zone shows its selected level whether powered on or off", async () => {
      const body = await renderHeatedBedding([
        {
          name: "Bed Side A",
          topic: "a",
          state: reported(true, 10),
          pending: 0,
        },
        {
          name: "Bed Side B",
          topic: "b",
          state: reported(false, 2),
          pending: 0,
        },
      ]);
      expect(body).toContain(
        'device-1-state"><strong class="power on">On</strong></td>',
      );
      expect(body).toContain('device-1-reported">Level 10/10');
      expect(body).toContain(
        'device-2-state"><strong class="power">Off</strong></td>',
      );
      expect(body).toContain('device-2-reported">Level 2/10');
      expect(body.match(/55m to auto-off/g)).toHaveLength(1);
      expect(body).not.toContain("of preheat left");
    });

    test("timer readings distinguish zero, missing durations and a full scale", async () => {
      const body = await renderHeatedBedding([
        {
          name: "Bed Side A",
          topic: "a",
          state: {
            ...reported(true, 2, true),
            preheat_remaining_seconds: 0,
            remaining_seconds: 0,
            auto_off_seconds: null,
          },
          pending: 0,
        },
        {
          name: "Bed Side B",
          topic: "b",
          state: {
            ...reported(true, 3),
            preheat_remaining_seconds: 100,
            remaining_seconds: 3700,
          },
          pending: 0,
        },
        {
          name: "Blanket",
          topic: "c",
          state: { ...reported(true, 4), remaining_seconds: null },
          pending: 0,
        },
      ]);
      expect(body.match(/[^<>]+ of preheat left/g)).toEqual([
        "0s of preheat left",
      ]);
      expect(body).toContain("<small>0s to auto-off</small></td>");
      expect(body).toContain("<small>1h 1m to auto-off</small>");
      expect(body.match(/to auto-off/g)).toHaveLength(2);
      expect(body).toContain('<i style="width:100%">');
      expect(body).toContain(
        '<td class="key">remaining_seconds</td><td>3700</td>',
      );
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
      expect(body.match(/<span class="na">No Response<\/span>/g)).toHaveLength(
        2,
      );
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
              state: {
                ...reported(false, 8, true),
                preheat_remaining_seconds: 45,
              },
              pending: 0,
            },
          ],
        },
      ]);
      expect(body).toContain(
        '<span>Bed <span class="type-badge">heated bedding group</span></span>',
      );
      expect(body).toContain(
        `<div class="label">HomeKit</div>${rows(1, 30, true)}`,
      );
      expect(body).toContain('<span class="topic">tuya/bed/side_a</span>');
      expect(body).toContain('<span class="topic">tuya/bed/side_b</span>');
      expect(body).toContain("Preheating</strong><small>Pending</small>");
      expect(body).toContain('device-1-reported">Level 3/10');
      const [overview, details] = body.split('id="device-1-details"', 2);
      expect(overview).not.toContain("to auto-off");
      expect(details).toContain("55m to auto-off");
      expect(details).toContain("45s of preheat left");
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
      expect(body.match(/<span class="na">No Response<\/span>/g)).toHaveLength(
        2,
      );
      expect(body).toContain('<td class="key">heat_level</td><td>3</td>');
      expect(body).toContain("Bed</a><span>No Response</span>");
      expect(body).toContain('device-1-reported">—');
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

  test("a calibrated light's color_temp has no kelvins, and HomeKit's value is the true temperature", async () => {
    const device = {
      name: "Strip",
      topic: "strip",
      type: "z2m" as const,
      capabilities: ["on_off" as const, "color_temp" as const],
      state: { color_mode: "color_temp", color_temp: 350 },
    };
    const calibrated = await renderDevice({
      ...device,
      light: {
        colorTempCalibration: [
          { sent: 200, kelvins: 5000 },
          { sent: 500, kelvins: 2500 },
        ],
      },
    });
    expect(calibrated).toContain('data-vt="v-strip-color-temp">350</td>');
    expect(calibrated).toContain(">3333 K (300 mireds)</td>");
    const plain = await renderDevice(device);
    expect(plain).toContain(
      'data-vt="v-strip-color-temp">2857 K (350 mireds)</td>',
    );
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
    const details = body.split('id="device-0-details"', 2)[1]!;
    expect(details).not.toContain("<thead>");
    expect(details).not.toContain("<th>");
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
    expect(body).toContain("background: var(--track)");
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
