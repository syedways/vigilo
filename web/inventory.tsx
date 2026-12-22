/** @jsxRuntime classic */
/** @jsx h */
import { DataTable, FilterToolbar, ToggleGroup } from "./controls";
import { h } from "./dom";
import {
  type CheckFilter,
  type CheckInfo,
  type GroupMode,
  type ServerInfo,
  STATUS_GROUP_ORDER,
  UNGROUPED_KEY,
  checkDisplayName,
  checkOutcomeLabel,
  checkOutcomeTone,
  configuredGroups,
  probeDuration,
  filterAndGroupChecks,
  groupChecksByConfiguredGroup,
  GROUP_TITLES,
  kindLabel,
  reasonLabel,
  safeHttpUrl,
} from "./model";

export interface Inventory {
  checks: CheckInfo[];
  server?: ServerInfo;
  selection?: { id: string };
}

export function focusRestorer(doc: Document, root: Element, fallback = "#check-search"): () => void {
  const active = doc.activeElement;
  if (!active || !root.contains(active)) return () => {};
  const key = active.getAttribute("data-focus");
  if (key)
    return () => {
      const match = root.querySelector<HTMLElement>(`[data-focus="${CSS.escape(key)}"]`);
      if (match) match.focus({ preventScroll: true });
      else doc.querySelector<HTMLElement>(fallback)?.focus();
    };
  const row = active.closest("tr");
  const check = row?.getAttribute("data-check-id");
  if (check) {
    const external = active.closest("[data-check-ext]") !== null;
    return () => {
      const current = root.querySelector(`tr[data-check-id="${CSS.escape(check)}"]`);
      const group = current?.closest("details");
      if (group) group.open = true;
      const target = external ? current?.querySelector<HTMLAnchorElement>("[data-check-ext] a") : null;
      (target ?? current?.querySelector("a") ?? doc.querySelector<HTMLElement>(fallback))?.focus();
    };
  }
  return () => {};
}

// only the overview collapses healthy groups and combines pending checks
export function overviewGroups() {
  const expanded = new Set<string>();
  function healthy(items: CheckInfo[], renderCheckTable: (items: CheckInfo[]) => Element) {
    return (
      <section class="group" data-group="up">
        <h2>Healthy groups</h2>
        {groupChecksByConfiguredGroup(items, "", "all").map((group) => (
          <details data-config-group={group.key} open={expanded.has(group.key)}>
            <summary data-focus={group.key}>
              {group.label} ({group.checks.length})
            </summary>
            {renderCheckTable(group.checks)}
          </details>
        ))}
      </section>
    );
  }

  function remember(host: Element) {
    for (const details of host.querySelectorAll<HTMLDetailsElement>("details[data-config-group]")) {
      const key = details.dataset.configGroup!;
      if (details.open) expanded.add(key);
      else expanded.delete(key);
    }
  }
  function prepare(grouped: ReturnType<typeof filterAndGroupChecks>) {
    const combined = grouped.pending.length > 0;
    if (combined) {
      grouped.attention = grouped.attention.concat(grouped.pending);
      grouped.pending = [];
    }
    return combined;
  }
  return { healthy, remember, prepare };
}

