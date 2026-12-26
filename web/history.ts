import { type FailureReason, type Sample, type Tone, reasonLabel, sampleKey } from "./model";

export const MAX_HISTORY_SAMPLES = 500;
export const RESULT_WINDOWS = [15, 30, 60, 90] as const;

export function mergeHistorySamples(...pages: (readonly Sample[])[]): Sample[] {
  const seen = new Map<string, number>();
  const merged: Sample[] = [];
  for (const list of pages) {
    // Refreshes overlap. Keep the largest observed multiplicity of a probe,
    // but a reported run is always one observation.
    const counts = new Map<string, number>();
    for (const sample of list) {
      const key = sampleKey(sample);
      const count = sample.result ? 1 : (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      if (count <= (seen.get(key) ?? 0)) continue;
      seen.set(key, count);
      merged.push(sample);
      if (merged.length >= MAX_HISTORY_SAMPLES) return merged;
    }
  }
  return merged;
}

export function latencyStats(samples: readonly Sample[]) {
  const durations = samples.map((sample) => sample.duration_ms).sort((a, b) => a - b);
  const n = durations.length;
  if (!n) return { minMs: null, maxMs: null, medianMs: null, p95Ms: null };
  const middle = Math.floor(n / 2);
  return {
    minMs: durations[0]!,
    maxMs: durations.at(-1)!,
    medianMs: n % 2 === 1 ? durations[middle]! : Math.round((durations[middle - 1]! + durations[middle]!) / 2),
    p95Ms: durations[Math.ceil(0.95 * n) - 1]!,
  };
}

export function scoredSamples(samples: readonly Sample[]) {
  // history arrives in descending row order, so reverse before the stable timestamp sort
  return samples
    .filter((s) => s.outcome !== "skipped")
    .reverse()
    .sort((a, b) => a.checked_at_ms - b.checked_at_ms);
}

export function summarizeSamples(samples: readonly Sample[]) {
  const chronological = scoredSamples(samples);
  const latest = chronological.at(-1);
  let up = 0;
  const reasons = new Map<FailureReason, number>();

  for (const sample of chronological) {
    if (sample.outcome === "up") up++;
    if (sample.reason) {
      reasons.set(sample.reason, (reasons.get(sample.reason) ?? 0) + 1);
    }
  }

  const n = chronological.length;
  const reasonCounts = [...reasons]
    .map(([reason, count]) => ({ reason, label: reasonLabel(reason), count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

  return {
    chronological,
    total: n,
    up,
    down: n - up,
    availabilityPct: n ? (up / n) * 100 : null,
    spanMs: latest ? latest.checked_at_ms - chronological[0]!.checked_at_ms : 0,
    latestMs: latest?.duration_ms ?? null,
    ...latencyStats(chronological),
    reasonCounts,
  };
}

export function niceScaleMax(maxValue: number): number {
  if (!(maxValue > 0)) return 10;
  const mag = 10 ** Math.floor(Math.log10(maxValue));
  const norm = maxValue / mag;
  const step = [1, 2, 2.5, 5].find((n) => norm <= n) ?? 10;
  return Math.max(10, Math.ceil(step * mag));
}

export interface AvailabilitySlot {
  startMs: number;
  endMs: number;
  total: number;
  up: number;
  tone: Tone;
  samples: readonly Sample[];
}

export function buildAvailabilitySlots(samples: readonly Sample[], maxSlots = 60): AvailabilitySlot[] {
  const count = Math.min(maxSlots, samples.length);
  const boundary = (index: number) => Math.floor((index * samples.length) / count);
  return Array.from({ length: count }, (_, i) => {
    const bucket = samples.slice(boundary(i), boundary(i + 1));
    const up = bucket.filter((sample) => sample.outcome === "up").length;
    return {
      startMs: bucket[0]!.checked_at_ms,
      endMs: bucket.at(-1)!.checked_at_ms,
      samples: bucket,
      total: bucket.length,
      up,
      tone: up === bucket.length ? "ok" : up === 0 ? "bad" : "warn",
    };
  });
}

export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function buildLatencySeries(
  samples: readonly Sample[],
  width: number,
  height: number,
  pad: { top: number; right: number; bottom: number; left: number },
) {
  const plotW = Math.max(1, width - pad.left - pad.right);
  const plotH = Math.max(1, height - pad.top - pad.bottom);

  const maxY = niceScaleMax(Math.max(...samples.map((s) => s.duration_ms)));
  const startMs = samples[0]?.checked_at_ms ?? 0;
  const endMs = samples.at(-1)?.checked_at_ms ?? 0;
  const span = endMs - startMs;

  const y = (value: number) => round1(pad.top + plotH - (value / maxY) * plotH);
  const points = samples.map((sample, idx) => {
    const fraction =
      samples.length === 1 ? 0.5 : span > 0 ? (sample.checked_at_ms - startMs) / span : idx / (samples.length - 1);
    return { x: round1(pad.left + fraction * plotW), y: y(sample.duration_ms), sample };
  });

  const linePath = points
    .map((p, i) =>
      p.sample.outcome === "up" ? `${points[i - 1]?.sample.outcome === "up" ? "L" : "M"}${p.x} ${p.y}` : "",
    )
    .join(" ")
    .trim();
  const yTicks = [maxY, Math.round(maxY / 2), 0].map((value) => ({ value, y: y(value) }));

  return { yTicks, points, linePath, startMs, endMs };
}
