import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { chromium, type Browser, type Locator, type Page, type Route } from "playwright";
import { type Guard, list, nonnegative, positive, record, shape } from "../../web/guards";
import type { Notification } from "../../web/incident-api";
import { isDetail, isStatus } from "../../web/model";
import { checkServer, openServerDatabase, postResults, request, temporaryDirectory, tokenFile, writeConfig } from "../fixtures";

const actionTimeout = 5_000;
const serverOptions = { timeout: 30_000 };
const timeout = serverOptions.timeout + 2 * actionTimeout;
const media = '[data-check-id="media-volume"]';
const focused = (element: Element) => element === document.activeElement;
const inViewport = (element: Element) => {
  const box = element.getBoundingClientRect();
  return box.top >= 0 && box.bottom <= window.innerHeight;
};

const it = test.extend<{
  browser: Browser;
  dashboard: { page: Page; db: ReturnType<typeof openServerDatabase>; recover: () => Promise<void> };
  resources: { page: Page; reportZero: () => Promise<void> };
}>({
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
        "media-volume": { ...job, collector: "mount", recovery_threshold: 1 },
        "nightly-backup": { ...job, success_within: "24h" },
      },
    });
    await checkServer(config, async address => {
      const now = Date.now();
      const mount = { source: "storage", check: "media-volume", collector: "mount" };
      await submit(address, token, [
        { ...mount, run_id: "a", observed_at_ms: now - 12_000, outcome: "unavailable", reason: "timeout", evidence: null },
        { source: "storage", check: "nightly-backup", run_id: "backup", observed_at_ms: now - 3 * 3600_000, outcome: "success" },
      ]);
      const recover = () => submit(address, token, [{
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
      await withPage(browser, address, page => use({ page, db, recover }));
    }, serverOptions);
  },
  resources: async ({ browser }, use) => {
    await using dir = await temporaryDirectory();
    const token = randomBytes(32).toString("hex");
    const job = { kind: "reported", source: "storage", interval: "1m", report_within: "10m" };
    const config = await writeConfig(dir.path, {
      auth: "none", storage: { path: join(dir.path, "state.db") },
      sources: { storage: await tokenFile(dir.path, "storage", token) },
      agents: { archive: await tokenFile(dir.path, "archive", randomBytes(32).toString("hex")) },
      checks: {
        drive: { ...job, collector: "disk" },
        sensor: { ...job, collector: "temperature" },
        spare: { ...job, collector: "disk" },
        data: { ...job, collector: "filesystem" },
      },
    });
    await checkServer(config, async address => {
      // Center observations in the last six one-minute buckets for the duration of the test.
      const latest = Date.now() - 30_000;
      const disk = (minutesAgo: number, bytes: number) => ({
        source: "storage", check: "drive", collector: "disk", run_id: "disk-" + minutesAgo,
        observed_at_ms: latest - minutesAgo * 60_000, outcome: "healthy", reason: "measured",
        evidence: { epoch: "ab".repeat(16), read_bytes: bytes, write_bytes: 0 },
      });
      await submit(address, token, [
        disk(5, 0), disk(4, 60), disk(2, 300), disk(1, 0),
        { source: "storage", check: "data", collector: "filesystem", run_id: "volume-prev",
          observed_at_ms: latest - 360_000, outcome: "healthy", reason: "measured",
          evidence: { read_only: false, total_bytes: 2 ** 40, available_bytes: 2 ** 35 + 2 ** 30,
            total_inodes: 8_000_000, available_inodes: 1_935_000, quota_used_bytes: 2 ** 34 - 2 ** 29, quota_limit_bytes: 2 ** 37 } },
        { source: "storage", check: "data", collector: "filesystem", run_id: "volume",
          observed_at_ms: latest, outcome: "healthy", reason: "measured",
          evidence: { read_only: false, total_bytes: 2 ** 40, available_bytes: 2 ** 35,
            total_inodes: 8_000_000, available_inodes: 1_998_100, quota_used_bytes: 2 ** 34, quota_limit_bytes: 2 ** 37 } },
        { source: "storage", check: "sensor", collector: "temperature", run_id: "missing",
          observed_at_ms: latest, outcome: "unavailable", reason: "query_failed", evidence: null },
      ]);
      const reportZero = () => submit(address, token, [disk(0, 0)]);
      await withPage(browser, address, page => use({ page, reportZero }));
    }, serverOptions);
  },
});

async function submit(address: string, token: string, results: unknown[]) {
  const response = await postResults(address, token, results);
  expect(response.status, response.body).toBe(204);
}

async function withPage(browser: Browser, address: string, use: (page: Page) => Promise<void>) {
  await using page = await browser.newPage({
    baseURL: address, hasTouch: true, viewport: { width: 390, height: 844 }, reducedMotion: "reduce",
  });
  page.setDefaultTimeout(actionTimeout);
  const errors: string[] = [];
  page.on("pageerror", error => {
    if (errors.length < 3) errors.push(error.message.slice(0, 240));
  });
  try {
    await use(page);
  } catch (error) {
    if (error instanceof Error && errors.length) error.message += "\nBrowser errors\n" + errors.join("\n");
    throw error;
  } finally {
    // A navigation can show cached data while a routed refresh is still in flight.
    await page.unrouteAll({ behavior: "wait" });
  }
  expect(errors).toEqual([]);
}

async function routeJson<T>(route: Route, valid: Guard<T>) {
  const response = await route.fetch({ timeout: actionTimeout });
  const json: unknown = await response.json();
  if (!valid(json)) throw new Error(`unexpected response from ${response.url()}`);
  return { response, json };
}

async function visit(page: Page, path: string) {
  await page.goto(path);
  await page.locator('[data-state="live"]').waitFor();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

function fitsOptions(select: Locator) {
  // Native selects can ellipsize the value without increasing scrollWidth.
  return select.evaluate(el => {
    const full = el.cloneNode(true) as HTMLElement;
    full.style.cssText = "position:absolute;width:max-content";
    el.after(full);
    const fits = el.clientWidth >= full.clientWidth;
    full.remove();
    return fits;
  });
}

function afterPaint(page: Page) {
  return page.evaluate(() => new Promise<void>(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
}

function activeStyles(page: Page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'))
      .filter(link => link.media !== "not all")
      .map(link => /\/assets\/(\w+)\.css/.exec(link.href)?.[1])
      .filter(Boolean)
      .sort(),
  );
}

async function duringRead(
  page: Page, path: string, navigate: () => Promise<unknown>, inspect: () => Promise<void>, failure?: number,
) {
  const gate = Promise.withResolvers<void>();
  await page.route(path, async route => {
    await gate.promise;
    // Following a server-rendered link can cancel this request before the gate opens.
    if (route.request().failure()) return;
    if (failure) await route.fulfill({ status: failure });
    else await route.continue();
  }, { times: 1 });
  try {
    await Promise.all([page.waitForRequest(path), navigate()]);
    await afterPaint(page);
    await inspect();
  } finally {
    gate.resolve();
  }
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
    const parent = element.closest("th, td")!;
    const cell = (getComputedStyle(parent).display === "contents" ? parent.closest("tr")! : parent).getBoundingClientRect();
    const visible = box.width > 0 && box.left >= cell.left - 1 && box.right <= Math.min(cell.right + 1, innerWidth);
    return { lines: range.getClientRects().length, visible, clipped: element.scrollWidth > element.clientWidth + 1 };
  });
  expect(bounds, text).toEqual({ lines: 1, visible: true, clipped: false });
}

