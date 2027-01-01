/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { axisTime, localTime, relativeTime, time } from "./time";
import { inspectedRows, rememberView } from "./selection";
import { DataTable, limitList, pill, rowToggle, sourceHref, sourceLink, ToggleGroup } from "./controls";
import { type Child, Fragment, h } from "./dom";
import type { Incident } from "./incident";
import type { Gauge } from "./report";
import { gaugeMetric } from "./resource-api";
import {
  type Availability,
  type CheckDetail,
  type ContactTiming,
  type CheckInfo,
  type HistoryFilter,
  type HistorySample,
  checkOutcomeLabel,
  checkOutcomeTone,
  formatDurationMs,
  formatUptime,
  formatExpectedStatus,
  formatTlsExpiry,
  isProbe,
  jobDuration,
  kindLabel,
  outcomeLabel,
  probeDetail,
  probeDuration,
  reasonLabel,
  reportEvidence,
  safeHttpUrl,
} from "./model";
import {
  type AvailabilitySlot,
  RESULT_WINDOWS,
  buildAvailabilitySlots,
  buildLatencySeries,
  latencyStats,
  round1,
  summarizeSamples,
} from "./history";

function chartReadout(kind: CheckInfo["kind"], last?: HistorySample) {
  const readout = <div class="chart-readout" aria-live="polite" />;
  if (last) readout.textContent = "Latest in range · " + formatSampleSummary(last, kind);
  return readout;
}

type SampleStats = ReturnType<typeof summarizeSamples>;
type ChartProps = { stats: SampleStats; kind: CheckInfo["kind"] };

const emptyHistory = "No results in the loaded history.";

function historyTable(check: CheckInfo, samples: readonly HistorySample[], filter: HistoryFilter) {
  if (!samples.length) return <p>{emptyHistory}</p>;
  if (filter === "failures") samples = samples.filter((s) => s.outcome === "down");
  if (!samples.length) return <p>No failed samples in the loaded history.</p>;
  const tones = { up: "ok", down: "bad", skipped: "warn" } as const;
  const fields: Record<string, (sample: HistorySample, owner: string) => Child> = {
    Time({ checked_at_ms }, owner) {
      const stamp = time(checked_at_ms);
      return [stamp, <button {...rowToggle(owner, stamp.title)} />];
    },
    Result: (s) => pill(outcomeLabel(s), tones[s.outcome]),
    Reason: ({ reason }) => reasonLabel(reason) || "—",
  };
  if (check.kind === "reported") {
    fields["Run ID"] = ({ result }) => result?.run_id;
    fields.Evidence = ({ result }) => (result && reportEvidence(result)) || "—";
  } else if (isProbe(check.kind)) {
    if (check.kind === "http" || samples.some((s) => s.status_code !== null || s.tls_expires_at_ms !== null)) {
      fields["HTTP status"] = (s) => s.status_code;
      fields["TLS expiry"] = (s) => time(s.tls_expires_at_ms);
    }
    fields.Duration = (sample) => probeDuration(check.kind, sample);
  }
  if (samples.some(probeDetail)) fields.Detail = probeDetail;
  const columns = Object.entries(fields);
  function row(sample: HistorySample) {
    const owner = `sample:${check.id}:${sample.id}`;
    return (
      <tr data-owner={owner} data-attention={sample.outcome === "down"}>
        {columns.map(([label, get]) => {
          const value = get(sample, owner) ?? "—";
          const field = label === "Duration" || label === "Detail" ? label.toLowerCase() : undefined;
          return (
            <td data-label={label} data-field={field} data-blank={value === "—" && field !== "duration"}>
              {value}
            </td>
          );
        })}
      </tr>
    );
  }
  return (
    <div class="table-scroll" data-focus="samples" tabindex="0">
      <DataTable columns={Object.keys(fields)}>{samples.map(row)}</DataTable>
    </div>
  );
}

function formatSlotSummary(slot: AvailabilitySlot, kind: CheckInfo["kind"]): string {
  if (slot.total === 1) return formatSampleSummary(slot.samples[0]!, kind);
  const range = `${localTime(slot.startMs)} to ${localTime(slot.endMs)}`;
  return `${range} with ${slot.up} of ${slot.total} up`;
}

