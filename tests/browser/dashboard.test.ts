import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { chromium, type Browser, type Locator, type Page } from "playwright";
import { checkServer, openServerDatabase, postResults, temporaryDirectory, tokenFile, writeConfig } from "../fixtures";

const timeout = 30_000;
const media = '[data-check-id="media-volume"]';
const focused = (element: Element) => element === document.activeElement;

const it = test.extend<{ browser: Browser; dashboard: { page: Page; recover: () => Promise<void> } }>({
  browser: [async ({}, use) => {
    await using browser = await chromium.launch();
    await use(browser);
  }, { scope: "file" }],
  dashboard: async ({ browser }, use) => {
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
    await checkServer(config, async address => {
      const now = Date.now();
      const mount = { source: "storage", check: "media-volume", collector: "mount" };
      const submit = async (results: unknown[]) => {
        const response = await postResults(address, token, results);
        expect(response.status, response.body).toBe(204);
      };
      await submit([
        { ...mount, run_id: "a", observed_at_ms: now - 12_000, outcome: "unavailable", reason: "timeout", evidence: null },
        { source: "storage", check: "nightly-backup", run_id: "backup", observed_at_ms: now - 3 * 3600_000, outcome: "success" },
      ]);
      const recover = () => submit([{
        ...mount, run_id: "b", observed_at_ms: now, outcome: "healthy", reason: "mounted", evidence: { stage: "mount" },
      }]);
      // Place the diagnostic beyond the ten rows initially visible in the live table.
      using db = openServerDatabase(dbPath);
      db.run(`WITH RECURSIVE seq(i) AS (VALUES(90) UNION ALL SELECT i-1 FROM seq WHERE i > 1)
        INSERT INTO check_results(check_name, source, checked_at_ms, duration_ms, outcome, reason, status_code, detail)
        SELECT 'api', 'server', ? - i*1000, i,
          iif(i = 11, 'down', 'up'), iif(i = 11, 'unexpected_response', NULL), iif(i = 11, 503, 200),
          iif(i = 11, 'upstream HTTP status 503', NULL)
        FROM seq ORDER BY i DESC`, [now]);
      await using page = await browser.newPage({
        baseURL: address, hasTouch: true, viewport: { width: 390, height: 844 }, reducedMotion: "reduce",
      });
      page.setDefaultTimeout(5_000);
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await use({ page, recover });
      expect(errors).toEqual([]);
    }, { timeout });
  },
});

async function visit(page: Page, path: string) {
  await page.goto(path);
  await page.locator('[data-state="live"]').waitFor();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

async function selectBeforeLoad(page: Page, path: string, api: string, cell: Locator, selected: string) {
  await page.route(api, async route => {
    await cell.evaluate((element, text) => {
      const node = element.firstChild!;
      const start = node.nodeValue!.indexOf(text);
      window.getSelection()!.setBaseAndExtent(node, start, node, start + text.length);
    }, selected).finally(() => route.continue());
  }, { times: 1 });
  await visit(page, path);
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(selected);
}

// Check rendered text bounds, including clipping by a narrower parent cell.
async function expectLine(label: Locator, text: string) {
  expect(await label.innerText()).toBe(text);
  const bounds = await label.evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const box = range.getBoundingClientRect();
    const cell = element.closest("th, td")!.getBoundingClientRect();
    const visible = box.width > 0 && box.left >= cell.left - 1 && box.right <= Math.min(cell.right + 1, innerWidth);
    return { lines: range.getClientRects().length, visible, clipped: element.scrollWidth > element.clientWidth + 1 };
  });
  expect(bounds, text).toEqual({ lines: 1, visible: true, clipped: false });
}

