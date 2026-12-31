import type { Load } from "./connection";
import { boundedText, identity, nonnegative, ordered, record, reportId, timestamp } from "./guards";
import { MAX_LOAD, isCheckName } from "./model";
import { type Gauge, SERVER_SOURCE } from "./report";

export const windows = {
  "1h": [60, 60_000, "1 hour"],
  "24h": [288, 300_000, "24 hours"],
  "7d": [168, 3_600_000, "7 days"],
} as const;

export const scopes = {
  host: "Host",
  guest: "Guest",
  service: "Service",
  filesystem: "Filesystem",
  disk: "Disk",
  network: "Network",
  temperature: "Temperature",
} as const;

export type Scope = keyof typeof scopes;
export type WindowSize = keyof typeof windows;

// keep counter totals distinct from the rates derived from adjacent reports.
export const metrics = {
  cpu_utilization: ["CPU utilization", "percent", "host"],
  memory_available_bytes: ["Available memory", "bytes", "host"],
  memory_pressure: ["Memory pressure", "percent", "host"],
  load_1m: ["1m load", "tasks", "host"],
  load_5m: ["5m load", "tasks", "host"],
  load_15m: ["15m load", "tasks", "host"],
  memory_total_bytes: ["Total memory", "bytes", "host"],
  cpu_busy_ticks: ["Busy CPU time", "ticks", "host"],
  cpu_total_ticks: ["Total CPU time", "ticks", "host"],
  cpu_cores: ["CPU usage", "cores", "service"],
  memory_current_bytes: ["Cgroup memory", "bytes", "service"],
  cpu_usage_ms: ["Cumulative CPU", "milliseconds", "service"],
  available_bytes: ["Free space", "bytes", "filesystem"],
  total_bytes: ["Capacity", "bytes", "filesystem"],
  available_inodes: ["Free inodes", "inodes", "filesystem"],
  total_inodes: ["Total inodes", "inodes", "filesystem"],
  quota_used_bytes: ["Quota used", "bytes", "filesystem"],
  quota_limit_bytes: ["Quota limit", "bytes", "filesystem"],
  read_only: ["Read-only", "boolean", "filesystem"],
  read_bytes_per_second: ["Read rate", "bytes_per_second", "disk"],
  write_bytes_per_second: ["Write rate", "bytes_per_second", "disk"],
  read_bytes: ["Bytes read", "bytes", "disk"],
  write_bytes: ["Bytes written", "bytes", "disk"],
  received_bytes_per_second: ["Receive rate", "bytes_per_second", "network"],
  transmitted_bytes_per_second: ["Send rate", "bytes_per_second", "network"],
  received_bytes: ["Bytes received", "bytes", "network"],
  transmitted_bytes: ["Bytes sent", "bytes", "network"],
  temperature: ["Temperature", "celsius", "temperature"],
} as const;

export type Metric = keyof typeof metrics;
export type Unit = (typeof metrics)[Metric][1];

const scaledGauges = {
  load_1_milli: "load_1m",
  load_5_milli: "load_5m",
  load_15_milli: "load_15m",
  memory_pressure_milli_percent: "memory_pressure",
  temperature_millicelsius: "temperature",
} as const satisfies Partial<Record<Gauge, Metric>>;

export function gaugeMetric(name: Gauge) {
  return named(scaledGauges, name) ? scaledGauges[name] : name;
}

type Field = { metric: Metric; unit: Unit };
type Reading = Field & { value: number };

export interface Resource {
  id: string;
  name: string;
  source: string;
  scope: Scope;
  guest: string | null;
  services: string[];
  observed_at_ms: number | null;
  stale: boolean;
  warning?: string;
  measurements: Reading[];
}

export interface ResourceList {
  captured_at_ms: number;
  resources: Resource[];
}

export interface Series extends Field {
  values: (number | null)[];
  minimum: number;
  maximum: number;
  mean: number;
  count: number;
}

