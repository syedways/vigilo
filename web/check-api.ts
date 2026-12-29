import type { Load } from "./connection";
import { type CheckDetail, HISTORY_PAGE_SIZE, historyFor, isDetail, isStatus } from "./model";

export function readSummary(load: Load) {
  return load("/api/v1/status?view=summary", isStatus);
}

function historyPath(detail: string) {
  return detail + "/history?limit=" + HISTORY_PAGE_SIZE;
}

function checkPath(id: string) {
  return "/api/v1/checks/" + encodeURIComponent(id);
}

export function readChecks(load: Load, id: string) {
  const detail = checkPath(id);
  // A check can disappear between reads. Keep 404 separate from
  // other failures here. Following an older cursor always requires a page.
  return Promise.all([
    readSummary(load),
    id ? load(detail, (body): body is CheckDetail => isDetail(body) && body.id === id, 404) : null,
    id ? load(historyPath(detail), historyFor(id), 404) : null,
  ]);
}

export function readOlderHistory(load: Load, id: string, cursor: string) {
  return load(historyPath(checkPath(id)) + "&cursor=" + encodeURIComponent(cursor), historyFor(id));
}
