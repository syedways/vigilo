import { describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { chromium, type Locator, type Page } from "playwright";
import { checkServer, openServerDatabase, postResults, temporaryDirectory, tokenFile, writeConfig } from "../fixtures";

const timeout = 30_000;
const media = '[data-check-id="media-volume"]';

async function dashboard(test: (page: Page, recover: () => Promise<void>) => Promise<void>) {
  await using dir = await temporaryDirectory();
  const dbPath = join(dir.path, "state.db");
  const token = randomBytes(32).toString("hex");
  const probe = { name: "Edge", interval: "1h" };
  const job = { kind: "reported", source: "storage", interval: "1h", report_within: "2h", failure_threshold: 1 };
  const config = await writeConfig(dir.path, {
    auth: "none", storage: { path: dbPath }, startup_grace: "1h",
    sources: { storage: await tokenFile(dir.path, "storage", token) },
    agents: { archive: await tokenFile(dir.path, "archive", randomBytes(32).toString("hex")) },
    checks: {
      api: { ...probe, url: "http://127.0.0.1:1/" },
      ssh: { ...probe, address: "127.0.0.1:1" },
      "media-volume": { ...job, collector: "mount" },
      "nightly-backup": { ...job, success_within: "24h" },
    },
  });
  await using browser = await chromium.launch();
  await checkServer(config, async address => {
    const now = Date.now();
    const mount = { source: "storage", check: "media-volume", collector: "mount" };
    const submit = async (results: unknown[]) => {
      const response = await postResults(address, token, results);
      expect(response.status, response.body).toBe(204);
    };
    await submit([
      { ...mount, run_id: "a", observed_at_ms: now - 1000, outcome: "unavailable", reason: "timeout", evidence: null },
      { source: "storage", check: "nightly-backup", run_id: "backup", observed_at_ms: now - 3 * 3600_000, outcome: "success" },
    ]);
    const recover = () => submit([{
      ...mount, run_id: "b", observed_at_ms: now, outcome: "healthy", reason: "mounted", evidence: { stage: "mount" },
    }]);
    // Load a dense history without waiting for scheduler ticks.
    using db = openServerDatabase(dbPath);
    const insert = db.prepare(`INSERT INTO check_results
      (check_name, source, checked_at_ms, duration_ms, outcome, reason, status_code)
      VALUES ('api', 'server', ?, ?, ?, ?, ?)`);
    db.transaction(() => {
      for (let i = 90; i > 0; i--) {
        const failed = i === 45;
        insert.run(now - i * 1000, i, failed ? "down" : "up", failed ? "unexpected_response" : null, failed ? 503 : 200);
      }
    }).immediate();
    await using page = await browser.newPage({
      baseURL: address, hasTouch: true, viewport: { width: 390, height: 844 }, reducedMotion: "reduce",
    });
    page.setDefaultTimeout(5_000);
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await test(page, recover);
    expect(errors).toEqual([]);
  }, { timeout });
}

async function visit(page: Page, path: string) {
  await page.goto(path);
  await page.locator('[data-state="live"]').waitFor();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

// Check rendered text bounds, including clipping by a narrower parent cell.
async function expectLine(label: Locator, text: string) {
  expect(await label.innerText()).toBe(text);
  const bounds = await label.evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const box = range.getBoundingClientRect();
    const cell = element.closest("th, td")!.getBoundingClientRect();
    return {
      lines: range.getClientRects().length,
      visible: box.width > 0 && box.left >= cell.left - 1 && box.right <= cell.right + 1 && box.right <= innerWidth,
      clipped: element.scrollWidth > element.clientWidth + 1,
    };
  });
  expect(bounds, text).toEqual({ lines: 1, visible: true, clipped: false });
}