function formatSampleSummary(sample: HistorySample, kind: CheckInfo["kind"]): string {
  const reason = reasonLabel(sample.reason);
  const parts = [
    localTime(sample.checked_at_ms),
    outcomeLabel(sample),
    jobDuration(sample.result) ?? probeDuration(kind, sample),
    sample.status_code != null ? `HTTP ${sample.status_code}` : null,
    reason || null,
  ].filter(Boolean);
  return parts.join(", ");
}

// A mixed bar follows its first failure.
const points = new WeakMap<Element, number[]>();
const keyboard = new WeakMap<Element, number>();

function bindPoint(point: Element, samples: readonly HistorySample[]) {
  points.set(
    point,
    samples.toSorted((a, b) => Number(a.outcome === "up") - Number(b.outcome === "up")).map((s) => s.id),
  );
  return point;
}

function pointFor(chart: Element, key: number) {
  for (const point of chart.querySelectorAll<SVGElement>("rect")) {
    if (points.get(point)?.includes(key)) return point;
  }
}

// The last inspected point can differ from the keyboard focus after touch or hover.
const inspected = new WeakMap<Element, number>();

function markInspection(readout: Element, point: Element, key = points.get(point)?.[0]) {
  readout.previousElementSibling?.querySelector("[data-inspected]")?.removeAttribute("data-inspected");
  point.setAttribute("data-inspected", "");
  if (key) inspected.set(readout, key);
  readout.textContent = point.getAttribute("aria-label");
}

export function rememberInspection(host: HTMLElement) {
  const keys = Array.from(host.querySelectorAll(".chart-readout"), (el) => inspected.get(el));
  return () => {
    host.querySelectorAll(".chart-readout").forEach((readout, i) => {
      const key = keys[i];
      if (!key) return;
      const point = pointFor(readout.previousElementSibling!, key);
      if (point) markInspection(readout, point, key);
    });
  };
}

export function chartFocus(active: Element | null, host: HTMLElement) {
  const keys = active && points.get(active);
  if (!keys) return;
  const key = keyboard.get(active) ?? keys[0]!;
  const selector = "." + active.getAttribute("class");
  return () => {
    const first = host.querySelector<SVGElement>(selector);
    const item = first && pointFor(first.parentElement!, key);
    if (item) {
      keyboard.set(item, key);
      first.tabIndex = -1;
      item.tabIndex = 0;
    }
    (item ?? host.querySelector<HTMLElement>(".history-section") ?? host).focus({ preventScroll: true });
  };
}

function inspectPoint(index: number, summary: string, readout: Element) {
  const show = ({ currentTarget }: Event & { currentTarget: Element }) => {
    if (!currentTarget.hasAttribute("data-inspected")) markInspection(readout, currentTarget);
  };
  return {
    tabindex: index === 0 ? "0" : "-1",
    "aria-label": summary,
    onClick: show,
    onPointerMove: show,
    onFocus: show,
    onKeyDown(event: KeyboardEvent & { currentTarget: SVGElement }) {
      const point = event.currentTarget;
      const bound = event.key === "Home" ? "rect" : event.key === "End" ? "rect:last-of-type" : null;
      const next =
        event.key === "ArrowRight"
          ? point.nextElementSibling
          : event.key === "ArrowLeft"
            ? point.previousElementSibling
            : bound && point.parentElement?.querySelector(bound);
      if (!(next instanceof SVGElement) || !points.has(next)) return;
      event.preventDefault();
      point.tabIndex = -1;
      next.tabIndex = 0;
      next.focus();
    },
  };
}

function ChartCard(props: { title: string; sub: string; kpi: string; control?: Child; children?: Child }) {
  const { title, sub, kpi, control, children } = props;
  return (
    <figure class="panel">
      <div class="history-header">
        <h3>{title}</h3>
        {control}
      </div>
      <div class="numbers flow">
        <strong>{kpi}</strong>
        <p class="chart-summary">{sub}</p>
      </div>
      {children}
    </figure>
  );
}

