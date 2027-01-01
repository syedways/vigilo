import { inspectedRows, rememberView } from "./selection";

export { Fragment, h } from "./dom";
export { bootPage, stageMain, startLive } from "./live";
export { arrange, listFilters, mountPage, rowToggle } from "./controls";
export {
  age,
  localizeReports,
  relativeLabel,
  exactTime,
  reportTable,
  reportTotals,
  reportCount,
  setText,
  setCount,
} from "./tables";

// Each reporting record owns a summary row and a detail row in the same tbody.
// Keep the visible interaction in view if a priority change moves the record.
export function rememberReports(host: Element, fallback: string) {
  const restoreView = rememberView(host, fallback);
  const doc = host.ownerDocument;
  const visible = inspectedRows(host, "[data-owner]");
  function position() {
    const selection = doc.getSelection();
    const anchor = selection && !selection.isCollapsed ? selection.anchorNode : null;
    const item = anchor ? (anchor instanceof Element ? anchor : anchor.parentElement) : doc.activeElement;
    if (item && host.contains(item) && item.closest("summary,tr")) return item.getBoundingClientRect();
  }
  const before = position();
  return {
    visible,
    restore: () => {
      restoreView();
      if (!before || before.bottom <= 0 || before.top >= window.innerHeight) return;
      // The first live snapshot replaces the server-rendered target.
      const after = position();
      if (after?.height && (after.top < 0 || after.bottom > window.innerHeight))
        window.scrollBy(0, after.top - before.top);
    },
  };
}
