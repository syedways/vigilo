// @vitest-environment happy-dom
import { describe, expect, it } from "bun:test";
import { createLoader } from "../../web/connection";
import { localTime, shortTime } from "../../web/time";
import { isResourceHistory, isResourceList, readResources, type Resource, type ResourceHistory } from "../../web/resource-api";
import { clickAndWait, createDomHarness, get, jsonResponse, nextFrame, nextTurn } from "./fixtures";

const now = 1_798_000_000_000;
const base = "http://127.0.0.1/resources";
function hostReadings(cpu = 82, load = 1): Resource["measurements"] {
  return [
    { metric: "cpu_utilization", unit: "percent", value: cpu },
    { metric: "cpu_busy_ticks", unit: "ticks", value: 120 },
    { metric: "cpu_total_ticks", unit: "ticks", value: 300 },
    { metric: "memory_available_bytes", unit: "bytes", value: 10 },
    { metric: "memory_total_bytes", unit: "bytes", value: 100 },
    { metric: "load_1m", unit: "tasks", value: load },
    { metric: "load_5m", unit: "tasks", value: 1 },
    { metric: "load_15m", unit: "tasks", value: 1 },
  ];
}

const host: Resource = {
  id: "alpha", source: "server1", scope: "host", guest: null, services: [],
  name: "Compute", observed_at_ms: now, stale: false,
  measurements: hostReadings(),
};
const volume: Resource = {
  ...host, id: "archive", name: "Archive", scope: "filesystem",
  measurements: [
    { metric: "total_bytes", unit: "bytes", value: 2048 },
    { metric: "available_bytes", unit: "bytes", value: 0 },
    { metric: "total_inodes", unit: "inodes", value: 40 },
    { metric: "available_inodes", unit: "inodes", value: 10 },
    { metric: "quota_used_bytes", unit: "bytes", value: 150 },
    { metric: "quota_limit_bytes", unit: "bytes", value: 100 },
    { metric: "read_only", unit: "boolean", value: 1 },
  ],
};
const guest: Resource = {
  ...host, id: "vm", name: "Runner", scope: "guest", guest: "Web.1", services: ["probe"],
  measurements: [
    { metric: "cpu_cores", unit: "cores", value: 2.5 },
    { metric: "cpu_usage_ms", unit: "milliseconds", value: 120000 },
  ],
};

const disk: Resource = { ...host, scope: "disk", measurements: [
  { metric: "read_bytes", unit: "bytes", value: 1 },
  { metric: "write_bytes", unit: "bytes", value: 2 },
  { metric: "read_bytes_per_second", unit: "bytes_per_second", value: 0 },
  { metric: "write_bytes_per_second", unit: "bytes_per_second", value: 1 },
] };

function list(...resources: Resource[]) {
  return { captured_at_ms: now, resources };
}
function series({ id, source, scope, measurements } = host): ResourceHistory {
  return {
    id, source, scope, captured_at_ms: now, start_at_ms: now - 3_600_000,
    step_ms: 60_000, observed_at_ms: [...Array(56).fill(null), now-180_000, now-120_000, null, now],
    series: measurements.map(({ metric, unit, value }) => {
      const [first, second]: [number, number] = metric === "cpu_utilization" || metric === "cpu_busy_ticks"
        ? [0, 38] : metric === "cpu_total_ticks" ? [100, 200] : [value, value];
      return {
        metric, unit, count: 3, minimum: first, maximum: value, mean: (first + second + value) / 3,
        values: [...Array(56).fill(null), first, second, null, value],
      };
    }),
  };
}

