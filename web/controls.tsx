/** @jsxRuntime classic */
/** @jsx h */
import { h } from "./dom";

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
      onClick={(event: Event) => {
        const active = event.currentTarget as HTMLButtonElement;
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

export function DataTable({ columns, children }: { columns: string[]; children?: unknown }) {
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
