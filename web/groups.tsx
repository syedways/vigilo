/** @jsxRuntime automatic */
/** @jsxImportSource preact */
import { rowToggle } from "./controls";
import { checkIcons, Icon, Table, render } from "./tables";
import { type Inventory } from "./inventory";
import { RESULT_WINDOWS } from "./history";
import type { recentResults, Trend } from "./trends";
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

function History({ trend }: { trend: Trend | null | undefined }) {
  if (!trend)
    return (
      <td colSpan={2} class="recent" data-label="Recent results">
        {trend === null ? "History unavailable" : "Awaiting history"}
      </td>
    );
  const label = trend.previous ? "Previous · " + trend.label : trend.label;
  return (
    <>
      <td class="recent" data-label="Recent results">
        {trend.total ? (
          <svg
            role="img"
            aria-label={label}
            style={{ maxWidth: trend.total * 12 }}
            viewBox={`0 0 ${6 * trend.total} 22`}
            preserveAspectRatio="none">
            <title>{label}</title>
            {trend.up && <path d={trend.up} />}
            {trend.down && <path class="failed" d={trend.down} />}
          </svg>
        ) : (
          trend.label
        )}
      </td>
      <td class="pass-rate" data-label="Pass rate">
        {trend.previous && <small>Previous </small>}
        {trend.rate}
      </td>
    </>
  );
}

