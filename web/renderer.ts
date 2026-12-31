import { inspectedRows, rememberView } from "./selection";

export { Fragment, h } from "./dom";
export { bootPage, stageMain, startLive } from "./live";
export { arrange, setText, setCount, listFilters, mountPage, rowToggle } from "./controls";
export { age, localizeReports, relativeLabel, exactTime, reportTable, reportTotals, reportCount } from "./tables";

// Each reporting record owns a summary row and a detail row in the same tbody.
export function rememberReports(host: Element, fallback: string) {
  const restoreView = rememberView(host, fallback);
  const visible = inspectedRows(host, "[data-owner]");
  return { visible, restore: restoreView };
}
