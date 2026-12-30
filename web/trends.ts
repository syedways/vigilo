import { readTrend } from "./check-api";
import type { BeforeCommit, Loader } from "./live";
import { type Inventory, type Bindings, type CheckInfo, type HistorySample, bindHistory } from "./model";
import { round1, scoredSamples } from "./history";

// Keep only drawing data, never a second copy of the diagnostic history.
function trend(samples: readonly HistorySample[]) {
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

type Context = { loader: Loader; beforeCommit: BeforeCommit; known: Bindings };

// A delayed report or retention can change history without moving the latest
// observation. Refresh visible windows independently, keeping older work first.
export function recentResults(
  host: Element,
  state: Inventory,
  render: () => void,
  update: (ids: ReadonlySet<string>) => void,
) {
  let limit = 0;
  let context: Context | undefined;
  let poll = 0;
  const cache = new Map<string, { poll: number; value: Trend | null }>();
  // Updating a Map entry in place keeps the active reads at the head of the FIFO.
  const queue = new Map<string, AbortController | undefined>();

  // batch completed reads until the queue drains or the next frame, whichever comes first.
  const changed = new Set<string>();
  let paint: AbortController | undefined;

  function flush() {
    paint?.abort();
    paint = undefined;
    update(changed);
    changed.clear();
  }

  function schedule(id: string, beforeCommit: BeforeCommit) {
    changed.add(id);
    if (!queue.size) return flush();
    if (paint) return;
    paint = new AbortController();
    const { signal } = paint;
    async function commit() {
      // a new press can begin between the response and the frame.
      await beforeCommit(signal);
      if (!signal.aborted) flush();
    }
    const frame = window.requestAnimationFrame(() => void commit());
    signal.onabort = () => window.cancelAnimationFrame(frame);
  }

  function read({ id }: CheckInfo): Trend | null | undefined {
    const selected = state.selection;
    if (selected?.id === id && selected.samples) return trend(selected.samples.slice(0, limit));
    const entry = cache.get(id);
    return entry?.value && entry.poll !== poll ? { ...entry.value, previous: true } : entry?.value;
  }

  async function fetchTrend(id: string, { loader, known, beforeCommit }: Context) {
    const started = poll;
    const request = new AbortController();
    queue.set(id, request);
    let value: Trend | null = null;
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
      const { samples } = await readTrend(loader(signal), id, limit);
      await beforeCommit(signal);
      signal.throwIfAborted();
      if (samples.length > limit) throw new Error("Invalid history length");
      bindHistory(known, id, samples);
      value = trend(samples);
    } catch {
      // Failed rows also change layout when we show their error.
      await beforeCommit(request.signal);
    }
    if (request.signal.aborted) return;
    queue.delete(id);
    // Keep late evidence visible while queuing a current read behind the other rows.
    cache.set(id, { poll: started, value });
    schedule(id, beforeCommit);
    if (started !== poll) queue.set(id, undefined);
    drain();
  }

  // Only a filter, disclosure or inventory change needs a new visibility scan.
  function drain() {
    if (!context) return;
    let slots = 3;
    for (const [id, request] of queue) {
      if (!slots--) break;
      if (!request) void fetchTrend(id, context);
    }
  }

  function sync() {
    if (!limit || !context) return;
    const visible = new Set<string>();
    for (const row of host.querySelectorAll<HTMLElement>("tr[data-check-id]:not([hidden])")) {
      const id = row.dataset.checkId!;
      if (id !== state.selection?.id && !row.closest("details:not([open])")) visible.add(id);
    }
    for (const id of cache.keys()) {
      if (!visible.has(id)) {
        cache.delete(id);
        changed.delete(id);
      }
    }
    for (const id of visible) if (cache.get(id)?.poll !== poll && !queue.has(id)) queue.set(id, undefined);
    for (const [id, request] of queue) {
      if (!visible.has(id)) {
        request?.abort();
        queue.delete(id);
      }
    }
    drain();
  }

  function cancel() {
    paint?.abort();
    paint = undefined;
    changed.clear();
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
    update(loader: Loader | undefined, known: Bindings, beforeCommit: BeforeCommit) {
      context = loader && { loader, known, beforeCommit };
      poll++;
    },
    suspend() {
      cancel();
      context = undefined;
    },
    clear: () => cache.clear(),
  };
}
