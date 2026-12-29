/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { h, Fragment, render, type ComponentChildren } from "preact";
import { localTime, relativeTime } from "./time";

export { render };

import { agentIcon, sourceIcon } from "./icons";
export { agentIcon, sourceIcon };

export function Icon({ path }: { path: string }) {
  return (
    <svg class="icon" aria-hidden="true" viewBox="0 0 24 24">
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
  labelledBy,
  rows,
  id,
  expanded,
  attention,
  row,
  refresh,
  focus,
}: {
  columns: string[];
  labelledBy?: string;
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
        <table class="records" aria-labelledby={labelledBy}>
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