describe("Resource responses", () => {
  it("rejects changed units, duplicate identities, impossible capacities, and conflicting guest services", () => {
    expect(isResourceList(list(host, volume, guest))).toBe(true);
    for (const rows of [
      [{ ...host, warning: "" }], [{ ...host, warning: 1 }], [{ ...host, warning: "x".repeat(257) }],
      [{ ...host, warning: "No free space", observed_at_ms: null, stale: true, measurements: [] }],
      [host,host], [guest,volume], [{ ...guest, services: ["vm"] }],
      [host,{ ...guest, services: ["alpha"] }], [{ ...host, guest: "Web.1" }],
      [{ ...host, observed_at_ms: now+1 }], [{ ...host, observed_at_ms: null }],
      [{ ...host, measurements: [...host.measurements, ...host.measurements] }],
      [{ ...host, measurements: [{ metric: "cpu_utilization", unit: "ticks", value: 12 }] }],
      [{ ...host, measurements: [{ metric: "cpu_cores", unit: "cores", value: 0 }] }],
      [{ ...volume, measurements: [...volume.measurements.slice(1)] }],
      [{ ...volume, measurements: [{metric:"available_bytes", unit:"bytes", value:2}, {metric:"total_bytes",unit:"bytes",value:1}] }],
    ]) expect(isResourceList({ captured_at_ms:now, resources:rows })).toBe(false);
  });

  it("rejects reserved sources and nonpositive report times, including windows crossing the epoch", () => {
    expect(isResourceList(list({ ...host, source: "server" }))).toBe(false);
    expect(isResourceHistory({ ...series(), source: "server" }, host.id, "1h")).toBe(false);
    const early = { ...series(), start_at_ms: -30_000, captured_at_ms: 3_570_000, series: [] };
    for (const at of [-1, 0, 1]) {
      expect(isResourceList(list({ ...host, observed_at_ms: at }))).toBe(at > 0);
      const observed_at_ms = [at, ...Array(59).fill(null)];
      expect(isResourceHistory({ ...early, observed_at_ms }, host.id, "1h")).toBe(at > 0);
    }
  });

  it("accepts absent evidence but requires the raw fields behind derived measurements", () => {
    expect(isResourceList(list({ ...host, measurements: [] }))).toBe(true);
    expect(isResourceList(list({ ...guest, measurements: guest.measurements.slice(1) }))).toBe(true);
    expect(isResourceList(list({ ...guest, measurements: guest.measurements.slice(0, 1) }))).toBe(false);
    expect(isResourceList(list({ ...host, measurements: host.measurements.slice(0, -1) }))).toBe(false);
    expect(isResourceList(list(disk))).toBe(true);
    expect(isResourceList(list({ ...disk, measurements: disk.measurements.slice(0, 2) }))).toBe(true);
    expect(isResourceList(list({ ...disk, measurements: disk.measurements.slice(2) }))).toBe(false);
    expect(isResourceList(list({ ...disk, measurements: disk.measurements.slice(0, 3) }))).toBe(false);
  });

  it.each([
    ["load_1m", host, Number.MAX_SAFE_INTEGER / 1000],
    ["cpu_cores", guest, Number.MAX_SAFE_INTEGER],
    ["read_bytes_per_second", disk, Number.MAX_SAFE_INTEGER * 1000],
  ] as const)("bounds %s using the largest possible counter", (metric, row, maximum) => {
    const valid = (value: number) => isResourceList(list({
      ...row,
      measurements: row.measurements.map((m) => m.metric === metric ? { ...m, value } : m),
    }));
    expect(valid(maximum)).toBe(true);
    expect(valid(maximum * 2)).toBe(false);
  });

  it("rejects overflowing series even when the aggregates match", () => {
    const data = series();
    const load = data.series.find((s) => s.metric === "load_1m");
    if (!load) throw new Error("expected a load series");
    load.values[59] = 1e308;
    load.maximum = 1e308;
    load.mean = 1e308 / 3;
    expect(isResourceHistory(data, "alpha", "1h")).toBe(false);
  });

  it("checks capacity pairs within each bucket even when each series has valid aggregates", () => {
    const data = { ...series(), scope: "filesystem" };
    const point = (metric: string, value: number, i = 59) => {
      const values = Array(60).fill(null);
      values[i] = value;
      return { metric, unit: "bytes", values, maximum: value, minimum: value, mean: value, count: 1 };
    };
    const valid = (...series: unknown[]) => isResourceHistory({ ...data, series }, "alpha", "1h");
    const total = point("total_bytes", 1);
    const mode = { ...point("read_only", 0), unit: "boolean" };
    const required = [total, point("available_bytes", 0), mode];
    const quota = point("quota_limit_bytes", 0);
    expect(valid(...required)).toBe(true);
    expect(valid(total, point("available_bytes", 0))).toBe(false);
    expect(valid(total, point("available_bytes", 2), mode)).toBe(false);
    expect(valid(total, point("available_bytes", 1, 57), mode)).toBe(false);
    expect(valid(...required, quota, point("quota_used_bytes", 2, 57))).toBe(false);
    expect(valid(...required, quota, point("quota_used_bytes", 2))).toBe(true);
    expect(valid(...required, point("quota_used_bytes", 2))).toBe(true);
  });

  it("checks the selected series shape, units, observation boundaries, gaps and aggregates", () => {
    const data = series();
    const field = data.series[0];
    if (!field) throw new Error("expected a resource series");
    const valid = (candidate: unknown) => isResourceHistory(candidate, "alpha", "1h");
    expect(valid(data)).toBe(true);
    expect(isResourceHistory(data, "archive", "1h")).toBe(false);
    expect(isResourceHistory(data, "alpha", "7d")).toBe(false);
    for (const change of [
      { observed_at_ms: data.observed_at_ms.slice(1) }, { step_ms: 1 },
      { observed_at_ms: [...data.observed_at_ms.slice(0,-1),now-60_000] },
      { series: [field, field] }, { series: [{...field,unit:"tasks"}] },
      { series: [{...field, count:4}] }, {series:[{...field,mean:41}]},
      { series: [{...field, values:field.values.slice(1)}] },
      { observed_at_ms: Array(60).fill(null) },
    ]) expect(valid({...data,...change})).toBe(false);
  });
});

