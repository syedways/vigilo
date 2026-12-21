/** @jsxRuntime classic */
/** @jsx h */
import { type Child, h } from "./dom";

export function ToggleGroup<T extends string>(props: {
  label: string;
  options: readonly [T, string][];
  selected: T;
  onChange: (value: T) => void;
}) {
  const buttons = props.options.map(([value, label]) => (
    <button
      type="button"
      aria-pressed={String(value === props.selected)}
      onClick={(event) => {
        const active = event.currentTarget;
        if (active.getAttribute("aria-pressed") === "true") return;
        for (const button of buttons) button.setAttribute("aria-pressed", String(button === active));
        props.onChange(value);
      }}>
      {label}
    </button>
  ));
  return (
    <div class="filter-group" role="group" aria-label={props.label}>
      {buttons}
    </div>
  );
}

export function DataTable({ columns, children }: { columns: string[]; children?: Child }) {
  return (
    <div class="table-scroll">
      <table>
        <thead>
          <tr>
            {columns.map((title) => (
              <th scope="col">{title}</th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

export function FilterToolbar<T extends string>(props: {
  id: string;
  placeholder: string;
  label: string;
  groupLabel: string;
  options: readonly [T, string][];
  initialFilter: T;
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
