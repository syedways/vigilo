/** @jsxRuntime classic */
/** @jsx h */
import { expandRow, setFilter, statusFilter, viewParams, FilterToolbar, ToggleGroup } from "./controls";
import { h } from "./dom";
import { rememberView } from "./selection";
import { renderGroups } from "./groups";
import { recentResults } from "./trends";
import {
  type CheckFilter,
  type CheckInfo,
  type Sample,
  type GroupMode,
  type SortOrder,
  sortOrder,
  type ServerInfo,
  STATUS_GROUP_ORDER,
  configuredGroups,
  GROUP_TITLES,
} from "./model";

export interface Inventory {
  checks: CheckInfo[];
  server?: ServerInfo;
  selection?: { id: string; samples?: Sample[] };
}

// A focused check link may move to a collapsed healthy group. A time
// disclosure below the limit falls back to the control that reveals it.
export function rememberInventory(doc: Document, host: Element, fallback?: string) {
  const restore = rememberView(host, fallback);
  const active = doc.activeElement;
  const row = active && host.contains(active) && active.closest("tr");
  const owner = row && row.dataset.owner;
  const column = active?.closest("td")?.cellIndex;
  const external = active?.closest("[data-check-ext]");
  const toggle = row && active.matches(".row-toggle");
  const check = row && (toggle || active.closest("a")) && row.dataset.checkId;
  function focus() {
    const current = host.querySelector<HTMLTableRowElement>(`tr[data-owner="${CSS.escape(owner || "")}"]`);
    const group = current?.closest("details");
    if (group && check) group.open = true;
    // The server renders the target link inline. Reveal it before restoring focus.
    if (external) expandRow(current?.querySelector(".row-toggle"));
    const target = current?.hidden
      ? current.closest(".table-scroll")?.nextElementSibling
      : (toggle && current?.querySelector(".row-toggle")) ||
        (column !== undefined && current?.cells[column]?.querySelector("summary")) ||
        (external && current?.querySelector("[data-check-ext] a")) ||
        current?.querySelector("a") ||
        current;
    if (target instanceof HTMLElement) target.focus({ preventScroll: true });
    else doc.querySelector<HTMLElement>(fallback ?? "#check-search")?.focus();
  }
  return { check, restore: () => restore(owner ? focus : undefined) };
}

export function inventory(
  doc: Document,
  state: Inventory,
  select?: (id: string, href: string) => void,
  onRender?: (params: URLSearchParams) => void,
) {
  let sort: SortOrder;
  const expanded = new Set<string>();
  let query: string;
  let checkFilter: CheckFilter;
  let groupFilter: string;
  let groupMode: GroupMode;
  let syncGroupSelect: (groups: ReturnType<typeof configuredGroups>) => void;
  const host = <div data-vigilo-groups="" />;
  const recent = recentResults(host, state, renderCheckGroups);

  let renderedSearch: string | undefined;
  let search: URLSearchParams;
  function checkHref(id: string) {
    search.set("check", id);
    return `/checks?${search}`;
  }
  function renderCheckGroups(initial?: string) {
    const groups = configuredGroups(state.checks);
    syncGroupSelect(groups);
    renderedSearch = doc.defaultView?.location.search;
    search = select ? viewParams(doc) : new URLSearchParams();
    if (select) {
      onRender?.(new URLSearchParams(search));
      for (const link of doc.querySelectorAll<HTMLAnchorElement>(".guest-details a"))
        link.href = checkHref(link.dataset.check!);
    }
    const toolbarHidden = toolbar.toggleAttribute(
      "hidden",
      !state.checks.length && !query && checkFilter === "all" && !toolbar.contains(doc.activeElement),
    );
    const { check, restore } = rememberInventory(doc, host, toolbarHidden ? "main" : undefined);
    renderGroups(host, state, recent, groups, expanded, renderCheckGroups, checkHref, select, {
      focused: initial || check || "",
      query,
      status: checkFilter,
      group: groupFilter,
      mode: groupMode,
      sort,
    });
    restore();
    recent.sync();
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
    groupSelectEl.className = "max-w-[min(100%,13rem)] phone:max-w-full";
    groupSelectEl.setAttribute("aria-label", "Filter checks by configured group");
    groupSelectEl.hidden = true;
    groupSelectEl.addEventListener("change", () => {
      groupFilter = groupSelectEl.value || "all";
      setFilter(doc, "group", groupFilter === "all" ? "" : groupFilter);
      renderCheckGroups();
    });
    let lastGroupSig = "";

    syncGroupSelect = (groups) => {
      if (groupFilter !== "all" && !groups.some((g) => g.key === groupFilter)) {
        groupFilter = "all";
        setFilter(doc, "group", "");
      }
      const hideFilter = groups.length < 2 && groupFilter === "all";
      if (hideFilter && doc.activeElement === groupSelectEl) doc.getElementById("check-search")?.focus();
      groupSelectEl.hidden = hideFilter;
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
  return { host, toolbar, recent, render: renderCheckGroups, restoreFilters };
}
