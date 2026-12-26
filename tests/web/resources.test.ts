// @vitest-environment happy-dom
import { describe, expect, it } from "bun:test";
import { isResourceHistory, isResourceList, type Resource, type ResourceHistory } from "../../web/resource-api";
import { clickAndWait, createDomHarness, get, jsonResponse, nextTurn } from "./fixtures";

const now = 1_798_000_000_000;
const base = "http://127.0.0.1/resources";
const host: Resource = {
  id: "alpha", source: "server1", scope: "host", guest: null, services: [],
  name: "Compute", observed_at_ms: now, stale: false,
  measurements: [{ metric: "cpu_utilization", unit: "percent", value: 82 }],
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
  measurements: [{ metric: "cpu_cores", unit: "cores", value: 2.5 }],
};

function list(...resources: Resource[]) {
  return { captured_at_ms: now, resources };
}
function series(): ResourceHistory {
  return {
    id: "alpha", source: "server1", scope: "host", captured_at_ms: now, start_at_ms: now - 3_600_000,
    step_ms: 60_000, observed_at_ms: [...Array(56).fill(null), now-180_000, now-120_000, null, now],
    series: [{
      metric: "cpu_utilization", unit: "percent", count: 3, minimum: 0, maximum: 82, mean: 40,
      values: [...Array(56).fill(null), 0, 38, null, 82],
    }],
  };
}