export function inventory(
  doc: Document,
  state: Inventory,
  {
    select,
    overview,
  }:
    | { select: (id: string) => void; overview?: never }
    | { overview: ReturnType<typeof overviewGroups>; select?: never },
) {
  let query = "";
  let checkFilter: CheckFilter = "all";
  let groupFilter = "all";
  let groupMode: GroupMode = "status";
  let syncGroupSelect = () => {};
  const host = <div data-vigilo-groups="" />;

  function checkRow(check: CheckInfo): Element {
    const ext = safeHttpUrl(check.link);
    const current = check.id === state.selection?.id;
    const latest = check.latest;
    return (
      <tr data-check-id={check.id}>
        <th scope="row">
          <a
            href={`/checks?check=${encodeURIComponent(check.id)}`}
            aria-current={current ? "true" : null}
            onClick={(e: MouseEvent) => {
              if (!select || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              select(check.id);
            }}>
            {checkDisplayName(check)}
          </a>
          {ext && (
            <span data-check-ext="">
              {" ("}
              <a href={ext} rel="noopener noreferrer">
                Link
              </a>
              {")"}
            </span>
          )}
        </th>
        <td>{check.group || "—"}</td>
        <td>{kindLabel(check.kind)}</td>
        <td>
          <span class="pill" data-tone={checkOutcomeTone(check)}>
            {checkOutcomeLabel(check, state.server?.in_startup_grace)}
          </span>
        </td>
        <td>
          {reasonLabel(latest?.reason) ||
            (check.stale && check.kind === "reported" ? "Report or success overdue" : "—")}
        </td>
        <td>{latest?.status_code ?? "—"}</td>
        <td>{probeDuration(latest) ?? "—"}</td>
      </tr>
    );
  }

  function renderCheckTable(checks: CheckInfo[]) {
    const columns = ["Check", "Group", "Kind", "Latest result", "Reason", "HTTP status", "Duration"];
    return <DataTable columns={columns}>{checks.map(checkRow)}</DataTable>;
  }

  function renderCheckGroups() {
    overview?.remember(host);
    syncGroupSelect();
    const restore = focusRestorer(doc, host);
    let sections: Element[];

    const filters = [state.checks, query, checkFilter, groupFilter] as const;
    if (groupMode === "group") {
      const grouped = groupChecksByConfiguredGroup(...filters);
      sections = grouped.map((group) => {
        const notes = [
          group.attention > 0 ? `${group.attention} needs attention` : null,
          group.pending > 0 ? `${group.pending} pending` : null,
        ]
          .filter(Boolean)
          .join(", ");
        return (
          <section class="group" data-config-group={group.key}>
            <h2>
              {group.label} <span class="group-summary">{`(${group.checks.length}${notes ? ` · ${notes}` : ""})`}</span>
            </h2>
            {renderCheckTable(group.checks)}
          </section>
        );
      });
    } else {
      const grouped = filterAndGroupChecks(...filters);
      const combined = overview?.prepare(grouped);
      sections = STATUS_GROUP_ORDER.flatMap((group) => {
        const items = grouped[group];
        if (items.length === 0) return [];
        if (overview && group === "up") return [overview.healthy(items, renderCheckTable)];
        const title = combined ? "Needs attention or pending" : GROUP_TITLES[group];
        return [
          <section class="group" data-group={group}>
            <h2>{`${title} (${items.length})`}</h2>
            {renderCheckTable(items)}
          </section>,
        ];
      });
    }

    if (sections.length === 0) {
      host.replaceChildren(
        <p>{state.checks.length === 0 ? "No checks configured." : "No checks match the active filter."}</p>,
      );
    } else {
      host.replaceChildren(...sections);
    }
    restore();
  }

  function makeCheckToolbar() {
    const groupSelectEl = doc.createElement("select");
    groupSelectEl.id = "check-group-filter";
    groupSelectEl.setAttribute("aria-label", "Filter checks by configured group");
    groupSelectEl.hidden = true;
    groupSelectEl.addEventListener("change", () => {
      groupFilter = groupSelectEl.value || "all";
      renderCheckGroups();
    });
    let lastGroupSig = "";

    syncGroupSelect = () => {
      const groups = configuredGroups(state.checks);
      const hasNamed = groups.some((g) => g.key !== UNGROUPED_KEY);
      if (!hasNamed && doc.activeElement === groupSelectEl) doc.getElementById("check-search")?.focus();
      groupSelectEl.hidden = !hasNamed;
      if (groupFilter !== "all" && (!hasNamed || !groups.some((g) => g.key === groupFilter))) {
        groupFilter = "all";
      }
      const sig = JSON.stringify([groups, groupFilter]);
      if (sig === lastGroupSig) return;
      lastGroupSig = sig;
      groupSelectEl.replaceChildren(
        <option value="all">All groups</option>,
        ...groups.map((g) => <option value={g.key}>{`${g.label} (${g.count})`}</option>),
      );
      groupSelectEl.value = groupFilter;
    };

    const extraControls = [
      groupSelectEl,
      <ToggleGroup<GroupMode>
        label="Group checks by"
        options={[
          ["status", "By status"],
          ["group", "By group"],
        ]}
        selected={groupMode}
        onChange={(mode) => {
          groupMode = mode;
          renderCheckGroups();
        }}
      />,
    ];

    return (
      <FilterToolbar
        id="check-search"
        placeholder="Filter checks by name, ID, or group"
        label="Search checks"
        groupLabel="Filter checks by status"
        options={[["all", "All"], ...STATUS_GROUP_ORDER.map((key): [CheckFilter, string] => [key, GROUP_TITLES[key]])]}
        initialFilter={checkFilter}
        extra={extraControls}
        onSearch={(q) => {
          query = q;
          renderCheckGroups();
        }}
        onFilter={(next) => {
          checkFilter = next;
          renderCheckGroups();
        }}
      />
    );
  }

  return { host, toolbar: makeCheckToolbar(), render: renderCheckGroups };
}
