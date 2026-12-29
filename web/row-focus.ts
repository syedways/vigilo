import { expandRow } from "./disclosure";
import { rememberView } from "./selection";

// A focused check link may move to a collapsed healthy group. A time
// disclosure below the limit falls back to the control that reveals it.
export function rememberInventory(host: Element, fallback?: string) {
  const doc = host.ownerDocument;
  const restore = rememberView(host, fallback);
  const active = doc.activeElement;
  const row = active && host.contains(active) && active.closest("tr");
  const owner = row && row.dataset.owner;
  const column = active?.closest("td")?.cellIndex;
  const external = active?.closest("[data-check-ext]");
  const toggle = row && active.matches(".row-toggle");
  const check = row && (toggle || active.closest("a")) && row.dataset.checkId;
  function focus() {
    const current = host.querySelector<HTMLTableRowElement>(`tr[data-owner="${CSS.escape(owner || "")}"]`);
    const group = current?.closest("details");
    if (group && check) group.open = true;
    // The server renders the target link inline. Reveal it before restoring focus.
    if (external) expandRow(current?.querySelector(".row-toggle"));
    const target = current?.hidden
      ? current.closest(".table-scroll")?.nextElementSibling
      : (toggle && current?.querySelector(".row-toggle")) ||
        (column !== undefined && current?.cells[column]?.querySelector("summary")) ||
        (external && current?.querySelector("[data-check-ext] a")) ||
        current?.querySelector("a") ||
        current;
    if (target instanceof HTMLElement) target.focus({ preventScroll: true });
    else doc.querySelector<HTMLElement>(fallback ?? "#check-search")?.focus();
  }
  return { check, restore: () => restore(owner ? focus : undefined) };
}
