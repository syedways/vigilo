import type { Load } from "./connection";
import { identity } from "./guards";
import { type CheckDetail, HISTORY_PAGE_SIZE, historyFor, isDetail, isStatus } from "./model";
import { readOpen } from "./incident";

export function readSummary(load: Load) {
  // Paging through incidents can outlast the freshness window.
  return load("/api/v1/status?view=summary", isStatus).then((status) => ({
    status,
    receivedAt: Date.now(),
    tick: performance.now(),
    partial: false,
  }));
}

function historyPath(detail: string, limit = HISTORY_PAGE_SIZE) {
  return detail + "/history?limit=" + limit;
}

export function readTrend(load: Load, id: string, limit: number) {
  return load(historyPath(checkPath(id), limit), historyFor(id, limit));
}

function checkPath(id: string) {
  return "/api/v1/checks/" + encodeURIComponent(id);
}

export function readChecks(load: Load, selection: string) {
  const id = identity(selection) ? selection : "";
  const detail = checkPath(id);
  // A check can disappear between reads. Keep 404 separate from
  // other failures here. Following an older cursor always requires a page.
  return Promise.all([
    readSummary(load),
    id ? load(detail, (body): body is CheckDetail => isDetail(body) && body.id === id, 404) : null,
    id ? load(historyPath(detail), historyFor(id), 404) : null,
    readOpen(load),
  ]);
}

export function readOlderHistory(load: Load, id: string, cursor: string) {
  return load(historyPath(checkPath(id)) + "&cursor=" + encodeURIComponent(cursor), historyFor(id));
}