function detailRow(label: string, ...children: Child[]) {
  return (
    <div>
      <dt>{label}</dt>
      <dd data-field={label}>{children}</dd>
    </div>
  );
}

function elapsed(ms: number) {
  const hours = Math.floor(ms / 3_600_000);
  if (hours >= 24) return `${Math.floor(hours / 24)}d ${hours % 24}h`;
  const minutes = Math.floor(ms / 60_000) % 60;
  if (hours) return hours + "h" + (minutes ? ` ${minutes}m` : "");
  return ms && ms < 1000 ? formatDurationMs(ms) : formatUptime(ms);
}

export function availabilityRows(id: string, coverage: Availability) {
  return coverage.windows.map(({ days, up_ms, down_ms, unknown_ms, uptime_percent }) => (
    <div data-owner={`availability:${id}:${days}`}>
      <dt>{days === 1 ? "24 hours" : days + " days"}</dt>
      <dd>
        <strong>
          {uptimeLabel(uptime_percent)}
          {unknown_ms > 0 && uptime_percent !== null && " · " + elapsed(up_ms + down_ms) + " covered"}
        </strong>
      </dd>
      <dd>{elapsed(up_ms) + " up\n" + elapsed(down_ms) + " down"}</dd>
      <dd>{elapsed(unknown_ms) + " unknown"}</dd>
    </div>
  ));
}

function uptimeLabel(rate: number | null) {
  if (rate === null) return "No coverage";
  if (rate > 99.9 && rate < 100) return ">99.9% uptime";
  if (rate > 0 && rate < 0.1) return "<0.1% uptime";
  return (Math.round(rate * 10) / 10).toFixed(1) + "% uptime";
}

function AvailabilityStrip({ stats, kind, limit, control }: ChartProps & { limit: number; control: Child }) {
  const slots = buildAvailabilitySlots(stats.chronological, limit || undefined);
  const pctLabel = `${stats.availabilityPct!.toFixed(1)}%`;
  const countLabel = `${stats.up} of ${stats.total} passed`;
  const windowLabel =
    stats.spanMs > 0
      ? " over " + (stats.spanMs < 60000 ? formatDurationMs(stats.spanMs) : formatUptime(stats.spanMs))
      : " at one observation time";

  const width = 600;
  const height = 40;
  const gap = 2;
  const step = width / slots.length;
  const barW = Math.min(38, round1(step - gap));

  const readout = chartReadout(kind, stats.chronological.at(-1));
  const sub = countLabel + windowLabel + (stats.down ? ` · ${stats.down} failed` : "");
  const box = { viewBox: `0 0 ${width} ${height}`, preserveAspectRatio: "none" };
  return (
    <ChartCard title="Sample pass rate" sub={sub} kpi={pctLabel} control={control}>
      <svg class="avail-svg" {...box} role="group" aria-labelledby="availability">
        <title id="availability">{`Sample pass rate: ${pctLabel} (${countLabel})`}</title>
        <desc>{`${stats.up} passing and ${stats.down} failing samples. Short bars failed. Medium bars are mixed.`}</desc>
        {slots.map((slot, idx) => {
          const x = round1(idx * step + (step - barW) / 2);
          const summary = formatSlotSummary(slot, kind);
          const barHeight = slot.tone === "ok" ? 32 : slot.tone === "warn" ? 24 : 17;
          return bindPoint(
            <rect
              class="avail-bar"
              rx="1.3"
              data-tone={slot.tone}
              x={x}
              y={height - 4 - barHeight}
              width={barW}
              height={barHeight}
              {...inspectPoint(idx, summary, readout)}>
              <title>{summary}</title>
            </rect>,
            slot.samples,
          );
        })}
      </svg>
      {readout}
      {availabilityLegend(stats, slots.length)}
    </ChartCard>
  );
}

