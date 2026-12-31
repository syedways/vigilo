/** @jsxRuntime classic */
/** @jsx h */
import { type Child, h } from "./dom";
import { clearFilters, DataTable, setFilter, viewParams } from "./controls";
import { bootPage, stageMain, startLive } from "./live";
import type { FetchPage } from "./connection";
import { rememberView } from "./selection";
import { countLabel } from "./shell";
import { localizeTimes, relative, time } from "./time";
import {
  type Metric,
  type Resource,
  type ResourceHistory,
  type ResourceList,
  type WindowSize,
  readResources,
  metrics,
  named,
  scopes,
  windows,
} from "./resource-api";
import { type Inspection, exactReading, historyChart, inspecting, reading, spark } from "./resource-charts";

const order = Object.keys(metrics).filter((key) => named(metrics, key));
const sortOptions = {
  source: "Group by source",
  attention: "Issues first",
  name: "Resource name",
  cpu_utilization: "Highest CPU utilization",
  memory_pressure: "Highest memory pressure",
  load_1m: "Highest 1m load",
  memory_current_bytes: "Most cgroup memory",
  available_bytes: "Least free space (bytes)",
  available_percent: "Least free space (%)",
  available_inodes: "Fewest free inodes",
  temperature: "Highest temperature",
} as const;

type Sort = keyof typeof sortOptions;
type RenderReason = "refresh" | "navigate" | "filter";
type Link = (
  id: string,
  metric: string,
  window: WindowSize,
  focus: string,
  body: Child,
  current?: boolean,
) => JSX.Element;
type Snapshot = { list: ResourceList; detail: ResourceHistory | undefined; id: string; size: WindowSize };

function gap(row: Resource) {
  if (row.observed_at_ms === null) return "No reading";
  if (row.stale) return "Stale";
  if (row.measurements.length) return "";
  return !row.warning && (row.scope === "service" || row.scope === "guest") ? "No counters" : "Unavailable";
}

function priority(row: Resource) {
  const label = gap(row);
  if (label === "No counters") return 2;
  return label ? 0 : row.warning ? 1 : 3;
}

function value(row: Resource, key: Metric | "available_percent"): number | undefined {
  if (key === "available_percent") {
    const free = value(row, "available_bytes");
    const total = value(row, "total_bytes");
    return free !== undefined && total ? (100 * free) / total : undefined;
  }
  return row.measurements.find((m) => m.metric === key)?.value;
}

function compare(by: Sort, a: Resource, b: Resource) {
  if (by === "name") return a.name.localeCompare(b.name);
  if (by === "attention" || by === "source") {
    return priority(a) - priority(b) || Number(a.source > b.source) - Number(a.source < b.source);
  }
  const x = a.stale ? undefined : value(a, by),
    y = b.stale ? undefined : value(b, by);
  if (x === undefined || y === undefined) return Number(x === undefined) - Number(y === undefined);
  return by === "available_bytes" || by === "available_percent" || by === "available_inodes" ? x - y : y - x;
}

function stamp(row: Resource) {
  const label = gap(row);
  return (
    label && (
      <span class="pill" data-tone={label === "No counters" ? undefined : "warn"}>
        {label}
      </span>
    )
  );
}

function highlights(row: Resource): Metric[] {
  switch (row.scope) {
    case "host":
      return ["cpu_utilization", "load_1m", "memory_available_bytes", "memory_pressure"];
    case "filesystem":
      return ["available_bytes", "available_inodes", "quota_used_bytes"];
    case "service":
    case "guest":
      return [value(row, "cpu_cores") === undefined ? "cpu_usage_ms" : "cpu_cores", "memory_current_bytes"];
    case "disk":
      return value(row, "read_bytes_per_second") === undefined
        ? ["read_bytes", "write_bytes"]
        : ["read_bytes_per_second", "write_bytes_per_second"];
    case "network":
      return value(row, "received_bytes_per_second") === undefined
        ? ["received_bytes", "transmitted_bytes"]
        : ["received_bytes_per_second", "transmitted_bytes_per_second"];
    case "temperature":
      return ["temperature"];
  }
}

