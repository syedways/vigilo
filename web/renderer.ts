import { rememberView } from "./selection";

export { Fragment, h } from "./dom";
export { bootPage, stageMain, startLive } from "./live";
export { pageTitle, countLabel } from "./shell";
export { arrange, listFilters, mountPage, rowToggle } from "./controls";
export { age, localizeReports, relativeLabel, exactTime, reportTable, reportCount, setText, setCount } from "./tables";

// Each reporting record owns a summary row and a detail row in the same tbody.
// Keep the visible interaction in view if a priority change moves the record.
export function rememberReports(host: Element, fallback: string) {
  const restore = rememberView(host, fallback);
  const doc = host.ownerDocument;
  const active = doc.activeElement;
  const owner = active && host.contains(active) && active.closest<HTMLElement>("[data-owner]")?.dataset.owner;
  const selection = doc.getSelection();
  const item = selection && !selection.isCollapsed ? selection.anchorNode?.parentElement : active;
  const before = item && host.contains(item) && item.closest("summary,tr") ? item.getBoundingClientRect() : null;
  return () => {
    restore(
      owner
        ? () => {
            const row = host.querySelector<HTMLElement>('tbody[data-owner="' + CSS.escape(owner) + '"]');
            const details = row?.closest("details");
            if (details) details.open = true;
            const target = row?.hidden
              ? row.closest(".table-scroll")?.nextElementSibling
              : row?.querySelector(active.matches("a") ? "a" : ".row-toggle");
            (target instanceof HTMLElement ? target : doc.querySelector<HTMLElement>(fallback))?.focus({
              preventScroll: true,
            });
          }
        : undefined,
    );
    if (!item || !before || before.bottom <= 0 || before.top >= window.innerHeight) return;
    const after = item.getBoundingClientRect();
    if (after.height && (after.top < 0 || after.bottom > window.innerHeight))
      window.scrollBy(0, after.top - before.top);
  };
}