function LatencyChart({ stats, kind }: ChartProps) {
  const width = 600;
  const height = 170;
  // Allow an extra digit when rounding up the scale, plus the unit and gap.
  const pad = { top: 14, right: 12, bottom: 26, left: 40 + 9 * String(stats.maxMs).length };
  const series = buildLatencySeries(stats, width, height, pad);
  const plotWidth = width - pad.left - pad.right;
  const responsiveWidth = `100% - ${pad.left + pad.right}px`;

  const successes = latencyStats(stats.chronological.filter((s) => s.outcome === "up"));
  const latency = successes
    ? `Successful probes · median ${successes.medianMs} ms · p95 ${successes.p95Ms} ms`
    : "No successful probes";
  const latest = stats.chronological.at(-1)!;
  const readout = chartReadout(kind);
  return (
    <ChartCard title="Probe durations" sub={latency} kpi={`Latest ${latest.duration_ms} ms`}>
      <svg class="chart-svg" height={height} role="group" aria-labelledby="latency">
        <title id="latency">{`Latency for ${stats.total} samples`}</title>
        <desc>{latency}. Outlined squares show failures.</desc>
        {series.yTicks.map((tick) => (
          <>
            <line stroke-dasharray="3" x1={pad.left} y1={tick.y} x2="100%" y2={tick.y} />
            <text class="chart-axis" x={pad.left - 6} y={tick.y + 3} text-anchor="end">
              {`${tick.value} ms`}
            </text>
          </>
        ))}
        {series.linePath && (
          <svg
            x={pad.left}
            width={`calc(${responsiveWidth})`}
            viewBox={`${pad.left} 0 ${plotWidth} ${height}`}
            preserveAspectRatio="none"
            stroke-linejoin="round">
            <path d={series.linePath} vector-effect="non-scaling-stroke" />
          </svg>
        )}
        {series.points.map((pt, idx) => {
          // Keep the percentage separate from the plot insets. Chromium can
          // cache a mixed-unit x calculation on SVG rectangles across resize.
          const fraction = (pt.x - pad.left) / plotWidth;
          const summary = formatSampleSummary(pt.sample, kind);
          return bindPoint(
            <rect
              class="chart-point"
              rx={pt.sample.outcome === "up" ? 4 : 0}
              data-tone={pt.sample.outcome === "up" ? "ok" : "bad"}
              x={fraction * 100 + "%"}
              transform={`translate(${pad.left - 4 - fraction * (pad.left + pad.right)} 0)`}
              y={round1(pt.y - 4)}
              width={8}
              height={8}
              {...inspectPoint(idx, summary, readout)}>
              <title>{summary}</title>
            </rect>,
            [pt.sample],
          );
        })}
        <text class="chart-axis" x="0" y={height - 6} text-anchor="start">
          {axisTime(series.startMs)}
        </text>
        {series.endMs !== series.startMs ? (
          <text class="chart-axis" x="100%" y={height - 6} text-anchor="end">
            {axisTime(series.endMs)}
          </text>
        ) : null}
      </svg>
      {readout}
      {stats.down > 0 && (
        <small>
          <span />
          Squares show failed probes with measured durations.
        </small>
      )}
    </ChartCard>
  );
}

function disclosure(id: string, title: string, content: Child) {
  return (
    <details class="chart-alt">
      <summary id={id}>{title}</summary>
      {content}
    </details>
  );
}

function availabilityLegend(stats: SampleStats, bars: number) {
  return (
    <>
      {stats.spanMs > 0 && (
        <div class="bounds flow">
          {[stats.chronological[0]!, stats.chronological.at(-1)!].map(({ checked_at_ms: ms }) => (
            <time datetime={new Date(ms).toISOString()} title={localTime(ms)}>
              {axisTime(ms)}
            </time>
          ))}
        </div>
      )}
      {stats.total > bars && (
        <small>{`${bars} bars group ${stats.total} results. Medium bars contain mixed outcomes.`}</small>
      )}
      {stats.reasonCounts.length > 0 &&
        disclosure(
          "breakdown",
          "Failure breakdown",
          <ul>
            {stats.reasonCounts.map((item) => (
              <li>{`${item.label}: ${item.count}`}</li>
            ))}
          </ul>,
        )}
    </>
  );
}

function guestLink(id: string, name = id) {
  return (
    <a data-field={"guest:" + id} data-focus={"guest:" + id} data-check={id} href={`/checks/${id}`}>
      {name}
    </a>
  );
}

