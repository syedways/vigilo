/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { DataTable, limitList } from "./controls";
import { Fragment, h } from "./dom";
import { type Inventory } from "./inventory";
import {
  type CheckInfo,
  type CheckFilter,
  type GroupMode,
  STATUS_GROUP_ORDER,
  checkGroup,
  checkLabels,
  checkOutcomeLabel,
  checkOutcomeTone,
  configuredGroups,
  probeDuration,
  inventoryRows,
  type SortOrder,
  GROUP_TITLES,
  kindLabel,
  reasonLabel,
  safeHttpUrl,
} from "./model";

type Row = {
  element: JSX.Element;
  link: JSX.Element;
  group: JSX.Element;
  kind: JSX.Element;
  external: string | null;
  reading: string;
};
type Table = { section: JSX.Element; body: Element; refresh: ReturnType<typeof limitList> };

// reattaching even the same link between pointerdown and pointerup cancels
// native clicks. leave surviving siblings connected when other rows move.
function arrange(parent: Element, children: Element[]) {
  const previous = Array.from(parent.children);
  const keep = new Set(children);
  for (const child of previous) if (!keep.has(child)) child.remove();
  let next = parent.firstElementChild;
  for (const [index, child] of children.entries()) {
    // earlier insertions can temporarily shift a row that keeps its index.
    if (child === next || child === previous[index]) next = child.nextElementSibling;
    else parent.insertBefore(child, next);
  }
}