describe("Embedded dashboard in Chromium", () => {
  it("keeps check identities and source warnings readable from phone to desktop", async () => {
    await dashboard(async page => {
      await visit(page, "/checks");
      for (const width of [320, 390, 1440]) {
        await page.setViewportSize({ width, height: 844 });
        for (const [id, type] of [["api", "HTTP"], ["ssh", "TCP"]] as const) {
          const row = page.locator(`[data-check-id="${id}"]`);
          await expectLine(row.locator(".check-id"), id);
          await expectLine(row.locator('[data-label="Type"]'), type);
          expect(await row.locator(".pill").isVisible()).toBe(true);
        }
      }
      await page.getByRole("button", { name: "Dark theme" }).click();
      await visit(page, "/sources");
      expect(await page.locator("html").getAttribute("data-theme")).toBe("dark");
      for (const width of [320, 390, 1078, 1440]) {
        await page.setViewportSize({ width, height: 844 });
        await expectLine(page.locator(media + " .pill"), "unavailable");
        const backup = page.locator('[data-check-id="nightly-backup"]');
        await expectLine(backup.locator("th a"), "nightly-backup");
        expect(await backup.locator('[data-tone="warn"]').isVisible()).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      }
    });
  }, timeout);

  it("retains a partial server label selection and keyboard focus through a changed report", async () => {
    await dashboard(async (page, recover) => {
      const gate = Promise.withResolvers<void>();
      await page.route("**/api/v1/sources", async route => {
        await gate.promise;
        await route.continue();
      }, { times: 1 });
      const row = page.locator(media);
      try {
        await page.goto("/sources", { waitUntil: "domcontentloaded" });
        await row.locator("td").first().evaluate(cell => {
          const text = cell.firstChild!;
          window.getSelection()!.setBaseAndExtent(text, 2, text, 7);
        });
      } finally {
        gate.resolve();
      }
      await page.locator('[data-state="live"]').waitFor();
      expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("avail");
      const toggle = row.getByRole("button", { name: "Details for media-volume" });
      await toggle.press("Space");
      await row.getByText("timeout", { exact: true }).waitFor();
      await recover();
      // Trigger a real refresh without moving keyboard focus to its button.
      await page.getByRole("button", { name: "Refresh" }).dispatchEvent("click");
      await row.getByText("healthy", { exact: true }).waitFor();
      expect(await toggle.evaluate(button => button === document.activeElement)).toBe(true);
      expect(await toggle.getAttribute("aria-expanded")).toBe("true");
      await toggle.press("Enter");
      expect(await toggle.getAttribute("aria-expanded")).toBe("false");
    });
  }, timeout);

  it("supports keyboard navigation through an incident, back to its list and on to Agents", async () => {
    await dashboard(async page => {
      await visit(page, "/");
      await page.getByRole("button", { name: "Pause" }).click();
      await page.locator('[data-state="paused"]').waitFor();
      await page.getByRole("button", { name: "Resume" }).click();
      await page.locator('[data-state="live"]').waitFor();
      const nav = page.getByRole("navigation");
      await nav.getByRole("link", { name: "Incidents" }).click();
      const incident = page.locator(".incident-row").getByRole("link", { name: /media-volume/ });
      await incident.press("Enter");
      const title = page.locator("#incident-detail");
      await title.waitFor();
      expect(await title.evaluate(el => document.activeElement === el)).toBe(true);
      const timestamp = page.locator(".incident-facts .stamp").first();
      await timestamp.locator("summary").press("Enter");
      expect(await timestamp.locator("small").innerText()).toContain("GMT");
      await page.goBack();
      await incident.waitFor();
      expect(new URL(page.url()).searchParams.has("incident")).toBe(false);
      await nav.getByRole("link", { name: "Agents" }).click();
      const row = page.locator('[data-agent-name="archive"]');
      await expectLine(row.locator(".pill"), "Never seen");
      await row.getByRole("button").tap();
      expect(await row.locator('[data-label="Last contact"]').isVisible()).toBe(true);
      await page.getByRole("link", { name: "Back to Top" }).press("Enter");
      await page.waitForURL("**/agents#top");
      await page.keyboard.press("Tab");
      expect(await page.locator("header .brand").evaluate(el => document.activeElement === el)).toBe(true);
    });
  }, timeout);

  it("inspects a failed sample using touch and moves the chart cursor with the keyboard", async () => {
    await dashboard(async page => {
      await visit(page, "/checks?check=api");
      await page.getByLabel("Chart sample window").selectOption("90");
      const bars = page.locator(".avail-bar");
      expect(await bars.count()).toBe(90);
      const failed = page.locator('.avail-bar[data-tone="bad"]').first();
      await failed.tap();
      const readout = page.locator(".chart-readout").first();
      expect(await readout.innerText()).toContain("HTTP 503");
      await failed.press("Home");
      expect(await bars.first().getAttribute("aria-label")).toBe(await readout.innerText());
      await page.keyboard.press("ArrowRight");
      expect(await bars.nth(1).getAttribute("aria-label")).toBe(await readout.innerText());
      expect(await bars.nth(1).evaluate(bar => document.activeElement === bar)).toBe(true);
    });
  }, timeout);
});
