/** @jsxRuntime automatic */
/** @jsxImportSource preact */
import { render, type ComponentChildren } from "preact";
import { localTime, relativeTime } from "./time";

export { render };

export const checkIcons = {
  forest: "m8 4-5 8h2l-4 6h14l-4-6h2Zm7 10h8l-4-6h1.5L17 2l-4 6h2l-1 1m-6 9v4m9-8v5",
  http: "M2.6 12a9.4 9.4 0 1 1 18.8 0 9.4 9.4 0 1 1-18.8 0ZM2.7 12h18.6M12 2.6c5.5 4 5.5 14.8 0 18.8-5.5-4-5.5-14.8 0-18.8Z",
  tcp: "m14 5 5 5M10 9l5 5m-3-7 5 5M9 12l-4 4v3h3l4-4m5-12 4 4m-9 9 8-8-4-4-8 8Z",
  reported: "M2.6 12a9.4 9.4 0 1 1 18.8 0 9.4 9.4 0 1 1-18.8 0ZM12 6.5V12l4.2 2.5",
};
export const sourceIcon = "M3 3h18v7H3zM3 14h18v7H3zM6.5 6.5h.35M6.5 17.5h.35";
export const agentIcon =
  "M9.5 12a2.5 2.5 0 1 1 5 0 2.5 2.5 0 1 1-5 0M6.8 7a7 7 0 0 0 0 10M17.2 7a7 7 0 0 1 0 10M4 4a11 11 0 0 0 0 16M20 4a11 11 0 0 1 0 16";

export function Icon({ path }: { path: string }) {
  return (
    <svg
      class="icon"
      aria-hidden="true"
      width="19"
      height="19"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round">
      <path d={path} />
    </svg>
  );
}

export function Stamp({ ms }: { ms: number | null }) {
  if (ms === null) return "—";
  const exact = localTime(ms);
  return (
    <details class="stamp">
      <summary>
        <time dateTime={new Date(ms).toISOString()} title={exact} data-relative={ms}>
          {relativeTime(ms)}
        </time>
      </summary>
      <small>{exact}</small>
    </details>
  );
}

export function Table<T>({
  columns,
  rows,
  id,
  expanded,
  attention,
  row,
  refresh,
  focus,
}: {
  columns: string[];
  rows: T[];
  id: string;
  expanded: Set<string>;
  attention: (item: T) => boolean;
  row: (item: T, hidden: boolean) => ComponentChildren;
  refresh: () => void;
  focus?: string;
}) {
  const open = expanded.has(id);
  const extra = rows.slice(10).filter(attention).length;
  return (
    <>
      <div class="table-scroll" data-focus={focus} tabIndex={focus ? 0 : undefined}>
        <table class="records">
          <thead>
            <tr>
              {columns.map((column) => (
                <th scope="col" data-label={column} key={column}>
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>{rows.map((item, index) => row(item, !open && index >= 10))}</tbody>
        </table>
      </div>
      {rows.length > 10 && (
        <button
          class="show-more"
          type="button"
          id={"more-" + encodeURIComponent(id)}
          data-focus={"more:" + id}
          aria-expanded={open}
          onClick={(event) => {
            if (open) {
              if (event.currentTarget.previousElementSibling?.contains(document.activeElement))
                event.currentTarget.focus({ preventScroll: true });
              expanded.delete(id);
            } else expanded.add(id);
            refresh();
          }}>
          {open
            ? "Show less"
            : extra
              ? `Show more (${extra} ${extra === 1 ? "needs" : "need"} attention)`
              : "Show more"}
        </button>
      )}
    </>
  );
}
