import type { Inventory } from "./inventory";
import type { Loader } from "./live";
import { type Bindings, type CheckInfo, type Sample, bindHistory, historyFor } from "./model";
import { mergeHistorySamples, round1, scoredSamples } from "./history";

// Keep only drawing data, never a second copy of the diagnostic history.
function trend(samples: readonly Sample[]) {
  const results = scoredSamples(samples);
  const durations = results.filter((s) => s.outcome === "up").map((s) => s.duration_ms);
  const passed = durations.length;
  const total = results.length;
  const rate = total ? round1((100 * passed) / total) + "%" : "—";
  const skipped = samples.length - total;
  const summary = total ? `${passed} of ${total} passed` : skipped ? "No pass rate" : "No retained results";
  const label = summary + (skipped ? ` · ${skipped} skipped` : "");
  const min = passed ? Math.min(...durations) : 0;
  const span = passed ? Math.max(...durations) - min : 0;
  const drawing = { rate, label, total, up: "", down: "", line: "" };
  for (const [i, sample] of results.entries()) {
    const x = 6 * i + 3;
    if (sample.outcome === "down") drawing.down += `M${x} 8v14`;
    else drawing.up += `M${x} 0v22`;
    if (sample.outcome === "up" && sample.source === "server") {
      const y = span ? round1(19 - (16 * (sample.duration_ms - min)) / span) : 11;
      drawing.line += `${results[i - 1]?.outcome === "up" ? "L" : "M"}${x} ${y}`;
    }
  }
  return drawing;
}
export type Trend = ReturnType<typeof trend> & { previous?: boolean };

type Context = { loader: Loader; known: Bindings };

// A delayed report or retention can change history without moving the latest
// observation. Refresh visible windows independently, keeping older work first.
export function recentResults(host: Element, state: Inventory, render: () => void) {
  let limit = 0;
  let context: Context | undefined;
  let poll = 0;
  const cache = new Map<string, { poll: number; value: Trend | null }>();
  // Updating a Map entry in place keeps the active reads at the head of the FIFO.
  const queue = new Map<string, AbortController | undefined>();
  let scheduled = false;

  function read({ id }: CheckInfo): Trend | null | undefined {
    const selected = state.selection;
    if (selected?.id === id && selected.samples) return trend(selected.samples.slice(0, limit));
    const entry = cache.get(id);
    return entry?.value && entry.poll !== poll ? { ...entry.value, previous: true } : entry?.value;
  }

  async function fetchTrend(id: string, { loader, known }: Context) {
    const started = poll;
    const request = new AbortController();
    queue.set(id, request);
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
    queue.delete(id);
    // Keep late evidence visible while queuing a current read behind the other rows.
    cache.set(id, { poll: started, value });
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (context) render();
    });
  }

  function sync() {
    if (!limit || !context) return;
    const visible = new Set<string>();
    for (const row of host.querySelectorAll<HTMLElement>("tr[data-check-id]:not([hidden])")) {
      const id = row.dataset.checkId!;
      if (id !== state.selection?.id && !row.closest("details:not([open])")) visible.add(id);
    }
    for (const id of cache.keys()) if (!visible.has(id)) cache.delete(id);
    for (const id of visible) if (cache.get(id)?.poll !== poll && !queue.has(id)) queue.set(id, undefined);
    let slots = 3;
    for (const [id, request] of queue) {
      if (!visible.has(id)) {
        request?.abort();
        queue.delete(id);
      } else if (slots-- > 0 && !request) void fetchTrend(id, context);
    }
  }

  function cancel() {
    for (const request of queue.values()) request?.abort();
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
    clear: () => cache.clear(),
  };
}
