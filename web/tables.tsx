/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { h, Fragment, render, type ComponentChildren } from "preact";
import { localTime, relativeTime } from "./renderer";

export { render };

export function Stamp({ ms }: { ms: number | null }) {
  if (ms === null) return "—";
  return (
    <time dateTime={new Date(ms).toISOString()} title={localTime(ms)} data-relative={ms}>
      {relativeTime(ms)}
    </time>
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
}: {
  columns: string[];
  rows: T[];
  id: string;
  expanded: Set<string>;
  attention: (item: T) => boolean;
  row: (item: T, hidden: boolean) => ComponentChildren;
  refresh: () => void;
}) {
  const open = expanded.has(id);
  const extra = rows.slice(10).filter(attention).length;
  const more = "Show " + (rows.length - 10) + " more";
  return (
    <>
      <div class="table-scroll">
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
          {open ? "Show less" : extra ? `${more} (${extra} ${extra === 1 ? "needs" : "need"} attention)` : more}
        </button>
      )}
    </>
  );
}
