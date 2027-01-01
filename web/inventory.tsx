/** @jsxRuntime classic */
/** @jsx h */
import { clearFilters, setCount, setFilter, statusFilter, viewParams, FilterToolbar, ToggleGroup } from "./controls";
import { h } from "./dom";
import { currentSearch } from "./live";
import { rememberInventory } from "./row-focus";
import { type GroupActions, groupRenderer } from "./groups";
import { recentResults } from "./trends";
import {
  type CheckFilter,
  type Inventory,
  type GroupMode,
  type SortOrder,
  sortOrder,
  STATUS_GROUP_ORDER,
  configuredGroups,
  checkGroup,
} from "./model";

export function inventory(
  doc: Document,
  state: Inventory,
  actions: GroupActions & { onRender?: (params: URLSearchParams) => void },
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
  const recent = recentResults(host, renderCheckGroups, (ids) => renderer.updateTrends(host, ids));
  const renderer = groupRenderer(state, recent, clear, checkHref, actions);
  const filters: [CheckFilter, string, HTMLElement][] = (
    [
      ["all", "All"],
      ["attention", "Attention"],
      ["pending", "Pending"],
      ["up", "Healthy"],
    ] as const
  ).map((option) => [...option, doc.createElement("strong")]);

  let renderedSearch: string | undefined;
  let search: URLSearchParams;
  function checkHref(id: string) {
    search.set("check", id);
    return `/checks?${search}`;
  }
  function renderCheckGroups(initial?: string) {
    renderedSearch = currentSearch(doc);
    search = viewParams(doc);
    if (!actions.select) {
      // Only carry inventory settings into Checks.
      search = new URLSearchParams([...search].filter(([key]) => ["q", "status", "group", "by", "sort"].includes(key)));
    } else {
      actions.onRender?.(new URLSearchParams(search));
      search.delete("from");
      for (const link of doc.querySelectorAll<HTMLAnchorElement>(".guest-details a"))
        link.href = checkHref(link.dataset.check!);
      if (state.selection?.id) return;
    }
    const groups = configuredGroups(state.checks);
    syncGroupSelect(groups);
    const all = state.checks.length;
    const counts = { all, attention: 0, pending: 0, up: 0 };
    for (const check of state.checks) counts[checkGroup(check)]++;
    for (const [key, , count] of filters)
      setCount(
        count,
        counts[key],
        key === "all" ? undefined : key === "up" ? "ok" : key === "pending" ? "warn" : "bad",
      );
    const empty = !all && !query && checkFilter === "all";
    if (empty && doc.activeElement?.closest("#check-view")) doc.querySelector<HTMLElement>("main")?.focus();
    const toolbarHidden = toolbar.toggleAttribute("hidden", empty && !toolbar.contains(doc.activeElement));
    const { check, restore } = rememberInventory(host, toolbarHidden ? "main" : undefined);
    clear.toggleAttribute("hidden", !query && checkFilter === "all" && groupFilter === "all");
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

    sort = sortOrder(params.get("sort"));
    const options = (
      <div class="flow" id="check-view" hidden>
        <select
          aria-label="Sort checks within each status"
          onChange={(event: Event & { currentTarget: HTMLSelectElement }) => {
            sort = sortOrder(event.currentTarget.value);
            setFilter(doc, "sort", sort === "id" ? "" : sort);
            renderCheckGroups();
          }}>
          <option value="id" selected={sort === "id"}>
            Sort by ID
          </option>
          <option value="name" selected={sort === "name"}>
            Sort by name
          </option>
          <option value="duration" selected={sort === "duration"}>
            Sort by longest duration
          </option>
        </select>
        {groupSelectEl}
        {renderer.windowSelect}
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
        />
      </div>
    );
    const extraControls = [
      <button
        type="button"
        aria-controls="check-view"
        aria-expanded="false"
        onClick={(event) =>
          event.currentTarget.setAttribute("aria-expanded", String(!options.toggleAttribute("hidden")))
        }>
        View options
      </button>,
      options,
    ];

    return (
      <FilterToolbar
        id="check-search"
        placeholder="Name, ID, or group"
        label="Search checks"
        groupLabel="Filter checks by status"
        options={filters}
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