type Select = (id: string, href: string) => void;
export function renderGroups(
  host: Element,
  state: Inventory,
  recent: ReturnType<typeof recentResults>,
  groups: ReturnType<typeof configuredGroups>,
  expanded: Set<string>,
  refresh: () => void,
  href: (id: string) => string,
  select: Select | undefined,
  filters: { focused: string; query: string; status: CheckFilter; group: string; mode: GroupMode; sort: SortOrder },
) {
  const { query, status, group, mode, sort } = filters;
  const groupClass = recent.limit ? "group with-history" : "group";
  const visible = inventoryRows(state.checks, query, status, group, sort);
  const attention = (check: CheckInfo) => checkGroup(check) === "attention";
  // Name collisions must stay distinguishable even when filtering or regrouping.
  const names = new Map<string, number>();
  for (const { name } of state.checks) names.set(name, (names.get(name) ?? 0) + 1);
  function row(check: CheckInfo, hidden: boolean, reported: boolean, http: boolean) {
    const ext = safeHttpUrl(check.link);
    const target = href(check.id);
    const ambiguous = check.name !== check.id && names.get(check.name)! > 1;
    const label = ambiguous ? check.name + " (" + check.id + ")" : check.name;
    const latest = check.latest;
    const trend = recent.limit ? recent.read(check) : undefined;
    const reason =
      reasonLabel(latest?.reason) || (check.stale && check.kind === "reported" ? "Report or success overdue" : "");
    const observation = { "data-version": latest ? latest.source + ":" + latest.checked_at_ms : "" };
    return (
      <tr
        key={check.id}
        data-kind={check.kind}
        data-check-id={check.id}
        data-owner={"check:" + check.id}
        hidden={hidden}>
        <th scope="row" data-label="Check">
          <a
            href={target}
            aria-label={ambiguous ? label : undefined}
            aria-current={check.id === state.selection?.id ? "true" : undefined}
            onClick={(e) => {
              if (!select || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              select(check.id, target);
            }}>
            <span>{check.name}</span>
            <Icon path={checkIcons[check.kind]} />
          </a>
          {ambiguous && <code class="check-id">{check.id}</code>}
          <button {...rowToggle(check.id, label)} />
          {recent.limit > 0 && check.group && <small class="check-group">{check.group}</small>}
          {ext && (
            <span data-field="target" data-check-ext="">
              {" "}
              <a href={ext} rel="noopener noreferrer">
                Open target
              </a>
            </span>
          )}
        </th>
        {!recent.limit && <td data-label="Group">{check.group || "—"}</td>}
        <td data-label="Type">{kindLabel(check.kind)}</td>
        <td {...observation} class="outcome" data-label="Status">
          <span class="pill" data-tone={checkOutcomeTone(check)}>
            {checkOutcomeLabel(check, state.server?.in_startup_grace)}
          </span>
          {recent.limit > 0 && (
            <small class="check-reason">
              {latest?.status_code ? (
                <>
                  HTTP {latest.status_code}
                  {reason && <span> · {reason}</span>}
                </>
              ) : (
                reason
              )}
            </small>
          )}
        </td>
        {recent.limit ? (
          <History trend={trend} />
        ) : (
          <>
            <td {...observation} data-label="Reason">
              {reason || "—"}
            </td>
            {http && (
              <td
                {...observation}
                data-label="HTTP status"
                data-tone={latest?.outcome === "down" && latest.status_code ? "bad" : undefined}>
                {latest?.status_code ?? "—"}
              </td>
            )}
          </>
        )}
        {reported ? (
          <td {...observation} data-label="Source">
            {latest?.source ?? "—"}
          </td>
        ) : (
          <td {...observation} data-field="duration" data-label="Duration">
            {trend?.line.includes("L") && (
              <svg class="spark" aria-hidden="true" viewBox={`0 0 ${6 * trend.total} 22`} preserveAspectRatio="none">
                <path d={trend.line} />
              </svg>
            )}
            {probeDuration(latest) ?? "—"}
          </td>
        )}
      </tr>
    );
  }
  function table(rows: CheckInfo[], id: string) {
    if (filters.focused && rows.findIndex((check) => check.id === filters.focused) >= 10) expanded.add(id);
    const reported = rows.every((check) => check.kind === "reported");
    const http = rows.some((check) => check.kind === "http" || check.latest?.status_code != null);
    const columns = recent.limit
      ? ["Check", "Type", "Status", "Recent results", "Pass rate"]
      : ["Check", "Group", "Type", "Status", "Reason", ...(http ? ["HTTP status"] : [])];
    columns.push(reported ? "Source" : "Duration");
    return (
      <Table
        {...{ columns, rows, id, expanded, attention, refresh }}
        row={(check, hidden) => row(check, hidden, reported, http)}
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
          <section key={g.key} class={groupClass} data-config-group={g.key}>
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
              <section class={groupClass} data-group="up" key={key}>
                <h2>Healthy checks by group</h2>
                {configuredGroups(items).map((g) => (
                  <details key={g.key} data-config-group={g.key}>
                    <summary data-focus={g.key}>
                      <span data-owner={g.key}>{g.label}</span> {counts(g.key)}
                    </summary>
                    {table(g.checks, g.key)}
                  </details>
                ))}
              </section>
            );
          return (
            <section class={groupClass} data-group={key} key={key}>
              <h2>{GROUP_TITLES[key]}</h2>
              {table(items, "status:" + key)}
            </section>
          );
        });
  render(
    <>
      {state.checks.length > 0 && (
        <div class="result-tools">
          <span role="status" class="result-count">
            {visible.length} of {state.checks.length} checks
          </span>
          {recent.limit > 0 && <small>Pass rates exclude skipped results.</small>}
          <select
            aria-label="Inventory result window"
            value={String(recent.limit)}
            onChange={(event) => recent.choose(Number(event.currentTarget.value))}>
            <option value="0">Latest results</option>
            {RESULT_WINDOWS.map((n) => (
              <option value={n}>Last {n} results</option>
            ))}
          </select>
        </div>
      )}
      {visible.length ? (
        content
      ) : state.checks.length ? (
        <p>No checks match the active filter.</p>
      ) : (
        <section class="panel empty">
          <Icon path={checkIcons.forest} />
          <h2>No checks configured.</h2>
          <p>Configured checks will appear here after the server loads them.</p>
        </section>
      )}
    </>,
    host,
  );
}
