/** @jsxRuntime classic */
/** @jsx h */
import { clearFilters, setFilter, statusFilter, viewParams, FilterToolbar, ToggleGroup } from "./controls";
import { h } from "./dom";
import { currentSearch } from "./live";
import { rememberInventory } from "./row-focus";
import { groupRenderer } from "./groups";
import { recentResults } from "./trends";
import {
  type CheckFilter,
  type Inventory,
  type GroupMode,
  type SortOrder,
  sortOrder,
  STATUS_GROUP_ORDER,
  configuredGroups,
  GROUP_TITLES,
} from "./model";

export function inventory(
  doc: Document,
  state: Inventory,
  select?: (id: string, href: string) => void,
  onRender?: (params: URLSearchParams) => void,
) {
  let sort: SortOrder;
  let query: string;
  let checkFilter: CheckFilter;
  let groupFilter: string;
  let groupMode: GroupMode;
  let syncGroupSelect: (groups: ReturnType<typeof configuredGroups>) => void;
  const clear = clearFilters(doc, "check-search", ["q", "status", "group"], () => {
    restoreFilters();
    renderCheckGroups();
  });
  const host = <div data-vigilo-groups="" />;
  const recent = recentResults(host, state, renderCheckGroups, (ids) => renderer.updateTrends(host, ids));
  const renderer = groupRenderer(state, recent, checkHref, select);

  let renderedSearch: string | undefined;
  let search: URLSearchParams;
  function checkHref(id: string) {
    search.set("check", id);
    return `/checks?${search}`;
  }
  function renderCheckGroups(initial?: string) {
    const groups = configuredGroups(state.checks);
    syncGroupSelect(groups);
    renderedSearch = currentSearch(doc);
    search = viewParams(doc);
    if (!select) {
      // Only carry inventory settings into Checks.
      search = new URLSearchParams([...search].filter(([key]) => ["q", "status", "group", "by", "sort"].includes(key)));
    }
    if (select) {
      onRender?.(new URLSearchParams(search));
      for (const link of doc.querySelectorAll<HTMLAnchorElement>(".guest-details a"))
        link.href = checkHref(link.dataset.check!);
    }
    clear.toggleAttribute("hidden", !query && checkFilter === "all" && groupFilter === "all");
    const toolbarHidden = toolbar.toggleAttribute(
      "hidden",
      !state.checks.length && !query && checkFilter === "all" && !toolbar.contains(doc.activeElement),
    );
    const { check, restore } = rememberInventory(host, toolbarHidden ? "main" : undefined);
    renderer.renderGroups(host, groups, {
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
    renderedSearch = currentSearch(doc);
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
      clear,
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