describe("Embedded dashboard in Chromium", () => {
  it("keeps check identities and source warnings readable from phone to desktop", async ({ dashboard: { page } }) => {
    await visit(page, "/checks?by=group");
    for (const width of [320, 375, 390, 450, 451, 920, 1024, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      const rows = await page.locator("nav a").evaluateAll(links => {
        const top = links.map(link => link.getBoundingClientRect().top);
        return top.map(y => top.filter(t => t === y).length);
      });
      expect(rows).toEqual(Array(6).fill(width <= 450 ? 3 : 6));
      for (const [id, type] of [["api", "HTTP"], ["ssh", "TCP"]] as const) {
        const row = page.locator(`[data-check-id="${id}"]`);
        await expectLine(row.locator(".check-id"), id);
        await expectLine(row.locator('[data-label="Type"]'), type);
        expect(await row.locator(".pill").isVisible()).toBe(true);
      }
    }
    const mixed = page.getByRole("table").filter({ has: page.locator(media) });
    await expectLine(mixed.getByRole("columnheader", { name: "Duration / Source" }), "Duration / Source");
    await expectLine(page.locator(media + ' [data-label="Source"]'), "storage");
    await page.getByRole("button", { name: "Dark theme" }).click();
    await visit(page, "/sources");
    expect(await page.locator("html").getAttribute("data-theme")).toBe("dark");
    for (const width of [320, 390, 670, 735, 1078, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      await expectLine(page.locator(media + " .pill"), "unavailable");
      const backup = page.locator('[data-check-id="nightly-backup"]');
      await expectLine(backup.locator("th a"), "nightly-backup");
      expect(await backup.locator('[data-tone="warn"]').isVisible()).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
  }, timeout);

  it("distinguishes failed samples and keeps durations aligned if a history request fails", async ({ dashboard: { page } }) => {
    await page.setViewportSize({ width: 720, height: 844 });
    await visit(page, "/checks?by=group&q=Edge");
    const resultWindow = page.getByLabel("Inventory result window");
    await resultWindow.selectOption("30");
    const bars = page.locator('[data-check-id="api"] .recent svg path');
    await bars.nth(1).waitFor({ state: "attached" });
    const strokes = await bars.evaluateAll(paths => paths.map(path => getComputedStyle(path).stroke));
    expect(new Set(strokes).size).toBe(2);
    await page.route("**/api/v1/checks/api/history?limit=15", route => route.fulfill({ status: 503 }));
    await resultWindow.selectOption("15");
    await page.getByText("History unavailable").waitFor();
    const cells = page.locator('[data-label="Duration"]:visible');
    const positions = await cells.evaluateAll(items => items.map(item => item.getBoundingClientRect().x));
    expect(positions).toHaveLength(3);
    expect(new Set(positions).size).toBe(1);
  }, timeout);

  it("reveals a selected server diagnostic past row ten in a hidden column", async ({ dashboard: { page } }) => {
    const cell = page.locator('[data-field="detail"]').filter({ hasText: "HTTP status 503" });
    await selectBeforeLoad(page, "/checks?check=api", "**/api/v1/checks/api/history?limit=100", cell, "status 503");
    expect(await cell.isVisible()).toBe(true);
    expect(await page.locator("tr").filter({ has: cell }).getByRole("button").getAttribute("aria-expanded")).toBe("true");
  }, timeout);

  it("retains a partial server label selection and keyboard focus through a changed report", async ({ dashboard: { page, recover } }) => {
    const row = page.locator(media);
    await selectBeforeLoad(page, "/sources", "**/api/v1/sources", row.locator("td").first(), "avail");
    const toggle = row.getByRole("button", { name: "Details for media-volume" });
    await toggle.press("Space");
    await row.getByText("timeout", { exact: true }).waitFor();
    await recover();
    // Trigger a real refresh without moving keyboard focus to its button.
    await page.getByRole("button", { name: "Refresh" }).dispatchEvent("click");
    await row.getByText("healthy", { exact: true }).waitFor();
    expect(await toggle.evaluate(focused)).toBe(true);
    expect(await toggle.getAttribute("aria-expanded")).toBe("true");
    await toggle.press("Enter");
    expect(await toggle.getAttribute("aria-expanded")).toBe("false");
  }, timeout);

  it("supports keyboard navigation through an incident, back to its list and on to Agents", async ({ dashboard: { page } }) => {
    await visit(page, "/");
    for (const [name, state] of [["Pause", "paused"], ["Resume", "live"]] as const) {
      await page.getByRole("button", { name }).click();
      await page.locator(`[data-state="${state}"]`).waitFor();
    }
    const nav = page.getByRole("navigation");
    await nav.getByRole("link", { name: "Incidents" }).click();
    const incident = page.locator(".incident-row").getByRole("link", { name: /media-volume/ });
    await incident.press("Enter");
    expect(await page.locator("#incident-detail:visible").evaluate(focused)).toBe(true);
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
    expect(await page.locator("header .brand").evaluate(focused)).toBe(true);
  }, timeout);

  it("inspects a failed sample using touch and moves the chart cursor with the keyboard", async ({ dashboard: { page } }) => {
    await visit(page, "/checks?check=api");
    await page.getByLabel("Chart sample window").selectOption("90");
    const bars = page.locator(".avail-bar");
    expect(await bars.count()).toBe(90);
    await page.locator('.avail-bar[data-tone="bad"]').first().tap();
    const readout = page.locator(".chart-readout").first();
    expect(await readout.innerText()).toContain("HTTP 503");
    for (const [index, key] of ["Home", "ArrowRight"].entries()) {
      await page.keyboard.press(key);
      expect(await bars.nth(index).getAttribute("aria-label")).toBe(await readout.innerText());
      expect(await bars.nth(index).evaluate(focused)).toBe(true);
    }
  }, timeout);
});
