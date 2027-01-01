/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { arrange, setText, DataTable, tableHead, limitList, pill, rowToggle } from "./controls";
import { localTime } from "./time";
import { inspectedRows, rememberSelection } from "./selection";
import { RESULT_WINDOWS } from "./history";
import type { recentResults, Trend } from "./trends";
import { Fragment, h } from "./dom";
import {
  type CheckInfo,
  type Inventory,
  type CheckFilter,
  type GroupMode,
  STATUS_GROUP_ORDER,
  checkGroup,
  checkLabels,
  checkOutcomeLabel,
  checkOutcomeTone,
  configuredGroups,
  isProbe,
  probeDuration,
  inventoryRows,
  type SortOrder,
  GROUP_TITLES,
  kindLabel,
  reasonLabel,
  safeHttpUrl,
} from "./model";

type Table = { section: JSX.Element; body: Element; refresh: ReturnType<typeof limitList> };

function History({ trend }: { trend: Trend | null | undefined }) {
  const missing = trend === null ? "History unavailable" : "Awaiting history";
  const label = trend ? (trend.previous ? "Previous · " : "") + trend.label : missing;
  return (
    <>
      <td class="recent" data-label="Recent results" colspan={trend ? undefined : 2}>
        {trend?.total ? (
          <svg
            stroke-width="4.4"
            role="img"
            aria-label={label}
            style={`max-width:${trend.total * 12}px`}
            viewBox={`0 0 ${6 * trend.total} 22`}
            preserveAspectRatio="none">
            <title>{label}</title>
            {trend.up && <path d={trend.up} />}
            {trend.down && <path stroke="var(--color-fail)" d={trend.down} />}
          </svg>
        ) : (
          label
        )}
      </td>
      {trend && (
        <td class="pass-rate" data-label="Pass rate">
          {trend.previous && <small>Previous </small>}
          {trend.rate}
        </td>
      )}
    </>
  );
}

function resultSummary(visible: number, total: number) {
  if (!visible) return "No checks match the active filter.";
  if (visible < total) return `${visible} of ${total} checks`;
  return total === 1 ? "1 check" : `${total} checks`;
}

const headingId = (id: string) => "checks-" + encodeURIComponent(id);

type GroupTable = (checks: CheckInfo[], key: string, create: () => JSX.Element) => JSX.Element;

// Only Overview folds the healthy rows. Keep each disclosure and its table across polls.
export function healthyGroups() {
  const healthy = <section class="group" data-group="up" />;
  const closed = () => !!healthy.querySelector("details:not([open])");
  const toggle = (
    <button
      type="button"
      data-focus="all-groups"
      aria-describedby="healthy-heading"
      onClick={() => {
        const open = closed();
        for (const group of healthy.querySelectorAll("details")) group.open = open;
        updateToggle();
      }}
    />
  );
  const header = (
    <div class="history-header">
      <h2 id="healthy-heading">Healthy checks by group</h2>
      {toggle}
    </div>
  );
  function updateToggle() {
    setText(toggle, closed() ? "Expand all" : "Collapse all");
  }
  healthy.addEventListener("toggle", updateToggle, true);
  return (items: CheckInfo[], table: GroupTable) => {
    const groups = configuredGroups(items).map((g) =>
      table(g.checks, g.key, () => (
        <details data-config-group={g.key}>
          <summary data-focus={g.key}>
            <span id={headingId(g.key)} data-owner={g.key}>
              {g.label}
            </span>{" "}
            <span class="group-health" />
          </summary>
        </details>
      )),
    );
    arrange(healthy, [header, ...groups]);
    toggle.toggleAttribute("hidden", groups.length < 2);
    updateToggle();
    return healthy;
  };
}

export interface GroupActions {
  select?: (id: string, href: string) => void;
  healthy?: ReturnType<typeof healthyGroups>;
}

