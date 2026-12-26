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

type Row = { signature: string; element: JSX.Element };

export function groupRenderer(
  state: Inventory,
  href: (id: string) => string,
  select?: (id: string, href: string) => void,
) {
  const expanded = new Set<string>();
  let layout = "";
  let rows = new Map<string, Row>();

  function cells(check: CheckInfo) {
    const ext = safeHttpUrl(check.link);
    const latest = check.latest;
    const observation = { "data-version": latest ? latest.source + ":" + latest.checked_at_ms : "" };
    return (
      <>
        <th scope="row">
          <a
            onClick={(e) => {
              if (!select || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              select(check.id, e.currentTarget.getAttribute("href")!);
            }}>
            {check.name}
          </a>
          {ext && (
            <span data-field="target" data-check-ext="">
              {" "}
              <a href={ext} rel="noopener noreferrer">
                Open target
              </a>
            </span>
          )}
        </th>
        <td>{check.group || "—"}</td>
        <td>{kindLabel(check.kind)}</td>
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
    const visible = inventoryRows(state.checks, query, status, group, sort);
    const totals = groups.map(({ key, checks }) => {
      const healthy = checks.filter((check) => checkGroup(check) === "up").length;
      return [key, `${healthy} of ${checks.length} healthy`] as const;
    });

    // Polls usually only change observations. Keep the tables, native disclosures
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
      const signature = JSON.stringify([check, !check.latest && state.server?.in_startup_grace]);
      const previous = rows.get(check.id);
      const element = previous?.element ?? <tr data-check-id={check.id} data-owner={"check:" + check.id} />;
      if (previous?.signature !== signature) element.replaceChildren(cells(check));
      const link = element.querySelector("a")!;
      if (link.getAttribute("href") !== target) link.href = target;
      if (link.hasAttribute("aria-current") !== selected) {
        if (selected) link.setAttribute("aria-current", "true");
        else link.removeAttribute("aria-current");
      }
      nextRows.set(check.id, { signature, element });
    }
    rows = nextRows;
    if (layout === nextLayout) return;
    layout = nextLayout;

    const disclosures = new Map(
      Array.from(host.querySelectorAll<HTMLDetailsElement>("details"), (el) => [el.dataset.configGroup, el] as const),
    );
    const offsets = new Map(
      Array.from(
        host.querySelectorAll<HTMLElement>("[data-check-table]"),
        (el) => [el.dataset.checkTable, el.scrollLeft] as const,
      ),
    );
    function table(items: CheckInfo[], id: string) {
      if (filters.focused && items.findIndex((check) => check.id === filters.focused) >= 10) expanded.add(id);
      const content = (
        <>
          <div class="table-scroll" data-check-table={id}>
            <DataTable columns={["Check", "Group", "Kind", "Latest result", "Reason", "HTTP status", "Duration"]}>
              {items.map((check) => {
                const row = rows.get(check.id)!.element;
                row.removeAttribute("hidden");
                row.toggleAttribute("data-attention", checkGroup(check) === "attention");
                return row;
              })}
            </DataTable>
          </div>
        </>
      );
      limitList(content.querySelector("tbody")!, expanded, id);
      return content;
    }
    const health = new Map(totals);
    function counts(key: string) {
      return <span class="group-health">{health.get(key)}</span>;
    }
    const content =
      mode === "group"
        ? configuredGroups(visible).map((g) => (
            <section class="group" data-config-group={g.key}>
              <div class="history-header">
                <h2 data-owner={g.key}>{g.label}</h2>
                {counts(g.key)}
              </div>
              {table(g.checks, g.key)}
            </section>
          ))
        : STATUS_GROUP_ORDER.map((key) => {
            const items = visible.filter((c) => checkGroup(c) === key);
            if (!items.length) return null;
            if (!select && key === "up")
              return (
                <section class="group" data-group="up">
                  <h2>Healthy checks by group</h2>
                  {configuredGroups(items).map((g) => {
                    const details = disclosures.get(g.key) ?? <details data-config-group={g.key} />;
                    details.replaceChildren(
                      <summary data-focus={g.key}>
                        <span data-owner={g.key}>{g.label}</span> {counts(g.key)}
                      </summary>,
                      table(g.checks, g.key),
                    );
                    return details;
                  })}
                </section>
              );
            return (
              <section class="group" data-group={key}>
                <h2>{GROUP_TITLES[key]}</h2>
                {table(items, "status:" + key)}
              </section>
            );
          });
    host.replaceChildren(
      <>
        {state.checks.length > 0 && (
          <p class="result-count" role="status">
            {visible.length} of {state.checks.length} checks
          </p>
        )}
        {visible.length ? (
          content
        ) : (
          <p>{state.checks.length ? "No checks match the active filter." : "No checks configured."}</p>
        )}
      </>,
    );
    for (const el of host.querySelectorAll<HTMLElement>("[data-check-table]"))
      el.scrollLeft = offsets.get(el.dataset.checkTable) ?? 0;
  };
}
