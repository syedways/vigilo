/** @jsxRuntime classic */
/** @jsx h */
import { type Child, h } from "./dom";
import { DataTable, setFilter, viewParams } from "./controls";
import { type FetchPage, startLive } from "./live";
import { reportId } from "./model";
import { rememberView } from "./selection";
import { localizeTimes, relative } from "./time";
import {
  type Metric,
  type Resource,
  type ResourceHistory,
  type ResourceList,
  type WindowSize,
  isResourceHistory,
  isResourceList,
  metrics,
  named,
  scopes,
  windows,
} from "./resource-api";
import { type Inspection, exactReading, historyChart, inspecting, reading, spark } from "./resource-charts";

const order = Object.keys(metrics).filter((key) => named(metrics, key));
const sortOptions = {
  source: "Source",
  name: "Resource name",
  attention: "Missing or stale first",
  cpu_utilization: "Highest CPU utilization",
  memory_pressure: "Highest memory pressure",
  load_1m: "Highest 1m load",
  memory_current_bytes: "Largest cgroup",
  available_bytes: "Least free space",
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

function status(row: Resource) {
  if (row.observed_at_ms === null) return "No reading";
  if (row.stale) return "Stale";
  return row.measurements.length ? "Current" : "Unavailable";
}

function value(row: Resource, key: Metric) {
  return row.measurements.find((m) => m.metric === key)?.value;
}

function compare(by: Sort, a: Resource, b: Resource) {
  if (by === "source" || by === "name") return a[by].localeCompare(b[by]);
  if (by === "attention") return Number(status(a) === "Current") - Number(status(b) === "Current");
  const x = a.stale ? undefined : value(a, by),
    y = b.stale ? undefined : value(b, by);
  if (x === undefined || y === undefined) return Number(x === undefined) - Number(y === undefined);
  return by === "available_bytes" || by === "available_inodes" ? x - y : y - x;
}

function stamp(row: Resource) {
  const label = status(row);
  return (
    <span class="pill" data-tone={label === "Current" ? "ok" : "warn"}>
      {label}
    </span>
  );
}

function currentValues(row: Resource, sort?: Sort) {
  const keys = named(metrics, sort) ? [sort, ...order.filter((key) => key !== sort)] : order;
  const values = keys.flatMap((key) => {
    const v = value(row, key);
    if (v === undefined) return [];
    const [label, unit] = metrics[key];
    return [
      <div data-field={key} title={exactReading(v, unit)}>
        <dt>{label}</dt>
        <dd>{reading(v, unit)}</dd>
      </div>,
    ];
  });
  if (!values.length) return <span>No supported measurements</span>;
  return <dl class="resource-measures">{sort ? values.slice(0, 3) : values}</dl>;
}

function breakdown(row: Resource) {
  if (row.scope !== "filesystem") return;
  return (
    <div class="resource-space">
      {(
        [
          ["Space available", "available_bytes", "total_bytes"],
          ["Inodes available", "available_inodes", "total_inodes"],
          ["Quota used", "quota_used_bytes", "quota_limit_bytes"],
        ] as const
      ).map(([label, part, total]) => {
        const current = value(row, part);
        const limit = value(row, total);
        if (current === undefined || limit === undefined || !limit) return;
        const unit = metrics[part][1];
        const share = (current * 100) / limit;
        return (
          <div>
            <strong>{label}</strong>
            <meter min="0" max={limit} value={Math.min(limit, current)} aria-label={label} />
            {reading(current, unit)} / {reading(limit, unit)} · {reading(share, "percent")}
          </div>
        );
      })}
    </div>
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
    <section class="check-detail" data-owner={"detail:" + row.id}>
      <div class="history-header">
        <h2 id="resource-heading" tabindex="-1">
          {row.name} {stamp(row)}
        </h2>
        {link("", "", size, "close-resource", "All resources")}
      </div>
      <p class="detail-id">
        {scopes[row.scope]}
        {row.guest && " · " + row.guest} · {row.source} / {row.id}
        {row.observed_at_ms !== null && [" · ", relative(row.observed_at_ms, "resource-time")]}
      </p>
      <p>
        <a href={"/checks?check=" + row.id} data-focus="resource-check">
          Check diagnostics
        </a>
        {" · "}
        <a href="/sources" data-focus="resource-sources">
          Sources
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
      {currentValues(row)}
      {breakdown(row)}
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

function comparison(rows: Resource[], link: Link, id: string, size: WindowSize, sort: Sort) {
  const extremes = (["cpu_utilization", "memory_pressure", "available_bytes", "temperature"] as const).flatMap((by) => {
    const first = rows.reduce<Resource | undefined>(
      (best, row) => (compare(by, row, best ?? row) < 0 ? row : (best ?? row)),
      undefined,
    );
    if (!first || first.stale) return [];
    const top = value(first, by);
    if (top === undefined) return [];
    return [
      link(first.id, by, size, "peak:" + by, [
        <small>{sortOptions[by]}</small>,
        <strong>{reading(top, metrics[by][1])}</strong>,
        <span>
          {first.name} · {first.source}
        </span>,
      ]),
    ];
  });
  return [
    extremes.length ? <div class="resource-peaks">{extremes}</div> : null,
    <div class="table-scroll" data-focus="resource-list" tabindex="0">
      <DataTable columns={["Resource", "Source", "Scope", "Observed", "Key readings"]}>
        {rows.map((row) => (
          <tr data-owner={"resource:" + row.id} data-resource={row.id}>
            <th scope="row">
              {link(row.id, "", size, "open:" + row.id, row.name, id === row.id)}
              {row.id !== row.name && <small>{row.id}</small>}
            </th>
            <td data-label="Source">{row.source}</td>
            <td data-label="Scope">
              {scopes[row.scope]}
              {row.guest && " · " + row.guest}
              {row.services.map((service) => (
                <div>
                  <a data-focus={"row-service:" + service} href={"/checks?check=" + service}>
                    {service}
                  </a>
                </div>
              ))}
            </td>
            <td data-label="Observed">
              {stamp(row)}
              {row.observed_at_ms !== null && relative(row.observed_at_ms, "at:" + row.id)}
            </td>
            <td data-version={row.observed_at_ms}>{currentValues(row, sort)}</td>
          </tr>
        ))}
      </DataTable>
    </div>,
  ];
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
  const main = doc.querySelector<HTMLElement>('main[data-vigilo-page="resources"]');
  const host = main?.querySelector<HTMLElement>("[data-vigilo-resources]");
  if (!main || !host) return;
  localizeTimes(host);
  const note = <p role="status" class="banner" hidden />;
  host.before(note);
  const search = doc.createElement("input");
  search.type = "search";
  search.id = "resource-query";
  search.setAttribute("aria-label", "Search resources and sources");
  search.placeholder = "Resource, source or guest";
  const sort = select(doc, "Sort resources", sortOptions);
  const scope = select(doc, "Filter by scope", { "": "All scopes", ...scopes });
  const count = <p class="result-count" role="status" />;
  const toolbar = (
    <div class="toolbar">
      {search}
      <label>Scope {scope}</label>
      <label>Sort {sort}</label>
    </div>
  );
  const detailHost = <div />;
  const results = <div />;
  let snapshot: Snapshot | undefined;
  let inspection: Inspection | undefined;
  let navigation: { focus: Element | null } | undefined;
  let bindings = new Map<string, string>();

  // replacing a pressed link or range input cancels the browser's click or drag.
  // keep polling for permission changes and paint the latest response after activation.
  let pointer: AbortController | undefined;
  let pending: (() => void) | undefined;
  host.addEventListener("pointerdown", () => {
    const win = doc.defaultView;
    if (!win || (pointer && !pointer.signal.aborted)) return;
    const gesture = new AbortController();
    pointer = gesture;
    const release = () => {
      gesture.abort();
      win.requestAnimationFrame(() => {
        if (pointer !== gesture) return;
        pointer = undefined;
        const draw = pending;
        pending = undefined;
        draw?.();
      });
    };
    for (const name of ["pointerup", "pointercancel", "blur"]) {
      win.addEventListener(name, release, { capture: name !== "blur", signal: gesture.signal });
    }
  });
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
          if (win.location.href !== new URL(href, win.location.href).href) win.history.pushState(null, "", href);
          else if (current || !metric) return;
          if (!navigation && snapshot?.id === id && snapshot.size === windowSize) render(snapshot, "navigate");
          else changeView();
        }}>
        {body}
      </a>
    );
  };

  function renderList(state: Snapshot) {
    const query = search.value.trim().toLowerCase();
    const order = named(sortOptions, sort.value) ? sort.value : "source";
    const rows = state.list.resources.filter(
      (row) =>
        (!scope.value || scope.value === row.scope) &&
        [row.name, row.source, row.id, row.guest, ...row.services].some((text) => text?.toLowerCase().includes(query)),
    );
    rows.sort((a, b) => compare(order, a, b) || a.id.localeCompare(b.id));
    const current = rows.filter((row) => status(row) === "Current").length;
    count.textContent = `${rows.length} of ${state.list.resources.length} resources · ${current} current · ${rows.length - current} stale or missing`;
    if (rows.length)
      results.replaceChildren(...comparison(rows, link, state.id, state.size, order).filter((node) => node !== null));
    else
      results.replaceChildren(
        <p>{state.list.resources.length ? "No matching resources." : "No resources configured."}</p>,
      );
  }

  const render = (state: Snapshot, reason: RenderReason) => {
    const moveFocus = reason === "navigate" && state.id !== snapshot?.id && doc.activeElement === navigation?.focus;
    const restore = rememberView(host, "#resource-query");
    const scroll = Array.from(host.querySelectorAll<HTMLElement>(".table-scroll[data-focus]"), (el) => ({
      key: el.dataset.focus,
      left: el.scrollLeft,
      top: el.scrollTop,
    }));
    const row = state.list.resources.find((r) => r.id === state.id);
    if (!toolbar.isConnected) host.replaceChildren(detailHost, toolbar, count, results);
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
    renderList(state);
    restore(moveFocus ? () => (doc.getElementById("resource-heading") ?? search).focus() : undefined);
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
  function changeView() {
    navigation = { focus: doc.activeElement };
    restoreControls();
    void handle?.refresh();
  }
  const handle = startLive(doc, fetchFn, {
    popstate: changeView,
    unauthorized() {
      snapshot = undefined;
      navigation = undefined;
      pending = undefined;
      pointer?.abort();
      bindings.clear();
      inspection = undefined;
      main.replaceChildren();
    },
    async update(load, signal) {
      const { id, size } = requested(doc);
      if (navigation) {
        note.textContent = "Loading requested view…";
        note.removeAttribute("hidden");
      }
      try {
        const list = await load("/api/v1/resources", isResourceList);
        signal.throwIfAborted();
        const next = new Map(bindings);
        for (const row of list.resources) {
          const binding = row.source + "/" + (row.scope === "guest" ? "service" : row.scope);
          if (next.has(row.id) && next.get(row.id) !== binding) throw new Error("Resource identity changed");
          next.set(row.id, binding);
        }
        const selected = list.resources.find((row) => row.id === id);
        let detail;
        if (selected && reportId(id)) {
          detail = await load(
            "/api/v1/resources/" + id + "?window=" + size,
            (v): v is ResourceHistory =>
              isResourceHistory(v, id, size) && v.source === selected.source && v.scope === selected.scope,
          );
        }
        signal.throwIfAborted();
        note.setAttribute("hidden", "");
        const view = { list, id, size, detail };
        const apply = () => {
          if (signal.aborted) return;
          render(view, navigation ? "navigate" : "refresh");
          snapshot = view;
          bindings = next;
        };
        if (pointer) pending = apply;
        else apply();
      } catch (error) {
        if (!signal.aborted && navigation) {
          note.textContent = "Requested view unavailable. Showing the previous view. Refresh to retry.";
        }
        throw error;
      }
    },
  });
  if (!handle) return;
  return {
    ...handle,
    destroy() {
      pointer?.abort();
      pending = undefined;
      handle.destroy();
    },
  };
}

if (typeof document !== "undefined") initResources();