export function groupRenderer(
  state: Inventory,
  recent: ReturnType<typeof recentResults>,
  clear: JSX.Element,
  href: (id: string) => string,
  { select, healthy }: GroupActions,
) {
  const expanded = new Set<string>();
  let layout = "";
  type Row = ReturnType<typeof createRow>;
  let rows = new Map<string, Row>();
  let tables = new Map<string, Table>();
  const count = <span role="status" />;
  const note = <small />;
  const windowSelect = (
    <select
      aria-label="Inventory result window"
      onChange={(event: Event & { currentTarget: HTMLSelectElement }) =>
        recent.choose(Number(event.currentTarget.value))
      }>
      <option value="0">Latest results</option>
      {RESULT_WINDOWS.map((n) => (
        <option value={n}>Last {n} results</option>
      ))}
    </select>
  );
  const tools = (
    <div class="result-tools">
      {count}
      {clear}
      {note}
    </div>
  );
  const empty = (
    <section class="panel empty">
      <h2 role="status">No checks configured.</h2>
      <p>
        Add a check to the server configuration to start monitoring.{" "}
        <a href="https://vigilo.syed.page/start/first-website/" rel="noopener noreferrer">
          Monitor your first website
        </a>
      </p>
    </section>
  );

  function createRow(check: CheckInfo) {
    const { id } = check;
    const link = (
      <a
        onClick={(e) => {
          if (!select || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          e.preventDefault();
          select(id, e.currentTarget.getAttribute("href")!);
        }}></a>
    );
    const toggle = <button {...rowToggle(id, check.name)} />;
    const sampled = <small class="check-extra" data-field="sample" />;
    const facts = <span>{sampled}</span>;
    const identity = (
      <th scope="row" data-label="Check">
        {link}
        {toggle}
        {facts}
      </th>
    );
    const kind = <td data-field="kind" data-label="Type" />;
    const element = (
      <tr data-check-id={id} data-owner={"check:" + id}>
        {identity}
        {kind}
      </tr>
    );
    return {
      element,
      link,
      identity,
      facts,
      sampled,
      toggle,
      kind,
      check,
      label: "",
      reading: "",
      drawing: undefined as string | undefined,
      group: "",
      external: null as string | null,
      http: false,
    };
  }

  // Trend requests finish independently. Keep the row, link and any open disclosure in place.
  function draw(row: Row) {
    const { check, element, kind: type, http } = row;
    const { latest, kind, open } = check;
    const trend = recent.limit ? recent.read(check) : undefined;
    const drawing = JSON.stringify(trend);
    let reason = reasonLabel(latest?.reason);
    if (!reason && check.stale && kind === "reported") reason = "Report or success overdue";
    if (!reason && open) reason = latest && open.consecutive_successes ? "Recovering" : "Incident open";
    const reading = JSON.stringify([
      kind,
      latest,
      check.stale,
      open?.id,
      reason,
      !latest && state.server?.in_startup_grace,
      http,
      !!recent.limit,
    ]);
    if (row.reading === reading && row.drawing === drawing) return;
    const code = latest?.status_code;
    const observation = {
      "data-version": latest ? latest.source + ":" + new Date(latest.checked_at_ms).toISOString() : "",
    };
    if (row.reading !== reading) {
      setText(type, kindLabel(kind) + (recent.limit && code ? " " + code : ""));
      if (recent.limit && code) type.dataset.version = observation["data-version"];
      else delete type.dataset.version;
      row.sampled.replaceChildren(latest ? "Latest check · " + localTime(latest.checked_at_ms) : "No results yet");
      if (open)
        row.sampled.append(
          " · ",
          <a data-focus={"open:" + check.id} href={"/incidents/" + open.id}>
            Open #{open.id}
          </a>,
        );
      while (type.nextElementSibling) type.nextElementSibling.remove();
      element.append(
        <>
          <td {...observation} data-field="outcome" class="outcome" data-label="Status">
            {pill(checkOutcomeLabel(check, state.server?.in_startup_grace), checkOutcomeTone(check))}
            {recent.limit > 0 && reason && <small class="check-reason">{reason}</small>}
          </td>
          {!recent.limit && (
            <>
              <td {...observation} data-field="reason" data-label="Reason" data-blank={!reason}>
                {reason || "—"}
              </td>
              {http && (
                <td
                  {...observation}
                  data-field="status"
                  data-label="HTTP status"
                  data-blank={code == null}
                  data-tone={latest?.outcome === "down" && code ? "bad" : undefined}>
                  {code ?? "—"}
                </td>
              )}
            </>
          )}
        </>,
      );
      row.reading = reading;
    } else {
      const outcome = type.nextElementSibling!;
      while (outcome.nextElementSibling) outcome.nextElementSibling.remove();
    }
    row.drawing = drawing;
    if (recent.limit) element.append(<History trend={trend} />);
    element.append(
      kind === "reported" ? (
        <td {...observation} data-field="source" data-label="Source">
          {latest?.source ?? "—"}
        </td>
      ) : (
        <td {...observation} data-field="duration" data-label="Duration">
          {isProbe(kind) && trend?.line.includes("L") && !trend.previous && (
            <svg
              class="spark"
              stroke-width="1.7"
              aria-hidden="true"
              viewBox={`0 0 ${6 * trend.total} 22`}
              preserveAspectRatio="none">
              <path d={trend.line} vector-effect="non-scaling-stroke" />
            </svg>
          )}
          {probeDuration(kind, latest) ?? "—"}
        </td>
      ),
    );
  }

  function updateTrends(host: Element, ids: ReadonlySet<string>) {
    // read selection once before any row writes force layout. resolve the
    // selected row by owner from its enclosing inventory.
    const pending: Row[] = [];
    for (const id of ids) {
      const row = rows.get(id);
      if (row) pending.push(row);
    }
    const selection = host.ownerDocument.getSelection();
    const selected = selection && !selection.isCollapsed && selection.getRangeAt(0).commonAncestorContainer;
    const restore =
      selected && pending.some((row) => row.element.contains(selected)) ? rememberSelection(host) : undefined;
    for (const row of pending) draw(row);
    restore?.();
  }

  function renderGroups(
    host: Element,
    groups: ReturnType<typeof configuredGroups>,
    filters: { focused: string; query: string; status: CheckFilter; group: string; mode: GroupMode; sort: SortOrder },
  ) {
    const { query, status, group, mode, sort } = filters;
    const hasGroups = state.checks.some((check) => check.group !== null);
    const label = checkLabels(state.checks);
    const visible = inventoryRows(state.checks, query, status, group, sort);
    const totals = groups.map(({ key, checks }) => {
      let healthy = 0;
      for (const check of checks) if (checkGroup(check) === "up") healthy++;
      return [key, `${healthy} of ${checks.length} healthy`] as const;
    });

    const total = state.checks.length;
    const active = query || group !== "all" || status !== "all";
    tools.toggleAttribute("hidden", !active && (!total || !recent.limit));
    count.toggleAttribute("hidden", !total);
    const scope = groups.find((g) => g.key === group)?.label;
    setText(count, resultSummary(visible.length, total) + (scope ? " · " + scope : ""));
    setText(note, recent.limit ? "Last " + recent.limit + " results · Pass rates exclude skipped results." : "");
    note.toggleAttribute("hidden", !recent.limit || !total);

    // polls usually only change observations. keep the tables, native disclosures
    // and pagination in place unless their membership, order or counts change.
    const nextLayout = JSON.stringify([
      mode,
      !!recent.limit,
      state.checks.length,
      hasGroups,
      totals,
      visible.map((check) => [check.id, check.group, checkGroup(check), check.kind, check.latest?.status_code != null]),
    ]);
    const nextRows = new Map<string, Row>();
    for (const check of visible) {
      const target = href(check.id);
      const row = rows.get(check.id) ?? createRow(check);
      const { link, facts, toggle } = row;
      const title = label(check);
      if (row.label !== title || row.check.name !== check.name) {
        setText(link, check.name);
        toggle.setAttribute("aria-label", "Details for " + title);
        facts.querySelector("code")?.remove();
        const duplicate = title !== check.name;
        if (duplicate) link.setAttribute("aria-label", title);
        else link.removeAttribute("aria-label");
        if (duplicate || check.name !== check.id)
          facts.prepend(<code class={duplicate ? "check-id" : "check-id check-extra"}>{check.id}</code>);
        row.label = title;
      }
      if (row.external !== check.link) {
        facts.querySelector("[data-check-ext]")?.remove();
        const ext = safeHttpUrl(check.link);
        if (ext)
          facts.append(
            <span data-check-ext="">
              <a data-field="target" href={ext} rel="noopener noreferrer">
                Open target
              </a>
            </span>,
          );
        row.external = check.link;
      }
      row.check = check;
      if (layout === nextLayout) draw(row);
      if (link.getAttribute("href") !== target) link.setAttribute("href", target);
      nextRows.set(check.id, row);
    }
    rows = nextRows;
    if (layout === nextLayout) return;
    layout = nextLayout;

    const inspected = inspectedRows(host);
    const nextTables = new Map<string, Table>();
    const health = new Map(totals);
    function table(items: CheckInfo[], id: string, create: () => JSX.Element, showGroup = false) {
      if (filters.focused && items.findIndex((check) => check.id === filters.focused) >= 10) expanded.add(id);
      const reports = items.filter((check) => check.kind === "reported").length;
      const http = !recent.limit && items.some((check) => check.kind === "http" || check.latest?.status_code != null);
      const columns = ["Check", ...(showGroup ? ["Group"] : []), "Type", "Status"];
      if (recent.limit) columns.push("Recent results", "Pass rate");
      else {
        columns.push("Reason");
        if (http) columns.push("HTTP status");
      }
      columns.push(reports === items.length ? "Source" : reports ? "Duration / Source" : "Duration");
      const key = mode + ":" + id;
      let current = tables.get(key);
      if (!current) {
        const section = create();
        const scroll = (
          <div class="table-scroll">
            <DataTable labelledBy={headingId(id)} columns={columns} />
          </div>
        );
        section.append(scroll);
        current = { section, body: scroll.querySelector("tbody")!, refresh: undefined };
      }
      const { section, body } = current;
      const head = section.querySelector("thead tr")!;
      if (columns.join("") !== head.textContent) head.replaceChildren(...tableHead(columns));
      const summary = section.querySelector(".group-health");
      if (summary) setText(summary, health.get(id)!);
      arrange(
        body,
        items.map((check, index) => {
          const item = rows.get(check.id)!;
          const { element: row, identity } = item;
          const group = showGroup ? check.group || "—" : "";
          if (item.group !== group) {
            row.querySelector("td[data-label=Group]")?.remove();
            if (group) identity.after(<td data-label="Group">{group}</td>);
            item.group = group;
          }
          item.http = http;
          draw(item);
          if (inspected.has("check:" + check.id) && index >= 10) expanded.add(id);
          row.removeAttribute("hidden");
          row.toggleAttribute("data-attention", checkGroup(check) === "attention");
          return row;
        }),
      );
      if (current.refresh) current.refresh();
      else current.refresh = limitList(body, expanded, id, inspected, false, recent.sync);
      nextTables.set(key, current);
      return section;
    }

    const content: Element[] = [tools];
    if (!total) content.push(empty);
    if (mode === "group") {
      for (const g of configuredGroups(visible)) {
        content.push(
          table(g.checks, g.key, () => (
            <section class="group" data-config-group={g.key}>
              <div class="history-header">
                <h2 id={headingId(g.key)} data-owner={g.key}>
                  {g.label}
                </h2>
                <span class="group-health" />
              </div>
            </section>
          )),
        );
      }
    } else {
      for (const key of STATUS_GROUP_ORDER) {
        const items = visible.filter((c) => checkGroup(c) === key);
        if (!items.length) continue;
        if (healthy && key === "up") {
          content.push(healthy(items, table));
        } else {
          content.push(
            table(
              items,
              "status:" + key,
              () => (
                <section class="group" data-group={key}>
                  <h2 id={headingId("status:" + key)}>{GROUP_TITLES[key]}</h2>
                </section>
              ),
              hasGroups,
            ),
          );
        }
      }
    }
    arrange(host, content);
    tables = nextTables;
  }
  return { renderGroups, updateTrends, windowSelect };
}
