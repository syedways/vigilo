/** @jsxRuntime classic */
/** @jsx h */
import { setFilter, statusFilter, viewParams, FilterToolbar, ToggleGroup } from "./controls";
import { h } from "./dom";
import { rememberSelection } from "./selection";
import { renderGroups } from "./groups";
import {
  type CheckFilter,
  type CheckInfo,
  type GroupMode,
  type SortOrder,
  sortOrder,
  type ServerInfo,
  STATUS_GROUP_ORDER,
  UNGROUPED_KEY,
  configuredGroups,
  GROUP_TITLES,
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
  const check = active.closest("tr")?.getAttribute("data-check-id");
  const agent = active.closest("tr")?.getAttribute("data-agent-name");
  const stamp = active.closest(".stamp");
  const column = stamp?.closest("td")?.cellIndex;
  const external = active.closest("[data-check-ext]");
  return () => {
    if (active.isConnected && !active.closest("[hidden]") && !active.closest("details:not([open]) [data-check-id]")) {
      if (active instanceof HTMLElement && active !== doc.activeElement) active.focus({ preventScroll: true });
      return;
    }
    let match;
    if (key) {
      match = root.querySelector<HTMLElement>(`[data-focus="${CSS.escape(key)}"]`);
    } else if (check || agent) {
      const row = root.querySelector<HTMLTableRowElement>(
        agent ? `tr[data-agent-name="${CSS.escape(agent)}"]` : `tr[data-check-id="${CSS.escape(check!)}"]`,
      );
      if (row?.hidden) {
        const more = row.closest(".table-scroll")?.nextElementSibling;
        if (more instanceof HTMLButtonElement) {
          if (stamp) {
            more.focus({ preventScroll: true });
            return;
          }
          more.click();
        }
      }
      const group = row?.closest("details");
      if (group) group.open = true;
      match =
        (column !== undefined ? row?.cells[column]?.querySelector("summary") : null) ??
        (agent
          ? row
          : (external && row?.querySelector<HTMLAnchorElement>("[data-check-ext] a")) || row?.querySelector("a"));
    } else if (!stamp) return;
    if (match && match !== doc.activeElement) match.focus({ preventScroll: true });
    if (!match || doc.activeElement !== match)
      (doc.querySelector<HTMLElement>(fallback) ?? root.closest<HTMLElement>("[tabindex]"))?.focus();
  };
}

export function rememberInventory(doc: Document, host: Element, fallback?: string) {
  const restoreFocus = focusRestorer(doc, host, fallback);
  const restoreSelection = rememberSelection(host);
  return () => {
    restoreFocus();
    restoreSelection?.();
  };
}

export function inventory(doc: Document, state: Inventory, select?: (id: string, href: string) => void) {
  let sort: SortOrder;
  const expanded = new Set<string>();
  let query: string;
  let checkFilter: CheckFilter;
  let groupFilter: string;
  let groupMode: GroupMode;
  let syncGroupSelect: (groups: ReturnType<typeof configuredGroups>) => void;
  const host = <div data-vigilo-groups="" />;

  let renderedSearch: string | undefined;
  let search: URLSearchParams;
  function checkHref(id: string) {
    search.set("check", id);
    return `/checks?${search}`;
  }
  function renderCheckGroups() {
    const groups = configuredGroups(state.checks);
    syncGroupSelect(groups);
    renderedSearch = doc.defaultView?.location.search;
    search = select ? viewParams(doc) : new URLSearchParams();
    if (select) {
      for (const link of doc.querySelectorAll<HTMLAnchorElement>(".guest-details a"))
        link.href = checkHref(link.dataset.check!);
    }
    const restore = rememberInventory(doc, host);
    renderGroups(host, state, groups, expanded, renderCheckGroups, checkHref, select, {
      query,
      status: checkFilter,
      group: groupFilter,
      mode: groupMode,
      sort,
    });
    restore();
  }

  function makeCheckToolbar() {
    renderedSearch = doc.defaultView?.location.search;
    const params = viewParams(doc);
    query = params.get("q") ?? "";
    checkFilter = statusFilter(params, STATUS_GROUP_ORDER);
    groupFilter = params.get("group") || "all";
    groupMode = params.get("by") === "group" ? "group" : "status";
    const groupSelectEl = doc.createElement("select");
    groupSelectEl.id = "check-group-filter";
    groupSelectEl.setAttribute("aria-label", "Filter checks by configured group");
    groupSelectEl.hidden = true;
    groupSelectEl.addEventListener("change", () => {
      groupFilter = groupSelectEl.value || "all";
      setFilter(doc, "group", groupFilter === "all" ? "" : groupFilter);
      renderCheckGroups();
    });
    let lastGroupSig = "";

    syncGroupSelect = (groups) => {
      const hasNamed = groups.some((g) => g.key !== UNGROUPED_KEY);
      if (!hasNamed && doc.activeElement === groupSelectEl) doc.getElementById("check-search")?.focus();
      groupSelectEl.hidden = !hasNamed;
      if (groupFilter !== "all" && (!hasNamed || !groups.some((g) => g.key === groupFilter))) {
        groupFilter = "all";
        setFilter(doc, "group", "");
      }
      const sig = JSON.stringify([groups.map((g) => g.key), groupFilter]);
      if (sig === lastGroupSig) return;
      lastGroupSig = sig;
      groupSelectEl.replaceChildren(
        <option value="all">All groups</option>,
        ...groups.map((g) => <option value={g.key}>{g.label}</option>),
      );
      groupSelectEl.value = groupFilter;
    };

    const sortControl = doc.createElement("select");
    sortControl.setAttribute("aria-label", "Sort checks within each status");
    sortControl.append(
      <option value="id">Check ID</option>,
      <option value="name">Name</option>,
      <option value="duration">Longest duration</option>,
    );
    sort = sortOrder(params.get("sort"));
    sortControl.value = sort;
    sortControl.addEventListener("change", () => {
      sort = sortOrder(sortControl.value);
      setFilter(doc, "sort", sort === "id" ? "" : sort);
      renderCheckGroups();
    });
    const extraControls = [
      sortControl,
      groupSelectEl,
      <ToggleGroup<GroupMode>
        label="Group checks by"
        options={[
          ["status", "By status"],
          ["group", "By group"],
        ]}
        selected={groupMode}
        onChange={(mode) => {
          setFilter(doc, "by", mode === "group" ? mode : "");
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
        search={query}
        initialFilter={checkFilter}
        extra={extraControls}
        onSearch={(q) => {
          setFilter(doc, "q", q);
          query = q;
          renderCheckGroups();
        }}
        onFilter={(next) => {
          setFilter(doc, "status", next === "all" ? "" : next);
          checkFilter = next;
          renderCheckGroups();
        }}
      />
    );
  }

  const toolbar = makeCheckToolbar();
  function restoreFilters() {
    if (renderedSearch === doc.defaultView?.location.search) return false;
    toolbar.replaceChildren(...makeCheckToolbar().childNodes);
    return true;
  }
  return { host, toolbar, render: renderCheckGroups, restoreFilters };
}