function buildDiagnostics(source: CheckInfo, detail: CheckDetail | undefined) {
  const latest = source.latest;
  const messages: string[] = [];
  let tone = "warn";
  if (latest?.outcome === "down") {
    tone = "bad";
    const head = reasonLabel(latest.reason);
    const message = detail?.latest?.detail;
    messages.push(message && source.kind !== "reported" ? message : [head, message].filter(Boolean).join(" · "));
  }
  if (source.stale && !detail?.job_timing) {
    messages.push(source.kind === "reported" ? "Report or success overdue." : "No recent result.");
  }
  return { messages, tone };
}

function gauge(name: Gauge, value: number) {
  switch (gaugeMetric(name)) {
    case "available_inodes":
    case "total_inodes":
      return value + " inodes";
    case "read_only":
      return value === 0 ? "0 (writable)" : "1 (read-only)";
    case "load_1m":
    case "load_5m":
    case "load_15m":
      return value / 1000 + " tasks";
    case "temperature":
      return value / 1000 + " °C";
    case "memory_pressure":
      return value / 1000 + "%";
    case "available_bytes":
    case "memory_available_bytes":
    case "memory_current_bytes":
    case "memory_total_bytes":
    case "quota_limit_bytes":
    case "quota_used_bytes":
    case "total_bytes":
      return value + " B";
  }
}

function span(ms: number) {
  if (ms < 0) return "Clock difference";
  if (ms < 1000) return formatDurationMs(ms);
  const days = Math.floor(ms / 86_400_000);
  return (days ? days + "d " : "") + formatUptime(ms % 86_400_000);
}

function clockText(kind: "age" | "due", stamp: number, captured: number) {
  if (kind === "due") {
    if (captured < stamp) return "";
    const late = relativeTime(stamp, captured, true);
    return late === "now" ? "Overdue" : late + " overdue";
  }
  return span(captured - stamp) + (captured >= stamp ? " ago" : "");
}

function timedFact(label: string, stamp: number, captured: number, kind: "age" | "due") {
  return detailRow(
    label,
    time(stamp),
    " ",
    <span data-policy-clock={kind} data-stamp={stamp}>
      {clockText(kind, stamp, captured)}
    </span>,
  );
}

export function updatePolicyTimes(host: Element, captured: number) {
  for (const node of host.querySelectorAll<HTMLElement>("[data-policy-clock]")) {
    const kind = node.dataset.policyClock === "age" ? "age" : "due";
    const text = clockText(kind, Number(node.dataset.stamp), captured);
    if (node.textContent !== text) node.textContent = text;
  }
}

