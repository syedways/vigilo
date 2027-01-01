import { expandRow } from "./disclosure";
import { rememberView } from "./selection";

// A focused check link may move to a collapsed healthy group. A focused row
// below the limit falls back to the control that reveals it.
export function rememberInventory(host: Element, fallback?: string) {
  const doc = host.ownerDocument;
  const restore = rememberView(host, fallback);
  const active = doc.activeElement;
  const row = active && host.contains(active) && active.closest("tr");
  const id = row && row.dataset.checkId;
  const extra = active?.closest("[data-check-ext]")
    ? "[data-check-ext] a"
    : active?.matches("a[data-focus]")
      ? "a[data-focus]"
      : "";
  const toggle = row && active.matches(".row-toggle");
  const check = id && (toggle || active.closest("a")) ? id : "";
  function focus() {
    const current = host.querySelector<HTMLTableRowElement>(`tr[data-check-id="${id}"]`);
    const group = current?.closest("details");
    if (group && check) group.open = true;
    // The server renders secondary links inline. Reveal them before restoring focus.
    if (extra) expandRow(current?.querySelector(".row-toggle"));
    const target = current?.hidden
      ? current.closest(".table-scroll")?.nextElementSibling
      : (toggle && current?.querySelector(".row-toggle")) ||
        (extra && current?.querySelector(extra)) ||
        current?.querySelector("a") ||
        current;
    if (target instanceof HTMLElement) target.focus({ preventScroll: true });
    else doc.querySelector<HTMLElement>(fallback ?? "#check-search")?.focus();
  }
  return { check, restore: () => restore(id ? focus : undefined) };
}
