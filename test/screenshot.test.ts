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
import { chromium } from "playwright";
import { PNG } from "pngjs";
import { Registry } from "prom-client";
import { captureStatusPage } from "../demo/capture.ts";
import { fixtureData } from "../demo/fixture.ts";
import { startMetricsServer } from "../src/metrics.ts";

const GOLDEN_FILE = "demo/status-page.png";

// Golden file is rendered in Docker for deterministic fonts; skip outside Docker.
describe.skipIf(!process.env.PLAYWRIGHT_IN_DOCKER)(
  "screenshot golden file",
  () => {
    test("the schedule fits a phone and its details stay open across live updates", async () => {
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
        const panel = page.locator(".lighting");
        const table = panel.getByRole("table", {
          name: "Adaptive Lighting by light",
        });
        expect(await table.getByRole("columnheader").allTextContents()).toEqual(
          ["Light", "Power", "Brightness", "Mode", "Target", "Reported"],
        );
        expect(await table.getByRole("rowheader").count()).toBe(2);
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
          ).toEqual([left, left]);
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
        expect(await panel.locator(".target").getAttribute("style")).toContain(
          "66.66",
        );
        expect(await panel.locator("time").first().textContent()).toContain(
          "2026-11-26 00:00:00 UTC",
        );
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
          expect(
            await panel.locator(".target").getAttribute("style"),
          ).toContain(version === "transitions" ? "70.83" : "75%");
          expect(await panel.locator("details[open]").count()).toBe(1);
          expect(
            await panel
              .getByText("Active schedule", { exact: true })
              .isVisible(),
          ).toBe(true);
        }
        await light.locator("summary").press("Enter");
        expect(await settings.isVisible()).toBe(false);
      } finally {
        await browser.close();
        await ms.close();
      }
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