function policyTrend(detail: CheckDetail, samples: readonly HistorySample[], contact?: ContactTiming) {
  const rule = detail.alert_policy;
  if (!rule) return null;
  const timing = detail.job_timing;
  const id = encodeURIComponent(detail.id);
  let heading = "Certificate lead at check";
  let link = "/incidents?check=" + id;
  let action = "View incidents";
  let facts: Child;
  if ("agent" in rule && contact) {
    heading = "Heartbeat evaluations";
    link = "/reporting/agents?q=" + encodeURIComponent(rule.agent);
    action = "View agent";
    facts =
      contact.last_contact_ms === null
        ? detailRow("Last contact", "Never seen")
        : timedFact("Last contact", contact.last_contact_ms, contact.captured_at_ms, "age");
  } else if (timing) {
    heading = "Job reports";
    link = sourceHref(detail.source);
    action = "View source";
    facts = [
      timing.last_success_at_ms === null
        ? detailRow("Last success", "No qualifying success")
        : timedFact("Last success", timing.last_success_at_ms, timing.captured_at_ms, "age"),
      timedFact("Success due", timing.success_due_at_ms, timing.captured_at_ms, "due"),
      timing.report_due_at_ms !== null &&
        timedFact("Report due", timing.report_due_at_ms, timing.captured_at_ms, "due"),
    ];
  } else if ("measurement" in rule) {
    const metric = gaugeMetric(rule.measurement);
    heading = "Recent " + metric.replaceAll("_", " ");
    link = "/resources/" + id + "?metric=" + metric;
    action = "View resource history";
  }
  const signal = (sample: HistorySample): string => {
    if ("certificate_within_ms" in rule) {
      const expiry = sample.tls_expires_at_ms;
      if (expiry === null) return "Unknown";
      return expiry <= sample.checked_at_ms ? "Expired" : span(expiry - sample.checked_at_ms);
    }
    if ("agent" in rule)
      return sample.outcome === "up" ? "In time" : sample.reason === "timeout" ? "Overdue" : "Unknown";
    if ("measurement" in rule) {
      const result = sample.result;
      const value = result?.collector && result.evidence?.[rule.measurement];
      return typeof value === "number" || typeof value === "boolean"
        ? gauge(rule.measurement, Number(value))
        : "Unknown";
    }
    return sample.result ? "Reported " + sample.result.outcome : reasonLabel(sample.reason);
  };
  const readings = samples.length > 0 && (
    <dl>
      {samples.slice(0, 5).map((sample, i) => {
        const prior = samples[i + 1];
        const gap =
          prior &&
          detail.kind !== "reported" &&
          sample.checked_at_ms - prior.checked_at_ms > 2 * detail.interval_ms + detail.timeout_ms;
        return (
          <div data-owner={["trend", detail.id, sample.id].join(":")}>
            <dt>{time(sample.checked_at_ms)}</dt>
            <dd>{signal(sample) + (gap ? " · After gap" : "")}</dd>
          </div>
        );
      })}
    </dl>
  );
  return (
    <section data-policy-trend="" class={timing && "job panel"}>
      <div class="history-header">
        <h3>{heading}</h3>
        <a data-focus="policy-link" href={link}>
          {action}
        </a>
      </div>
      {facts && <dl>{facts}</dl>}
      {!readings ? <p>No observations.</p> : timing ? disclosure("outcomes", "Recent outcomes", readings) : readings}
    </section>
  );
}

export function historyKey(id: string, filter: HistoryFilter) {
  return "history:" + id + ":" + filter;
}

