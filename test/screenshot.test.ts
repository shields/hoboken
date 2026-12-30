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
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import pixelmatch from "pixelmatch";
import { chromium, type Page } from "playwright";
import { PNG } from "pngjs";
import { Registry } from "prom-client";
import { captureStatusPage } from "../demo/capture.ts";
import { fixtureData } from "../demo/fixture.ts";
import {
  startMetricsServer,
  type MetricsServer,
  type StatusData,
} from "../src/metrics.ts";

const GOLDEN_FILE = "demo/status-page.png";

// Golden file is rendered in Docker for deterministic fonts; skip outside Docker.
describe.skipIf(!process.env.PLAYWRIGHT_IN_DOCKER)(
  "screenshot golden file",
  () => {
    async function withStatusPage(
      check: (page: Page, data: StatusData, ms: MetricsServer) => Promise<void>,
    ) {
      const data = structuredClone(fixtureData);
      data.devices[0]!.name = "Downstairs Bathroom";
      const browser = await chromium.launch({ args: ["--no-sandbox"] });
      const ms = startMetricsServer(0, new Registry(), "127.0.0.1", () => data);
      try {
        const page = await browser.newPage({
          viewport: { width: 800, height: 800 },
          timezoneId: "America/Los_Angeles",
          locale: "en-US",
        });
        await page.clock.setFixedTime(new Date("2030-01-01T03:30:00Z"));
        const addr = ms.server.address();
        if (!addr || typeof addr === "string")
          throw new Error("No metrics port");
        await page.goto(`http://127.0.0.1:${String(addr.port)}/`);
        await page.waitForFunction("src.readyState === EventSource.OPEN");
        await check(page, data, ms);
      } finally {
        await browser.close();
        await ms.close();
      }
    }

    test("attention links, device details and focus survive live updates on a phone", async () => {
      await withStatusPage(async (page, data, ms) => {
        const devices = page.getByRole("table", { name: "Devices" });
        expect(await page.locator("section h2").allTextContents()).toEqual([
          "2 devices need attention",
          "Devices",
          "Adaptive Lighting",
        ]);
        const names = await devices.locator("summary").allTextContents();
        expect(names).toHaveLength(10);
        expect(names).toEqual(names.toSorted((a, b) => a.localeCompare(b)));
        expect(await devices.locator("details[open]").count()).toBe(0);
        const kitchen = devices.locator("summary", {
          hasText: "Kitchen Pendant",
        });
        await page
          .getByRole("link", { name: "Kitchen Pendant" })
          .press("Enter");
        expect(
          await kitchen.evaluate((el) => el === document.activeElement),
        ).toBe(true);
        expect(
          await devices
            .getByText("kitchen_pendant", { exact: true })
            .isVisible(),
        ).toBe(true);
        const room = devices.locator("summary", {
          hasText: "Downstairs Bathroom",
        });
        await room.click();
        expect(await devices.getByText("Movie Mode (id: 1)").isVisible()).toBe(
          true,
        );
        expect(
          await devices
            .getByRole("cell", { name: "Brightness", exact: true })
            .first()
            .isVisible(),
        ).toBe(true);
        const curtain = devices.locator(".readout", {
          hasText: "Living Room Curtain",
        });
        expect(await curtain.locator("td").allTextContents()).toEqual([
          "OpeningInferred",
          "40%",
          "80%",
        ]);
        for (const width of [800, 375]) {
          await page.setViewportSize({ width, height: 800 });
          expect(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
          ).toBe(true);
          expect(await devices.locator("details[open]").count()).toBe(2);
        }
        for (const brightness of [127, 254]) {
          if (brightness === 254)
            await page.evaluate("document.startViewTransition = undefined");
          data.devices[0]!.state!.brightness = brightness;
          data.devices[3]!.state = { state: "OFF" };
          ms.notifyStateChange();
          const row = devices.locator(".readout", {
            hasText: "Downstairs Bathroom",
          });
          await row.getByText(brightness === 127 ? "50%" : "100%").waitFor();
          expect(await devices.locator("details[open]").count()).toBe(2);
          expect(
            await room.evaluate((el) => el === document.activeElement),
          ).toBe(true);
          expect(
            await page.getByRole("link", { name: "Kitchen Pendant" }).count(),
          ).toBe(0);
          expect(
            await devices
              .getByText("kitchen_pendant", { exact: true })
              .isVisible(),
          ).toBe(true);
        }
        await page.keyboard.press("Enter");
        expect(await devices.locator("details[open]").count()).toBe(1);
      });
    }, 30000);

    test("the open page follows the system palette and gauges follow reports and targets", async () => {
      await withStatusPage(async (page, data, ms) => {
        const row = page.locator(".readout", {
          hasText: "Living Room Curtain",
        });
        const gauge = row.locator(".gauge");
        const palette = () =>
          page.evaluate(() => {
            const style = (selector: string) =>
              getComputedStyle(document.querySelector(selector)!);
            return {
              panel: style(".devices").backgroundColor,
              ink: style(".devices").color,
              track: style(".gauge").backgroundColor,
              fill: style(".gauge i").backgroundColor,
              marker: style(".gauge b").backgroundColor,
              curve: style(".plot .solid.high").stroke,
            };
          });
        const light = await palette();
        await page.emulateMedia({ colorScheme: "dark" });
        const dark = await palette();
        expect(dark.panel).toBe("rgb(22, 34, 45)");
        expect(dark.ink).toBe("rgb(225, 235, 243)");
        expect(dark.marker).toBe(dark.ink);
        expect(dark.fill).not.toBe(dark.track);
        expect(dark.fill).not.toBe(light.fill);
        expect(dark.curve).not.toBe(light.curve);
        for (const [width, current, target] of [
          [800, 0, 100],
          [375, 100, 0],
        ] as const) {
          await page.setViewportSize({ width, height: 800 });
          const state = data.curtains![0]!.state!;
          state.current_position = current;
          state.target_position = target;
          ms.notifyStateChange();
          await row
            .locator("td:nth-child(3)", {
              hasText: new RegExp(`^${String(current)}%$`),
            })
            .waitFor();
          const track = (await gauge.boundingBox())!;
          const fill = await gauge
            .locator("i")
            .evaluate((el) => el.getBoundingClientRect().width);
          const marker = (await gauge.locator("b").boundingBox())!;
          expect(fill).toBeCloseTo((track.width * current) / 100);
          expect(marker.x + marker.width / 2).toBeCloseTo(
            track.x + (track.width * target) / 100,
          );
          expect(marker.height).toBeGreaterThan(track.height);
        }
        await page.emulateMedia({ colorScheme: "light" });
        expect(await palette()).toEqual(light);
      });
    }, 30000);

    test("the schedule fits a phone and its details stay open across live updates", async () => {
      await withStatusPage(async (page, data, ms) => {
        const panel = page.locator(".lighting");
        const table = panel.getByRole("table", {
          name: "Adaptive Lighting by light",
        });
        expect(await table.getByRole("columnheader").allTextContents()).toEqual(
          ["Light", "Power", "Brightness", "Mode", "Target", "Reported"],
        );
        expect(await table.getByRole("rowheader").count()).toBe(3);
        expect(
          await panel
            .locator("h2")
            .evaluate((el) => getComputedStyle(el).color),
        ).toBe(
          await page
            .locator(".device:not(.lighting) h2")
            .first()
            .evaluate((el) => getComputedStyle(el).color),
        );
        const light = table.locator("tbody", {
          hasText: "Downstairs Bathroom",
        });
        const settings = light.locator(".settings");
        expect(await settings.isVisible()).toBe(false);
        const plot = panel.locator(".plot");
        const tip = plot.getByRole("tooltip", { includeHidden: true });
        const hover = async (fraction: number, kelvins: number) => {
          const box = (await plot.boundingBox())!;
          await plot.hover({
            position: {
              x: box.width * fraction,
              y: (box.height * (5000 - kelvins)) / 3000,
            },
          });
        };
        for (const x of [0.05, 0.95]) {
          await hover(x, 2404);
          expect(await tip.isVisible()).toBe(true);
          expect(await tip.textContent()).toContain(
            "LED Strip · Light limit\n2404 K (416 mireds)",
          );
        }
        await hover(0.55, 4900);
        expect(await tip.textContent()).toContain(
          "Downstairs Bathroom · 100% brightness\n4950 K (202 mireds)\n2026-11-25 21:",
        );
        await hover(0.55, 3000);
        expect(await tip.textContent()).toContain(
          "Downstairs Bathroom · 10% brightness\n3003 K (333 mireds)",
        );
        const reading = async (hours: number, kelvins: number) => {
          await plot.evaluate(
            (el, { hours, kelvins }) => {
              const rect = el.getBoundingClientRect();
              el.dispatchEvent(
                new PointerEvent("pointermove", {
                  clientX: rect.left + (rect.width * hours) / 24,
                  clientY: rect.top + (rect.height * (5000 - kelvins)) / 3000,
                }),
              );
            },
            { hours, kelvins },
          );
          return tip.textContent();
        };
        expect(await reading(7.5, 2813)).toBe(
          "Downstairs Bathroom · 100% brightness\n2793 K (358 mireds)\n2026-11-25 15:30:00 UTC",
        );
        expect(await reading(15, 2982)).toBe(
          "Downstairs Bathroom · 10% brightness\n2976 K (336 mireds)\n2026-11-25 23:00:00 UTC",
        );
        expect(await reading(19, 2554)).toBe(
          "LED Strip · 10% brightness\n2545 K (393 mireds)\n2026-11-26 03:00:00 UTC",
        );
        expect(await reading(19, 2470)).toBe(
          "Downstairs Bathroom · 10% brightness\n2445 K (409 mireds)\n2026-11-26 03:00:00 UTC",
        );
        await hover(0.55, 3900);
        expect(await tip.isVisible()).toBe(false);
        await page.setViewportSize({ width: 375, height: 800 });
        for (const column of ["Target", "Reported"]) {
          const header = table.getByRole("columnheader", { name: column });
          const cells = table.locator(
            column === "Target" ? ".target-temp" : ".reported",
          );
          const left = await header.evaluate(
            (el) => el.getBoundingClientRect().left,
          );
          expect(
            await cells.evaluateAll((els) =>
              els.map((el) => el.getBoundingClientRect().left),
            ),
          ).toEqual([left, left, left]);
        }
        await light.locator("summary").click();
        expect(await settings.isVisible()).toBe(true);
        expect(await table.locator(".settings:visible").count()).toBe(1);
        expect(
          await panel.evaluate((el) => el.scrollWidth <= el.clientWidth),
        ).toBe(true);
        expect(await panel.locator("svg").count()).toBe(1);
        expect(
          await panel
            .locator(".schedule")
            .evaluate((el) => getComputedStyle(el).fontFamily),
        ).not.toContain("monospace");
        expect(await panel.locator(".schedule-range").textContent()).toBe(
          "2026-11-25 08:00:00 → 2026-11-26 08:00:00 UTC",
        );
        expect(await panel.locator(".times span").allTextContents()).toEqual([
          "08:00",
          "14:00",
          "20:00",
          "02:00",
          "08:00",
        ]);
        expect(await panel.locator(".clock").textContent()).toBe(
          "Latest 00:00:00 UTC",
        );
        expect(await panel.locator(".latest").getAttribute("style")).toContain(
          "66.66",
        );
        const target = panel.locator('.target[title^="Downstairs Bathroom"]');
        expect(await target.getAttribute("style")).toContain("66.66");
        expect(await light.locator("time").first().textContent()).toContain(
          "2026-11-26 00:00:00 UTC",
        );
        await hover(0.95, 2404);
        for (const version of ["transitions", "fallback"]) {
          if (version === "fallback")
            await page.evaluate("document.startViewTransition = undefined");
          data.devices[0]!.adaptiveLighting!.target!.at += 3_600_000;
          data.bridge.version = version;
          ms.notifyStateChange();
          await page.getByText(`Version ${version}`).waitFor();
          expect(await panel.locator(".clock").textContent()).toBe(
            version === "transitions"
              ? "Latest 01:00:00 UTC"
              : "Latest 02:00:00 UTC",
          );
          expect(await target.getAttribute("style")).toContain(
            version === "transitions" ? "70.83" : "75%",
          );
          expect(await panel.locator("details[open]").count()).toBe(1);
          await tip.waitFor({ timeout: 3000 });
          expect(await tip.textContent()).toContain("2026-11-26 06:");
          expect(
            await plot.evaluate((el) => el.scrollWidth <= el.clientWidth),
          ).toBe(true);
          expect(
            await light
              .getByText("Active schedule", { exact: true })
              .isVisible(),
          ).toBe(true);
        }
        await light.locator("summary").press("Enter");
        expect(await settings.isVisible()).toBe(false);
      });
    }, 30000);

    test("matches demo/status-page.png", async () => {
      if (!existsSync(GOLDEN_FILE)) {
        throw new Error(
          `Golden file ${GOLDEN_FILE} not found. Run \`make golden-screenshot\` to generate it.`,
        );
      }

      const actualPng = await captureStatusPage();
      const expectedPng = await readFile(GOLDEN_FILE);

      const actual = PNG.sync.read(actualPng);
      const expected = PNG.sync.read(expectedPng);

      expect(actual.width).toBe(expected.width);
      expect(actual.height).toBe(expected.height);

      const diff = new PNG({ width: actual.width, height: actual.height });

      // Golden generation and this test run in the same Docker image, so
      // rendering is byte-identical: enforce zero pixel tolerance. threshold: 0
      // counts any nonzero color difference, and includeAA: true disables
      // pixelmatch's default anti-aliasing detection (which would otherwise
      // skip differing edge pixels).
      const numDiff = pixelmatch(
        actual.data,
        expected.data,
        diff.data,
        actual.width,
        actual.height,
        { threshold: 0, includeAA: true },
      );

      if (!(numDiff > 0)) {
        return;
      }

      await writeFile("demo/status-page-actual.png", actualPng);
      await writeFile("demo/status-page-diff.png", PNG.sync.write(diff));
      throw new Error(
        `Screenshot differs by ${String(numDiff)} pixels. ` +
          "Actual and diff saved to demo/. Run `make golden-screenshot` to regenerate.",
      );
    }, 30000);
  },
);
