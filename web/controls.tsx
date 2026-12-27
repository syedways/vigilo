/** @jsxRuntime classic */
/** @jsx h */
import { type Child, h } from "./dom";
import { shortTime } from "./time";

export function viewParams(doc: Document) {
  return new URLSearchParams(doc.defaultView?.location.search);
}

export function setFilter(doc: Document, key: string, value: string) {
  const win = doc.defaultView;
  if (!win) return;
  const url = new URL(win.location.href);
  if (value) url.searchParams.set(key, value);
  else url.searchParams.delete(key);
  win.history.replaceState(win.history.state, "", url);
}

// A check's source stays selectable when its latest observation changes.
// Incidents restore focus by ID instead of the check's data-focus key.
export function sourceLink(source: string, id?: string) {
  if (source === "server") return id ? "Vigilo server" : <span data-version="">Vigilo server</span>;
  const focus = id ? { id } : { "data-focus": "source", "data-version": "" };
  return (
    <a {...focus} href={"/sources?q=" + encodeURIComponent(source)}>
      {source}
    </a>
  );
}

export function statusFilter<T extends string>(params: URLSearchParams, options: readonly T[]): T | "all" {
  return options.find((key) => key === params.get("status")) ?? "all";
}

// Keep the full snapshot available for filtering and keyboard focus on refresh.
export function limitList(
  list: Element,
  expanded: Set<string>,
  key: string,
  newestLast = false,
  keepVisible?: ReadonlySet<string>,
) {
  if (list.children.length <= 10) return;
  const rows = Array.from(list.children);
  const extra = newestLast ? rows.slice(0, -10) : rows.slice(10);
  if (
    keepVisible &&
    extra.some((item) => Array.from(item.querySelectorAll("[id]")).some((node) => keepVisible.has(node.id)))
  )
    expanded.add(key);
  const button = (
    <button type="button" class="show-more" id={"more-" + encodeURIComponent(key)} data-focus={"more:" + key} />
  );

  function update() {
    const open = expanded.has(key);
    const hiddenAlerts = extra.filter(
      (item) => item.hasAttribute("data-attention") || item.querySelector("[data-attempt-error]"),
    ).length;
    for (const item of extra) item.toggleAttribute("hidden", !open);
    button.textContent = open
      ? "Show less"
      : hiddenAlerts > 0
        ? `Show more (${hiddenAlerts} ${hiddenAlerts === 1 ? "needs" : "need"} attention)`
        : "Show more";
    button.setAttribute("aria-expanded", String(open));
  }
  list.addEventListener("attemptstatus", update);
  button.addEventListener("click", () => {
    if (expanded.has(key)) expanded.delete(key);
    else expanded.add(key);
    update();
  });
  update();
  (list.closest(".table-scroll") ?? list).after(button);
}

type FilterOption<T extends string> = [value: T, label: string, count?: HTMLElement];

export function ToggleGroup<T extends string>(props: {
  label: string;
  options: readonly FilterOption<T>[];
  selected: T;
  onChange: (value: T) => void;
}) {
  const buttons = props.options.map(([value, label, count]) => (
    <button
      type="button"
      data-focus={value}
      aria-pressed={String(value === props.selected)}
      onClick={(event) => {
        const active = event.currentTarget;
        if (active.getAttribute("aria-pressed") === "true") return;
        for (const button of buttons) button.setAttribute("aria-pressed", String(button === active));
        props.onChange(value);
      }}>
      {label}
      {count && [" ", count]}
    </button>
  ));
  return (
    <div class="filter-group flow" role="group" aria-label={props.label}>
      {buttons}
    </div>
  );
}

// Keep the full date and UTC offset available on touch and keyboard, without
// introducing an extra focus stop for each sample in a long history.
export function expandRow(button: Element | null | undefined, expanded = true) {
  if (!button) return;
  button.setAttribute("aria-expanded", String(expanded));
  for (const stamp of button.closest("tr")?.querySelectorAll<HTMLTimeElement>("time:not([data-relative])") ?? []) {
    const text = expanded ? stamp.title : shortTime(Date.parse(stamp.dateTime));
    if (stamp.textContent !== text) stamp.textContent = text;
  }
}

export const OPEN_ROW = ".row-toggle[aria-expanded=true]";

// Both the DOM and Preact tables use the same in-row disclosure.
export function rowToggle(owner: string, name: string) {
  return {
    type: "button",
    class: "row-toggle",
    "data-focus": "fields:" + owner,
    "aria-expanded": "false",
    "aria-label": "Details for " + name,
    onClick: ({ currentTarget }: { currentTarget: Element }) =>
      expandRow(currentTarget, !currentTarget.matches(OPEN_ROW)),
  } as const;
}

export function DataTable({ columns, children }: { columns: string[]; children?: Child }) {
  return (
    <table class="records">
      <thead>
        <tr>
          {columns.map((title) => (
            <th scope="col" data-label={title}>
              {title}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>{children}</tbody>
    </table>
  );
}

export function FilterToolbar<T extends string>(props: {
  id: string;
  placeholder: string;
  label: string;
  groupLabel: string;
  options: readonly FilterOption<T>[];
  initialFilter: T;
  search: string;
  onSearch: (query: string) => void;
  onFilter: (next: T) => void;
  extra?: JSX.Element | JSX.Element[];
}) {
  return (
    <div class="toolbar">
      <label class="sr-only" for={props.id}>
        {props.label}
      </label>
      <input
        id={props.id}
        type="search"
        value={props.search}
        placeholder={props.placeholder}
        autocomplete="off"
        onInput={(e: Event & { currentTarget: HTMLInputElement }) => props.onSearch(e.currentTarget.value)}
      />
      {props.extra}
      <ToggleGroup
        label={props.groupLabel}
        options={props.options}
        selected={props.initialFilter}
        onChange={props.onFilter}
      />
    </div>
  );
}

export function mountPage(main: HTMLElement, ...nodes: Element[]) {
  const anchor = main.querySelector(".table-scroll") ?? main.querySelector("p");
  if (anchor) anchor.replaceWith(...nodes);
  else main.append(...nodes);
}

export function listFilters<T extends string>(
  doc: Document,
  props: Pick<Parameters<typeof FilterToolbar<T>>[0], "id" | "label" | "placeholder" | "groupLabel" | "options">,
  render: () => void,
) {
  function read() {
    const params = viewParams(doc);
    const filter = props.options.find(([key]) => key === params.get("status")) ?? props.options[0]!;
    return { query: params.get("q") ?? "", filter: filter[0] };
  }
  const state = read();
  function controls() {
    return (
      <FilterToolbar
        {...props}
        search={state.query}
        initialFilter={state.filter}
        onSearch={(value) => {
          state.query = value;
          setFilter(doc, "q", value);
          render();
        }}
        onFilter={(value) => {
          state.filter = value;
          setFilter(doc, "status", value === "all" ? "" : value);
          render();
        }}
      />
    );
  }
  const toolbar = controls();
  function popstate() {
    const next = read();
    if (next.query === state.query && next.filter === state.filter) return;
    Object.assign(state, next);
    toolbar.replaceChildren(...controls().childNodes);
    if (toolbar.isConnected) render();
  }
  return { state, toolbar, popstate };
}
