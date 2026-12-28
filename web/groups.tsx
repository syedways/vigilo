/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { h, Fragment } from "preact";
import { Table, render } from "./tables";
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

type Select = (id: string, href: string) => void;

function resultSummary(visible: number, total: number) {
  if (!total) return "No checks configured.";
  if (!visible) return "No checks match the active filter.";
  if (visible < total) return `${visible} of ${total} checks`;
  return total === 1 ? "1 check" : `${total} checks`;
}

const headingId = (id: string) => "checks-" + encodeURIComponent(id);

export function renderGroups(
  host: Element,
  state: Inventory,
  groups: ReturnType<typeof configuredGroups>,
  expanded: Set<string>,
  refresh: () => void,
  href: (id: string) => string,
  select: Select | undefined,
  filters: { focused: string; query: string; status: CheckFilter; group: string; mode: GroupMode; sort: SortOrder },
) {
  const { query, status, group, mode, sort } = filters;
  const visible = inventoryRows(state.checks, query, status, group, sort);
  const hasGroups = state.checks.some((check) => check.group !== null);
  const attention = (check: CheckInfo) => checkGroup(check) === "attention";
  function row(check: CheckInfo, hidden: boolean, showGroup: boolean) {
    const ext = safeHttpUrl(check.link);
    const target = href(check.id);
    const latest = check.latest;
    const observation = { "data-version": latest ? latest.source + ":" + latest.checked_at_ms : "" };
    return (
      <tr key={check.id} data-check-id={check.id} data-owner={"check:" + check.id} hidden={hidden}>
        <th scope="row">
          <a
            href={target}
            aria-current={check.id === state.selection?.id ? "true" : undefined}
            onClick={(e) => {
              if (!select || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              select(check.id, target);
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
        {showGroup && <td>{check.group || "—"}</td>}
        <td data-field="kind">{kindLabel(check.kind)}</td>
        <td {...observation} data-field="outcome">
          <span class="pill" data-tone={checkOutcomeTone(check)}>
            {checkOutcomeLabel(check, state.server?.in_startup_grace)}
          </span>
        </td>
        <td {...observation} data-field="reason">
          {reasonLabel(latest?.reason) ||
            (check.stale && check.kind === "reported" ? "Report or success overdue" : "—")}
        </td>
        <td {...observation} data-field="status">
          {latest?.status_code ?? "—"}
        </td>
        <td {...observation} data-field="duration">
          {probeDuration(latest) ?? "—"}
        </td>
      </tr>
    );
  }
  function table(rows: CheckInfo[], id: string, showGroup = false) {
    if (filters.focused && rows.findIndex((check) => check.id === filters.focused) >= 10) expanded.add(id);
    return (
      <Table
        labelledBy={headingId(id)}
        columns={[
          "Check",
          ...(showGroup ? ["Group"] : []),
          "Kind",
          "Latest result",
          "Reason",
          "HTTP status",
          "Duration",
        ]}
        row={(check, hidden) => row(check, hidden, showGroup)}
        {...{ rows, id, expanded, attention, refresh }}
      />
    );
  }
  const members = new Map(groups.map((g) => [g.key, g.checks]));

  function counts(key: string) {
    const all = members.get(key)!;
    const healthy = all.filter((c) => checkGroup(c) === "up").length;
    return (
      <span class="group-health">
        {healthy} of {all.length} healthy
      </span>
    );
  }
  const content =
    mode === "group"
      ? configuredGroups(visible).map((g) => (
          <section key={g.key} class="group" data-config-group={g.key}>
            <div class="history-header">
              <h2 id={headingId(g.key)} data-owner={g.key}>
                {g.label}
              </h2>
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
              <section class="group" data-group="up" key={key}>
                <h2>Healthy checks by group</h2>
                {configuredGroups(items).map((g) => (
                  <details key={g.key} data-config-group={g.key}>
                    <summary data-focus={g.key}>
                      <span id={headingId(g.key)} data-owner={g.key}>
                        {g.label}
                      </span>{" "}
                      {counts(g.key)}
                    </summary>
                    {table(g.checks, g.key)}
                  </details>
                ))}
              </section>
            );
          return (
            <section class="group" data-group={key} key={key}>
              <h2 id={headingId("status:" + key)}>{GROUP_TITLES[key]}</h2>
              {table(items, "status:" + key, hasGroups)}
            </section>
          );
        });
  render(
    <>
      <p class="result-count" role="status">
        {resultSummary(visible.length, state.checks.length)}
      </p>
      {content}
    </>,
    host,
  );
}