export function CheckDetailPanel({
  host,
  expanded,
  source,
  detail,
  incident,
  contact,
  services,
  tls,
  inStartupGrace,
  samples,
  historyFilter,
  limit,
  onLimit,
  page,
  onHistoryFilter,
  onLoadMore,
}: {
  host: Element;
  expanded: Set<string>;
  source: CheckInfo | undefined;
  detail: CheckDetail | undefined;
  incident: Incident | undefined;
  contact: ContactTiming | undefined;
  services: CheckInfo[];
  tls: ReturnType<typeof formatTlsExpiry> | null;
  inStartupGrace: boolean;
  samples: readonly HistorySample[];
  historyFilter: HistoryFilter;
  limit: number;
  onLimit: (limit: number) => void;
  page: "loading" | "failed" | "ready" | undefined;
  onHistoryFilter: (next: HistoryFilter) => void;
  onLoadMore: () => void;
}) {
  if (!source) return <div hidden />;
  const guest = detail?.guest;
  const extUrl = safeHttpUrl(source.link);
  const latest = source.latest;
  const latestReport = detail?.latest?.result;
  const collector = (latestReport ?? samples.find((s) => s.result)?.result)?.collector;
  const evidence = latestReport && reportEvidence(latestReport);
  const revision = (id: string, at?: number | null) => id + ":" + (at == null ? "" : new Date(at).toISOString());
  const observation = {
    "data-version": latest
      ? revision(latest.source, latest.checked_at_ms) + (latestReport ? ":" + latestReport.run_id : "")
      : "",
  };
  const outcomeText = checkOutcomeLabel(source, inStartupGrace);
  const outcomeTone = incident && latest?.outcome === "up" ? "warn" : checkOutcomeTone(source);

  const { messages, tone } = buildDiagnostics(source, detail);
  const alert = detail?.alert_policy;
  const probe = isProbe(source.kind);
  // Window by receipt order, like the history endpoint. Plot the retained observations by timestamp.
  const windowed = limit ? samples.slice(0, limit) : samples;
  const stats = summarizeSamples(windowed);
  const control = (samples.length > RESULT_WINDOWS[0] || limit > 0) && (
    <select
      aria-label="Chart sample window"
      data-focus="window"
      onChange={(event: Event & { currentTarget: HTMLSelectElement }) => onLimit(Number(event.currentTarget.value))}>
      <option value="0">All loaded results</option>
      {RESULT_WINDOWS.filter((n) => n <= samples.length || n === limit).map((n) => (
        <option value={n} selected={n === limit}>
          Last {n} results
        </option>
      ))}
    </select>
  );
  const table = <div data-vigilo-history="" />;
  const history = (filter: HistoryFilter, current: Element = table) => {
    const visible = inspectedRows(current);
    const restore = rememberView(table);
    table.replaceChildren(historyTable(source, samples, filter));
    const body = table.querySelector("tbody");
    if (body) limitList(body, expanded, historyKey(source.id, filter), visible);
    restore();
  };
  history(historyFilter, host);
  const summary = (
    <>
      <div class="detail-header">
        <h2 class="check-identity" id="check-name">
          {source.name}
        </h2>
        <div class="detail-badges">
          <span {...observation} data-field="outcome" class="pill" data-tone={outcomeTone}>
            {outcomeText}
          </span>
          {incident && detail && (
            <a data-focus="open" href={"/incidents/" + incident.id}>
              Open #{incident.id} · Recovery {incident.consecutive_successes} / {detail.recovery_threshold}
            </a>
          )}
          {source.name !== source.id && <code class="detail-id">{source.id}</code>}
          <span data-field="kind">{kindLabel(source.kind)}</span>
          {collector && <span>{collector}</span>}
          {source.group && <span>{source.group}</span>}
          <span class="flow">
            {(samples.length > 0 || page) && (
              <a href="#check-history" data-focus="jump">
                History
              </a>
            )}
            <a data-focus="incidents" href={"/incidents?check=" + encodeURIComponent(source.id)}>
              Incidents
            </a>
            {extUrl && (
              <a data-focus="target" href={extUrl} rel="noopener noreferrer">
                Open target
              </a>
            )}
          </span>
        </div>
      </div>

      {incident && (
        <p class="diag-callout" data-tone="warn">
          Last failure · {reasonLabel(incident.reason)}
          {incident.status_code && " HTTP " + incident.status_code}
          {incident.silenced_by && " · Silenced then by " + incident.silenced_by}
          {incident.suppressed_by && " · Suppressed then by " + incident.suppressed_by}
        </p>
      )}
      {messages.length > 0 && (
        <div class="diag-callout" data-tone={tone} {...observation}>
          {messages.map((msg) => (
            <p>{msg}</p>
          ))}
        </div>
      )}

      {guest && (
        <section class="guest-details panel">
          <h3>{`Guest ${guest.name} on ${guest.source}`}</h3>
          <dl>
            {detailRow(
              "Runner",
              guestLink(guest.runner),
              " ",
              <span data-version={revision(guest.runner, guest.observed_at_ms)}>
                {guest.state === "missing" ? "missing host evidence" : guest.state}
              </span>,
            )}
            {detailRow("Expectation", guest.expected.replaceAll("-", " "))}
            {detailRow("Last host observation", time(guest.observed_at_ms))}
            {services.map((service) =>
              detailRow(
                "Service",
                guestLink(service.id, service.name),
                " ",
                <span data-version={revision(service.id, service.latest?.checked_at_ms)}>
                  {checkOutcomeLabel(service, inStartupGrace)}
                </span>,
              ),
            )}
          </dl>
        </section>
      )}
    </>
  );
  const trend = detail && policyTrend(detail, samples, contact);
  const job = detail?.job_timing;
  const facts = (
    <aside class="detail-grid panel">
      <dl class="latest" {...observation}>
        {latest && detailRow("Latest check", time(latest.checked_at_ms))}
        {probe && latest && detailRow("Duration", probeDuration(source.kind, latest))}
        {latestReport && detailRow("Run ID", <code>{latestReport.run_id}</code>)}
        {evidence && detailRow("Evidence", evidence)}
        {latest?.status_code != null && detailRow("HTTP status", latest.status_code)}
        {tls && detailRow("TLS expiry", time(tls.expiresAtMs), " ", pill(tls.summary, tls.tone))}
        {detail && detailRow("Source", sourceLink(detail.source))}
      </dl>

      {detail?.availability && (
        <>
          <h3>Elapsed availability</h3>
          <dl data-availability="">{availabilityRows(source.id, detail.availability)}</dl>
        </>
      )}
      {!job && trend}
      {detail && (
        <details class="settings">
          <summary id="settings">Check settings</summary>
          <dl>
            {detailRow("Interval", formatDurationMs(detail.interval_ms))}
            {probe && detailRow("Timeout", formatDurationMs(detail.timeout_ms))}
            {alert && detailRow("Alert policy", alert.name)}
            {alert &&
              "certificate_within_ms" in alert &&
              detailRow("Certificate lead time", formatDurationMs(alert.certificate_within_ms))}
            {alert && "agent" in alert && (
              <>
                {detailRow("Agent", alert.agent)}
                {detailRow("Silent after", formatDurationMs(alert.silent_after_ms))}
              </>
            )}
            {alert && "measurement" in alert && (
              <>
                {detailRow("Measurement", alert.measurement)}
                {"above" in alert
                  ? detailRow("Above", gauge(alert.measurement, alert.above))
                  : detailRow("Below", gauge(alert.measurement, alert.below))}
                {detailRow("Clear at", gauge(alert.measurement, alert.clear_at))}
                {detailRow("Sustain", formatDurationMs(alert.sustain_ms))}
              </>
            )}
            {detail.report_within_ms && detailRow("Report within", formatDurationMs(detail.report_within_ms))}
            {detail.success_within_ms && detailRow("Success within", formatDurationMs(detail.success_within_ms))}
            {detailRow("Failure threshold", detail.failure_threshold)}
            {detailRow("Recovery threshold", detail.recovery_threshold)}
            {detailRow(
              "Reminders",
              detail.reminder_interval_ms ? formatDurationMs(detail.reminder_interval_ms) : "Off",
            )}
            {detail.depends_on.length > 0 && detailRow("Depends on", detail.depends_on.join(", "))}
            {detail.kind === "http" && (
              <>
                {detailRow("Expected status", formatExpectedStatus(detail.expected_status))}
                {detailRow("Follow redirects", detail.follow_redirects ? "Yes" : "No")}
              </>
            )}
          </dl>
        </details>
      )}
    </aside>
  );
  const results = (
    <div class="results stack">
      {detail && !samples.length && !page && <p class="panel">{emptyHistory}</p>}
      {windowed.length > stats.total && (
        <p class="skipped">{windowed.length - stats.total} skipped. Skipped results are excluded from the pass rate.</p>
      )}
      {!stats.total && control && (
        <div class="panel history-header">
          <span>No pass rate in this window.</span>
          {control}
        </div>
      )}
      {stats.total > 0 && (
        <div class="charts-grid stack">
          <AvailabilityStrip stats={stats} kind={source.kind} limit={limit} control={control} />
          {probe && <LatencyChart stats={stats} kind={source.kind} />}
        </div>
      )}
    </div>
  );
  return (
    <section data-owner={"detail:" + source.id} class="check-detail stack" aria-labelledby="check-name">
      {summary}
      {job && trend}
      {results}
      {facts}

      {(samples.length > 0 || page) && (
        <div id="check-history" class="history-section panel" tabindex="-1">
          <div class="history-header">
            <h2>History</h2>
            <ToggleGroup<HistoryFilter>
              label="Filter check history"
              options={[
                ["all", "All"],
                ["failures", "Failures only"],
              ]}
              selected={historyFilter}
              onChange={(filter) => {
                onHistoryFilter(filter);
                history(filter);
              }}
            />
          </div>
          {table}
          {page ? (
            <div class="history-actions" data-page={page}>
              {page === "failed" && <span role="alert">Could not load older results. </span>}
              <button type="button" data-focus="older" aria-disabled={String(page === "loading")} onClick={onLoadMore}>
                {page === "loading" ? "Loading…" : page === "failed" ? "Retry" : "Show older results"}
              </button>
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}