describe("Embedded dashboard in Chromium", () => {
  it("reports browser errors alone and alongside the original test failure", async ({ browser }) => {
    const address = "http://127.0.0.1";
    const failInPage = async (page: Page) => {
      const received = page.waitForEvent("pageerror");
      await page.evaluate(() => queueMicrotask(() => { throw new Error("sample page error"); }));
      await received;
    };
    await expect(withPage(browser, address, failInPage)).rejects.toThrow("sample page error");

    const failure = new Error("sample assertion");
    await expect(withPage(browser, address, async page => {
      await failInPage(page);
      throw failure;
    })).rejects.toBe(failure);
    expect(failure.message).toContain("sample assertion");
    expect(failure.message).toContain("sample page error");
  }, timeout);

  it("reserves space for Overview loading without pushing the footer below a short incident list", async ({ dashboard: { page } }) => {
    await page.setViewportSize({ width: 1366, height: 900 });
    await duringRead(page, "**/api/v1/status?view=summary", () => page.goto("/"), async () => {
      expect(await page.locator(".skeleton").isVisible()).toBe(true);
      expect(await page.locator(".server-meta").evaluate(el => el.getBoundingClientRect().top >= innerHeight)).toBe(true);
    });
    await page.locator('[data-state="live"]').waitFor();

    await visit(page, "/incidents?check=media-volume");
    expect(await page.locator("#incident-list .incident-row").count()).toBe(1);
    expect(await page.locator("body > footer").evaluate(inViewport)).toBe(true);
  }, timeout);

  it("fits the selected state and footer on a short incident page", async ({ dashboard: { page } }) => {
    await visit(page, "/incidents?state=recovered");
    const links = page.locator(".footbar > .flow a");
    for (const width of [320, 375, 768]) {
      await page.setViewportSize({ width, height: 812 });
      expect(await page.locator("body > footer").evaluate(inViewport), String(width)).toBe(true);
      const boxes = await links.evaluateAll(items => items.map(link => {
        const { top, width, height } = link.getBoundingClientRect();
        return { top, width, height };
      }));
      expect(new Set(boxes.map(box => box.top)).size, String(width)).toBe(1);
      expect(boxes.every(box => box.width >= 24 && box.height >= 40)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
    await page.setViewportSize({ width: 320, height: 812 });
    const state = page.getByLabel("Filter by incident state");
    expect(await state.inputValue()).toBe("recovered");
    expect(await fitsOptions(state)).toBe(true);
    expect((await state.boundingBox())!.y).toBe((await page.getByRole("link", { name: "Clear filters" }).boundingBox())!.y);

    const session = await page.context().newCDPSession(page);
    const top = page.getByRole("link", { name: "Back to Top" });
    for (const [width, standard] of [[320, 22], [380, 20], [640, 32]] as const) {
      await page.setViewportSize({ width, height: 812 });
      await session.send("Page.setFontSizes", { fontSizes: { standard } });
      expect((await top.boundingBox())!.y).toBeGreaterThan((await links.first().boundingBox())!.y);
      expect(await top.evaluate(link => getComputedStyle(link).borderLeftWidth)).toBe("0px");
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    }
  }, timeout);

  it("keeps agent and resource links side by side on a phone with missing readings", async ({ resources: { page } }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await visit(page, "/");
    const links = page.locator('.metrics :is(a[href="/reporting/agents"], a[href="/resources"])');
    const boxes = await links.evaluateAll(items => items.map(item => {
      const { top, right, bottom, left, height } = item.getBoundingClientRect();
      return { top, right, bottom, left, height };
    }));
    expect(boxes).toHaveLength(2);
    expect(boxes[0]!.top).toBe(boxes[1]!.top);
    expect(boxes.every(box => box.height >= 44 && box.bottom <= 812)).toBe(true);
    expect(boxes[0]!.right).toBeLessThan(boxes[1]!.left);
  }, timeout);

  it("fits the filters and the ranked readings above the fold, with direct access to the chart", async ({ resources: { page } }) => {
    await visit(page, "/resources?scope=filesystem&sort=available_percent");
    const row = page.locator('[data-resource="data"]');
    const free = row.getByRole("link", { name: /Free space/ });
    const top = (el: Locator) => el.evaluate(node => node.getBoundingClientRect().top);
    for (const width of [320, 375]) {
      await page.setViewportSize({ width, height: 720 });
      expect(await top(page.getByLabel("Filter by scope"))).toBe(await top(page.getByLabel("Sort resources")));
      const count = page.locator(".result-count");
      const clear = page.getByRole("button", { name: "Clear filters" });
      expect(Math.abs(await top(count) - await top(clear))).toBeLessThan(15);
      const numbers = row.locator(".resource-measures strong");
      expect(await numbers.allInnerTexts()).toEqual(["3.13%", "1,998,100", "16 GiB"]);
      const boxes = await numbers.evaluateAll(els => els.map(el => {
        const { top, height, bottom, right } = el.getBoundingClientRect();
        return { top, height, bottom, right };
      }));
      expect(new Set(boxes.map(box => box.top)).size).toBe(1);
      expect(boxes.every(box => box.height < 26 && box.bottom < 720 && box.right <= width)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    await free.tap();
    const slider = page.getByRole("slider", { name: "Inspect Free space" });
    await slider.waitFor();
    expect(await slider.evaluate(focused)).toBe(true);
    expect(await top(page.locator(".resource-plot"))).toBeLessThan(await top(page.locator(".resource-series").first()));
    expect(await page.locator("#resource-reading").innerText()).toEndWith(" · 32 GiB");
    // Three series share one row at 375px and fall back to two columns at 320px.
    const cards = page.locator(".resource-series").first().locator("a");
    const rowCount = () => cards.evaluateAll(els => new Set(els.map(el => Math.round(el.getBoundingClientRect().top))).size);
    expect(await cards.count()).toBe(3);
    expect(await rowCount()).toBe(1);
    await page.setViewportSize({ width: 320, height: 720 });
    expect(await rowCount()).toBe(2);
    await page.goBack();
    await page.setViewportSize({ width: 375, height: 720 });
    await page.getByLabel("Sort resources").selectOption("available_inodes");
    const widths = await row.locator(".resource-measures > div").evaluateAll(els => els.map(el => el.getBoundingClientRect().width));
    expect(widths[1]).toBeGreaterThan(widths[0]!);
    expect(widths[1]).toBeGreaterThan(widths[2]!);
    await page.getByRole("button", { name: "Clear filters" }).tap();
    expect(await page.getByRole("searchbox").evaluate(focused)).toBe(true);
  }, timeout);

  it("keeps server results and expanded attempts readable on phones and tablets", async ({ browser, dashboard: { page, db } }) => {
    db.run("UPDATE check_results SET tls_expires_at_ms = checked_at_ms + 86400000 WHERE check_name = 'api'");
    db.run(`INSERT INTO notifications
      (event_id, incident_id, check_name, destination, destination_kind, destination_fingerprint, event_kind, status,
       source, incident_state, opened_at_ms, consecutive_failures, consecutive_successes, attempt_count, max_attempts, created_at_ms, next_attempt_at_ms)
      SELECT 'test', id, check_name, 'pager', 'ntfy', 'fp', 'open', 'pending',
        'storage', 'firing', opened_at_ms, 1, 0, 1, 3, opened_at_ms, opened_at_ms + 300000 FROM incidents WHERE check_name = 'media-volume'`);
    db.run(`INSERT INTO notification_attempts (notification_id, attempt_number, attempted_at_ms, duration_ms, outcome, status_code)
      SELECT id, 1, created_at_ms, 25, 'retryable_error', 503 FROM notifications`);
    await page.goto("/checks");
    await using snapshot = await browser.newPage({
      baseURL: page.url(), javaScriptEnabled: false, viewport: { width: 320, height: 812 },
    });
    for (const [prefix, count] of [["%EF%BB%BF", 1], ["%C2%85", 0]] as const) {
      const route = "/checks?q=" + prefix + "api";
      await snapshot.goto(route);
      await visit(page, route);
      for (const view of [snapshot, page]) expect(await view.locator('tr[data-check-id="api"]').count(), route).toBe(count);
    }
    await snapshot.goto("/checks?q=media&status=attention");
    expect(await snapshot.locator("tr[data-check-id]").count()).toBe(1);
    expect(await snapshot.locator(media).innerText()).toContain(" · Open #");
    expect(await snapshot.getByRole("link", { name: "Clear filters" }).evaluate(link => link.getClientRects().length)).toBe(1);
    await snapshot.goto("/checks?q=media&status=up");
    expect(await snapshot.locator("tr[data-check-id]").count()).toBe(0);
    expect(await snapshot.getByText("No checks match the active filters.").isVisible()).toBe(true);
    await snapshot.getByRole("link", { name: "Clear filters" }).click();
    expect(await snapshot.locator("tr[data-check-id]").count()).toBe(4);
    const incident = await snapshot.locator(media + ' a[href^="/incidents/"]').getAttribute("href");
    for (const route of ["/checks", "/checks/api", "/incidents", incident!, "/reporting/agents", "/reporting/sources"]) {
      await snapshot.goto(route);
      await snapshot.evaluate(() => document.fonts.ready.then(() => undefined));
      await snapshot.setViewportSize({ width: 375, height: 812 });
      if (route === "/incidents") {
        const check = snapshot.locator("td:has(strong)").first();
        const name = await check.locator("strong").boundingBox();
        const source = await check.locator("small").boundingBox();
        expect(source!.y).toBeGreaterThanOrEqual(name!.y + name!.height);
      }
      if (route === "/checks/api" || route === incident || route === "/reporting/sources") {
        const table = snapshot.locator("table").first();
        const columns = route === "/reporting/sources" ? 3 : 2;
        const aligned = await table.evaluate((table, count) => {
          const header = table.querySelector("thead tr")!;
          const row = table.querySelector("tbody tr")!;
          return [...header.children].slice(0, count).every((cell, i) => {
            const label = cell.getBoundingClientRect();
            return label.width > 1 && label.x === row.children[i]!.getBoundingClientRect().x;
          });
        }, columns);
        expect(aligned, route).toBe(true);
      }
      if (route === "/reporting/sources") {
        const times = snapshot.locator(media + " summary");
        await times.press("Enter");
        expect(await snapshot.locator(media + ' [data-field="Observed"]').isVisible()).toBe(true);
        expect(await times.evaluate(focused)).toBe(true);
      }
      if (route === incident) {
        expect(await snapshot.getByText("Next attempt", { exact: false }).isVisible()).toBe(true);
        await snapshot.locator('[id^="attempts-"]').press("Enter");
        expect(await snapshot.getByRole("cell", { name: "503", exact: false }).isVisible()).toBe(true);
      }
      for (const width of [320, 375, 768]) {
        await snapshot.setViewportSize({ width, height: 812 });
        const widths = await snapshot.locator("main .table-scroll:visible").evaluateAll(tables =>
          tables.map(table => table.scrollWidth - table.clientWidth),
        );
        expect(widths.length, route).toBeGreaterThan(0);
        expect(Math.max(...widths), route).toBeLessThanOrEqual(1);
        expect(await snapshot.evaluate(() => document.documentElement.scrollWidth), route).toBeLessThanOrEqual(width);
      }
    }
  }, timeout);

  it("fits resource filters together on a tablet and marks primary links at rest", async ({ resources: { page } }) => {
    await page.setViewportSize({ width: 768, height: 844 });
    await visit(page, "/resources");
    const tops = await page.locator(".toolbar input, .toolbar select").evaluateAll(controls =>
      controls.map(control => Math.round(control.getBoundingClientRect().top)),
    );
    expect(tops).toHaveLength(3);
    expect(new Set(tops).size).toBe(1);
    await visit(page, "/checks");
    const check = page.locator("tr[data-check-id] th a").first();
    expect(await check.evaluate(a => getComputedStyle(a).textDecorationLine)).toBe("underline");
  }, timeout);

  it("keeps report times open and focused when the live table arrives", async ({ dashboard: { page } }) => {
    const row = page.locator(media);
    await duringRead(page, "**/api/v1/sources", () => page.goto("/reporting/sources"), async () => {
      await page.setViewportSize({ width: 768, height: 844 });
      await row.locator("summary").press("Enter");
      const observed = row.locator('[data-field="Observed"]');
      expect(await observed.isVisible()).toBe(true);
      expect(await observed.evaluate(el => {
        const table = el.closest(".table-scroll")!;
        return el.scrollWidth <= el.clientWidth && table.scrollWidth <= table.clientWidth;
      })).toBe(true);
    });
    const toggle = row.getByRole("button");
    await toggle.waitFor();
    expect(await toggle.evaluate(focused)).toBe(true);
    expect(await toggle.getAttribute("aria-expanded")).toBe("true");
    expect(await row.locator('[data-field="Observed"]').isVisible()).toBe(true);
  }, timeout);

  it("preserves Clear filters focus when live controls replace server links", async ({ resources: { page } }) => {
    for (const route of ["/reporting/agents", "/reporting/sources", "/resources", "/checks"]) {
      const api = route === "/checks" ? "**/api/v1/status?view=summary" : "**/api/v1/" + route.split("/").at(-1);
      await duringRead(page, api, () => page.goto(route + "?q=ar"), async () => {
        await page.getByRole("link", { name: "Clear filters" }).focus();
      });
      await page.locator('[data-state="live"]').waitFor();
      expect(await page.getByRole("button", { name: "Clear filters" }).evaluate(focused)).toBe(true);
      await page.keyboard.press("Enter");
      expect(new URL(page.url()).search).toBe("");
    }
  }, timeout);

  it("keeps a scoped reporting link through hydration and a trip to Checks", async ({ resources: { page } }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    const query = "q=sens&source=storage&status=failures";
    const link = page.locator('[data-focus="report:sensor"]');
    await duringRead(page, "**/api/v1/sources", () => page.goto("/reporting/sources?" + query), async () => {
      expect(await page.locator("[data-check-id]").count()).toBe(1);
      expect(await link.getAttribute("href")).toBe("/checks/sensor?from=sources&" + query);
      await link.focus();
    });
    await page.locator('[data-state="live"]').waitFor();
    expect(await link.evaluate(focused)).toBe(true);
    await page.keyboard.press("Enter");
    await page.locator(".crumb").getByRole("link", { name: "Back to source reports" }).press("Enter");
    await page.getByRole("searchbox", { name: "Search sources and checks" }).waitFor();
    expect(new URL(page.url()).search).toBe("?" + query);
    expect(await page.locator("[data-check-id]").count()).toBe(1);
    await page.getByRole("button", { name: "Clear filters" }).tap();
    expect(await page.locator("[data-check-id]").count()).toBe(4);
    expect(new URL(page.url()).search).toBe("");
  }, timeout);

  it("keeps the full server timestamp inside its resource cell before hydration", async ({ resources: { page } }) => {
    await page.setViewportSize({ width: 768, height: 844 });
    await duringRead(page, "**/assets/resources.js?*", () => page.goto("/resources", { waitUntil: "commit" }), async () => {
      const stamp = page.locator('[data-owner="resource:drive"] time');
      await stamp.waitFor();
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const observed = await stamp.getAttribute("datetime");
      expect(observed).toMatch(/\.\d{3}Z$/);
      expect(await stamp.innerText()).toBe(observed!.slice(0, 19).replace("T", " ") + " UTC");
      expect(await stamp.evaluate(time => {
        const cell = time.closest("td")!;
        return cell.scrollWidth <= cell.clientWidth;
      })).toBe(true);
    });
    await page.locator('[data-state="live"]').waitFor();
  }, timeout);

  for (const width of [320, 1366]) {
    it(`shows an empty resource inventory at ${width}px when no resources are configured`, async ({ dashboard: { page } }) => {
      await page.setViewportSize({ width, height: 844 });
      await visit(page, "/resources");
      await page.getByText("No resources configured.").waitFor();
      expect(await page.getByRole("table").count()).toBe(0);
    }, timeout);

    it(`preserves selection and keyboard navigation for a missing sensor at ${width}px`, async ({ resources: { page } }) => {
      await page.setViewportSize({ width, height: 844 });
      const source = page.locator('[data-owner="resource:sensor"] [data-label="Source"]');
      await selectBeforeLoad(page, "/resources", "**/api/v1/resources", source, "stor");
      await page.locator('[data-resource="spare"]').getByText("No reading", { exact: true }).waitFor();
      const sensor = page.locator('[data-resource="sensor"]');
      await sensor.getByText("Unavailable", { exact: true }).waitFor();
      expect(await sensor.getByRole("link", { name: "Collector query failed" }).getAttribute("href")).toBe("/checks/sensor?from=resources");
      await sensor.getByRole("link", { name: "sensor", exact: true }).press("Enter");
      await page.getByText("No measurements in this window.").waitFor();
      expect(await page.getByRole("slider").count()).toBe(0);
      await page.getByRole("link", { name: "Back to results" }).press("Enter");
      await page.locator("#resource-results:focus").waitFor();
      expect(new URL(page.url()).pathname).toBe("/resources/sensor");
      await page.keyboard.press("Tab");
      expect(await page.getByRole("searchbox").evaluate(focused)).toBe(true);
      await page.getByRole("link", { name: "All resources" }).press("Enter");
      await page.locator(".resource-detail").waitFor({ state: "detached" });
      expect(await page.getByRole("searchbox").evaluate(focused)).toBe(true);
    }, timeout);

    it(`keeps resource gaps and counter resets inspectable at ${width}px`, async ({ resources: { page, reportZero } }) => {
      await page.setViewportSize({ width, height: 844 });
      await visit(page, "/resources");
      await page.getByRole("link", { name: "drive", exact: true }).press("Enter");
      const hour = page.getByRole("link", { name: "1 hour" });
      await hour.waitFor();
      expect(await page.locator("#resource-heading").evaluate(focused)).toBe(true);
      await hour.press("Enter");
      const slider = page.getByRole("slider", { name: "Inspect Read rate" });
      const plot = page.getByRole("figure");
      await plot.getByText("2 / 60 readings").waitFor();
      const theme = page.getByRole("button", { name: "Dark theme" });
      const colors = new Set<string>();
      for (const dark of [false, true]) {
        if (dark) await theme.press("Space");
        expect(await theme.getAttribute("aria-pressed")).toBe(String(dark));
        colors.add(await plot.evaluate(element => getComputedStyle(element).backgroundColor));
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        expect(await plot.locator("circle:visible").count()).toBe(2);
        expect(await slider.isVisible()).toBe(true);
      }
      expect(colors.size).toBe(2);
      const reading = plot.locator("output");
      await plot.locator("svg").tap();
      expect(await reading.innerText()).toMatch(/^Bucket ending .+ · No reading$/);
      expect(await slider.evaluate(focused)).toBe(true);
      await page.keyboard.press("End");
      await page.keyboard.press("ArrowLeft");
      const reset = await reading.innerText();
      expect(reset).toEndWith(" · No reading");
      expect(reset).not.toStartWith("Bucket ending ");
      expect(await slider.getAttribute("aria-valuetext")).toBe(reset);

      // A new zero rate must not replace the inspected reset or steal focus.
      await reportZero();
      await page.getByRole("button", { name: "Refresh" }).dispatchEvent("click");
      await plot.getByText("3 / 60 readings").waitFor();
      expect(await slider.evaluate(focused)).toBe(true);
      expect(await reading.innerText()).toBe(reset);
      await page.keyboard.press("ArrowRight");
      expect(await reading.innerText()).toEndWith(" · 0 B/s");
      await page.keyboard.press("ArrowLeft");
      await page.keyboard.press("ArrowLeft");
      expect(await reading.innerText()).toEndWith(" · 2 B/s");
      await page.keyboard.press("ArrowLeft");
      expect(await reading.innerText()).toMatch(/^Bucket ending .+ · No reading$/);
      await page.keyboard.press("Tab");
      expect(await plot.locator("summary").evaluate(focused)).toBe(true);
      await page.keyboard.press("Enter");
      const rows = plot.locator("tbody tr");
      await rows.last().waitFor();
      expect(await rows.count()).toBe(60);
      expect(await rows.nth(56).locator("td").allInnerTexts()).toEqual(["—", "No reading"]);
      expect((await rows.nth(58).locator("td").allInnerTexts()).join(" · ")).toBe(reset);
      expect(await rows.last().locator("td").last().innerText()).toBe("0 bytes per second");

      // A reading below the open chart should bring its own series into view.
      const write = page.locator('[data-resource="drive"]').getByRole("link", { name: /Write rate.*0 B/ });
      await write.press("Enter");
      await page.getByRole("slider", { name: "Inspect Write rate" }).and(page.locator(":focus")).waitFor();
      expect(new URL(page.url()).searchParams.get("metric")).toBe("write_bytes_per_second");
      await page.goBack();
      await slider.waitFor();
      expect(new URL(page.url()).searchParams.get("window")).toBe("1h");
    }, timeout);
  }

  it("centers overview counts and labels in the same row on tablets and desktops", async ({ dashboard: { page } }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await visit(page, "/");
    for (const width of [768, 1152]) {
      await page.setViewportSize({ width, height: 768 });
      const metrics = await page.locator(".metrics > :not([hidden])").evaluateAll(cells => cells.map(cell => {
        const label = cell.firstElementChild!.getBoundingClientRect();
        const count = cell.querySelector("strong")!.getBoundingClientRect();
        const center = (box: DOMRect) => box.left + box.width / 2;
        const x = center(cell.getBoundingClientRect());
        const centered = [label, count].every(box => Math.abs(center(box) - x) <= 1);
        return { label: label.top, count: count.top, above: label.bottom <= count.top, centered };
      }));
      expect(metrics.length).toBeGreaterThan(1);
      expect(new Set(metrics.map(metric => metric.label)).size).toBe(1);
      expect(new Set(metrics.map(metric => metric.count)).size).toBe(1);
      expect(metrics.every(metric => metric.above && metric.centered)).toBe(true);
    }

    await page.setViewportSize({ width: 375, height: 812 });
    const agents = page.locator('.metrics a[href="/reporting/agents"]');
    const row = await agents.evaluate(link => {
      const label = link.firstElementChild!.getBoundingClientRect();
      const count = link.querySelector("strong")!.getBoundingClientRect();
      return {
        inline: label.right < count.left, height: link.getBoundingClientRect().height,
        fits: link.scrollWidth <= link.clientWidth,
      };
    });
    expect(row.height).toBeGreaterThanOrEqual(44);
    expect(row.inline && row.fits).toBe(true);
  }, timeout);

  it("keeps the live controls in place across pause, resume and sign-in on a phone", async ({ dashboard: { page } }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await visit(page, "/");
    const status = page.locator("[data-vigilo-live] .pill");
    const before = await status.boundingBox();
    const control = (name: string) => page.getByRole("button", { name, exact: true });
    const pause = control("Pause");
    const box = await pause.boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(40);
    expect(box!.height).toBeGreaterThanOrEqual(40);
    await pause.tap();
    const resume = control("Resume");
    expect(await resume.boundingBox()).toEqual(box);
    expect(await resume.locator("svg").isVisible()).toBe(true);
    await resume.press("Enter");
    await page.locator('[data-vigilo-live][data-state="live"]').waitFor();
    expect(await pause.boundingBox()).toEqual(box);
    await page.route("**/api/v1/status?*", route => route.fulfill({ status: 403 }));
    await control("Refresh").tap();
    await page.getByText("Sign in required", { exact: true }).waitFor();
    expect(await status.boundingBox()).toEqual(before);
    expect(await pause.boundingBox()).toEqual(box);

    const session = await page.context().newCDPSession(page);
    await session.send("Page.setFontSizes", { fontSizes: { standard: 24 } });
    const logo = await page.getByRole("link", { name: "Vigilo home" }).first().boundingBox();
    expect((await status.boundingBox())!.x).toBeGreaterThanOrEqual(logo!.x + logo!.width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  }, timeout);

  it("marks the current page and selected filter after focus moves in forced colors", async ({ dashboard: { page } }) => {
    await page.emulateMedia({ forcedColors: "active" });
    await visit(page, "/checks");
    const filters = page.getByRole("group", { name: "Filter checks by status" });
    await filters.getByRole("button", { name: /^Attention \d+$/ }).press("Space");
    await page.getByLabel("Search checks").focus();
    const marked = await filters.getByRole("button").evaluateAll(buttons =>
      buttons.filter(button => getComputedStyle(button).textDecorationLine.includes("underline")).map(button => button.getAttribute("data-focus")),
    );
    expect(marked).toEqual(["attention"]);
    const nav = page.getByRole("navigation", { name: "Main" });
    const active = await nav.locator("a[aria-current]").evaluate(link => getComputedStyle(link).borderBottomColor);
    const others = await nav.locator("a:not([aria-current])").evaluateAll(links =>
      links.map(link => getComputedStyle(link).borderBottomColor),
    );
    expect(others).not.toContain(active);
  }, timeout);

  it("keeps related check filters together as Clear filters appears", async ({ dashboard: { page } }) => {
    await page.route("**/api/v1/status?*", async route => {
      const { response, json } = await routeJson(route, isStatus);
      if (!json.checks[0]) throw new Error("expected a check to group");
      json.checks[0].group = "Production edge services";
      await route.fulfill({ response, json });
    });
    await page.setViewportSize({ width: 768, height: 844 });
    await visit(page, "/checks");
    const options = page.getByRole("button", { name: "View options" });
    const group = page.getByLabel("Filter checks by configured group");
    const sort = page.getByLabel("Sort checks within each status");
    const search = page.getByLabel("Search checks");
    const clear = page.getByRole("button", { name: "Clear filters" });
    const filters = page.getByRole("group", { name: "Filter checks by status" });
    expect(await group.isVisible()).toBe(false);
    await options.press("Enter");
    expect((await group.boundingBox())!.y).toBe((await sort.boundingBox())!.y);
    expect(await fitsOptions(sort)).toBe(true);
    expect(await fitsOptions(group)).toBe(true);
    await sort.selectOption("name");
    await options.press("Space");
    await search.fill("media-volume");
    expect(await page.locator(".result-tools [role=status]").textContent()).toMatch(/^1 of \d+ checks$/);
    expect(await clear.isVisible()).toBe(true);
    await filters.getByRole("button", { name: /^Attention \d+$/ }).click();
    await clear.waitFor();
    await options.press("Enter");
    await page.getByLabel("Inventory result window").selectOption("30");
    await options.press("Enter");
    for (const width of [320, 375, 768, 1366]) {
      await page.setViewportSize({ width, height: 844 });
      const tops = await filters.getByRole("button").evaluateAll(items => items.map(item => item.getBoundingClientRect().top));
      expect(tops).toHaveLength(4);
      expect(new Set(tops).size).toBe(1);
      const button = (await clear.boundingBox())!;
      const count = (await page.locator(".result-tools [role=status]").boundingBox())!;
      expect(button.height).toBeLessThanOrEqual(48);
      expect(button.x - (count.x + count.width)).toBeLessThan(20);
      expect(count.y).toBeGreaterThanOrEqual(button.y);
      expect(count.y + count.height).toBeLessThanOrEqual(button.y + button.height);
      expect(await page.locator(media + " .check-reason").isVisible()).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    await options.press("Enter");
    await page.getByLabel("Inventory result window").selectOption("0");
    await options.press("Enter");
    await clear.press("Enter");
    expect(await search.evaluate(focused)).toBe(true);
    expect(new URL(page.url()).search).toBe("?sort=name");

    await page.setViewportSize({ width: 320, height: 760 });
    await options.press("Enter");
    const session = await page.context().newCDPSession(page);
    await session.send("Page.setFontSizes", { fontSizes: { standard: 32 } });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    const clipped = await page.locator(".toolbar > .filter-group button, .group tbody th, .group .pill, .check-id").evaluateAll(nodes =>
      nodes.filter(node => node.clientWidth && node.scrollWidth > node.clientWidth + 1).map(node => node.textContent));
    expect(clipped).toEqual([]);
  }, timeout);

  it("keeps open incident links in the check disclosure on Overview and Checks", async ({ dashboard: { page } }) => {
    for (const path of ["/", "/checks"]) {
      await visit(page, path);
      const row = page.locator(media);
      const incident = row.locator('a[href^="/incidents/"]');
      const toggle = row.locator(".row-toggle");
      await incident.waitFor({ state: "attached" });
      for (const width of [375, 768, 1366]) {
        await page.setViewportSize({ width, height: 812 });
        expect(await incident.isVisible()).toBe(false);
        expect(await row.locator('[data-field="reason"]').isVisible()).toBe(true);
        if (width >= 768) {
          const excess = await row.evaluate(el => el.getBoundingClientRect().height - parseFloat(getComputedStyle(el).minHeight));
          expect(excess).toBeLessThanOrEqual(1);
        }
        await toggle.press("Enter");
        expect(await incident.isVisible()).toBe(true);
        expect(await incident.innerText()).toMatch(/^Open #\d+$/);
        await toggle.press("Enter");
      }
    }
  }, timeout);

  it("keeps check identities and source warnings readable from phone to desktop", async ({ dashboard: { page } }) => {
    await visit(page, "/checks?by=group");
    const result = page.locator(media);
    await result.getByRole("button").tap();
    for (const width of [320, 375, 450, 767, 768, 991, 992, 1024, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      const nav = page.getByRole("navigation", { name: "Main" });
      const links = await nav.getByRole("link").evaluateAll(items => items.map(item => {
        const box = item.getBoundingClientRect();
        return { top: box.top, fits: box.left >= 0 && box.right <= innerWidth && item.scrollWidth <= item.clientWidth + 1 };
      }));
      expect(links).toHaveLength(5);
      expect(new Set(links.map(item => item.top)).size).toBe(1);
      expect(links.every(item => item.fits)).toBe(true);
      expect((await page.locator(".topbar").boundingBox())!.height).toBeLessThan(width < 768 ? 100 : 80);
      const pill = (await result.locator(".pill").boundingBox())!;
      const sample = (await result.locator('[data-field="sample"]').boundingBox())!;
      expect(sample.y).toBeGreaterThanOrEqual(pill.y + pill.height - 1);
      expect(sample.x + sample.width).toBeLessThanOrEqual(width);
      for (const [id, type] of [["api", "HTTP"], ["ssh", "TCP"]] as const) {
        const row = page.locator(`[data-check-id="${id}"]`);
        await expectLine(row.locator(".check-id"), id);
        await expectLine(row.locator('[data-label="Type"]'), type);
        expect(await row.locator(".pill").isVisible()).toBe(true);
      }
    }
    const alignment = await page.locator(".group tr:visible > :last-child").evaluateAll(cells =>
      cells.map(cell => [cell.getBoundingClientRect().right, getComputedStyle(cell).textAlign]));
    expect(new Set(alignment.map(([right]) => right)).size).toBe(1);
    expect(new Set(alignment.map(([, align]) => align))).toEqual(new Set(["right"]));
    const mixed = page.getByRole("table").filter({ has: page.locator(media) });
    await expectLine(mixed.getByRole("columnheader", { name: "Duration / Source" }), "DURATION / SOURCE");
    await expectLine(page.locator(media + ' [data-label="Source"]'), "storage");
    await page.getByRole("button", { name: "Dark theme" }).click();
    await visit(page, "/reporting/sources");
    expect(await page.locator("html").getAttribute("data-theme")).toBe("dark");
    for (const width of [320, 390, 670, 735, 1078, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      await expectLine(page.locator(media + " .pill"), "Unavailable");
      if (width <= 390) expect(await page.locator(media + ' [data-label="Last success"]').isVisible()).toBe(false);
      const filterRows = await page.locator(".filter-group button").evaluateAll(items =>
        new Set(items.map(item => item.getBoundingClientRect().top)).size);
      expect(filterRows).toBe(1);
      const backup = page.locator('[data-check-id="nightly-backup"]');
      await expectLine(backup.locator("th a"), "nightly-backup");
      expect(await backup.locator('[data-tone="warn"]').isVisible()).toBe(true);
      expect(await backup.locator(".pill").evaluate(item => getComputedStyle(item, "::before").display)).not.toBe("none");
      expect(await page.locator(".table-scroll").evaluate(table => table.scrollWidth <= table.clientWidth)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
  }, timeout);

  it("shows full reporting identifiers before expanding the row", async ({ browser }) => {
    await using dir = await temporaryDirectory();
    const name = "production-east-database-replication-worker-archive-01";
    const config = await writeConfig(dir.path, {
      auth: "none", storage: { path: join(dir.path, "state.db") },
      agents: { [name]: await tokenFile(dir.path, "agent", randomBytes(32).toString("hex")) },
      sources: { nas: await tokenFile(dir.path, "source", randomBytes(32).toString("hex")) },
      checks: { [name]: { kind: "reported", source: "nas", interval: "1h", report_within: "2h" } },
    });
    await checkServer(config, address => withPage(browser, address, async page => {
      for (const path of ["/reporting/agents", "/reporting/sources"]) {
        await visit(page, path);
        const label = page.locator(".report-table tbody th");
        expect(await label.innerText()).toContain(name);
        for (const width of [320, 768, 2080]) {
          await page.setViewportSize({ width, height: 844 });
          const clipped = await label.evaluate(cell =>
            [cell, ...cell.querySelectorAll("a"), cell.closest(".table-scroll")!].some(el =>
              el.clientWidth && el.scrollWidth > el.clientWidth + 1));
          expect(clipped, path + " at " + width).toBe(false);
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        }
      }
    }), serverOptions);
  }, timeout);

  it("keeps a machine check-in separate from a late backup with both deadlines past", async ({ browser }) => {
    await using dir = await temporaryDirectory();
    const agent = randomBytes(32).toString("hex");
    const source = randomBytes(32).toString("hex");
    const others = await Promise.all(Array.from({ length: 20 }, async (_, i) => {
      const id = "app-" + i;
      return { id, grant: await tokenFile(dir.path, id, randomBytes(32).toString("hex")) };
    }));
    const config = await writeConfig(dir.path, {
      auth: "none", storage: { path: join(dir.path, "state.db") },
      agents: { nas: { ...await tokenFile(dir.path, "agent", agent), offline_after: "150s" } },
      sources: {
        ...Object.fromEntries(others.map(({ id, grant }) => [id, grant])),
        nas: await tokenFile(dir.path, "source", source),
      },
      checks: {
        ...Object.fromEntries(others.map(({ id }) => [id, {
          kind: "reported", source: id, interval: "1h", report_within: "2h",
        }])),
        backup: { kind: "reported", source: "nas", interval: "1h", report_within: "2h", success_within: "24h" },
      },
    });
    await checkServer(config, async address => {
      const now = Date.now();
      const hour = 3600_000;
      const job = { source: "nas", check: "backup" };
      await submit(address, source, [
        { ...job, run_id: "previous", observed_at_ms: now - 29 * hour, outcome: "success" },
        { ...job, run_id: "latest", observed_at_ms: now - 3 * hour, outcome: "failure" },
      ]);
      const heartbeat = await request(address, "/api/v1/report/heartbeat", {
        method: "POST", body: JSON.stringify({ name: "nas" }), headers: { authorization: "Bearer " + agent },
      });
      expect(heartbeat.status, heartbeat.body).toBe(204);
      await withPage(browser, address, async page => {
        const machine = page.locator('[data-owner="agent:nas"]');
        await selectBeforeLoad(page, "/reporting/agents?q=nas", "**/api/v1/agents", machine.locator("th"), "as");
        expect(await page.title()).toBe("Agent check-ins (Vigilo)");
        await expectLine(machine.locator(".pill"), "Online");
        await machine.getByRole("button", { name: "Details for nas" }).tap();
        await expectLine(machine.locator(".mobile-detail + dd"), "2m30s");
        const clear = page.getByRole("button", { name: "Clear filters" });
        expect(await clear.isVisible()).toBe(true);
        await page.setViewportSize({ width: 375, height: 844 });
        await page.locator('[data-focus="online"]').tap();
        expect(await clear.evaluate(element => element.getBoundingClientRect().height)).toBeLessThan(50);
        await clear.tap();
        expect(await clear.isVisible()).toBe(false);
        const name = page.getByRole("searchbox");
        expect(await name.inputValue()).toBe("");
        await name.fill("nas");
        const reporting = page.getByRole("navigation", { name: "Reporting" });
        await reporting.getByRole("link", { name: "Source reports" }).tap();
        const search = page.getByRole("searchbox");
        await search.fill("nas");
        expect(await clear.isVisible()).toBe(true);
        expect(await page.locator(".page-title").innerText()).toContain("1 of 21 sources");
        await search.fill("");
        expect(await clear.isVisible()).toBe(false);
        const summary = page.locator("main summary").first();
        expect(await summary.locator("h2").innerText()).toBe("nas");
        expect(await summary.locator(".warnings > span").allTextContents()).toEqual([
          "1 failed", "1 missing", "1 success overdue",
        ]);
        const row = page.locator('[data-source="nas"] [data-check-id="backup"]');
        expect(await row.isVisible()).toBe(false);
        await summary.tap();
        await expectLine(row.locator(".pill"), "Failure");
        expect(await page.title()).toBe("Source reports (Vigilo)");
        await expectLine(row.getByText("Missing report"), "Missing report");
        await expectLine(row.getByText("Success overdue"), "Success overdue");
        const received = row.locator('[data-label="Received"] time');
        expect(await received.isVisible()).toBe(true);
        expect(await received.evaluate((stamp: HTMLTimeElement) => Date.parse(stamp.dateTime))).toBeGreaterThanOrEqual(now);
        const summaryRow = row.locator("tr").first();
        expect(await row.locator(".report-detail").isVisible()).toBe(false);
        expect(await row.locator('[data-label="Last success"]').evaluate(el => getComputedStyle(el, "::before").content)).toBe('"· Last success "');
        const columns = () => summaryRow.locator(":scope > *").evaluateAll(cells =>
          cells.map(cell => [cell.getBoundingClientRect().left, cell.getBoundingClientRect().width]));
        const before = await columns();
        await row.getByRole("button", { name: "Details for backup" }).tap();
        expect(await row.locator(".report-detail").isVisible()).toBe(true);
        expect(await row.locator(".report-detail").evaluate(el => getComputedStyle(el).paddingRight)).toBe("0px");
        expect(await columns()).toEqual(before);
        expect(await received.isVisible()).toBe(true);
        for (const [label, hours] of [["Observed", 3], ["Last success", 29], ["Report due", 1], ["Success due", 5]] as const) {
          const time = row.locator('[data-field="' + label + '"] time');
          expect(await time.getAttribute("datetime")).toBe(new Date(now - hours * hour).toISOString());
          expect(await time.getAttribute("title")).toMatch(/GMT|UTC/);
          expect(await time.textContent()).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
          expect(await time.evaluate(stamp => stamp.getClientRects().length)).toBe(1);
        }
        await page.setViewportSize({ width: 768, height: 844 });
        const tabletToolbar = await page.locator(".toolbar").evaluate(bar => {
          const input = bar.querySelector("input")!.getBoundingClientRect();
          const group = bar.querySelector(".filter-group")!.getBoundingClientRect();
          return { sameRow: Math.abs(group.top - input.top) < 8, width: group.width, total: bar.getBoundingClientRect().width };
        });
        expect(tabletToolbar.sameRow).toBe(true);
        expect(tabletToolbar.width).toBeLessThan(tabletToolbar.total * 0.7);
        const badgeTops = await summary.locator(".warnings > span").evaluateAll(items =>
          items.map(item => Math.round(item.getBoundingClientRect().top)));
        expect(Math.max(...badgeTops) - Math.min(...badgeTops)).toBeLessThanOrEqual(2);
        await page.setViewportSize({ width: 1366, height: 844 });
        await expectLine(row.locator('[data-label="Report due"] time[data-overdue]'), "1h overdue");
        await expectLine(row.locator('[data-label="Success due"] time[data-overdue]'), "5h overdue");
        await page.setViewportSize({ width: 390, height: 844 });
        // Recovery moves nas behind twenty other sources. Keep the open row in view.
        const link = row.getByRole("link", { name: "backup" });
        await link.focus();
        await link.evaluate(element => element.scrollIntoView({ block: "center" }));
        await submit(address, source, [{ ...job, run_id: "recovered", observed_at_ms: Date.now(), outcome: "success" }]);
        await page.getByRole("button", { name: "Refresh" }).dispatchEvent("click");
        await row.getByText("Success", { exact: true }).waitFor();
        expect(await page.locator("main summary h2").last().innerText()).toBe("nas");
        expect(await link.evaluate(focused)).toBe(true);
        expect(await link.evaluate(inViewport)).toBe(true);
        await page.goBack();
        await machine.waitFor();
        expect(new URL(page.url()).search).toBe("?q=nas");
      });
      await withPage(browser, address, async page => {
        // The first live snapshot replaces the server-rendered link entirely.
        const nas = page.locator('[data-source="nas"]');
        const link = nas.getByRole("link", { name: "backup" });
        await duringRead(page, "**/api/v1/sources", () => page.goto("/reporting/sources"), async () => {
          await page.setViewportSize({ width: 768, height: 844 });
          const delivery = await nas.locator(":scope > details > summary").evaluate(el => {
            const owner = el.querySelector("span[data-owner]")!;
            const box = el.getBoundingClientRect();
            const stamp = owner.getBoundingClientRect();
            return { overflow: owner.scrollWidth - owner.clientWidth, gap: box.right - stamp.right };
          });
          expect(delivery.overflow).toBeLessThanOrEqual(1);
          expect(delivery.gap).toBeGreaterThanOrEqual(8);
          await page.setViewportSize({ width: 390, height: 844 });
          await nas.locator(":scope > details > summary").tap();
          await link.focus();
          await link.evaluate(element => element.scrollIntoView({ block: "center" }));
          await submit(address, source, [{ ...job, run_id: "again", observed_at_ms: Date.now(), outcome: "failure" }]);
        });
        await nas.locator(".pill").filter({ hasText: "Failure" }).waitFor();
        expect(await link.evaluate(focused)).toBe(true);
        expect(await link.evaluate(inViewport)).toBe(true);

        const unseen = page.locator('[data-source="app-0"]');
        await unseen.locator(":scope > details > summary").tap();
        await page.setViewportSize({ width: 320, height: 844 });
        const session = await page.context().newCDPSession(page);
        await session.send("Page.setFontSizes", { fontSizes: { standard: 32 } });
        const clipped = await unseen.locator("th a, td").evaluateAll(items => items
          .filter(item => item.clientWidth && item.scrollWidth > item.clientWidth + 1)
          .map(item => item.textContent));
        expect(clipped).toEqual([]);
      });
    }, serverOptions);
  }, timeout);

  it("distinguishes failed samples and keeps durations aligned if a history request fails", async ({ dashboard: { page } }) => {
    await page.setViewportSize({ width: 720, height: 844 });
    await visit(page, "/checks?by=group&q=Edge");
    await page.getByRole("button", { name: "View options" }).press("Enter");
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

  it("reveals the original incident link on Back after leaving Checks before hydration", async ({ dashboard: { page } }) => {
    const link = page.locator(media + ' a[href^="/incidents/"]');
    await duringRead(page, "**/api/v1/status?view=summary", () => page.goto("/checks"), async () => {
      await link.press("Enter");
      await page.locator("#incident-detail").waitFor();
    });
    await page.goBack();
    const toggle = page.locator(media + " .row-toggle");
    await toggle.waitFor();
    expect(await toggle.getAttribute("aria-expanded")).toBe("true");
    expect(await link.evaluate(focused)).toBe(true);
    expect(await link.evaluate(inViewport)).toBe(true);
  }, timeout);

  it("keeps focus on the same check through list hydration, detail and return", async ({ dashboard: { page } }) => {
    await page.setViewportSize({ width: 375, height: 740 });
    const link = page.locator('[data-check-id="ssh"] th a').first();
    await duringRead(page, "**/api/v1/status?view=summary", () => page.goto("/checks"), async () => {
      await link.focus();
      expect(await link.evaluate(inViewport)).toBe(true);
    });
    await page.locator('[data-state="live"]').waitFor();
    expect(await link.evaluate(focused)).toBe(true);
    expect(await link.evaluate(inViewport)).toBe(true);
    const row = page.locator('[data-check-id="ssh"]');
    await row.locator(".row-toggle").tap();
    await row.evaluate(element => element.scrollIntoView());
    await link.press("Enter");
    await page.locator(".check-detail").waitFor();
    expect(await page.locator(".crumb a").evaluate(inViewport)).toBe(true);
    expect(await page.locator("[data-vigilo-groups], #check-search").count()).toBe(0);
    await page.locator(".list-return a").press("Enter");
    await link.waitFor();
    expect(await row.locator(".row-toggle").getAttribute("aria-expanded")).toBe("true");
    expect(await link.evaluate(focused)).toBe(true);
    await afterPaint(page);
    expect(await link.evaluate(inViewport)).toBe(true);
  }, timeout);

  it("only activates inventory styles when returning from a cold detail during a paused, failed refresh", async ({ dashboard: { page } }) => {
    const detail = "/checks/api";
    await visit(page, detail);
    expect(await page.locator('link[href*="inventory.css"]').count()).toBe(0);
    const row = page.locator('[data-check-id="api"] th a').first();
    await page.getByRole("button", { name: "Pause" }).click();
    await duringRead(page, "**/api/v1/status?view=summary", () => page.locator(".crumb a").press("Enter"), async () => {
      await row.waitFor();
      expect(await activeStyles(page)).toEqual(["app", "inventory"]);
    }, 503);
    await page.locator("[data-vigilo-banner]").filter({ hasText: "Refresh failed" }).waitFor();
    expect(await row.isVisible()).toBe(true);
    expect(await activeStyles(page)).toEqual(["app", "inventory"]);
    await page.goBack();
    await page.locator("#check-history").waitFor();
    expect(await activeStyles(page)).toEqual(["app", "charts"]);
  }, timeout);

  it("uses the resolved list styles when a reporting link opens a removed check", async ({ dashboard: { page } }) => {
    await visit(page, "/reporting/sources");
    await page.route("**/api/v1/checks/media-volume**", route => route.fulfill({ status: 404 }));
    await page.route("**/api/v1/status?view=summary", async route => {
      const { response, json } = await routeJson(route, isStatus);
      json.checks = json.checks.filter(check => check.id !== "media-volume");
      await route.fulfill({ response, json });
    });
    await duringRead(page, "**/assets/inventory.css?*", () => page.locator(media + " th a").first().click(), async () => {
      expect(await activeStyles(page)).toEqual(["app", "reports"]);
      expect(await page.locator('main[data-vigilo-page="sources"][inert]').isVisible()).toBe(true);
    });
    await page.locator('main[data-vigilo-page="checks"] #check-search').waitFor();
    expect(await activeStyles(page)).toEqual(["app", "inventory"]);
    expect(await page.locator(media).count()).toBe(0);
  }, timeout);

  it("follows server-rendered check links before hydration and recovers from a failed return", async ({ dashboard: { page } }) => {
    const list = "/checks?q=api";
    const detail = "/checks/api?q=api";
    const row = page.locator('[data-check-id="api"] th a').first();
    await duringRead(page, "**/api/v1/status?view=summary", () => page.goto(list), async () => {
      await row.press("Enter");
      await page.locator("#check-history").waitFor();
      expect(await page.locator("[data-vigilo-detail]").evaluate(focused)).toBe(true);
      await page.locator(".crumb a").press("Enter");
      await page.locator('[data-check-id="api"] th a:focus').waitFor();
    });
    await duringRead(page, "**/api/v1/checks/api/history?limit=100", () => page.goto(detail), async () => {
      await page.route("**/api/v1/status?view=summary", route => route.fulfill({ status: 503 }), { times: 1 });
      await page.locator(".crumb a").press("Enter");
      await page.getByText("Select Refresh to retry.").waitFor();
      expect(new URL(page.url()).search).toBe("?q=api");
      expect(await page.locator("h1").innerText()).toBe("Checks");
      expect(await page.locator("[data-check-settings], .crumb a[href], .list-return a[href]").count()).toBe(0);
      await page.getByRole("button", { name: "Refresh" }).click();
      await row.waitFor();
      expect(await page.getByLabel("Search checks").inputValue()).toBe("api");
    });
  }, timeout);

  it("jumps to history and keeps an expanded sample aligned with its result", async ({ dashboard: { page } }) => {
    await page.setViewportSize({ width: 320, height: 844 });
    await visit(page, "/checks/api");
    await page.getByRole("link", { name: "History", exact: true }).tap();
    const history = page.locator("#check-history");
    const row = history.locator("tbody tr").first();
    expect(await row.evaluate(inViewport)).toBe(true);
    await row.getByRole("button").tap();
    const stamp = row.locator('[data-label="Time"] time');
    const offset = await stamp.evaluate((element: HTMLTimeElement) => {
      const format = new Intl.DateTimeFormat("en", { timeZoneName: "shortOffset" });
      return ["Etc/UTC", "UTC"].includes(format.resolvedOptions().timeZone) ? " UTC"
        : format.formatToParts(Date.parse(element.dateTime)).find(part => part.type === "timeZoneName")!.value;
    });
    expect(await stamp.innerText()).toContain(offset);
    expect(await stamp.getAttribute("title")).toBe(await stamp.innerText());
    expect(await row.locator('[data-label="HTTP status"]').isVisible()).toBe(true);
    for (const width of [320, 1366]) {
      await page.setViewportSize({ width, height: 844 });
      const columns = history.locator('[data-label="Result"]:visible');
      const positions = await columns.evaluateAll(cells => cells.map(cell => cell.getBoundingClientRect().left));
      expect(positions.length).toBeGreaterThan(2);
      expect(new Set(positions).size).toBe(1);
    }
  }, timeout);

  it("preserves selected check badges when the live report arrives", async ({ dashboard: { page } }) => {
    const api = "**/api/v1/checks/media-volume/history?limit=100";
    for (const [field, text] of [["kind", "Report"], ["outcome", "Down"]] as const) {
      const badge = page.locator('.detail-badges [data-field="' + field + '"]');
      await selectBeforeLoad(page, "/checks/media-volume", api, badge, text);
      expect(await badge.evaluate(el => el.contains(getSelection()?.anchorNode ?? null))).toBe(true);
    }
  }, timeout);

  it("keeps a setting selected when the live detail replaces the server snapshot", async ({ dashboard: { page } }) => {
    const loaded = "**/api/v1/checks/api/history?limit=100";
    await duringRead(page, loaded, () => page.goto("/checks/api"), async () => {
      await page.locator("#settings").press("Enter");
      await page.locator('[data-field="Interval"] dd').evaluate(cell => window.getSelection()!.selectAllChildren(cell));
      expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("1h");
    });
    await page.locator('[data-state="live"]').waitFor();
    expect(await page.locator(".settings[open] [data-field=Interval]").isVisible()).toBe(true);
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("1h");
  }, timeout);

  it("reveals a selected server diagnostic past row ten in a hidden column", async ({ dashboard: { page } }) => {
    const cell = page.locator('[data-field="detail"]').filter({ hasText: "HTTP status 503" });
    await selectBeforeLoad(page, "/checks/api", "**/api/v1/checks/api/history?limit=100", cell, "status 503");
    expect(await cell.isVisible()).toBe(true);
    expect(await page.locator("tr").filter({ has: cell }).getByRole("button").getAttribute("aria-expanded")).toBe("true");
  }, timeout);

  it("retains a partial server label selection and keyboard focus through a changed report", async ({ dashboard: { page, recover } }) => {
    const row = page.locator(media);
    await selectBeforeLoad(page, "/reporting/sources", "**/api/v1/sources", row.locator("td").first(), "avail");
    const toggle = row.getByRole("button", { name: "Details for media-volume" });
    await toggle.press("Space");
    await row.getByText("timeout", { exact: true }).waitFor();
    await recover();
    // Trigger a real refresh without moving keyboard focus to its button.
    await page.getByRole("button", { name: "Refresh" }).dispatchEvent("click");
    await row.getByText("Healthy", { exact: true }).waitFor();
    expect(await toggle.evaluate(focused)).toBe(true);
    expect(await toggle.getAttribute("aria-expanded")).toBe("true");
    await toggle.press("Enter");
    expect(await toggle.getAttribute("aria-expanded")).toBe("false");
  }, timeout);

  it("holds selected uptime across ticks and catches up after release", async ({ dashboard: { page } }) => {
    await page.clock.install({ time: Date.now() });
    await visit(page, "/");
    const uptime = page.locator(".server-meta span span");
    const text = await uptime.innerText();
    expect(text).not.toBe("");
    await uptime.evaluate(el => getSelection()!.selectAllChildren(el));
    await page.clock.runFor(2_000);
    expect(await page.evaluate(() => getSelection()?.toString())).toBe(text);
    await page.evaluate(() => getSelection()?.removeAllRanges());
    await page.clock.runFor(1_000);
    expect(await uptime.innerText()).not.toBe(text);
  }, timeout);

  it("keeps a partial incident timestamp selection while other clocks advance", async ({ dashboard: { page } }) => {
    await page.setViewportSize({ width: 1366, height: 844 });
    await page.clock.install({ time: Date.now() });
    await visit(page, "/incidents");
    await page.getByRole("button", { name: "Pause" }).click();
    await page.locator('[data-state="paused"]').waitFor();

    expect(await page.locator(".incident-row").first().evaluate(row => parseFloat(getComputedStyle(row).paddingTop))).toBeLessThan(10);
    const stamps = page.locator(".incident-row time[data-relative]");
    const first = stamps.first();
    const opened = Number(await first.getAttribute("data-relative"));
    await page.clock.setFixedTime(opened + 59_001);
    await page.clock.runFor(1_000);
    expect(await stamps.allTextContents()).toEqual(["59s ago", "59s ago"]);
    await first.evaluate(element => {
      const text = element.firstChild!;
      getSelection()!.setBaseAndExtent(text, 0, text, 2);
    });
    const selected = () => page.evaluate(() => getSelection()?.toString());
    expect(await selected()).toBe("59");

    await page.clock.setFixedTime(opened + 60_001);
    await page.clock.runFor(1_000);
    expect(await selected()).toBe("59");
    expect(await stamps.allTextContents()).toEqual(["59s ago", "1m ago"]);
    await page.evaluate(() => getSelection()?.removeAllRanges());
    await page.clock.runFor(1_000);
    expect(await first.textContent()).toBe("1m ago");
  }, timeout);

  it("shows pending delivery on a recovered incident before expansion at phone width", async ({ dashboard: { page, recover } }) => {
    await page.setViewportSize({ width: 320, height: 760 });
    await recover();
    await page.route("**/api/v1/action-summaries?*", async route => {
      const summary = shape({ counts: shape({ pending: nonnegative }) });
      const { response, json } = await routeJson(route, shape({ summaries: list(summary) }));
      for (const row of json.summaries) row.counts.pending = 1;
      await route.fulfill({ response, json });
    });
    await page.route("**/api/v1/notifications?*", async route => {
      const { response, json } = await routeJson(route, shape({ notifications: list(record) }));
      const incident = Number(new URL(route.request().url()).searchParams.get("incident"));
      if (!positive(incident)) throw new Error("expected an incident ID");
      json.notifications = [{
        id: 1, incident_id: incident, check_id: "media-volume", event_id: "alert", event_kind: "open",
        destination: "team", destination_kind: "webhook", status: "pending", suppression_reason: null,
        created_at_ms: 1000, completed_at_ms: null, attempt_count: 0, max_attempts: 3, last_status_code: null,
        last_error: null, next_attempt_at_ms: 2000,
      } satisfies Notification];
      await route.fulfill({ response, json });
    });
    await visit(page, "/incidents?check=media-volume&state=recovered");
    const form = page.locator("form.toolbar");
    const background = (control: Element) => getComputedStyle(control).backgroundColor;
    expect(await form.getByRole("button", { name: "Apply" }).evaluate(background)).not.toBe(
      await form.getByRole("link", { name: "Clear filters" }).evaluate(background),
    );
    const row = page.locator(".incident-row");
    expect(await row.evaluate(element => parseFloat(getComputedStyle(element).paddingBlockStart))).toBeLessThanOrEqual(6);
    expect(await row.getByText("1 notification pending").isVisible()).toBe(true);
    expect(await row.getByText(/^Duration /).isVisible()).toBe(true);
    expect(await row.getByRole("button").getAttribute("aria-expanded")).toBe("false");
    await row.evaluate(element => element.scrollIntoView());
    await row.getByRole("link").press("Enter");
    await page.locator("#incident-detail:focus").waitFor();
    expect(await page.locator(".crumb a").evaluate(inViewport)).toBe(true);
    await page.locator(".incident-facts").getByRole("link", { name: "Notifications" }).press("Enter");
    // The refreshed history can replace the heading and restore focus between locator calls.
    await page.locator("#notifications:focus").waitFor();
    await page.getByText("Next attempt", { exact: false }).waitFor();
    expect(await page.locator('[data-list="notifications"] .pill').getAttribute("data-tone")).toBe("warn");
    expect(await form.isVisible()).toBe(false);
    expect(await page.locator("#incident-list").count()).toBe(0);
    await page.locator(".list-return").getByRole("link", { name: "Back to incidents" }).press("Enter");
    await row.waitFor();
    expect(await row.getByRole("link").evaluate(focused)).toBe(true);
    expect(await form.getByRole("searchbox").inputValue()).toBe("media-volume");
    expect(await form.getByRole("combobox").inputValue()).toBe("recovered");
    expect(await page.locator("#incident-detail").count()).toBe(0);
  }, timeout);

  it("moves focus to main when clearing the last filter hides the empty inventory toolbar", async ({ dashboard: { page } }) => {
    await page.route("**/api/v1/status?*", async route => {
      const { response, json } = await routeJson(route, isStatus);
      await route.fulfill({ response, json: { ...json, checks: [] } });
    });
    await visit(page, "/checks?q=retired&status=attention");
    await page.getByRole("button", { name: "Clear filters" }).press("Enter");
    expect(await page.getByLabel("Search checks").isVisible()).toBe(false);
    expect(await page.getByRole("main").evaluate(focused)).toBe(true);
    await page.keyboard.press("Tab");
    expect(await page.getByRole("link", { name: "Monitor your first website" }).evaluate(focused)).toBe(true);
  }, timeout);

  it("keeps a filtered check investigation through the breadcrumb and Back on a phone", async ({ dashboard: { page } }) => {
    await page.setViewportSize({ width: 320, height: 760 });
    await visit(page, "/?q=media&status=attention&by=group");
    const row = page.locator('[data-check-id="media-volume"]');
    await row.getByRole("link").first().press("Enter");
    const crumb = page.locator(".crumb a");
    await crumb.waitFor();
    expect(await crumb.innerText()).toBe("Back to checks");
    expect(new URL(page.url()).pathname).toBe("/checks/media-volume");
    await crumb.press("Enter");
    await row.waitFor();
    await page.locator('[data-state="live"]').waitFor();
    expect(await page.getByLabel("Search checks").inputValue()).toBe("media");
    expect(await page.getByRole("button", { name: /^Attention \d+$/ }).getAttribute("aria-pressed")).toBe("true");
    await page.getByRole("button", { name: "Clear filters" }).tap();
    expect(await page.getByLabel("Search checks").evaluate(focused)).toBe(true);
    expect(new URL(page.url()).search).toBe("?by=group");
    await page.goBack();
    await crumb.waitFor();
    expect(new URL(page.url()).searchParams.get("q")).toBe("media");
  }, timeout);

  it("supports keyboard navigation through an incident, back to its list and on to agent check-ins", async ({ dashboard: { page } }) => {
    await visit(page, "/");
    for (const [name, state] of [["Pause", "paused"], ["Resume", "live"]] as const) {
      await page.getByRole("button", { name }).click();
      await page.locator(`[data-state="${state}"]`).waitFor();
    }
    const nav = page.getByRole("navigation");
    await nav.getByRole("link", { name: "Incidents" }).click();
    await page.waitForURL("**/incidents");
    const incident = page.locator(".incident-row").getByRole("link", { name: /media-volume/ });
    await incident.press("Enter");
    await page.locator("#incident-detail:focus").waitFor();
    expect(await page.locator(".crumb a").innerText()).toBe("Back to incidents");
    const timestamp = page.locator(".incident-facts time").first();
    const zone = await page.locator("[data-vigilo-tz]").innerText();
    expect(zone).toMatch(/^Times in \S+$/);
    expect(await timestamp.getAttribute("title")).toContain(zone === "Times in UTC" ? " UTC" : "GMT");
    expect(await page.locator(".stamp, .freshness").count()).toBe(0);
    await page.goBack();
    await incident.waitFor();
    expect(await incident.evaluate(focused)).toBe(true);
    expect(new URL(page.url()).searchParams.has("incident")).toBe(false);
    await nav.getByRole("link", { name: "Reporting" }).press("Enter");
    const reporting = page.getByRole("navigation", { name: "Reporting" });
    await reporting.getByRole("link", { name: "Agent check-ins" }).press("Enter");
    const row = page.locator('[data-agent-name="archive"]');
    await expectLine(row.locator(".pill"), "Never seen");
    expect(await row.locator('[data-label="Last contact"]').isVisible()).toBe(false);
    expect(await row.locator(".report-detail").isVisible()).toBe(false);
    await row.getByRole("button").tap();
    expect(await row.locator('[data-field="Last contact"]').isVisible()).toBe(true);
    await page.getByRole("link", { name: "Back to Top" }).press("Enter");
    await page.waitForURL("**/reporting/agents#top");
    await page.keyboard.press("Tab");
    expect(await page.locator("header .brand").evaluate(focused)).toBe(true);
  }, timeout);

  it("inspects a failed sample using touch and moves the chart cursor with the keyboard", async ({ dashboard: { page } }) => {
    await visit(page, "/checks/api");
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
    // Changing the responsive layout must move the markers with their plot.
    const chart = page.locator(".chart-svg");
    for (const width of [1366, 375, 1366]) {
      await page.setViewportSize({ width, height: 840 });
      const right = await chart.evaluate(svg => {
        const mark = svg.querySelectorAll(".chart-point");
        const last = mark[mark.length - 1]!.getBoundingClientRect();
        return svg.getBoundingClientRect().right - last.left - last.width / 2;
      });
      expect(right).toBeGreaterThanOrEqual(0);
      expect(right).toBeLessThan(20);
    }
  }, timeout);

  for (const overview of ["/", "/?q=Edge"]) {
    it(`keeps Checks and its URL together when a repeat click cancels Back to ${overview}`, async ({ dashboard: { page } }) => {
      await visit(page, overview);
      const start = page.url();
      const checks = page.getByRole("navigation").getByRole("link", { name: "Checks" });
      const main = page.locator('main[data-vigilo-page="checks"]');
      await checks.click();
      await main.waitFor();
      await checks.click(); // An ordinary repeat must not insert another history entry.
      await duringRead(page, "**/api/v1/incidents?*", () => page.goBack(), async () => {
        expect(page.url()).toBe(start);
        expect(await main.getAttribute("aria-busy")).toBe("true");
        await checks.click();
      });
      expect(await main.getAttribute("aria-busy")).toBeNull();
      expect(await main.getAttribute("inert")).toBeNull();
      expect(await checks.getAttribute("aria-current")).toBe("page");
      expect(await page.title()).toBe("Checks (Vigilo)");
      const target = new URL("/checks", start).href;
      expect(page.url()).toBe(target);
      await page.goBack();
      await page.locator('main[data-vigilo-page="overview"]').waitFor();
      expect(page.url()).toBe(start);
      await page.goForward();
      await main.waitFor();
      expect(page.url()).toBe(target);
    }, timeout);
  }

  it("keeps the filtered incident list until a keyboard retry can commit its detail", async ({ dashboard: { page } }) => {
    await visit(page, "/incidents?check=media-volume");
    const list = page.url();
    const row = page.locator(".incident-row a").first();
    const selected = await row.getAttribute("href");
    const id = new URL(selected!, list).pathname.split("/")[2];
    await duringRead(page, "**/api/v1/incidents/" + id, () => row.press("Enter"), async () => {
      expect(page.url()).toBe(list);
      expect(await page.locator("main").getAttribute("aria-busy")).toBe("true");
      expect(await row.isVisible()).toBe(true);
      expect(await page.locator(".skeleton").count()).toBe(0);
    }, 503);
    const banner = page.locator("[data-vigilo-banner]");
    await banner.filter({ hasText: "Showing the previous view" }).waitFor();
    expect(page.url()).toBe(list);
    expect(await row.evaluate(focused)).toBe(true);
    await banner.getByRole("button", { name: "Retry" }).press("Enter");
    await page.locator("#incident-detail:focus").waitFor();
    expect(page.url()).toBe(new URL(selected!, list).href);
    await page.goBack();
    await row.waitFor();
    expect(await row.evaluate(focused)).toBe(true);
  }, timeout);

  it("keeps the connection warning and retry reachable from a long history", async ({ dashboard: { page } }) => {
    await page.setViewportSize({ width: 375, height: 640 });
    await visit(page, "/checks/api");
    const evidence = page.locator("#check-history tbody tr").nth(9);
    await evidence.waitFor();
    await page.route("**/api/v1/status?*", route => route.fulfill({ status: 503 }), { times: 1 });
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    const banner = page.locator("[data-vigilo-banner]");
    await banner.filter({ hasText: "Connection lost" }).waitFor();
    await evidence.evaluate(el => el.scrollIntoView({ block: "center" }));
    await afterPaint(page);
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(640);
    expect(await banner.evaluate(inViewport)).toBe(true);
    await banner.getByRole("button", { name: "Retry" }).tap();
    await banner.waitFor({ state: "hidden" });
    expect(await evidence.evaluate(inViewport)).toBe(true);
  }, timeout);

  it("restores folded check groups and the starting row after retrying Back and visiting Forward", async ({ dashboard: { page, recover } }) => {
    await recover();
    await visit(page, "/?q=media");
    const group = page.locator("details").filter({ has: page.locator(media) });
    await group.locator("summary").press("Enter");
    const link = page.locator(media + " th a").first();
    await link.evaluate(el => el.scrollIntoView({ block: "center" }));
    const before = (await link.boundingBox())!.y;
    await link.press("Enter");
    const detail = page.locator('[data-vigilo-page="checks"] .check-detail');
    await detail.waitFor();
    const url = page.url();
    await page.route("**/api/v1/incidents?*", route => route.fulfill({ status: 503 }), { times: 1 });
    await page.goBack();
    const retry = page.getByRole("button", { name: "Retry navigation" });
    await retry.waitFor();
    await page.waitForURL(url);
    expect(await detail.isVisible()).toBe(true);
    await retry.press("Enter");
    await link.waitFor();
    expect(await link.evaluate(focused)).toBe(true);
    expect(await page.getByLabel("Search checks").inputValue()).toBe("media");
    expect(Math.abs((await link.boundingBox())!.y - before)).toBeLessThan(3);
    await page.goForward();
    await detail.waitFor();
    expect(page.url()).toBe(url);
    await page.goBack();
    await link.waitFor();
    expect(await link.evaluate(focused)).toBe(true);
  }, timeout);

  it("retains Retry navigation after a failed Back rolls back to Resources", async ({ dashboard: { page } }) => {
    await visit(page, "/");
    await page.getByRole("navigation").getByRole("link", { name: "Resources" }).click();
    await page.locator('main[data-vigilo-page="resources"]').waitFor();
    const current = page.url();
    await page.route("**/api/v1/incidents?state=firing&limit=3", route => route.fulfill({ status: 503 }), { times: 1 });
    await page.goBack();
    await page.waitForURL(current);
    await afterPaint(page);
    await page.getByRole("button", { name: "Retry navigation" }).press("Enter");
    await page.locator("main [data-vigilo-overview]").waitFor();
  }, timeout);

  it("restores the policy link when two links lead to the same incidents", async ({ dashboard: { page } }) => {
    await page.route("**/api/v1/checks/api", async route => {
      const { response, json } = await routeJson(route, isDetail);
      json.alert_policy = { name: "expiry", certificate_within_ms: 86400000 };
      await route.fulfill({ response, json });
    });
    await visit(page, "/checks/api");
    const policy = page.locator('[data-focus="policy-link"]');
    await policy.press("Enter");
    await page.locator("#incident-list").waitFor();
    await page.goBack();
    await policy.waitFor();
    expect(await policy.evaluate(focused)).toBe(true);
  }, timeout);

  it("keeps the history destination when a different tab fails during Back", async ({ dashboard: { page } }) => {
    await visit(page, "/?q=Edge");
    const start = page.url();
    const nav = page.getByRole("navigation");
    const checks = page.locator('main[data-vigilo-page="checks"]');
    await nav.getByRole("link", { name: "Checks" }).click();
    await checks.waitFor();
    await page.route("**/api/v1/resources", route => route.fulfill({ status: 503 }));

    await duringRead(page, "**/api/v1/incidents?*", () => page.goBack(), async () => {
      expect(await checks.getAttribute("aria-busy")).toBe("true");
      await nav.getByRole("link", { name: "Resources" }).click();
      await page.locator('main[data-vigilo-page="overview"]').waitFor();
      await page.locator('[data-state="live"]').waitFor();
      expect(page.url()).toBe(start);
      expect(await page.getByLabel("Search checks").inputValue()).toBe("Edge");
      await page.goForward();
      await checks.waitFor();
    });
    await afterPaint(page);
    expect(await checks.getAttribute("aria-busy")).toBeNull();
    expect(page.url()).toBe(new URL("/checks", start).href);
  }, timeout);

  for (const destination of ["link", "main", "header"]) {
    it(`leaves focus on the ${destination} after a failed check navigation`, async ({ dashboard: { page } }) => {
      await visit(page, "/reporting/sources");
      const link = page.locator(media).getByRole("link", { name: "media-volume" });
      const refresh = page.getByRole("button", { name: "Refresh", exact: true });
      await duringRead(page, "**/api/v1/checks/media-volume", () => link.press("Enter"), async () => {
        if (destination === "main") await link.evaluate(node => node.remove());
        if (destination === "header") await refresh.focus();
      }, 503);
      await page.locator("[data-vigilo-banner]:visible").filter({ hasText: "Couldn’t load Checks" }).waitFor();
      expect(new URL(page.url()).pathname).toBe("/reporting/sources");
      const main = page.locator('main[data-vigilo-page="sources"]');
      expect(await main.getAttribute("aria-busy")).toBeNull();
      expect(await main.getAttribute("inert")).toBeNull();
      const target = destination === "link" ? link : destination === "main" ? main : refresh;
      expect(await target.evaluate(focused)).toBe(true);
      if (destination === "link") {
        await page.keyboard.press("Enter");
        await page.locator('main[data-vigilo-page="checks"] [data-vigilo-detail]').waitFor();
        expect(new URL(page.url()).pathname).toBe("/checks/media-volume");
        const back = page.locator(".crumb a");
        expect(await back.textContent()).toBe("Back to source reports");
        await back.click();
        await page.locator('main[data-vigilo-page="sources"]').waitFor();
        expect(new URL(page.url()).pathname).toBe("/reporting/sources");
      }
    }, timeout);
  }

  it("navigates across tabs and cross-page links without reloading the document or flashing skeletons", async ({ dashboard: { page } }) => {
    await page.setViewportSize({ width: 1366, height: 844 });
    await visit(page, "/");
    // The handle also proves navigation stayed in the same document.
    const stopWatching = await page.evaluateHandle(() => {
      let flashed = false;
      function sample() {
        flashed ||= Array.from(document.querySelectorAll(".skeleton")).some(node =>
          node.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
        );
        frame = requestAnimationFrame(sample);
      }
      let frame = requestAnimationFrame(sample);
      return () => {
        cancelAnimationFrame(frame);
        return flashed;
      };
    });
    const nav = page.getByRole("navigation");
    // A hard load and navigation in an open tab must identify the same destination.
    async function compareHeader(path: string) {
      const response = await page.request.get(path);
      expect(response.ok()).toBe(true);
      const [initial, live] = await page.evaluate(html => {
        const header = (doc: Document) => ({
          heading: doc.querySelector("h1")?.textContent,
          links: Array.from(doc.querySelectorAll("header nav:not([hidden]) a"), link =>
            [link.textContent, link.getAttribute("href"), link.getAttribute("aria-current")]),
        });
        return [header(new DOMParser().parseFromString(html, "text/html")), header(document)];
      }, await response.text());
      expect(live, path).toEqual(initial);
    }

    await nav.getByRole("link", { name: "Checks" }).click();
    await page.locator('main[data-vigilo-page="checks"]').waitFor();
    expect(await activeStyles(page)).toEqual(["app", "inventory"]);
    await compareHeader("/checks");
    expect(await page.locator('[data-vigilo-live]').getAttribute("data-state")).toBe("live");

    const incidents = nav.getByRole("link", { name: "Incidents" });
    await duringRead(page, "**/api/v1/incidents?state=firing", () => incidents.click(), async () => {
      expect(await page.locator('main[data-vigilo-page="checks"][aria-busy="true"]').isVisible()).toBe(true);
    });
    await page.locator('main[data-vigilo-page="incidents"]').waitFor();
    expect(await activeStyles(page)).toEqual(["app", "events"]);
    await compareHeader("/incidents");
    expect(await page.locator("#incident-detail").count()).toBe(0);
    await page.locator(".incident-row a").first().click();
    await page.locator("#incident-detail").waitFor();
    expect(await page.locator(".skeleton").count()).toBe(0);

    await nav.getByRole("link", { name: "Reporting", exact: true }).click();
    await page.locator('main[data-vigilo-page="sources"]').waitFor();
    expect(await activeStyles(page)).toEqual(["app", "reports"]);
    await compareHeader("/reporting/sources");
    await page.getByRole("link", { name: "Agent check-ins", exact: true }).click();
    await page.locator('main[data-vigilo-page="agents"]').waitFor();
    await compareHeader("/reporting/agents");
    await nav.getByRole("link", { name: "Resources", exact: true }).click();
    await page.locator('main[data-vigilo-page="resources"]').waitFor();
    await compareHeader("/resources");
    await nav.getByRole("link", { name: "Reporting", exact: true }).click();
    await page.locator('main[data-vigilo-page="sources"]').waitFor();

    await page.locator(media).getByRole("link", { name: "media-volume" }).click();
    await page.locator('main[data-vigilo-page="checks"] [data-vigilo-detail]').waitFor();
    expect(new URL(page.url()).pathname).toBe("/checks/media-volume");
    expect(await activeStyles(page)).toEqual(["app", "charts"]);

    await page.goBack();
    await page.locator('main[data-vigilo-page="sources"]').waitFor();
    expect(await activeStyles(page)).toEqual(["app", "reports"]);

    await nav.getByRole("link", { name: "Overview" }).click();
    await page.locator('main[data-vigilo-page="overview"]').waitFor();
    expect(await activeStyles(page)).toEqual(["app", "inventory", "metrics"]);
    await compareHeader("/");
    await afterPaint(page);
    expect(await stopWatching.evaluate(stop => stop())).toBe(false);
  }, timeout);
});