export function groupRenderer(
  state: Inventory,
  href: (id: string) => string,
  select?: (id: string, href: string) => void,
) {
  const expanded = new Set<string>();
  let layout = "";
  let rows = new Map<string, Row>();
  let tables = new Map<string, Table>();
  const count = <p class="result-count" role="status" />;

  function createRow(id: string): Row {
    const link = (
      <a
        onClick={(e) => {
          if (!select || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          e.preventDefault();
          select(id, e.currentTarget.getAttribute("href")!);
        }}
      />
    );
    const group = <td />;
    const kind = <td />;
    const element = (
      <tr data-check-id={id} data-owner={"check:" + id}>
        <th scope="row">{link}</th>
        {group}
        {kind}
      </tr>
    );
    return { element, link, group, kind, external: null, reading: "" };
  }

  function setText(element: Element, text: string) {
    if (element.textContent !== text) element.textContent = text;
  }

  function observationCells(check: CheckInfo) {
    const latest = check.latest;
    const observation = { "data-version": latest ? latest.source + ":" + latest.checked_at_ms : "" };
    return (
      <>
        <td {...observation}>
          <span class="pill" data-tone={checkOutcomeTone(check)}>
            {checkOutcomeLabel(check, state.server?.in_startup_grace)}
          </span>
        </td>
        <td {...observation}>
          {reasonLabel(latest?.reason) ||
            (check.stale && check.kind === "reported" ? "Report or success overdue" : "—")}
        </td>
        <td {...observation}>{latest?.status_code ?? "—"}</td>
        <td {...observation} data-field="duration">
          {probeDuration(latest) ?? "—"}
        </td>
      </>
    );
  }

  return function renderGroups(
    host: Element,
    groups: ReturnType<typeof configuredGroups>,
    filters: { focused: string; query: string; status: CheckFilter; group: string; mode: GroupMode; sort: SortOrder },
  ) {
    const { query, status, group, mode, sort } = filters;
    const label = checkLabels(state.checks);
    const visible = inventoryRows(state.checks, query, status, group, sort);
    const totals = groups.map(({ key, checks }) => {
      const healthy = checks.filter((check) => checkGroup(check) === "up").length;
      return [key, `${healthy} of ${checks.length} healthy`] as const;
    });

    // polls usually only change observations. keep the tables, native disclosures
    // and pagination in place unless their membership, order or counts change.
    const nextLayout = JSON.stringify([
      mode,
      totals,
      visible.map((check) => [check.id, check.group, checkGroup(check)]),
    ]);
    const nextRows = new Map<string, Row>();
    for (const check of visible) {
      const target = href(check.id);
      const selected = state.selection?.id === check.id;
      const row = rows.get(check.id) ?? createRow(check.id);
      const { element, link } = row;
      setText(link, label(check));
      setText(row.group, check.group || "—");
      setText(row.kind, kindLabel(check.kind));
      if (row.external !== check.link) {
        link.nextElementSibling?.remove();
        const ext = safeHttpUrl(check.link);
        if (ext)
          link.after(
            <span data-field="target" data-check-ext="">
              {" "}
              <a href={ext} rel="noopener noreferrer">
                Open target
              </a>
            </span>,
          );
        row.external = check.link;
      }
      const reading = JSON.stringify([
        check.kind,
        check.latest,
        check.stale,
        !check.latest && state.server?.in_startup_grace,
      ]);
      if (row.reading !== reading) {
        for (const cell of element.querySelectorAll("td[data-version]")) cell.remove();
        element.append(observationCells(check));
        row.reading = reading;
      }
      if (link.getAttribute("href") !== target) link.setAttribute("href", target);
      if (link.hasAttribute("aria-current") !== selected) {
        if (selected) link.setAttribute("aria-current", "true");
        else link.removeAttribute("aria-current");
      }
      nextRows.set(check.id, row);
    }
    rows = nextRows;
    if (layout === nextLayout) return;
    layout = nextLayout;

    const nextTables = new Map<string, Table>();
    const health = new Map(totals);
    function table(items: CheckInfo[], id: string, create: () => JSX.Element) {
      if (filters.focused && items.findIndex((check) => check.id === filters.focused) >= 10) expanded.add(id);
      const key = mode + ":" + id;
      let current = tables.get(key);
      if (!current) {
        const section = create();
        const scroll = (
          <div class="table-scroll">
            <DataTable columns={["Check", "Group", "Kind", "Latest result", "Reason", "HTTP status", "Duration"]} />
          </div>
        );
        section.append(scroll);
        current = { section, body: scroll.querySelector("tbody")!, refresh: undefined };
      }
      const { section, body } = current;
      const summary = section.querySelector(".group-health");
      if (summary) setText(summary, health.get(id)!);
      arrange(
        body,
        items.map((check) => {
          const row = rows.get(check.id)!.element;
          row.removeAttribute("hidden");
          row.toggleAttribute("data-attention", checkGroup(check) === "attention");
          return row;
        }),
      );
      if (current.refresh) current.refresh();
      else current.refresh = limitList(body, expanded, id);
      nextTables.set(key, current);
      return section;
    }

    const content: Element[] = [];
    if (state.checks.length) {
      setText(count, `${visible.length} of ${state.checks.length} checks`);
      content.push(count);
    }
    if (!visible.length) {
      content.push(<p>{state.checks.length ? "No checks match the active filter." : "No checks configured."}</p>);
    } else if (mode === "group") {
      for (const g of configuredGroups(visible)) {
        content.push(
          table(g.checks, g.key, () => (
            <section class="group" data-config-group={g.key}>
              <div class="history-header">
                <h2 data-owner={g.key}>{g.label}</h2>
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
        if (!select && key === "up") {
          const healthy = host.querySelector('[data-group="up"]') ?? <section class="group" data-group="up" />;
          const groups = configuredGroups(items).map((g) =>
            table(g.checks, g.key, () => (
              <details data-config-group={g.key}>
                <summary data-focus={g.key}>
                  <span data-owner={g.key}>{g.label}</span> <span class="group-health" />
                </summary>
              </details>
            )),
          );
          arrange(healthy, [healthy.firstElementChild ?? <h2>Healthy checks by group</h2>, ...groups]);
          content.push(healthy);
        } else {
          content.push(
            table(items, "status:" + key, () => (
              <section class="group" data-group={key}>
                <h2>{GROUP_TITLES[key]}</h2>
              </section>
            )),
          );
        }
      }
    }
    arrange(host, content);
    tables = nextTables;
  };
}