export interface ResourceHistory {
  id: string;
  source: string;
  scope: Scope;
  captured_at_ms: number;
  start_at_ms: number;
  step_ms: number;
  observed_at_ms: (number | null)[];
  series: Series[];
}

export function named<T extends object>(items: T, key: unknown): key is keyof T {
  return typeof key === "string" && Object.hasOwn(items, key);
}

function validReading(value: unknown, unit: Unit): value is number {
  if (typeof value !== "number" || !Number.isFinite(value)) return false;
  if (unit === "celsius") return value >= -273.15 && value <= 1000;
  if (value < 0) return false;
  switch (unit) {
    case "percent":
      return value <= 100;
    case "boolean":
      return value === 0 || value === 1;
    case "tasks":
      return value <= MAX_LOAD;
    // rates are deltas between counters observed at least one millisecond apart.
    case "cores":
      return value <= Number.MAX_SAFE_INTEGER;
    case "bytes_per_second":
      return value <= Number.MAX_SAFE_INTEGER * 1000;
    case "bytes":
    case "ticks":
    case "inodes":
    case "milliseconds":
      return nonnegative(value);
  }
}

function fields<T extends Field>(
  items: unknown,
  scope: Scope,
  valid: (item: Record<string, unknown>, unit: Unit) => boolean,
): items is T[] {
  if (!Array.isArray(items) || items.length > 9) return false;
  const seen = new Set<Metric>();
  return items.every((item) => {
    if (!record(item) || !named(metrics, item.metric) || seen.has(item.metric)) return false;
    seen.add(item.metric);
    const [, unit, kind] = metrics[item.metric];
    return kind === (scope === "guest" ? "service" : scope) && unit === item.unit && valid(item, unit);
  });
}

function reportingSource(value: unknown): value is string {
  return reportId(value) && value !== SERVER_SOURCE;
}

function observationTime(value: unknown): value is number {
  return timestamp(value) && value > 0;
}

function isResource(item: unknown, now: number): item is Resource {
  if (!record(item)) return false;
  const { id, source, name, guest, services, scope, stale, measurements, observed_at_ms: at } = item;
  if (
    !reportId(id) ||
    !isCheckName(name, id) ||
    !reportingSource(source) ||
    !named(scopes, scope) ||
    !ordered(services, identity, (id) => id) ||
    typeof stale !== "boolean" ||
    (item.warning !== undefined && (at === null || !boundedText(item.warning, 256))) ||
    !fields<Reading>(measurements, scope, (m, unit) => validReading(m.value, unit))
  )
    return false;
  if (
    scope === "guest" ? typeof guest !== "string" || !/^[\w.:-]{1,239}$/.test(guest) : guest !== null || services.length
  )
    return false;
  if (at === null) return stale && measurements.length === 0;
  if (!observationTime(at) || at > now) return false;
  if (!measurements.length) return true;
  const values = new Map(measurements.map((m) => [m.metric, m.value]));
  return validMeasurements(scope, (key) => values.get(key));
}

// an unavailable report can still have a timestamp. nonempty readings must
// include the collector's raw fields even when a rate could not be computed.
function validMeasurements(scope: Scope, read: (key: Metric) => number | null | undefined) {
  const has = (key: Metric) => read(key) != null;
  function fits(part: Metric, total: Metric) {
    const value = read(part);
    const limit = read(total);
    return value != null && limit != null && value <= limit;
  }
  switch (scope) {
    case "host":
      return (
        fits("cpu_busy_ticks", "cpu_total_ticks") &&
        fits("memory_available_bytes", "memory_total_bytes") &&
        has("load_1m") &&
        has("load_5m") &&
        has("load_15m")
      );
    case "filesystem":
      return (
        fits("available_bytes", "total_bytes") &&
        has("read_only") &&
        ((!has("available_inodes") && !has("total_inodes")) || fits("available_inodes", "total_inodes")) &&
        (!has("quota_limit_bytes") || has("quota_used_bytes"))
      );
    case "disk":
      return has("read_bytes") && has("write_bytes") && has("read_bytes_per_second") === has("write_bytes_per_second");
    case "network":
      return (
        has("received_bytes") &&
        has("transmitted_bytes") &&
        has("received_bytes_per_second") === has("transmitted_bytes_per_second")
      );
    case "guest":
    case "service":
      return !has("cpu_cores") || has("cpu_usage_ms");
    case "temperature":
      return has("temperature");
  }
}

