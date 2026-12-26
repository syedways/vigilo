import type { Inventory } from "./inventory";
import type { Loader } from "./live";
import { type Bindings, type CheckInfo, type Sample, bindHistory, historyFor } from "./model";
import { mergeHistorySamples, round1, scoredSamples } from "./history";

// Keep only drawing data, never a second copy of the diagnostic history.
function trend(samples: readonly Sample[]) {
  const results = scoredSamples(samples);
  const passed = results.filter((s) => s.outcome === "up");
  const total = results.length;
  const rate = total ? round1((100 * passed.length) / total) + "%" : "—";
  const skipped = samples.length - total;
  const summary = total ? `${passed.length} of ${total} passed` : skipped ? "No pass rate" : "No retained results";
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
export type Trend = ReturnType<typeof trend> & { previous?: boolean };

interface Context {
  loader: Loader;
  known: Bindings;
}

// A delayed report or retention can change history without moving the latest
// observation. Refresh visible windows independently, keeping older work first.
export function recentResults(host: Element, state: Inventory, render: () => void) {
  let limit = 0;
  let context: Context | undefined;
  let poll = 0;
  const cache = new Map<string, { poll: number; value: Trend | null }>();
  const queue = new Set<string>();
  const active = new Map<string, AbortController>();
  let scheduled = false;

  function read(check: CheckInfo) {
    if (state.selection?.id === check.id && state.selection.samples)
      return trend(state.selection.samples.slice(0, limit));
    const entry = cache.get(check.id);
    return entry?.value && entry.poll !== poll ? { ...entry.value, previous: true } : entry?.value;
  }

  async function fetchTrend(id: string, { loader, known }: Context) {
    const started = poll;
    const request = new AbortController();
    active.set(id, request);
    let value: Trend | null = null;
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
      const { samples } = await loader(signal)(
        `/api/v1/checks/${encodeURIComponent(id)}/history?limit=${limit}`,
        historyFor(id),
      );
      signal.throwIfAborted();
      if (samples.length > limit) throw new Error("Invalid history length");
      bindHistory(known, id, samples);
      value = trend(mergeHistorySamples(samples));
    } catch {
      // A failed or timed-out row is retried after the next status update.
    }
    if (request.signal.aborted) return;
    active.delete(id);
    // Keep late evidence visible while queuing a current read behind the other rows.
    cache.set(id, { poll: started, value });
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (context) render();
      });
    }
  }

  function sync() {
    if (!limit || !context) return;
    const visible = new Set<string>();
    for (const row of host.querySelectorAll<HTMLTableRowElement>("tr[data-check-id]:not([hidden])")) {
      const id = row.dataset.checkId!;
      if (id !== state.selection?.id && !row.closest("details:not([open])")) visible.add(id);
    }
    for (const id of queue) if (!visible.has(id)) queue.delete(id);
    for (const [id, request] of active) {
      if (visible.has(id)) continue;
      request.abort();
      active.delete(id);
    }
    for (const id of cache.keys()) if (!visible.has(id)) cache.delete(id);
    for (const id of visible) if (cache.get(id)?.poll !== poll && !active.has(id)) queue.add(id);
    for (const id of queue) {
      if (active.size >= 3) break;
      queue.delete(id);
      void fetchTrend(id, context);
    }
  }

  function cancel() {
    for (const request of active.values()) request.abort();
    active.clear();
    queue.clear();
  }
  host.addEventListener("toggle", sync, true);
  return {
    read,
    sync,
    get limit() {
      return limit;
    },
    choose(size: number) {
      cancel();
      limit = size;
      cache.clear();
      render();
    },
    update(loader: Loader, known: Bindings) {
      context = { loader, known };
      poll++;
    },
    suspend() {
      cancel();
      context = undefined;
    },
    clear() {
      cache.clear();
    },
  };
}