describe("Resources", () => {
  it("skips history for an absent selection or a changed resource identity", async () => {
    const paths: string[] = [];
    const { signal } = new AbortController();
    let inventory = list(host);
    const load = createLoader(async path => {
      paths.push(path);
      return jsonResponse(inventory);
    }, signal, () => {});
    const { view, next } = await readResources(load, signal, new Map(), "absent", "1h");
    expect(view.detail).toBeUndefined();
    inventory = list({ ...host, source: "other" });
    await expect(readResources(load, signal, next, host.id, "1h")).rejects.toThrow();
    expect(paths).toEqual(["/api/v1/resources", "/api/v1/resources"]);
  });

  it("filters every row, ranks fresh readings first and keeps sorting in browser history", async () => {
    using ui = createDomHarness("resources",base);
    const sorted = Array.from({length:14},(_,i): Resource => ({
      ...host, id: "box-" + String(i).padStart(2,"0"), source: "box" + i, name: "Host " + i, stale: i === 13,
      measurements: [...hostReadings(i, 14 - i), { metric: "memory_pressure", unit: "percent", value: i }],
    }));
    ui.start(async () => jsonResponse(list(volume,...sorted,guest)));
    await nextTurn();
    const first = () => get("tr[data-resource]").dataset.resource;
    expect(first()).toBe("box-13");
    expect(get('tr[data-resource]').textContent).toContain("Stale");
    expect(get('[data-focus="reading:archive:available_bytes"]').textContent).toContain("0 B");
    const sort = get<HTMLSelectElement>('select[aria-label="Sort resources"]');
    sort.value = "cpu_utilization";
    sort.dispatchEvent(new Event("change"));
    expect(first()).toBe("box-12");
    expect(get('tr[data-resource] th').textContent).toContain("Host 12");
    expect(location.search).toBe("?sort=cpu_utilization");
    sort.value = "load_1m";
    sort.dispatchEvent(new Event("change"));
    expect(first()).toBe("box-00");
    expect(get('tr[data-resource] .resource-measures > div').textContent).toContain("1m load14");
    const query = get<HTMLInputElement>("#resource-query");
    query.value = "Web.1";
    query.dispatchEvent(new Event("input"));
    expect(first()).toBe("vm");
    expect(document.querySelectorAll("[data-resource]")).toHaveLength(1);
    expect(get('[data-focus="open:vm"]').getAttribute("href")).toContain("q=Web.1");
    expect(get('[data-focus="row-service:probe"]').getAttribute("href")).toBe("/checks?from=resources&q=Web.1&sort=load_1m&check=probe");
    expect(get('[aria-label="Clear filters"]').textContent).toBe("Clear filters");
    get<HTMLButtonElement>('[aria-label="Clear filters"]').click();
    expect(document.activeElement).toBe(query);
    expect(location.search).toBe("?sort=load_1m");
    expect(document.querySelectorAll("[data-resource]")).toHaveLength(16);
    ui.triggerPopState(base+"?scope=filesystem");
    await nextTurn();
    expect(query.value).toBe("");
    expect(first()).toBe("archive");
  });

  it("groups by source, ranks each affected check once and preserves disclosure choices on refresh", async () => {
    using ui = createDomHarness("resources", base);
    const archive = { ...volume, source: "storage", stale: true, warning: "No free space" };
    const failed = { ...guest, source: "storage", warning: "Unit failed" };
    let data = list(host, archive, failed);
    const handle = ui.start(async () => jsonResponse(data));
    await nextTurn();
    const group = (source: string) => get<HTMLDetailsElement>('[data-owner="source:' + source + '"]');
    const first = () => get(".resource-list summary");
    expect(first().textContent).toBe("storage · 2 resources · 2 issues");
    expect(group("storage").open).toBe(true);
    expect(group("server1").open).toBe(false);
    expect(get(".result-count").textContent).toBe("3 resources · 2 sources · 1 gap");
    const title = get("table", group("storage")).getAttribute("aria-labelledby")!;
    expect(first().contains(document.getElementById(title))).toBe(true);
    expect(get("td", group("storage")).textContent).toContain("Stale");
    expect(get(".resource-warning", get("table", group("storage"))).textContent).toContain("Last report");
    group("storage").open = false;
    group("server1").open = true;
    first().focus();
    data = list(host, archive, { ...guest, source: "storage" });
    await handle.refresh();
    expect(group("storage").open).toBe(false);
    expect(group("server1").open).toBe(true);
    expect(first().textContent).toContain("1 issue");
    expect(document.activeElement).toBe(first());

    const sort = get<HTMLSelectElement>('select[aria-label="Sort resources"]');
    sort.value = "attention";
    sort.dispatchEvent(new Event("change"));
    expect(location.search).toBe("?sort=attention");
    expect(document.querySelector(".resource-list details")).toBeNull();
    expect(get('[data-resource="archive"] [data-label="Source"]').textContent).toBe("storage");
    sort.value = "source";
    sort.dispatchEvent(new Event("change"));
    expect(location.search).toBe("");
    const query = get<HTMLInputElement>("#resource-query");
    query.value = "no free";
    query.dispatchEvent(new Event("input"));
    expect(document.querySelectorAll("tr[data-resource]")).toHaveLength(1);
    expect(get("[data-resource]").dataset.resource).toBe("archive");
    query.value = "runner";
    query.dispatchEvent(new Event("input"));
    expect(get("[data-resource]").dataset.resource).toBe("vm");
    expect(get(".result-count").textContent).not.toContain("gap");
    expect(first().textContent).toBe("storage · 1 of 2 resources · Entire source · 1 issue");
  });

  it("expands new issues and drops automatic filter expansion when the filter clears", async () => {
    using ui = createDomHarness("resources", base);
    const second = { ...host, id: "beta", source: "server2" };
    let data = list(host, second);
    const handle = ui.start(async () => jsonResponse(data));
    await nextTurn();
    const open = () => Array.from(document.querySelectorAll(".resource-list details[open]"), d => d.getAttribute("data-owner"));
    expect(open()).toEqual([]);
    const scope = get<HTMLSelectElement>('select[aria-label="Filter by scope"]');
    scope.value = "host";
    scope.dispatchEvent(new Event("change"));
    expect(open()).toEqual(["source:server1", "source:server2"]);
    get<HTMLButtonElement>('[aria-label="Clear filters"]').click();
    expect(open()).toEqual([]);

    data = list(host, { ...second, stale: true });
    await handle.refresh();
    expect(open()).toEqual(["source:server2"]);
    get<HTMLDetailsElement>('[data-owner="source:server2"]').open = false;
    data = list(host, { ...second, stale: true, name: "Standby" });
    await handle.refresh();
    expect(open()).toEqual([]);
  });

  it("keeps the inspected row visible when a source appears or recovers", async () => {
    using ui = createDomHarness("resources", base);
    let data = list(host);
    const handle = ui.start(async () => jsonResponse(data));
    await nextTurn();
    const second = { ...host, id: "beta", source: "server2" };
    const reading = () => get('[data-focus="reading:alpha:cpu_utilization"]');
    reading().focus();
    data = list(host, { ...second, stale: true });
    await handle.refresh();
    expect(document.activeElement).toBe(reading());
    expect(reading().closest("details")?.open).toBe(true);

    reading().blur();
    const meta = () => get('[data-resource="beta"] th small');
    const selected = document.getSelection()!;
    selected.selectAllChildren(meta());
    data = list(host, second);
    await handle.refresh();
    expect(meta().closest("details")?.open).toBe(true);
    expect(selected.toString()).toBe("Host · beta");
    expect(meta().contains(selected.anchorNode)).toBe(true);
    selected.removeAllRanges();

    data = list(host, { ...second, stale: true });
    await handle.refresh();
    const summary = get('[data-focus="source:server2"]');
    const target = get('[data-resource="beta"] th small');
    selected.setBaseAndExtent(summary.firstChild!, 0, target.firstChild!, 4);
    data = list(host, second);
    await handle.refresh();
    expect(get('[data-resource="beta"]').closest("details")?.open).toBe(true);
    selected.removeAllRanges();
  });

  it("keeps a focused trend reachable when its values become constant", async () => {
    using ui = createDomHarness("resources", base + "?resource=alpha&window=1h");
    const data = series();
    const load = data.series.find(s => s.metric === "load_5m")!;
    load.values[56] = 7;
    load.maximum = 7;
    load.mean = 3;
    const handle = ui.start(async path => jsonResponse(path === "/api/v1/resources" ? list(host) : data));
    await nextTurn();
    const link = () => get('[data-focus="metric:load_5m"]');
    expect(link().closest("details")).toBeNull();
    link().focus();
    load.values[56] = load.maximum = load.mean = 1;
    await handle.refresh();
    expect(link().closest("details")?.open).toBe(true);
    expect(document.activeElement).toBe(link());
  });

  it("distinguishes bytes from percentage, excluding overdue readings and undefined shares from those rankings", async () => {
    using ui = createDomHarness("resources", base + "?scope=filesystem&sort=available_percent");
    function filesystem(id: string, free: number, size: number): Resource {
      return { ...volume, id, measurements: [
        { metric: "total_bytes", unit: "bytes", value: size },
        { metric: "available_bytes", unit: "bytes", value: free },
        { metric: "read_only", unit: "boolean", value: 0 },
      ] };
    }
    const stale = { ...filesystem("old", 0, 100), stale: true };
    const current = list(filesystem("big", 100, 10000), filesystem("cache", 20, 40), stale);
    const handle = ui.start(async () => jsonResponse(current));
    await nextTurn();
    const first = () => get("tr[data-resource]").dataset.resource;
    expect(first()).toBe("big");
    const space = get('[data-focus="reading:big:available_bytes"]');
    expect(get("strong", space).textContent).toBe("1.00%");
    expect(get("small", space).textContent).toBe("100 B");
    expect(space.parentElement?.hasAttribute("data-ranked")).toBe(true);
    expect(get('[data-resource="old"] [data-field="available_bytes"]').hasAttribute("data-ranked")).toBe(false);
    expect(get('[data-resource="big"] th small').textContent).toBe("server1 · big");
    expect(space.getAttribute("href")).toBe("/resources?scope=filesystem&sort=available_percent&resource=big&metric=available_bytes");
    const sort = get<HTMLSelectElement>('select[aria-label="Sort resources"]');
    sort.value = "available_bytes";
    sort.dispatchEvent(new Event("change"));
    expect(first()).toBe("cache");
    expect(get('[data-focus="reading:cache:available_bytes"] strong').textContent).toBe("20 B");
    current.resources.unshift(filesystem("absent", 0, 0));
    await handle.refresh();
    expect(first()).toBe("absent");
    expect(get('[data-focus="reading:absent:available_bytes"]').textContent).not.toContain("%");
    sort.value = "available_percent";
    sort.dispatchEvent(new Event("change"));
    expect(first()).toBe("big");
    current.resources[0] = filesystem("absent", 0, 40);
    await handle.refresh();
    expect(first()).toBe("absent");
    expect(get('[data-focus="reading:absent:available_bytes"]').textContent).toContain("0.00%");
  });

  it("keeps a focused metric with its resource as a failed unit with fresh counters moves up", async () => {
    using ui = createDomHarness("resources", base);
    let data = list(host, guest);
    const handle = ui.start(async () => jsonResponse(data));
    await nextTurn();
    const first = () => get("tr[data-resource]").dataset.resource;
    expect(first()).toBe("alpha");
    const reading = () => get('[data-focus="reading:vm:cpu_cores"]');
    reading().focus();
    const failed = { ...guest, warning: "Unit failed · oom-kill" };
    data = list(host, failed);
    await handle.refresh();
    expect(first()).toBe("vm");
    expect(document.activeElement).toBe(reading());
    expect(get(".result-count").textContent).not.toContain("gap");
    expect(get(".resource-warning").getAttribute("href")).toBe("/checks?from=resources&check=vm");
    data = list(host, { ...failed, warning: "" });
    await handle.refresh();
    expect(ui.banner.hidden).toBe(false);
    expect(get(".resource-warning").textContent).toContain("oom-kill");
    data = list(host, guest);
    await handle.refresh();
    expect(first()).toBe("alpha");
    expect(document.activeElement).toBe(reading());
    expect(document.querySelector(".resource-warning")).toBeNull();
  });

  it("distinguishes a timer without counters from a failed service", async () => {
    using ui = createDomHarness("resources", base);
    const timer: Resource = { ...host, source: "timers", scope: "service", measurements: [] };
    const failed = { ...guest, warning: "Unit failed" };
    ui.start(async () => jsonResponse(list(timer, failed)));
    await nextTurn();
    expect(get("tr[data-resource]").dataset.resource).toBe("vm");
    const badge = get('[data-resource="alpha"] .pill');
    expect(badge.textContent).toBe("No counters");
    expect(badge.hasAttribute("data-tone")).toBe(false);
    expect(get('[data-focus="source:timers"]').textContent).toBe("timers · 1 resource · 1 without counters");
    expect(get(".result-count").textContent).toBe("2 resources · 2 sources · 1 without counters");
  });

  it("retains the server content on a bad response and presents a complete empty view on recovery", async () => {
    using ui = createDomHarness("resources",base);
    get("[data-vigilo-resources]").textContent = "Server inventory";
    let data: unknown = list(host,host);
    const handle = ui.start(async () => jsonResponse(data));
    await nextTurn();
    expect(ui.banner.hidden).toBe(false);
    expect(ui.main.textContent).toContain("Server inventory");
    data = list();
    await handle.refresh();
    expect(ui.main.textContent).toContain("No resources configured.");
    expect(ui.banner.hidden).toBe(true);
  });

  it("shows the observation time in detail and the age in the comparison", async () => {
    using ui = createDomHarness("resources", base + "?resource=alpha&window=1h");
    ui.start(async path => jsonResponse(path === "/api/v1/resources" ? list(host) : series()));
    await nextTurn();
    const observed = get(".resource-detail .detail-id time");
    expect(observed.textContent).toBe(shortTime(now));
    expect(observed.title).toBe(localTime(now));
    expect(get('[data-label="Observed"] time').dataset.relative).toBe(String(now));
  });

  it("keeps the active chart first and groups host readings, counters and secondary constants", async () => {
    using ui = createDomHarness("resources", base + "?resource=alpha&window=1h");
    const data = series();
    const handle = ui.start(async path => jsonResponse(path === "/api/v1/resources" ? list(host) : data));
    await nextTurn();
    const current = get(".resource-detail dl");
    expect(get('[data-field="memory_available_bytes"] dd', current).textContent).toContain("10 B of 100 B");
    expect(get('[data-field="load_1m"] dd', current).textContent).toBe("1 / 1 / 1");
    expect(current.querySelectorAll("dt")).toHaveLength(3);
    const raw = get("#resource-counters-alpha").closest("details")!;
    expect(raw.open).toBe(false);
    expect(raw.textContent).toContain("120 ticks");
    const trends = get(".resource-series");
    expect(trends.compareDocumentPosition(get(".resource-plot")) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(trends.textContent).not.toContain("readings");
    expect(trends.querySelectorAll("svg")).toHaveLength(3);
    const extra = () => get("#resource-more-alpha").closest("details")!;
    expect(extra().open).toBe(false);
    expect(extra().textContent).toContain("Total memory");
    expect(extra().querySelector("svg")).toBeNull();
    extra().open = true;
    const ticks = get('[data-focus="metric:cpu_busy_ticks"]', extra());
    ticks.focus();
    await clickAndWait(ticks);
    expect(document.activeElement).toBe(get("#resource-sample"));
    expect(get(".resource-plot h3").textContent).toBe("Busy CPU time");
    expect(location.search).toContain("metric=cpu_busy_ticks");
    data.captured_at_ms++;
    data.start_at_ms++;
    await handle.refresh();
    expect(ui.banner.hidden).toBe(true);
    expect(extra().open).toBe(true);
    expect(get(".resource-plot h3").textContent).toBe("Busy CPU time");
  });

  it("shows counter-only history series directly without a closed disclosure", async () => {
    const drive: Resource = {
      ...host,
      id: "drive",
      name: "Drive",
      scope: "disk",
      measurements: [
        { metric: "read_bytes", unit: "bytes", value: 100 },
        { metric: "write_bytes", unit: "bytes", value: 200 },
      ],
    };
    const values = Array<number | null>(60).fill(null);
    values[59] = 100;
    const diskHistory: ResourceHistory = {
      ...series(),
      id: "drive",
      scope: "disk",
      series: [
        { metric: "read_bytes", unit: "bytes", values, minimum: 100, maximum: 100, mean: 100, count: 1 },
        { metric: "write_bytes", unit: "bytes", values: [...values.slice(0, 59), 200], minimum: 200, maximum: 200, mean: 200, count: 1 },
      ],
    };
    using ui = createDomHarness("resources", base + "?resource=drive&window=1h");
    ui.start(async path => jsonResponse(path === "/api/v1/resources" ? list(drive) : diskHistory));
    await nextTurn();
    expect(document.querySelector("#resource-more-drive")).toBeNull();
    expect(document.querySelectorAll(".resource-series a")).toHaveLength(2);
    expect(get('[data-focus="metric:write_bytes"]').closest("details")).toBeNull();
  });

  it("draws breaks and single points, retains a selected zero on refresh, and exposes a keyboard table", async () => {
    using ui = createDomHarness("resources",base+"?resource=alpha&window=1h");
    const data = series();
    const handle = ui.start(async path => jsonResponse(path === "/api/v1/resources" ? list(host) : data));
    await nextTurn();
    expect(get(".resource-plot path").getAttribute("d")?.match(/L/g)).toHaveLength(1);
    expect(document.querySelectorAll(".resource-plot circle")).toHaveLength(1);
    expect(get(".resource-plot").textContent).toContain("3 / 60 readings");
    const inventory = get("[data-resource]");
    const slider = get<HTMLInputElement>("#resource-sample");
    slider.focus();
    slider.value = "56";
    slider.dispatchEvent(new Event("input"));
    expect(get("#resource-reading").textContent).toContain("0%");
    expect(get("#resource-reading").title).toBe("0 percent");
    await handle.refresh();
    expect(document.activeElement).toBe(slider);
    expect(get<HTMLInputElement>("#resource-sample").value).toBe("56");
    data.observed_at_ms[56] = now-180_001;
    await handle.refresh();
    expect(get("[data-resource]")).toBe(inventory);
    expect(get<HTMLInputElement>("#resource-sample").value).toBe("59");
    const select = get<HTMLInputElement>("#resource-sample");
    select.value = "58";
    select.dispatchEvent(new Event("input"));
    expect(get("#resource-reading").textContent).toContain("No reading");
    await handle.refresh();
    expect(get<HTMLInputElement>("#resource-sample").value).toBe("58");
    expect(get("#resource-reading").textContent).toContain("No reading");
    expect(document.activeElement?.id).toBe("resource-sample");
    data.captured_at_ms += data.step_ms;
    data.start_at_ms += data.step_ms;
    data.observed_at_ms = [...data.observed_at_ms.slice(1), null];
    for (const field of data.series) field.values = [...field.values.slice(1), null];
    await handle.refresh();
    expect(get<HTMLInputElement>("#resource-sample").value).toBe("57");
    expect(get("#resource-reading").textContent).toContain("No reading");
    const alt = get<HTMLDetailsElement>(".resource-plot details");
    alt.open = true;
    alt.dispatchEvent(new Event("toggle"));
    expect(alt.querySelectorAll("tbody tr")).toHaveLength(60);
    expect(alt.querySelector("tbody tr:nth-last-child(2)")?.textContent).toContain("82 percent");
    const table = () => get('[data-focus="resource-history"]');
    table().scrollTop = 320;
    table().focus();
    await handle.refresh();
    expect(get<HTMLDetailsElement>(".resource-plot details").open).toBe(true);
    expect(table().scrollTop).toBe(320);
    expect(document.activeElement).toBe(table());
    expect(get('[data-focus="resource-check"]').getAttribute("href")).toBe("/checks?from=resources&resource=alpha&window=1h&check=alpha");
    expect(get('[data-focus="resource-sources"]').getAttribute("href")).toBe("/reporting/sources?source=server1");
    expect(get('[data-focus="resource-results"]').getAttribute("href")).toBe("#resource-results");
    expect(get("#resource-results").contains(get("#resource-query"))).toBe(true);
  });

  it("distinguishes an empty bucket from an observed report with a missing rate", async () => {
    using ui = createDomHarness("resources", base+"?resource=alpha&window=1h");
    const data = series();
    const handle = ui.start(async path => jsonResponse(path === "/api/v1/resources" ? list(host) : data));
    await nextTurn();
    const slider = () => get<HTMLInputElement>("#resource-sample");
    const inspect = () => {
      slider().value = "58";
      slider().dispatchEvent(new Event("input"));
    };
    inspect();
    expect(get("#resource-reading").textContent).toContain("Bucket ending");
    data.observed_at_ms[58] = now - 60_000;
    await handle.refresh();
    expect(slider().value).toBe("59");
    inspect();
    expect(get("#resource-reading").textContent).not.toContain("Bucket ending");
    await handle.refresh();
    expect(slider().value).toBe("58");
    data.observed_at_ms[58] = now - 60_001;
    await handle.refresh();
    expect(slider().value).toBe("59");
  });

  const requested = "&metric=cpu_utilization";
  it.each([
    ["slider", ""], ["table", ""], ["slider", requested], ["table", requested],
    ["focused slider", ""], ["focused summary", ""],
  ] as const)("keeps the fallback under %s inspection when a rate first appears (%s)", async (mode, metric) => {
    using ui = createDomHarness("resources", base + "?resource=alpha&window=1h" + metric);
    const data = series();
    const cpu = data.series.shift();
    if (!cpu) throw new Error("expected a CPU rate");
    const handle = ui.start(async path => jsonResponse(path === "/api/v1/resources" ? list(host) : data));
    await nextTurn();
    const slider = () => get<HTMLInputElement>("#resource-sample");
    const table = () => get<HTMLDetailsElement>(".resource-plot details");
    const focused = mode === "focused slider" ? slider
      : mode === "focused summary" ? () => get("summary", table()) : undefined;
    if (focused) focused().focus();
    else if (mode === "slider") {
      slider().value = "56";
      slider().dispatchEvent(new Event("input"));
    } else {
      table().open = true;
      table().dispatchEvent(new Event("toggle"));
    }
    data.series.push(cpu);
    await handle.refresh();
    expect(get(".resource-plot h3").textContent).toBe("Available memory");
    expect(ui.main.textContent).not.toContain("Requested measurement unavailable");
    if (focused) expect(document.activeElement).toBe(focused());
    else if (mode === "slider") expect(slider().value).toBe("56");
    else expect(table().open).toBe(true);
    await clickAndWait(get('[data-focus="metric:cpu_utilization"]'));
    expect(get(".resource-plot h3").textContent).toBe("CPU utilization");
    expect(table().open).toBe(false);
  });

  it("shows the fallback explanation when the chosen reading is missing in the requested window", async () => {
    using ui = createDomHarness("resources", base + "?resource=alpha&window=1h");
    const data = series();
    data.series = data.series.filter(s => s.metric !== "cpu_utilization");
    ui.start(async path => jsonResponse(path === "/api/v1/resources" ? list(host) : data));
    await nextTurn();
    await clickAndWait(get('[data-focus="reading:alpha:cpu_utilization"]'));
    expect(get(".resource-detail").textContent).toContain("Requested measurement unavailable. Showing Available memory.");
    expect(document.activeElement).toBe(get("#resource-heading"));
    await clickAndWait(get('[data-focus="open:alpha"]'));
    expect(document.activeElement).toBe(get("#resource-heading"));
    const row = get('[data-focus="open:alpha"]');
    row.focus();
    await clickAndWait(row);
    expect(document.activeElement).toBe(get("#resource-heading"));
  });

  it("shows capacity, inodes, an exceeded quota, and mount mode without inventing unavailable history", async () => {
    using ui = createDomHarness("resources",base+"?resource=archive&window=1h");
    ui.start(async path => jsonResponse(path === "/api/v1/resources" ? list(volume) : {
      ...series(), scope:"filesystem", id:"archive", series:[],
    }));
    await nextTurn();
    expect(get(".resource-detail .resource-measures").textContent).toContain("150%");
    expect(get(".resource-detail .resource-measures").textContent).toContain("25%");
    expect(get('.resource-detail [data-field="read_only"]').textContent).toContain("Yes");
    expect(get(".resource-detail").textContent).toContain("No measurements in this window.");
    expect(document.querySelector(".resource-plot")).toBeNull();
  });

  it("keeps a pressed link connected through a poll and still clears denied access immediately", async () => {
    using ui = createDomHarness("resources", base);
    let name = host.name;
    let denied = false;
    const handle = ui.start(async () => denied ? jsonResponse({}, 403) : jsonResponse(list({ ...host, name })));
    await nextTurn();
    const link = () => get('[data-focus="open:alpha"]');
    const pressed = link();
    pressed.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    name = "Updated";
    void handle.refresh();
    await nextTurn();
    expect(link()).toBe(pressed);
    pressed.dispatchEvent(new Event("pointerup", { bubbles: true }));
    expect(link()).toBe(pressed);
    await nextFrame();
    expect(link().textContent).toBe(name);
    link().dispatchEvent(new Event("pointerdown", { bubbles: true }));
    void handle.refresh();
    await nextTurn();
    denied = true;
    await handle.refresh();
    expect(ui.main.childNodes).toHaveLength(0);
    window.dispatchEvent(new Event("pointercancel"));
    await nextFrame();
    expect(ui.main.childNodes).toHaveLength(0);
  });

  it("paints the last completed refresh when paused during a press", async () => {
    using ui = createDomHarness("resources", base);
    let name = host.name;
    const live = ui.start(async () => jsonResponse(list({ ...host, name })));
    await nextTurn();
    const row = () => get('[data-focus="open:alpha"]');
    row().dispatchEvent(new Event("pointerdown", { bubbles: true }));
    name = "Updated";
    void live.refresh();
    await nextTurn();
    get("button[aria-pressed]", ui.live).click();
    expect(row().textContent).toBe(host.name);
    row().dispatchEvent(new Event("pointerup", { bubbles: true }));
    await nextFrame();
    expect(row().textContent).toBe(name);
    expect(get(".pill", ui.live).textContent).toBe("Paused");
  });

  it("keeps a complete snapshot on rejection, retries navigation and clears private data on denial", async () => {
    using ui = createDomHarness("resources",base+"?window=1h");
    let response = () => jsonResponse({...series(),source:"wrong"});
    let inventory = list(host);
    const handle = ui.start(async path => path === "/api/v1/resources" ? jsonResponse(inventory) : response());
    await nextTurn();
    const open = get('[data-focus="open:alpha"]');
    open.focus();
    await clickAndWait(open);
    expect(ui.main.textContent).toContain("Requested view unavailable");
    expect(get(".banner", ui.main).getAttribute("data-tone")).toBe("bad");
    expect(document.querySelector(".resource-plot")).toBeNull();
    const wrongScope = series(disk);
    expect(isResourceHistory(wrongScope, host.id, "1h")).toBe(true);
    response = () => jsonResponse(wrongScope);
    await handle.refresh();
    expect(ui.main.textContent).toContain("Requested view unavailable");
    expect(document.querySelector(".resource-detail")).toBeNull();
    response = () => jsonResponse(series());
    await handle.refresh();
    expect(document.activeElement?.id).toBe("resource-heading");
    expect(get(".resource-plot").textContent).toContain("82%");
    const partial = series();
    partial.series.pop();
    response = () => jsonResponse(partial);
    inventory = list({ ...host, name: "New name" });
    await handle.refresh();
    expect(get("#resource-heading").textContent).toContain(host.name);
    expect(ui.banner.hidden).toBe(false);
    response = () => jsonResponse(series());
    await handle.refresh();
    expect(get("#resource-heading").textContent).toContain("New name");
    expect(ui.banner.hidden).toBe(true);
    inventory = list({...host,source:"renamed-host"});
    await handle.refresh();
    expect(ui.main.textContent).not.toContain("renamed-host");
    expect(ui.banner.hidden).toBe(false);
    inventory=list(host);
    response=()=>jsonResponse({},403);
    await handle.refresh();
    expect(ui.main.childNodes).toHaveLength(0);
    expect(ui.banner.hidden).toBe(false);
  });

  async function openHost(ui: ReturnType<typeof createDomHarness>) {
    const detail = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    ui.start(async path => {
      if (path === "/api/v1/resources") return jsonResponse(list(host, guest));
      if (path.includes("/alpha?")) {
        started.resolve();
        return detail.promise;
      }
      return jsonResponse({ ...series(), id: "vm", scope: "guest", series: [] });
    });
    await nextTurn();
    const open = get('[data-focus="open:alpha"]');
    open.focus();
    open.click();
    await started.promise;
    return detail;
  }

  it.each(["#resource-query", '[data-focus="open:vm"]'])("respects focus moved to %s while loading a resource", async selector => {
    using ui = createDomHarness("resources", base + "?window=1h");
    const detail = await openHost(ui);
    get(selector).focus();
    detail.resolve(jsonResponse(series()));
    await nextTurn();
    expect(get("#resource-heading").textContent).toContain(host.name);
    expect(document.activeElement).toBe(get(selector));
  });

  it("keeps the next link connected while an earlier navigation finishes", async () => {
    using ui = createDomHarness("resources", base + "?window=1h");
    const first = await openHost(ui);
    const next = get('[data-focus="open:vm"]');
    next.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    first.resolve(jsonResponse(series()));
    await nextTurn();
    expect(next.isConnected).toBe(true);
    expect(get("main p.banner").hidden).toBe(false);
    next.dispatchEvent(new Event("pointerup", { bubbles: true }));
    next.click();
    await nextFrame();
    await nextTurn();
    expect(get("#resource-heading").textContent).toContain("Runner");
    expect(get("main p.banner").hidden).toBe(true);
    expect(document.querySelector(".resource-plot")).toBeNull();
  });

  it("discards out-of-order navigation completions and preserves guest-to-service links", async () => {
    using ui = createDomHarness("resources", base + "?window=1h");
    const pending = await openHost(ui);
    ui.triggerPopState(base+"?resource=vm&window=1h");
    await nextTurn();
    expect(get('[data-focus="service:probe"]').getAttribute("href")).toBe("/checks?from=resources&resource=vm&window=1h&check=probe");
    pending.resolve(jsonResponse(series()));
    await nextTurn();
    expect(get("#resource-heading").textContent).toContain("Runner");
    expect(document.querySelector(".resource-plot")).toBeNull();
  });
});
