/** @jsxRuntime classic */
/** @jsx h */
import { type Child, h } from "./dom";
import { clearFilters, DataTable, detailId, setFilter, sourceHref, viewParams } from "./controls";
import { viewFilters } from "./origin";
import { bootPage, stageMain, startLive } from "./live";
import type { FetchPage } from "./connection";
import { rememberView } from "./selection";
import { countLabel } from "./shell";
import { localizeTimes, relativeTime, time } from "./time";
import {
  type Metric,
  type Resource,
  type ResourceHistory,
  type ResourceList,
  type Series,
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
  cpu_utilization: "Highest CPU",
  memory_pressure: "Most pressure",
  load_1m: "Highest load",
  memory_current_bytes: "Most cgroup RAM",
  available_bytes: "Least free (bytes)",
  available_percent: "Least free (%)",
  available_inodes: "Fewest free inodes",
  temperature: "Hottest",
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
        const percent = sort === "available_percent" && free !== undefined;
        const share =
          percent && (free === 0 || free >= 0.01)
            ? free.toFixed(2) + "%"
            : free !== undefined && reading(free, "percent");
        const amount = reading(v, unit);
        const ranked = first === key && !row.stale && (sort !== "available_percent" || percent);
        return (
          <div data-field={key} data-ranked={ranked} title={exactReading(v, unit)}>
            {link(row.id, key, size, "reading:" + row.id + ":" + key, [
              <span>{label}</span>,
              <strong>{percent ? share : amount}</strong>,
              share && <small>{percent ? amount : share}</small>,
            ])}
          </div>
        );
      })}
    </div>
  );
}

const counters = new Set<Metric>([
  "cpu_busy_ticks",
  "cpu_total_ticks",
  "cpu_usage_ms",
  "read_bytes",
  "write_bytes",
  "received_bytes",
  "transmitted_bytes",
]);

const capacities = {
  memory_available_bytes: "memory_total_bytes",
  available_bytes: "total_bytes",
  available_inodes: "total_inodes",
  quota_used_bytes: "quota_limit_bytes",
} as const;

const totals = new Set<Metric>(Object.values(capacities));

