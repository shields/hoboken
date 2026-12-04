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
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  Characteristic,
  HAPStatus,
  HAPStorage,
  Service,
} from "@homebridge/hap-nodejs";
import { HttpClient } from "hap-controller";
import { connectAsync } from "mqtt";
import { startBridge } from "../src/bridge.ts";
import { validateConfig } from "../src/config.ts";
import { freePortPair, poll, TestBroker } from "./test-broker.ts";

test(
  "a paired Zigbee2MQTT light follows the availability that Zigbee2MQTT retains",
  { timeout: 60000 },
  async () => {
    const binary = process.env.HOBOKEN_TEST_BROKER;
    assert(binary);
    const directory = mkdtempSync(path.join(tmpdir(), "hoboken-z2m-"));
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => {
      rmSync(directory, { recursive: true, force: true });
    });
    HAPStorage.setCustomStoragePath(directory);
    const [brokerPort, hapPort] = await freePortPair();
    const broker = new TestBroker(binary, directory, brokerPort);
    cleanup.defer(() => broker.stop());
    await broker.start();

    const zigbee = await connectAsync(broker.url, { reconnectPeriod: 0 });
    cleanup.defer(async () => {
      await zigbee.endAsync(true);
    });
    const publish = (topic: string, value: unknown) =>
      zigbee.publishAsync(
        `zigbee2mqtt/entryway/sconce${topic}`,
        JSON.stringify(value),
        {
          qos: 1,
          retain: true,
        },
      );
    const received: [string, string][] = [];
    zigbee.on("message", (topic, payload) => {
      received.push([topic, payload.toString()]);
    });
    await zigbee.subscribeAsync([
      "zigbee2mqtt/entryway/sconce/set",
      "zigbee2mqtt/entryway/sconce/get",
    ]);
    const commands = (suffix: string) =>
      received.filter(([topic]) => topic.endsWith(suffix));
    await publish("", { state: "OFF" });
    await publish("/availability", { state: "offline" });

    const handle = await startBridge(
      validateConfig({
        bridge: {
          name: "Z2M Bridge",
          mac: "0E:36:29:42:81:29",
          pincode: "031-45-154",
          port: hapPort,
        },
        mqtt: { url: broker.url },
        devices: [
          {
            name: "Entryway Sconce",
            topic: "zigbee2mqtt/entryway/sconce",
            capabilities: ["on_off"],
          },
        ],
      }),
      "integration",
    );
    cleanup.defer(() => handle.shutdown());
    const client = new HttpClient(
      "z2m-test-controller",
      "127.0.0.1",
      handle.hapPort,
    );
    cleanup.defer(() => client.close());
    await client.pairSetup("031-45-154");
    const accessory = handle.bridge.bridgedAccessories[0];
    const characteristic = accessory
      ?.getService(Service.Lightbulb)
      ?.getCharacteristic(Characteristic.On);
    assert(accessory && characteristic);
    const id = `${String(accessory.aid)}.${String(characteristic.iid)}`;
    const read = async () => {
      const response = await client.getCharacteristics([id]);
      const result = response.characteristics[0];
      assert(result);
      return result.value ?? result.status;
    };
    const write = async (value: boolean) => {
      const response = (await client.setCharacteristics({
        [id]: value,
      })) as unknown as { characteristics: { status?: number }[] };
      assert(response.characteristics[0]);
      return response.characteristics[0].status ?? 0;
    };
    const failure = HAPStatus.SERVICE_COMMUNICATION_FAILURE;

    // The retained state is there, but the device is offline, so a read fails
    // and a write publishes nothing.
    await poll(async () => (await read()) === failure);
    assert.equal(await write(true), failure);
    await publish("/availability", { state: "online" });
    await poll(async () => (await read()) === 0);
    await poll(() => commands("/get").length > 0);
    assert.deepEqual(commands("/set"), []);

    assert.equal(await write(true), 0);
    await poll(() => commands("/set").length === 1);
    assert.deepEqual(commands("/set"), [
      ["zigbee2mqtt/entryway/sconce/set", '{"state":"ON"}'],
    ]);

    await publish("/availability", { state: "offline" });
    await poll(async () => (await read()) === failure);
    assert.equal(await write(false), failure);
    await publish("", { state: "OFF" });
    await publish("/availability", { state: "online" });
    await poll(async () => (await read()) === 0);
    assert.equal(commands("/set").length, 1);
  },
);
