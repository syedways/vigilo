/** @jsxRuntime classic */
/** @jsx h */
import { type Child, h } from "./dom";
import { currentHref, currentSearch } from "./live";
import type { Tone } from "./model";
export { rowToggle } from "./disclosure";

export function pill(text: string, tone?: Tone) {
  return tone ? (
    <span class="pill" data-tone={tone}>
      {text}
    </span>
  ) : (
    text
  );
}

export function setText(node: Element, text: string) {
  if (node.textContent !== text) node.textContent = text;
}

export function setCount(node: HTMLElement, n: number, tone?: string) {
  setText(node, String(n));
  if (n && tone) node.dataset.tone = tone;
  else delete node.dataset.tone;
}

export function detailId(doc: Document) {
  return new URL(currentHref(doc)).pathname.split("/")[2] ?? "";
}

export function viewParams(doc: Document) {
  return new URLSearchParams(currentSearch(doc));
}

export function setFilter(doc: Document, key: string, value: string) {
  const win = doc.defaultView;
  if (!win) return;
  const url = new URL(win.location.href);
  if (value) url.searchParams.set(key, value);
  else url.searchParams.delete(key);
  win.history.replaceState(win.history.state, "", url);
}

export function clearFilters(doc: Document, search: string, keys: string[], restore: () => void) {
  return (
    <button
      type="button"
      id="clear-filters"
      onClick={() => {
        const win = doc.defaultView;
        if (!win) return;
        const url = new URL(win.location.href);
        for (const key of keys) url.searchParams.delete(key);
        win.history.replaceState(win.history.state, "", url);
        restore();
        const input = doc.getElementById(search);
        (input?.closest("[hidden]") ? doc.querySelector<HTMLElement>("main") : input)?.focus();
      }}>
      Clear filters
    </button>
  );
}

export function sourceName(source: string) {
  return source === "server" ? "Vigilo server" : source;
}

export function sourceHref(source: string) {
  return "/reporting/sources?source=" + source;
}

// A check's source stays selectable when its latest observation changes.
// Incidents restore focus by ID instead of the check's data-focus key.
export function sourceLink(source: string, id?: string) {
  const label = sourceName(source);
  if (source === "server") return id ? label : <span data-version="">{label}</span>;
  const focus = id ? { id } : { "data-focus": "source", "data-version": "" };
  return (
    <a {...focus} href={sourceHref(source)}>
      {source}
    </a>
  );
}

export function statusFilter<T extends string>(params: URLSearchParams, options: readonly T[]): T | "all" {
  return options.find((key) => key === params.get("status")) ?? "all";
}

// reattaching even the same link between pointerdown and pointerup cancels
// native clicks. leave surviving siblings connected when other rows move.
export function arrange(parent: Element, children: Element[]) {
  const previous = Array.from(parent.children);
  const keep = new Set(children);
  for (const child of previous) if (!keep.has(child)) child.remove();
  let next = parent.firstElementChild;
  for (const [index, child] of children.entries()) {
    // earlier insertions can temporarily shift a row that keeps its index.
    if (child === next || child === previous[index]) next = child.nextElementSibling;
    else parent.insertBefore(child, next);
  }
}

// Keep the full snapshot available for filtering and keyboard focus on refresh.
export function limitList(
  list: Element,
  expanded: Set<string>,
  key: string,
  keepVisible: ReadonlySet<string>,
  newestLast = false,
  visibilityChanged?: () => void,
) {
  if (list.children.length <= 10) return;
  function extraRows() {
    const rows = Array.from(list.children);
    return newestLast ? rows.slice(0, -10) : rows.slice(10);
  }
  if (keepVisible.size && extraRows().some((item) => keepVisible.has(item.getAttribute("data-owner") ?? "")))
    expanded.add(key);
  const button = (
    <button type="button" class="show-more" id={"more-" + encodeURIComponent(key)} data-focus={"more:" + key} />
  );

  function update() {
    const extra = extraRows();
    if (!extra.length) {
      button.remove();
      return;
    }
    if (!button.parentNode) (list.closest(".table-scroll") ?? list).after(button);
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
    if (expanded.has(key)) {
      if (list.contains(document.activeElement)) button.focus({ preventScroll: true });
      expanded.delete(key);
    } else expanded.add(key);
    update();
    visibilityChanged?.();
  });
  update();
  return update;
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

export function tableHead(columns: string[]) {
  return columns.map((title) => (
    <th scope="col" data-label={title}>
      {title}
    </th>
  ));
}

export function DataTable({
  columns,
  children,
  labelledBy,
  records = true,
}: {
  columns: string[];
  children?: Child;
  labelledBy?: string;
  records?: boolean;
}) {
  return (
    <table class={records ? "records" : undefined} aria-labelledby={labelledBy}>
      <thead>
        <tr>{tableHead(columns)}</tr>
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
  props: Pick<Parameters<typeof FilterToolbar<T>>[0], "id" | "label" | "placeholder" | "groupLabel" | "options"> & {
    sources?: boolean;
  },
  render: () => void,
) {
  function read() {
    const params = viewParams(doc);
    const filter = props.options.find(([key]) => key === params.get("status")) ?? props.options[0]!;
    return {
      query: params.get("q") ?? "",
      filter: filter[0],
      source: props.sources ? (params.get("source") ?? "") : "",
    };
  }
  const state = read();
  const clear = clearFilters(doc, props.id, props.sources ? ["q", "status", "source"] : ["q", "status"], popstate);
  function update() {
    clear.toggleAttribute("hidden", !state.source && !state.query && state.filter === "all");
    if (toolbar.isConnected) render();
  }
  function controls() {
    return (
      <FilterToolbar
        {...props}
        extra={state.source ? [<span>Source {state.source}</span>, clear] : clear}
        search={state.query}
        initialFilter={state.filter}
        onSearch={(value) => {
          state.query = value;
          setFilter(doc, "q", value);
          update();
        }}
        onFilter={(value) => {
          state.filter = value;
          setFilter(doc, "status", value === "all" ? "" : value);
          update();
        }}
      />
    );
  }
  const toolbar = controls();
  update();
  function popstate() {
    const next = read();
    if (next.source === state.source && next.query === state.query && next.filter === state.filter) return;
    Object.assign(state, next);
    toolbar.replaceChildren(...controls().childNodes);
    update();
  }
  return { state, toolbar, popstate };
}