function currentValues(row: Resource) {
  if (!row.measurements.length) return <p>No measurements available.</p>;
  const current = order.filter(
    (key) => !totals.has(key) && key !== "load_5m" && key !== "load_15m" && value(row, key) !== undefined,
  );
  const gauges = current.filter((key) => !counters.has(key));
  const raw = current.filter((key) => counters.has(key));
  const render = (keys: Metric[]) => (
    <dl class="resource-measures grid gap-3">
      {keys.map((key) => {
        const v = value(row, key)!;
        const [label, unit] = metrics[key];
        if (key === "load_1m")
          return (
            <div data-field={key}>
              <dt>Load (1m / 5m / 15m)</dt>
              <dd>
                {(["load_1m", "load_5m", "load_15m"] as const).map((metric, i) => {
                  const load = value(row, metric)!;
                  return [i > 0 && " / ", <span title={exactReading(load, unit)}>{reading(load, unit)}</span>];
                })}
              </dd>
            </div>
          );
        const limit = named(capacities, key) ? value(row, capacities[key]) : undefined;
        return (
          <div data-field={key} title={exactReading(v, unit)}>
            <dt>{label}</dt>
            <dd>
              {reading(v, unit)}
              {limit !== undefined && [" ", <span title={exactReading(limit, unit)}>of {reading(limit, unit)}</span>]}
              {limit !== undefined && limit > 0 && (
                <small>
                  {" "}
                  {reading((v * 100) / limit, "percent")}{" "}
                  {key === "quota_used_bytes" ? "used" : key === "memory_available_bytes" ? "available" : "free"}
                </small>
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
  if (!raw.length || !gauges.length) return render(current);
  return [
    render(gauges),
    <details>
      <summary id={"resource-counters-" + row.id}>Raw counters</summary>
      {render(raw)}
    </details>,
  ];
}

// A refresh can put an existing reading inside a new source group or
// move a trend into the list of constants. Keep the inspected field visible.
function inspectedFields(host: HTMLElement) {
  const doc = host.ownerDocument;
  const selection = doc.getSelection();
  const keys = new Set<string>();
  const nodes = selection?.isCollapsed
    ? [doc.activeElement]
    : [doc.activeElement, selection?.anchorNode, selection?.focusNode];
  for (const node of nodes) {
    const element = node instanceof Element ? node : node?.parentElement;
    if (!element || !host.contains(element)) continue;
    const field = element.closest<HTMLElement>('tr[data-owner], a[data-focus^="metric:"]');
    const key = field?.dataset.owner ?? field?.dataset.focus;
    if (key) keys.add(key);
  }
  return keys;
}

function detailView(
  row: Resource,
  data: ResourceHistory,
  size: WindowSize,
  request: string,
  reason: RenderReason,
  link: Link,
  inspection: Inspection | undefined,
  inspected: Set<string>,
  checkQuery: string,
  remember: (value?: Inspection) => void,
) {
  const series = order.flatMap((key) => data.series.filter((s) => s.metric === key));
  // a rate requested in the URL can appear while someone inspects the fallback.
  const requested = series.find((s) => s.metric === request);
  const active = reason === "navigate" ? undefined : series.find((s) => inspecting(data, s, inspection));
  const selected = active ?? requested ?? series[0];
  const primary = highlights(row);
  const trends: Series[] = [];
  const other: Series[] = [];
  for (const s of series) {
    const flat = s.count > 1 && s.minimum === s.maximum;
    if (counters.has(s.metric) || (flat && !primary.includes(s.metric))) other.push(s);
    else trends.push(s);
  }
  function choice(s: Series, chart: boolean) {
    return link(
      row.id,
      s.metric,
      size,
      "metric:" + s.metric,
      [
        <span>{metrics[s.metric][0]}</span>,
        chart && spark(s),
        <small>
          {reading(s.minimum, s.unit)}
          {s.minimum !== s.maximum && " to " + reading(s.maximum, s.unit)}
        </small>,
      ],
      s === selected,
    );
  }
  return (
    <section class="panel stack resource-detail" data-owner={"detail:" + row.id}>
      <div class="history-header">
        <h2 id="resource-heading" tabindex="-1">
          {row.name} {stamp(row)}
        </h2>
        {link("", "", size, "close-resource", "All resources")}
      </div>
      <p class="detail-id">
        <span>
          {scopes[row.scope]}
          {row.guest && " · " + row.guest} · {row.source} / {row.id}
        </span>
        {row.observed_at_ms !== null && time(row.observed_at_ms)}
      </p>
      <p>
        <a href={"/checks/" + row.id + checkQuery} data-focus="resource-check">
          Check diagnostics
        </a>
        {" · "}
        <a href={sourceHref(row.source)} data-focus="resource-sources">
          View source
        </a>
        {row.services.map((service) => [
          " · ",
          <a data-focus={"service:" + service} href={"/checks/" + service + checkQuery}>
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
          {historyChart(data, selected, inspection, remember)}
          <p class="chart-summary">
            Last reading in each {data.step_ms / 60000}-minute bucket. A gap can mean a missing sensor, reset or overdue
            report.
          </p>
          {trends.length > 0 && <div class="resource-series">{trends.map((s) => choice(s, true))}</div>}
          {other.length > 0 &&
            (trends.length > 0 ? (
              <details open={other.some((s) => inspected.has("metric:" + s.metric))}>
                <summary id={"resource-more-" + row.id}>{other.length} more series · constants and counters</summary>
                <div class="resource-series">{other.map((s) => choice(s, false))}</div>
              </details>
            ) : (
              <div class="resource-series">{other.map((s) => choice(s, false))}</div>
            ))}
        </div>
      )}
      <a href="#resource-results" data-focus="resource-results">
        Back to results
      </a>
    </section>
  );
}

function comparison(
  rows: Resource[],
  checkQuery: string,
  link: Link,
  id: string,
  size: WindowSize,
  sort: Sort,
  scope: string,
  group?: string,
) {
  return (
    <DataTable records={false} columns={["Resource", "Observed", "Readings"]} {...(group && { labelledBy: group })}>
      {rows.map((row) => {
        const metadata = [
          row.scope !== scope && (row.scope !== "temperature" || !row.measurements.length) && scopes[row.scope],
          row.guest,
          row.id !== row.name && row.id,
          value(row, "read_only") === 1 && "Read-only",
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <tr data-owner={"resource:" + row.id} data-resource={row.id} data-issue={priority(row) < 2}>
            <th scope="row">
              {link(row.id, "", size, "open:" + row.id, row.name, id === row.id)}
              <div>
                {(!group || metadata) && (
                  <small>
                    {!group && <strong data-label="Source">{row.source}</strong>}
                    {!group && metadata && " · "}
                    {metadata}
                  </small>
                )}
                {row.services.map((service) => (
                  <div>
                    <a data-focus={"row-service:" + service} href={"/checks/" + service + checkQuery}>
                      {service}
                    </a>
                  </div>
                ))}
              </div>
            </th>
            <td data-label="Observed">
              {stamp(row)} {row.observed_at_ms !== null && observedAge(row.observed_at_ms)}
            </td>
            <td data-version={row.observed_at_ms === null ? undefined : new Date(row.observed_at_ms).toISOString()}>
              {(row.warning || gap(row)) && (
                <a
                  data-focus={"check:" + row.id}
                  href={"/checks/" + row.id + checkQuery}
                  class={row.warning && "resource-warning"}>
                  {row.stale && row.warning && "Last report · "}
                  {row.warning || "Check diagnostics"}
                </a>
              )}
              {row.measurements.length > 0 && readings(row, sort, size, link)}
            </td>
          </tr>
        );
      })}
    </DataTable>
  );
}

function observedAge(ms: number) {
  const stamp = time(ms);
  stamp.dataset.relative = String(ms);
  stamp.toggleAttribute("data-compact", true);
  stamp.textContent = relativeTime(ms, Date.now(), true);
  return stamp;
}

function requested(doc: Document) {
  const params = viewParams(doc);
  const size = params.get("window");
  return { id: detailId(doc), size: named(windows, size) ? size : ("24h" as const) };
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
  const count = <span class="result-count" role="status" />;
  const clear = clearFilters(doc, search.id, ["q", "scope"], () => {
    restoreControls();
    if (snapshot) render(snapshot, "filter");
  });
  clear.setAttribute("aria-label", "Clear filters");
  const summary = (
    <div class="resource-count text-label text-muted">
      {count}
      {clear}
    </div>
  );
  const toolbar = (
    <div id="resource-results" tabindex="-1" class="toolbar flow">
      {search}
      <label>
        <span>Scope </span>
        {scope}
      </label>
      <label>
        <span>Sort </span>
        {sort}
      </label>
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
  const choices = new Map<string, boolean>();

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
    const params = viewFilters(viewParams(doc), "resources");
    for (const [key, val] of [
      ["metric", metric],
      ["window", id && windowSize !== "24h" ? windowSize : ""],
    ] as const) {
      if (val) params.set(key, val);
      else params.delete(key);
    }
    const href = "/resources" + (id && "/" + id) + (params.size ? `?${params}` : "");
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
          const jump = focus.startsWith("reading:") || focus.startsWith("open:") || focus.startsWith("metric:");
          if (win.location.href !== new URL(href, win.location.href).href) {
            if (handle?.push) handle.push(href);
            else win.history.pushState(null, "", href);
          } else if (!jump && (current || !metric)) return;
          const cached = !navigation && snapshot?.id === id && snapshot.size === windowSize ? snapshot : undefined;
          navigation = { focus: doc.activeElement, ...(jump && { listTarget: metric }) };
          if (cached) render(cached, "navigate");
          else refreshView();
        }}>
        {body}
      </a>
    );
  };

  function renderList(state: Snapshot, inspected: Set<string>, checkQuery: string) {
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
    const groups = new Map<string, { items: Resource[]; total: number; issues: number; withoutCounters: number }>();
    if (order === "source") {
      // Rank by visible urgency, but surface every issue in each matching source.
      for (const row of rows) {
        const group = groups.get(row.source);
        if (group) group.items.push(row);
        else groups.set(row.source, { items: [row], total: 0, issues: 0, withoutCounters: 0 });
      }
      for (const row of state.list.resources) {
        const group = groups.get(row.source);
        if (!group) continue;
        group.total++;
        const rank = priority(row);
        if (rank < 2) group.issues++;
        if (rank === 2) group.withoutCounters++;
      }
    }
    const total = state.list.resources.length;
    let gaps = 0;
    let absent = 0;
    for (const row of rows) {
      const status = gap(row);
      if (status === "No counters") absent++;
      else if (status) gaps++;
    }
    count.textContent = [
      (rows.length === total ? "" : rows.length + " of ") + countLabel(total, "resource"),
      groups.size > 1 && countLabel(groups.size, "source"),
      gaps && countLabel(gaps, "gap"),
      absent && absent + " without counters",
    ]
      .filter(Boolean)
      .join(" · ");
    if (rows.length) {
      const table = (items: Resource[], group?: string) =>
        comparison(items, checkQuery, link, state.id, state.size, order, scope.value, group);
      const body =
        !groups.size || (groups.size === 1 && rows.length === total)
          ? table(rows)
          : Array.from(groups, ([source, { items, total, issues, withoutCounters }]) => {
              const key = "source:" + source;
              const open =
                (choices.get(key) ?? Boolean(query || scope.value || issues)) ||
                items.some((row) => inspected.has("resource:" + row.id));
              return (
                <details data-owner={key} open={open} data-open={open}>
                  <summary data-focus={key}>
                    <strong id={key}>{source}</strong> · {items.length !== total && items.length + " of "}
                    {countLabel(total, "resource")}
                    {items.length !== total && issues + withoutCounters > 0 && " · Entire source"}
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
    const inspected = reason === "refresh" ? inspectedFields(host) : new Set<string>();
    // Only explicit toggles should outlive an issue or a temporary inspection.
    if (reason === "filter") choices.clear();
    else if (updateList) {
      for (const group of host.querySelectorAll<HTMLDetailsElement>("details[data-owner]")) {
        if (group.open !== group.hasAttribute("data-open")) choices.set(group.dataset.owner!, group.open);
      }
    }
    const scroll = Array.from(host.querySelectorAll<HTMLElement>(".table-scroll[data-focus]"), (el) => ({
      key: el.dataset.focus,
      left: el.scrollLeft,
      top: el.scrollTop,
    }));
    const filters = viewFilters(viewParams(doc), "resources");
    filters.set("from", "resources");
    if (state.id) filters.set("resource", state.id);
    filters.sort();
    const checkQuery = `?${filters}`;
    if (!toolbar.isConnected) host.replaceChildren(detailHost, toolbar, summary, results);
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
            inspected,
            checkQuery,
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
    if (updateList) renderList(state, inspected, checkQuery);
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
      choices.clear();
      inspection = undefined;
      main.replaceChildren();
    },
    async update(load, signal, beforeCommit) {
      const { id, size } = requested(doc);
      if (navigation) {
        delete note.dataset.tone;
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
          note.dataset.tone = "bad";
          note.textContent = "Requested view unavailable. Showing the previous view. Refresh to retry.";
        }
        throw error;
      }
    },
  });
  return handle;
}

bootPage("resources", initResources);
