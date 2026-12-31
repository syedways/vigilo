import { rememberInventory } from "./row-focus";

export { Fragment, h } from "./dom";
export { bootPage, currentSearch, stageMain, startLive } from "./live";
export { countLabel, pageTitle } from "./shell";
export { localizeTimes, localTime, relative, relativeTime } from "./time";
export { listFilters, mountPage, rowToggle } from "./controls";

// Live priority changes can move an open source or machine by many screens.
// Follow a visible interaction, leaving the reader free to scroll elsewhere.
export function rememberReports(host: Element, fallback: string) {
  const { restore } = rememberInventory(host, fallback);
  const doc = host.ownerDocument;
  const selection = doc.getSelection();
  const item = selection && !selection.isCollapsed ? selection.anchorNode?.parentElement : doc.activeElement;
  if (!item || !host.contains(item) || !item.closest("summary,tr")) return restore;
  const before = item.getBoundingClientRect();
  if (before.bottom <= 0 || before.top >= window.innerHeight) return restore;
  return () => {
    restore();
    const after = item.getBoundingClientRect();
    if (after.height && (after.top < 0 || after.bottom > window.innerHeight))
      window.scrollBy(0, after.top - before.top);
  };
}