export function isResourceList(value: unknown): value is ResourceList {
  if (!record(value)) return false;
  const { captured_at_ms: now, resources } = value;
  if (
    !timestamp(now) ||
    !ordered(
      resources,
      (row) => isResource(row, now),
      (row) => row.id,
    )
  )
    return false;
  const ids = new Set(resources.map((row) => row.id));
  const guests = new Set<string>();
  for (const row of resources) {
    if (!row.guest) continue;
    const key = row.source + "/" + row.guest;
    if (guests.has(key)) return false;
    guests.add(key);
    for (const service of row.services) {
      if (ids.has(service)) return false;
      ids.add(service);
    }
  }
  return true;
}

export function isResourceHistory(value: unknown, id: string, size: WindowSize): value is ResourceHistory {
  if (!record(value)) return false;
  const { source, scope, start_at_ms: start, captured_at_ms: end, observed_at_ms: times, series } = value;
  const [buckets, step] = windows[size];
  if (
    value.id !== id ||
    !reportingSource(source) ||
    !named(scopes, scope) ||
    !timestamp(start) ||
    !timestamp(end) ||
    value.step_ms !== step ||
    end - start !== step * buckets ||
    !Array.isArray(times) ||
    times.length !== buckets ||
    !times.every(
      (at, i) => at === null || (observationTime(at) && at > start + i * step && at <= start + (i + 1) * step),
    )
  )
    return false;
  const valid = fields<Series>(series, scope, (s, unit) => {
    if (!Array.isArray(s.values) || s.values.length !== buckets) return false;
    let count = 0,
      min = Infinity,
      max = -Infinity,
      mean = 0;
    for (const [i, v] of s.values.entries()) {
      if (v === null) continue;
      if (times[i] === null || !validReading(v, unit)) return false;
      min = Math.min(v, min);
      max = Math.max(v, max);
      mean += (v - mean) / ++count;
    }
    return (
      count > 0 &&
      s.count === count &&
      s.minimum === min &&
      s.maximum === max &&
      typeof s.mean === "number" &&
      Math.abs(s.mean - mean) <= Math.max(1, Math.abs(mean)) * 1e-12
    );
  });
  if (!valid) return false;
  const values = new Map(series.map((s) => [s.metric, s.values]));
  return times.every(
    (at, i) =>
      at === null ||
      series.every((s) => s.values[i] === null) ||
      validMeasurements(scope, (key) => values.get(key)?.[i]),
  );
}

// Bind history to a validated list entry. Only publish new identities with a complete view.
export async function readResources(
  load: Load,
  signal: AbortSignal,
  bindings: ReadonlyMap<string, string>,
  id: string,
  size: WindowSize,
) {
  const list = await load("/api/v1/resources", isResourceList);
  signal.throwIfAborted();
  const next = new Map(bindings);
  let selected: Resource | undefined;
  for (const row of list.resources) {
    const binding = row.source + "/" + (row.scope === "guest" ? "service" : row.scope);
    if (next.has(row.id) && next.get(row.id) !== binding) throw new Error("Resource identity changed");
    next.set(row.id, binding);
    if (row.id === id) selected = row;
  }
  let detail;
  if (selected) {
    detail = await load(
      "/api/v1/resources/" + selected.id + "?window=" + size,
      (v): v is ResourceHistory =>
        isResourceHistory(v, id, size) && v.source === selected.source && v.scope === selected.scope,
    );
  }
  return { view: { list, id, size, detail }, next };
}