describe("Resource responses", () => {
  it("rejects changed units, duplicate identities, impossible capacities, and conflicting guest services", () => {
    expect(isResourceList(list(host, volume, guest))).toBe(true);
    for (const rows of [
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

  it("checks capacity pairs within each bucket even when each series has valid aggregates", () => {
    const data = { ...series(), scope: "filesystem" };
    const point = (metric: string, value: number, i = 59) => {
      const values = Array(60).fill(null);
      values[i] = value;
      return { metric, unit: "bytes", values, maximum: value, minimum: value, mean: value, count: 1 };
    };
    const valid = (...series: unknown[]) => isResourceHistory({ ...data, series }, "alpha", "1h");
    const total = point("total_bytes", 1);
    const quota = point("quota_limit_bytes", 0);
    expect(valid(total, point("available_bytes", 0))).toBe(true);
    expect(valid(total, point("available_bytes", 2))).toBe(false);
    expect(valid(total, point("available_bytes", 1, 57))).toBe(false);
    expect(valid(quota, point("quota_used_bytes", 2, 57))).toBe(false);
    expect(valid(quota, point("quota_used_bytes", 2))).toBe(true);
    expect(valid(point("quota_used_bytes", 2))).toBe(true);
  });

  it("checks the selected series shape, units, observation boundaries, gaps and aggregates", () => {
    const data = series();
    const field = data.series[0]!;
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
  it("filters every row, excludes stale peaks and keeps sorting in browser history", async () => {
    using ui = createDomHarness("resources",base);
    const sorted = Array.from({length:14},(_,i): Resource => ({
      ...host, id: "box-" + String(i).padStart(2,"0"), source: "box" + i, name: "Host " + i, stale: i === 13,
      measurements: [
        { metric: "cpu_utilization", unit: "percent", value: i },
        { metric: "memory_available_bytes", unit: "bytes", value: 10 },
        { metric: "memory_total_bytes", unit: "bytes", value: 100 },
        { metric: "memory_pressure", unit: "percent", value: i },
        { metric: "load_1m", unit: "tasks", value: 14 - i },
      ],
    }));
    ui.start(async () => jsonResponse(list(volume,...sorted,guest)));
    await nextTurn();
    const first = () => get("tr[data-resource]").dataset.resource;
    expect(get('[data-focus="peak:cpu_utilization"]').textContent).toContain("Host 12");
    expect(get('[data-focus="peak:available_bytes"]').textContent).toContain("0 B");
    const sort = get<HTMLSelectElement>('select[aria-label="Sort resources"]');
    sort.value = "cpu_utilization";
    sort.dispatchEvent(new Event("change"));
    expect(first()).toBe("box-12");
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
    ui.triggerPopState(base+"?scope=filesystem");
    await nextTurn();
    expect(query.value).toBe("");
    expect(first()).toBe("archive");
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

  it("draws breaks and single points, retains a selected zero on refresh, and exposes a keyboard table", async () => {
    using ui = createDomHarness("resources",base+"?resource=alpha&window=1h");
    const data = series();
    const handle = ui.start(async path => jsonResponse(path === "/api/v1/resources" ? list(host) : data));
    await nextTurn();
    expect(get(".resource-plot path").getAttribute("d")?.match(/L/g)).toHaveLength(1);
    expect(document.querySelectorAll(".resource-plot circle")).toHaveLength(1);
    expect(get(".resource-plot").textContent).toContain("3 / 60 readings");
    const slider = get<HTMLInputElement>("#resource-sample");
    slider.focus();
    slider.value = "56";
    slider.dispatchEvent(new Event("input"));
    expect(get("#resource-reading").textContent).toContain("0 percent");
    await handle.refresh();
    expect(document.activeElement?.id).toBe("resource-sample");
    expect(get<HTMLInputElement>("#resource-sample").value).toBe("56");
    data.observed_at_ms[56] = now-180_001;
    await handle.refresh();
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
    const field = data.series[0]!;
    field.values = [...field.values.slice(1), null];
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
    expect(get('[data-focus="resource-check"]').getAttribute("href")).toBe("/checks?check=alpha");
  });

  it.each(["slider", "table"])("keeps the default metric under %s inspection when a rate first appears", async (mode) => {
    using ui = createDomHarness("resources", base+"?resource=alpha&window=1h");
    const data = series();
    const cpu = data.series[0]!;
    data.series = [{ ...cpu, metric: "memory_pressure" }];
    const handle = ui.start(async path => jsonResponse(path === "/api/v1/resources" ? list(host) : data));
    await nextTurn();
    const slider = () => get<HTMLInputElement>("#resource-sample");
    const table = () => get<HTMLDetailsElement>(".resource-plot details");
    if (mode === "slider") {
      slider().value = "56";
      slider().dispatchEvent(new Event("input"));
    } else {
      table().open = true;
      table().dispatchEvent(new Event("toggle"));
    }
    data.series.push(cpu);
    await handle.refresh();
    expect(get(".resource-plot h3").textContent).toBe("Memory pressure");
    if (mode === "slider") expect(slider().value).toBe("56");
    else expect(table().open).toBe(true);
    await clickAndWait(get('[data-focus="metric:cpu_utilization"]'));
    expect(get(".resource-plot h3").textContent).toBe("CPU utilization");
    expect(table().open).toBe(false);
  });

  it("shows capacity, inodes, an exceeded quota, and mount mode without inventing unavailable history", async () => {
    using ui = createDomHarness("resources",base+"?resource=archive&window=1h");
    ui.start(async path => jsonResponse(path === "/api/v1/resources" ? list(volume) : {
      ...series(), scope:"filesystem", id:"archive", series:[],
    }));
    await nextTurn();
    expect(get(".resource-space").textContent).toContain("150%");
    expect(get(".resource-space").textContent).toContain("25%");
    expect(get('.check-detail [data-field="read_only"]').textContent).toContain("Yes");
    expect(get(".check-detail").textContent).toContain("No measurements in this window.");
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
    await handle.refresh();
    expect(link()).toBe(pressed);
    pressed.dispatchEvent(new Event("pointerup", { bubbles: true }));
    expect(link()).toBe(pressed);
    await new Promise(window.requestAnimationFrame.bind(window));
    expect(link().textContent).toBe(name);
    link().dispatchEvent(new Event("pointerdown", { bubbles: true }));
    await handle.refresh();
    denied = true;
    await handle.refresh();
    expect(ui.main.childNodes).toHaveLength(0);
    window.dispatchEvent(new Event("pointercancel"));
    await new Promise(window.requestAnimationFrame.bind(window));
    expect(ui.main.childNodes).toHaveLength(0);
  });

  it("keeps a complete snapshot on rejection, retries navigation and clears private data on denial", async () => {
    using ui = createDomHarness("resources",base+"?window=1h");
    let response = () => jsonResponse({...series(),source:"wrong"});
    let inventory = list(host);
    const handle = ui.start(async path => path === "/api/v1/resources" ? jsonResponse(inventory) : response());
    await nextTurn();
    const open = get('[data-focus="open:alpha"]');
    await clickAndWait(open);
    expect(ui.main.textContent).toContain("Requested view unavailable");
    expect(document.querySelector(".resource-plot")).toBeNull();
    response = () => jsonResponse(series());
    await handle.refresh();
    expect(document.activeElement?.id).toBe("resource-heading");
    expect(get(".resource-plot").textContent).toContain("82%");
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

  it("keeps the next link connected while an earlier navigation finishes", async () => {
    using ui = createDomHarness("resources",base+"?window=1h");
    const first = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    ui.start(async path => {
      if (path === "/api/v1/resources") return jsonResponse(list(host, guest));
      if (path.includes("/alpha?")) { started.resolve(); return first.promise; }
      return jsonResponse({...series(), id:"vm", scope:"guest", series:[]});
    });
    await nextTurn();
    get('[data-focus="open:alpha"]').click();
    await started.promise;
    const next = get('[data-focus="open:vm"]');
    next.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    first.resolve(jsonResponse(series()));
    await nextTurn();
    expect(next.isConnected).toBe(true);
    next.dispatchEvent(new Event("pointerup", { bubbles: true }));
    next.click();
    await new Promise(window.requestAnimationFrame.bind(window));
    await nextTurn();
    expect(get("#resource-heading").textContent).toContain("Runner");
    expect(document.querySelector(".resource-plot")).toBeNull();
  });

  it("discards out-of-order navigation completions and preserves guest-to-service links", async () => {
    using ui = createDomHarness("resources",base+"?window=1h");
    const pending = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    ui.start(async path => {
      if (path === "/api/v1/resources") return jsonResponse(list(host,guest));
      if (path.includes("/alpha?")) { started.resolve(); return pending.promise; }
      return jsonResponse({...series(),id:"vm",scope:"guest",series:[]});
    });
    await nextTurn();
    get('[data-focus="open:alpha"]').click();
    await started.promise;
    ui.triggerPopState(base+"?resource=vm&window=1h");
    await nextTurn();
    expect(get('[data-focus="service:probe"]').getAttribute("href")).toBe("/checks?check=probe");
    pending.resolve(jsonResponse(series()));
    await nextTurn();
    expect(get("#resource-heading").textContent).toContain("Runner");
    expect(document.querySelector(".resource-plot")).toBeNull();
  });
});
