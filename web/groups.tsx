/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { h, Fragment } from "preact";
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
  const missing = trend === null ? "History unavailable" : "Awaiting history";
  const label = trend ? (trend.previous ? "Previous · " : "") + trend.label : missing;
  return (
    <>
      <td class="recent text-[.85rem] text-soft" data-label="Recent results" colSpan={trend ? undefined : 2}>
        {trend?.total ? (
          <svg
            class="h-[22px] w-full stroke-bar"
            stroke-width="4.4"
            role="img"
            aria-label={label}
            style={{ maxWidth: trend.total * 12 }}
            viewBox={`0 0 ${6 * trend.total} 22`}
            preserveAspectRatio="none">
            <title>{label}</title>
            {trend.up && <path d={trend.up} />}
            {trend.down && <path class="stroke-fail" d={trend.down} />}
          </svg>
        ) : (
          label
        )}
      </td>
      {trend && (
        <td class="pass-rate" data-label="Pass rate">
          {trend.previous && <small class="text-[.82rem]/[1.2] whitespace-nowrap text-muted">Previous </small>}
          {trend.rate}
        </td>
      )}
    </>
  );
}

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
  const hasGroups = state.checks.some((check) => check.group !== null);
  const attention = (check: CheckInfo) => checkGroup(check) === "attention";
  // Name collisions must stay distinguishable even when filtering or regrouping.
  const names = new Map<string, number>();
  for (const { name } of state.checks) names.set(name, (names.get(name) ?? 0) + 1);
  function row(check: CheckInfo, hidden: boolean, showGroup: boolean, http: boolean) {
    const ext = safeHttpUrl(check.link);
    const target = href(check.id);
    const ambiguous = check.name !== check.id && names.get(check.name)! > 1;
    const label = ambiguous ? check.name + " (" + check.id + ")" : check.name;
    const { latest, kind } = check;
    const trend = recent.limit ? recent.read(check) : undefined;
    const reason =
      reasonLabel(latest?.reason) || (check.stale && kind === "reported" ? "Report or success overdue" : "");
    const code = latest?.status_code;
    const observation = { "data-version": latest ? latest.source + ":" + latest.checked_at_ms : "" };
    return (
      <tr key={check.id} data-kind={kind} data-check-id={check.id} data-owner={"check:" + check.id} hidden={hidden}>
        <th scope="row" data-label="Check" class={ambiguous ? "identity" : undefined}>
          <a
            class="inline-flex min-w-0 max-w-full items-center gap-[.55rem] align-middle"
            href={target}
            aria-label={ambiguous ? label : undefined}
            aria-current={check.id === state.selection?.id ? "true" : undefined}
            onClick={(e) => {
              if (!select || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              select(check.id, target);
            }}>
            <span class="overflow-hidden text-ellipsis">{check.name}</span>
            <Icon path={checkIcons[kind]} />
          </a>
          {ambiguous && (
            <code class="check-id max-w-1/2 flex-none overflow-hidden text-ellipsis text-muted">{check.id}</code>
          )}
          <button {...rowToggle(check.id, label)} />
          {showGroup && recent.limit > 0 && check.group && <small class="check-group">{check.group}</small>}
          {ext && (
            <span data-check-ext="">
              {" "}
              <a data-field="target" href={ext} rel="noopener noreferrer">
                Open target
              </a>
            </span>
          )}
        </th>
        {showGroup && !recent.limit && <td data-label="Group">{check.group || "—"}</td>}
        <td data-field="kind" data-label="Type" class="text-small text-muted">
          {kindLabel(kind)}
        </td>
        <td {...observation} data-field="outcome" class="outcome" data-label="Status">
          <span class="pill" data-tone={checkOutcomeTone(check)}>
            {checkOutcomeLabel(check, state.server?.in_startup_grace)}
          </span>
          {recent.limit > 0 && (
            <small class="check-reason ml-[.45rem] @[50rem]:inline">
              {code ? `HTTP ${code}` : reason}
              {code && reason && <span> · {reason}</span>}
            </small>
          )}
        </td>
        {recent.limit ? (
          <History trend={trend} />
        ) : (
          <>
            <td {...observation} data-field="reason" data-label="Reason">
              {reason || "—"}
            </td>
            {http && (
              <td
                {...observation}
                data-field="status"
                data-label="HTTP status"
                data-tone={latest?.outcome === "down" && code ? "bad" : undefined}>
                {code ?? "—"}
              </td>
            )}
          </>
        )}
        {kind === "reported" ? (
          <td {...observation} data-field="source" data-label="Source">
            {latest?.source ?? "—"}
          </td>
        ) : (
          <td {...observation} data-field="duration" data-label="Duration">
            {trend?.line.includes("L") && !trend.previous && (
              <svg
                class="spark float-left hidden h-[22px] w-16 fill-none stroke-bar @[58rem]:block"
                stroke-width="1.7"
                aria-hidden="true"
                viewBox={`0 0 ${6 * trend.total} 22`}
                preserveAspectRatio="none">
                <path d={trend.line} vector-effect="non-scaling-stroke" />
              </svg>
            )}
            {probeDuration(latest) ?? "—"}
          </td>
        )}
      </tr>
    );
  }
  function table(rows: CheckInfo[], id: string, showGroup = false) {
    if (filters.focused && rows.findIndex((check) => check.id === filters.focused) >= 10) expanded.add(id);
    const reports = rows.filter((check) => check.kind === "reported").length;
    const http = rows.some((check) => check.kind === "http" || check.latest?.status_code != null);
    const columns = recent.limit
      ? ["Check", "Type", "Status", "Recent results", "Pass rate"]
      : ["Check", ...(showGroup ? ["Group"] : []), "Type", "Status", "Reason", ...(http ? ["HTTP status"] : [])];
    columns.push(reports === rows.length ? "Source" : reports ? "Duration / Source" : "Duration");
    return (
      <Table
        labelledBy={headingId(id)}
        {...{ columns, rows, id, expanded, attention, refresh }}
        row={(check, hidden) => row(check, hidden, showGroup, http)}
      />
    );
  }
  const members = new Map(groups.map((g) => [g.key, g.checks]));

  function counts(key: string) {
    const all = members.get(key)!;
    const healthy = all.filter((c) => checkGroup(c) === "up").length;
    return (
      <span class="group-health in-[summary]:ml-[.65rem] phone:block">
        {healthy} of {all.length} healthy
      </span>
    );
  }
  const content =
    mode === "group"
      ? configuredGroups(visible).map((g) => (
          <section key={g.key} class={groupClass} data-config-group={g.key}>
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
              <section class={groupClass} data-group="up" key={key}>
                <h2>Healthy checks by group</h2>
                {configuredGroups(items).map((g) => (
                  <details key={g.key} data-config-group={g.key}>
                    <summary class="py-[.8rem]" data-focus={g.key}>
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
            <section class={groupClass} data-group={key} key={key}>
              <h2 id={headingId("status:" + key)}>{GROUP_TITLES[key]}</h2>
              {table(items, "status:" + key, hasGroups)}
            </section>
          );
        });
  const summary = resultSummary(visible.length, state.checks.length);
  render(
    <>
      {state.checks.length ? (
        <div class="result-tools -mt-[.55rem] mb-[.8rem] gap-[.4rem_.9rem]">
          <span role="status">{summary}</span>
          {recent.limit > 0 && (
            <small class="tablet:order-1 tablet:basis-full">Pass rates exclude skipped results.</small>
          )}
          <select
            class="ms-auto text-label"
            aria-label="Inventory result window"
            value={String(recent.limit)}
            onChange={(event) => recent.choose(Number(event.currentTarget.value))}>
            <option value="0">Latest results</option>
            {RESULT_WINDOWS.map((n) => (
              <option value={n}>Last {n} results</option>
            ))}
          </select>
        </div>
      ) : (
        <section class="panel empty">
          <Icon path={checkIcons.forest} />
          <h2 class="mt-[.8rem] mb-[.6rem] text-ink">
            <span role="status">{summary}</span>
          </h2>
          <p>Configured checks will appear here after the server loads them.</p>
        </section>
      )}
      {content}
    </>,
    host,
  );
}
