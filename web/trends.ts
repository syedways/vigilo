import type { Inventory } from "./inventory";
import type { Load } from "./live";
import {
  type CheckInfo,
  type ReportKind,
  type Sample,
  historyFor,
  historyKind,
  mergeHistorySamples,
  round1,
  scoredSamples,
} from "./model";

// Keep only drawing data, never a second copy of the diagnostic history.
function trend(samples: readonly Sample[]) {
  const results = scoredSamples(samples);
  const passed = results.filter((s) => s.outcome === "up");
  const total = results.length;
  const rate = total ? round1((100 * passed.length) / total) + "%" : "—";
  const skipped = samples.length - total;
  const summary = total ? `${passed.length} of ${total} passed` : "No pass rate";
  const label = summary + (skipped ? ` · ${skipped} skipped` : "");
  const durations = passed.map((s) => s.duration_ms);
  const min = durations.length ? Math.min(...durations) : 0;
  const span = durations.length ? Math.max(...durations) - min : 0;
  let up = "",
    down = "",
    line = "";
  for (const [i, sample] of results.entries()) {
    const x = 6 * i + 3;
    if (sample.outcome === "down") {
      down += `M${x} 8v14`;
      continue;
    }
    up += `M${x} 0v22`;
    if (sample.source === "server") {
      const y = span ? round1(19 - (16 * (sample.duration_ms - min)) / span) : 11;
      line += (results[i - 1]?.outcome === "up" ? "L" : "M") + x + " " + y;
    }
  }
  return { rate, label, total, up, down, line };
}
export type Trend = ReturnType<typeof trend>;

interface Snapshot {
  load: Load;
  signal: AbortSignal;
  kinds: ReadonlyMap<string, ReportKind>;
  busy: boolean;
}

// Additional history reads are opt-in and bounded. They share the poll's
// cancellation and permission boundary without holding up live status.
export function recentResults(host: Element, state: Inventory, render: () => void) {
  let limit = 0;
  let current: Snapshot | undefined;
  const cache = new Map<string, { version: string; value: Trend | null }>();
  function version(check: CheckInfo) {
    return JSON.stringify([check.kind, check.latest, current?.kinds.get(check.id)]);
  }
  function read(check: CheckInfo) {
    if (state.selection?.id === check.id && state.selection.samples)
      return trend(state.selection.samples.slice(0, limit));
    const saved = cache.get(check.id);
    return saved?.version === version(check) ? saved.value : undefined;
  }
  function sync() {
    const snapshot = current;
    if (!limit || !snapshot || snapshot.busy || snapshot.signal.aborted) return;
    const visible = new Map(
      Array.from(host.querySelectorAll<HTMLTableRowElement>("tr[data-check-id]:not([hidden])"))
        .filter((row) => !row.closest("details:not([open])"))
        .map((row) => [row.dataset.checkId, row]),
    );
    const pending = state.checks.filter(
      (c) => c.latest && c.id !== state.selection?.id && visible.has(c.id) && !cache.has(c.id),
    );
    if (!pending.length) return;
    const size = limit;
    const { load, signal, kinds } = snapshot;
    snapshot.busy = true;
    const active = () => current === snapshot && !signal.aborted && size === limit;
    const queue = pending.values();
    async function worker() {
      while (active()) {
        const check = queue.next().value;
        if (!check?.latest) return;
        const id = check.id;
        const row = visible.get(id)!;
        if (!host.contains(row) || row.hidden || row.closest("details:not([open])")) continue;
        let value: Trend | null = null;
        try {
          const { samples } = await load(
            `/api/v1/checks/${encodeURIComponent(id)}/history?limit=${size}`,
            historyFor(id),
          );
          if (samples.length > size) throw new Error("Invalid history length");
          historyKind(check.latest.source, kinds.get(id), samples);
          value = trend(mergeHistorySamples(samples));
        } catch {
          // One unavailable history must not hide the latest result or other checks.
        }
        if (active()) cache.set(id, { version: version(check), value });
      }
    }
    void Promise.all(Array.from({ length: Math.min(3, pending.length) }, worker)).then(() => {
      if (signal.aborted) return;
      snapshot.busy = false;
      render();
    });
  }
  host.addEventListener("toggle", sync, true);
  return {
    read,
    sync,
    get limit() {
      return limit;
    },
    choose(size: number) {
      limit = size;
      cache.clear();
      render();
    },
    update(load: Load, signal: AbortSignal, kinds: ReadonlyMap<string, ReportKind>) {
      current = { load, signal, kinds, busy: false };
      if (!limit) return;
      const next = new Set(state.checks.filter((c) => c.id !== state.selection?.id && read(c)).map((c) => c.id));
      for (const id of cache.keys()) if (!next.has(id)) cache.delete(id);
    },
    clear() {
      cache.clear();
      current = undefined;
    },
  };
}
