import { inspectedRows, rememberView } from "./selection";

export { Fragment, h } from "./dom";
export { bootPage, stageMain, startLive } from "./live";
export { pageTitle, countLabel } from "./shell";
export { arrange, listFilters, mountPage, rowToggle } from "./controls";
export { age, localizeReports, relativeLabel, exactTime, reportTable, reportCount, setText, setCount } from "./tables";

// Each reporting record owns a summary row and a detail row in the same tbody.
// Keep the visible interaction in view if a priority change moves the record.
export function rememberReports(host: Element, fallback: string) {
  const restoreView = rememberView(host, fallback);
  const doc = host.ownerDocument;
  const visible = inspectedRows(host, "[data-owner]");
  const selection = doc.getSelection();
  const item = selection && !selection.isCollapsed ? selection.anchorNode?.parentElement : doc.activeElement;
  const before = item && host.contains(item) && item.closest("summary,tr") ? item.getBoundingClientRect() : null;
  return {
    visible,
    restore: () => {
      restoreView();
      if (!item || !before || before.bottom <= 0 || before.top >= window.innerHeight) return;
      const after = item.getBoundingClientRect();
      if (after.height && (after.top < 0 || after.bottom > window.innerHeight))
        window.scrollBy(0, after.top - before.top);
    },
  };
}