function readings(row: Resource, sort: Sort, size: WindowSize, link: Link) {
  const keys = highlights(row);
  const first = sort === "available_percent" ? "available_bytes" : sort;
  if (named(metrics, first)) keys.sort((a, b) => Number(b === first) - Number(a === first));
  return (
    <div class="resource-measures grid gap-3">
      {keys.map((key) => {
        const v = value(row, key);
        if (v === undefined) return;
        const [label, unit] = metrics[key];
        const free = key === "available_bytes" ? value(row, "available_percent") : undefined;
        return (
          <div data-field={key} title={exactReading(v, unit)}>
            {link(row.id, key, size, "reading:" + row.id + ":" + key, [
              <span>{label}</span>,
              <strong>{reading(v, unit)}</strong>,
              free !== undefined && <small>{reading(free, "percent")} free</small>,
            ])}
          </div>
        );
      })}
    </div>
  );
}

const capacities = {
  available_bytes: "total_bytes",
  available_inodes: "total_inodes",
  quota_used_bytes: "quota_limit_bytes",
} as const;

const totals = new Set<Metric>(Object.values(capacities));

function currentValues(row: Resource) {
  if (!row.measurements.length) return <p>No measurements available.</p>;
  return (
    <dl class="resource-measures grid gap-3">
      {order.map((key) => {
        const v = value(row, key);
        if (v === undefined || totals.has(key)) return;
        const [label, unit] = metrics[key];
        const limit = named(capacities, key) ? value(row, capacities[key]) : undefined;
        return (
          <div data-field={key} title={exactReading(v, unit)}>
            <dt>{label}</dt>
            <dd>
              {reading(v, unit)}
              {limit !== undefined && <span title={exactReading(limit, unit)}> of {reading(limit, unit)}</span>}
              {limit !== undefined && limit > 0 && (
                <small>
                  {" "}
                  {reading((v * 100) / limit, "percent")} {key === "quota_used_bytes" ? "used" : "free"}
                </small>
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

function detailView(
  row: Resource,
  data: ResourceHistory,
  size: WindowSize,
  request: string,
  reason: RenderReason,
  link: Link,
  inspection: Inspection | undefined,
  remember: (value?: Inspection) => void,
) {
  const series = order.flatMap((key) => data.series.filter((s) => s.metric === key));
  // a rate requested in the URL can appear while someone inspects the fallback.
  const requested = series.find((s) => s.metric === request);
  const active = reason === "navigate" ? undefined : series.find((s) => inspecting(data, s, inspection));
  const selected = active ?? requested ?? series[0];
  return (
    <section class="panel stack resource-detail" data-owner={"detail:" + row.id}>
      <div class="history-header">
        <h2 id="resource-heading" tabindex="-1">
          {row.name} {stamp(row)}
        </h2>
        {link("", "", size, "close-resource", "All resources")}
      </div>
      <p class="detail-id">
        {scopes[row.scope]}
        {row.guest && " · " + row.guest} · {row.source} / {row.id}
        {row.observed_at_ms !== null && [" · ", time(row.observed_at_ms)]}
      </p>
      <p>
        <a href={"/checks?check=" + row.id} data-focus="resource-check">
          Check diagnostics
        </a>
        {" · "}
        <a href={"/sources?q=" + row.source} data-focus="resource-sources">
          View source
        </a>
        {row.services.map((service) => [
          " · ",
          <a data-focus={"service:" + service} href={"/checks?check=" + service}>
            Service {service}
          </a>,
        ])}
      </p>
      {row.guest && <p>Host-side runner usage. Inspect linked services separately.</p>}
      {row.stale && row.observed_at_ms !== null && (
        <p data-tone="warn">These readings are overdue and excluded from comparisons.</p>
      )}
      {row.warning && (
        <p class="resource-warning">
          {row.stale && "Last report · "}
          {row.warning}
        </p>
      )}
      {currentValues(row)}
      <div class="history-header">
        <h3>History</h3>
        <div class="resource-windows">
          {Object.entries(windows).map(
            ([key, [, , label]]) =>
              named(windows, key) && link(row.id, request, key, "window:" + key, label, size === key),
          )}
        </div>
      </div>
      {!selected ? (
        <p>No measurements in this window.</p>
      ) : (
        <div>
          {request && !requested && (
            <p data-tone="warn">Requested measurement unavailable. Showing {metrics[selected.metric][0]}.</p>
          )}
          <p class="chart-summary">
            Last reading in each {data.step_ms / 60000}-minute bucket. A gap can mean a missing sensor, reset or overdue
            report.
          </p>
          <div class="resource-series">
            {series.map((s) =>
              link(
                row.id,
                s.metric,
                size,
                "metric:" + s.metric,
                [
                  <span>{metrics[s.metric][0]}</span>,
                  spark(s),
                  <small>
                    {s.count} {s.count === 1 ? "reading" : "readings"} · {reading(s.minimum, s.unit)}
                    {s.minimum !== s.maximum && " to " + reading(s.maximum, s.unit)}
                  </small>,
                ],
                s === selected,
              ),
            )}
          </div>
          {historyChart(data, selected, inspection, remember)}
        </div>
      )}
    </section>
  );
}

function comparison(rows: Resource[], link: Link, id: string, size: WindowSize, sort: Sort, group?: string) {
  const columns = ["Resource", "Observed", "Readings"];
  if (!group) columns.splice(1, 0, "Source");
  return (
    <DataTable records={false} columns={columns} {...(group && { labelledBy: group })}>
      {rows.map((row) => (
        <tr data-owner={"resource:" + row.id} data-resource={row.id}>
          <th scope="row">
            {link(row.id, "", size, "open:" + row.id, row.name, id === row.id)}
            <small>
              {scopes[row.scope]}
              {row.guest && " · " + row.guest}
              {row.id !== row.name && " · " + row.id}
              {value(row, "read_only") === 1 && " · Read-only"}
            </small>
            {row.services.map((service) => (
              <div>
                <a data-focus={"row-service:" + service} href={"/checks?check=" + service}>
                  {service}
                </a>
              </div>
            ))}
          </th>
          {!group && <td data-label="Source">{row.source}</td>}
          <td data-label="Observed">
            {stamp(row)} {row.observed_at_ms !== null && relative(row.observed_at_ms)}
          </td>
          <td data-version={row.observed_at_ms}>
            {(row.warning || gap(row)) && (
              <a
                data-focus={"check:" + row.id}
                href={"/checks?check=" + row.id}
                class={row.warning && "resource-warning"}>
                {row.stale && row.warning && "Last report · "}
                {row.warning || "Check diagnostics"}
              </a>
            )}
            {row.measurements.length > 0 && readings(row, sort, size, link)}
          </td>
        </tr>
      ))}
    </DataTable>
  );
}

function requested(doc: Document) {
  const params = viewParams(doc);
  const size = params.get("window");
  return { id: params.get("resource") || "", size: named(windows, size) ? size : ("24h" as const) };
}

function select(doc: Document, name: string, options: Record<string, string>) {
  const control = doc.createElement("select");
  control.setAttribute("aria-label", name);
  for (const [key, text] of Object.entries(options)) control.append(<option value={key}>{text}</option>);
  return control;
}

export function initResources(doc: Document = document, fetchFn: FetchPage = fetch) {
  const main = stageMain(doc, "resources");
  const host = main?.querySelector<HTMLElement>("[data-vigilo-resources]");
  if (!main || !host) return;
  localizeTimes(host);
  const note = <p role="status" class="banner" hidden />;
  host.before(note);
  const search = doc.createElement("input");
  search.type = "search";
  search.id = "resource-query";
  search.setAttribute("aria-label", "Search resources and sources");
  search.placeholder = "Resource, source or warning";
  const sort = select(doc, "Sort resources", sortOptions);
  const scope = select(doc, "Filter by scope", { "": "All scopes", ...scopes });
  const count = <p class="result-count text-label text-muted mb-3" role="status" />;
  const clear = clearFilters(doc, search.id, ["q", "scope"], () => {
    restoreControls();
    if (snapshot) render(snapshot, "filter");
  });
  const toolbar = (
    <div class="toolbar flow">
      {search}
      <label>Scope {scope}</label>
      <label>Sort {sort}</label>
      {clear}
    </div>
  );
  const detailHost = <div />;
  const results = <div />;
  let snapshot: Snapshot | undefined;
  let listKey = "";
  let detailKey = "";
  let inspection: Inspection | undefined;
  let navigation: { focus: Element | null; listTarget?: string } | undefined;
  let bindings = new Map<string, string>();

  function restoreControls() {
    const params = viewParams(doc);
    search.value = params.get("q") ?? "";
    const filter = params.get("scope"),
      order = params.get("sort");
    scope.value = named(scopes, filter) ? filter : "";
    sort.value = named(sortOptions, order) ? order : "source";
  }
  restoreControls();

  const link: Link = (id, metric, windowSize, focus, body, current) => {
    const params = viewParams(doc);
    for (const [key, val] of [
      ["resource", id],
      ["metric", metric],
      ["window", id && windowSize !== "24h" ? windowSize : ""],
    ] as const) {
      if (val) params.set(key, val);
      else params.delete(key);
    }
    const href = "/resources" + (params.size ? "?" + params.toString() : "");
    return (
      <a
        href={href}
        data-focus={focus}
        aria-current={current ? "true" : undefined}
        onClick={(event) => {
          if (event.button || event.shiftKey || event.metaKey || event.altKey || event.ctrlKey) return;
          event.preventDefault();
          const win = doc.defaultView;
          if (!win) return;
          const fromList = focus.startsWith("reading:") || focus.startsWith("open:");
          if (win.location.href !== new URL(href, win.location.href).href) win.history.pushState(null, "", href);
          else if (!fromList && (current || !metric)) return;
          const cached = !navigation && snapshot?.id === id && snapshot.size === windowSize ? snapshot : undefined;
          navigation = { focus: doc.activeElement, ...(fromList && { listTarget: metric }) };
          if (cached) render(cached, "navigate");
          else refreshView();
        }}>
        {body}
      </a>
    );
  };

  function renderList(state: Snapshot, previous: Map<string, boolean>) {
    const query = search.value.trim().toLowerCase();
    const order = named(sortOptions, sort.value) ? sort.value : "source";
    clear.toggleAttribute("hidden", !scope.value && !search.value);
    const rows = state.list.resources.filter(
      (row) =>
        (!scope.value || scope.value === row.scope) &&
        [row.name, row.source, row.id, row.guest, row.warning, ...row.services].some((text) =>
          text?.toLowerCase().includes(query),
        ),
    );
    rows.sort((a, b) => compare(order, a, b));
    const groups = new Map<string, Resource[]>();
    if (order === "source") {
      // Insertion order puts the source with the most urgent row first.
      for (const row of rows) {
        const group = groups.get(row.source);
        if (group) group.push(row);
        else groups.set(row.source, [row]);
      }
    }
    const total = state.list.resources.length;
    const gaps = rows.filter(gap).length;
    count.textContent = [
      (rows.length === total ? "" : rows.length + " of ") + countLabel(total, "resource"),
      groups.size > 1 && countLabel(groups.size, "source"),
      gaps && gaps + " without fresh readings",
      rows.some((row) => row.measurements.length) && "Select a reading for history",
    ]
      .filter(Boolean)
      .join(" · ");
    if (rows.length) {
      const table = (items: Resource[], group?: string) => comparison(items, link, state.id, state.size, order, group);
      const body =
        groups.size < 2
          ? table(rows)
          : Array.from(groups, ([source, items]) => {
              const key = "source:" + source;
              const issues = items.filter((row) => priority(row) < 2).length;
              const withoutCounters = items.filter((row) => gap(row) === "No counters").length;
              const open = previous.get(key) ?? Boolean(query || scope.value || issues);
              return (
                <details data-owner={key} open={open}>
                  <summary data-focus={key} id={key}>
                    <strong>{source}</strong> · {countLabel(items.length, "resource")}
                    {issues > 0 && <span class="resource-warning"> · {countLabel(issues, "issue")}</span>}
                    {withoutCounters > 0 && " · " + withoutCounters + " without counters"}
                  </summary>
                  {table(items, key)}
                </details>
              );
            });
      results.replaceChildren(
        <div class="resource-list table-scroll" data-focus="resource-list" tabindex="0">
          {body}
        </div>,
      );
    } else
      results.replaceChildren(
        <p>
          {state.list.resources.length ? (
            "No matching resources."
          ) : (
            <span>
              No resources configured.{" "}
              <a
                href="https://vigilo.syed.page/reference/local-checks/#linux-resource-readings"
                rel="noopener noreferrer">
                Set up resource checks
              </a>
            </span>
          )}
        </p>,
      );
  }

  const render = (state: Snapshot, reason: RenderReason) => {
    const listTarget = navigation?.listTarget;
    const moveFocus =
      reason === "navigate" &&
      (state.id !== snapshot?.id || listTarget !== undefined) &&
      doc.activeElement === navigation?.focus;
    // The inventory clock advances even if every reading stays the same.
    // History buckets can move independently of the latest reading.
    const row = state.list.resources.find((r) => r.id === state.id);
    const list = JSON.stringify(state.list.resources);
    const detail = JSON.stringify([row, state.detail]);
    const updateList = reason !== "refresh" || list !== listKey;
    const updateDetail = reason !== "refresh" || detail !== detailKey;
    if (!updateList && !updateDetail) return;
    const restore = rememberView(host, "#resource-query");
    const previous = new Map<string, boolean>();
    if (updateList && reason !== "filter" && (toolbar.isConnected || !(search.value || scope.value))) {
      for (const group of host.querySelectorAll<HTMLDetailsElement>("details[data-owner]"))
        previous.set(group.dataset.owner!, group.open);
    }
    const scroll = Array.from(host.querySelectorAll<HTMLElement>(".table-scroll[data-focus]"), (el) => ({
      key: el.dataset.focus,
      left: el.scrollLeft,
      top: el.scrollTop,
    }));
    if (!toolbar.isConnected) host.replaceChildren(detailHost, toolbar, count, results);
    if (updateDetail) {
      if (state.detail && row) {
        detailHost.replaceChildren(
          detailView(
            row,
            state.detail,
            state.size,
            viewParams(doc).get("metric") ?? "",
            reason,
            link,
            inspection,
            (i) => {
              inspection = i;
            },
          ),
        );
      } else if (state.id) {
        detailHost.replaceChildren(
          <p>Resource no longer configured. {link("", "", state.size, "close-resource", "All resources")}</p>,
        );
      } else detailHost.replaceChildren();
      if (!state.detail?.series.length) inspection = undefined;
    }
    if (updateList) renderList(state, previous);
    listKey = list;
    detailKey = detail;
    restore(
      moveFocus
        ? () => {
            // A counter reset or a short window can leave only a different series.
            const sample = state.detail?.series.some((s) => s.metric === listTarget)
              ? doc.getElementById("resource-sample")
              : null;
            (sample ?? doc.getElementById("resource-heading") ?? search).focus();
          }
        : undefined,
    );
    for (const table of host.querySelectorAll<HTMLElement>(".table-scroll[data-focus]")) {
      const position = scroll.find(({ key }) => key === table.dataset.focus);
      if (position) {
        table.scrollLeft = position.left;
        table.scrollTop = position.top;
      }
    }
    if (reason === "navigate") navigation = undefined;
  };

  for (const [control, key] of [
    [search, "q"],
    [scope, "scope"],
    [sort, "sort"],
  ] as const) {
    control.addEventListener(control === search ? "input" : "change", () => {
      setFilter(doc, key, control === sort && control.value === "source" ? "" : control.value);
      if (snapshot) render(snapshot, "filter");
    });
  }
  function refreshView() {
    restoreControls();
    void handle?.refresh();
  }
  const handle = startLive(doc, fetchFn, {
    popstate() {
      navigation = { focus: doc.activeElement };
      refreshView();
    },
    unauthorized() {
      snapshot = undefined;
      detailKey = listKey = "";
      navigation = undefined;
      bindings.clear();
      inspection = undefined;
      main.replaceChildren();
    },
    async update(load, signal, beforeCommit) {
      const { id, size } = requested(doc);
      if (navigation) {
        note.textContent = "Loading requested view…";
        note.removeAttribute("hidden");
      }
      try {
        const { view, next } = await readResources(load, signal, bindings, id, size);
        await beforeCommit(signal);
        signal.throwIfAborted();
        note.setAttribute("hidden", "");
        render(view, navigation ? "navigate" : "refresh");
        snapshot = view;
        bindings = next;
      } catch (error) {
        if (!signal.aborted && navigation) {
          note.textContent = "Requested view unavailable. Showing the previous view. Refresh to retry.";
        }
        throw error;
      }
    },
  });
  return handle;
}

bootPage("resources", initResources);
