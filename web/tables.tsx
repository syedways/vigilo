/** @jsxRuntime classic */
/** @jsx h */
import { h } from "./dom";
import { arrange } from "./controls";
import { countLabel } from "./shell";
import { localTime, localizeTimes, relativeTime } from "./time";

export function setText(node: Element, text: string) {
  if (node.textContent !== text) node.textContent = text;
}

export function setCount(node: HTMLElement, n: number, tone?: string) {
  setText(node, String(n));
  if (n && tone) node.dataset.tone = tone;
  else delete node.dataset.tone;
}

export function reportCount(total: number, shown: number, noun: string) {
  return (shown === total ? "" : shown + " of ") + countLabel(total, noun);
}

export function reportTotals(doc: Document, count: string, checks = "") {
  const totals = doc.querySelector(".page-title [role=status]");
  if (totals && totals.textContent !== count + checks)
    totals.replaceChildren(count, <span class="phone:sr-only">{checks}</span>);
}

// The server decides whether a deadline has expired, even across clock rollback.
export function relativeLabel(ms: number, now: number, stamp: HTMLElement) {
  const delta = now - ms;
  const overdue = stamp.hasAttribute("data-overdue");
  if (overdue && delta < 1000) return "Overdue";
  if (!overdue && stamp.hasAttribute("data-due") && delta > -1000) return "Due now";
  // Use the shared compact duration and give deadlines their own direction.
  const value = relativeTime(0, Math.abs(delta), true);
  if (value === "now") return value;
  return overdue ? value + " overdue" : delta > 0 ? value + " ago" : "in " + value;
}

// Keep seconds and the year compact on narrow phones; the footer names the
// zone and each title carries the explicit offset format shared across pages.
const local = new Intl.DateTimeFormat("en-CA", { dateStyle: "short", timeStyle: "medium", hourCycle: "h23" });
export function reportTime(ms: number) {
  return local.format(ms).replace(",", "");
}

export function localizeReports(main: HTMLElement) {
  localizeTimes(main, reportTime);
}

export function exactTime(ms: number | null, empty = "—") {
  if (ms === null) return empty;
  const stamp = document.createElement("time");
  stamp.dateTime = new Date(ms).toISOString();
  stamp.title = localTime(ms);
  stamp.textContent = reportTime(ms);
  return stamp;
}

export function age(ms: number | null, empty = "—", expired?: boolean) {
  const stamp = exactTime(ms, empty);
  if (typeof stamp === "string") return stamp;
  stamp.dataset.relative = String(ms);
  stamp.toggleAttribute("data-due", expired !== undefined);
  stamp.toggleAttribute("data-overdue", !!expired);
  stamp.textContent = relativeLabel(Number(ms), Date.now(), stamp);
  return stamp;
}

type View<T> = (item: T) => JSX.Element;

export function reportTable<T>(
  columns: string[],
  id: string,
  key: (item: T) => string,
  create: (name: string) => View<T>,
  expanded: Set<string>,
  labelledBy?: string,
) {
  const header = (
    <thead>
      <tr>
        {columns.map((label) => (
          <th scope="col" data-label={label}>
            {label}
          </th>
        ))}
      </tr>
    </thead>
  );
  const table = (
    <table class="records report-table" aria-labelledby={labelledBy}>
      {header}
    </table>
  );
  const scroll = (
    <div
      class="table-scroll"
      tabindex={labelledBy ? "0" : undefined}
      data-focus={labelledBy ? "source:" + id : undefined}>
      {table}
    </div>
  );
  const more = (
    <button
      type="button"
      class="show-more"
      data-focus={"more:" + id}
      onClick={() => {
        if (expanded.delete(id)) {
          if (table.contains(document.activeElement)) more.focus({ preventScroll: true });
        } else expanded.add(id);
        limit();
      }}
    />
  );
  let views = new Map<string, View<T>>();
  let rows: JSX.Element[] = [];
  function limit() {
    const open = expanded.has(id);
    const extra = rows.length - 10;
    for (const [index, row] of rows.entries()) row.toggleAttribute("hidden", !open && index >= 10);
    if (extra <= 0) {
      more.remove();
      return;
    }
    if (!more.parentNode) scroll.after(more);
    const alerts = rows.slice(10).filter((row) => row.hasAttribute("data-attention")).length;
    const note = alerts ? " (" + alerts + (alerts === 1 ? " needs" : " need") + " attention)" : "";
    setText(more, open ? "Show less" : "Show " + extra + " more" + note);
    more.setAttribute("aria-expanded", String(open));
  }
  function update(items: T[], visible?: ReadonlySet<string>) {
    const next = new Map<string, View<T>>();
    rows = items.map((item) => {
      const name = key(item);
      const view = views.get(name) ?? create(name);
      next.set(name, view);
      return view(item);
    });
    views = next;
    // A recovered row can move below the cutoff. Keep the investigation visible.
    if (visible?.size && rows.slice(10).some((row) => visible.has(row.dataset.owner!))) expanded.add(id);
    arrange(table, [header, ...rows]);
    limit();
  }
  return { scroll, update };
}
