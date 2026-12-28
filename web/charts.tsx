/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { axisTime, localTime, time } from "./time";
import { DataTable, limitList, ToggleGroup } from "./controls";
import { type Child, Fragment, h } from "./dom";
import { gaugeMetric } from "./resource-api";
import {
  type Availability,
  type CheckDetail,
  type ContactTiming,
  type Gauge,
  type CheckInfo,
  type HistoryFilter,
  type Sample,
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
  safeHttpUrl,
  sampleKey,
} from "./model";
import {
  type AvailabilitySlot,
  buildAvailabilitySlots,
  buildLatencySeries,
  latencyStats,
  round1,
  summarizeSamples,
} from "./history";

function chartReadout() {
  return <div class="chart-readout" aria-live="polite" />;
}

type ChartProps = { stats: ReturnType<typeof summarizeSamples>; kind: CheckInfo["kind"] };

function HistoryTable({
  check,
  samples,
  emptyText = "No results in the loaded history.",
}: {
  check: CheckInfo;
  samples: readonly Sample[];
  emptyText?: string | undefined;
}) {
  if (samples.length === 0) return <p>{emptyText}</p>;
  return (
    <div class="table-scroll" data-focus="samples" tabindex="0">
      <DataTable columns={["Time", "Result", "Reason", "HTTP status", "TLS expiry", "Duration", "Detail"]}>
        {samples.map((sample) => (
          <tr
            data-owner={["sample", check.id, sample.source, sample.checked_at_ms, sample.result?.run_id].join(":")}
            data-attention={sample.outcome === "down"}>
            {[
              time(sample.checked_at_ms),
              outcomeLabel(sample),
              reasonLabel(sample.reason) || "—",
              sample.status_code ?? "—",
              time(sample.tls_expires_at_ms),
              jobDuration(sample.result) ?? probeDuration(check.kind, sample) ?? "—",
              probeDetail(sample) ?? "—",
            ].map((cell) => (
              <td>{cell}</td>
            ))}
          </tr>
        ))}
      </DataTable>
    </div>
  );
}

function formatSlotSummary(slot: AvailabilitySlot, kind: CheckInfo["kind"]): string {
  if (slot.total === 1) return formatSampleSummary(slot.samples[0]!, kind);
  const range = `${localTime(slot.startMs)} to ${localTime(slot.endMs)}`;
  return `${range} with ${slot.up} of ${slot.total} up`;
}

function formatSampleSummary(sample: Sample, kind: CheckInfo["kind"]): string {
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

// Keep sample identities out of the DOM. A mixed bar follows its first failure.
const points = new WeakMap<Element, string[]>();
const keyboard = new WeakMap<Element, string>();

function bindPoint(point: Element, samples: readonly Sample[]) {
  points.set(point, samples.toSorted((a, b) => Number(a.outcome === "up") - Number(b.outcome === "up")).map(sampleKey));
  return point;
}

// Anonymous probes may be identical, including within one aggregated bar.
function uniquePoint(chart: Element, key: string) {
  let match: SVGElement | undefined;
  for (const point of chart.querySelectorAll<SVGElement>("rect")) {
    for (const sample of points.get(point) ?? []) {
      if (sample !== key) continue;
      if (match) return;
      match = point;
    }
  }
  return match;
}

// The last inspected point can differ from the keyboard focus after touch or hover.
const inspected = new WeakMap<Element, string>();

export function rememberInspection(host: HTMLElement) {
  const keys = Array.from(host.querySelectorAll(".chart-readout"), (el) => {
    const key = inspected.get(el);
    return key && uniquePoint(el.previousElementSibling!, key) ? key : undefined;
  });
  return () => {
    host.querySelectorAll(".chart-readout").forEach((readout, i) => {
      const key = keys[i];
      if (!key) return;
      const point = uniquePoint(readout.previousElementSibling!, key);
      if (point) {
        readout.textContent = point.getAttribute("aria-label");
        inspected.set(readout, key);
      }
    });
  };
}

export function chartFocus(active: Element | null, host: HTMLElement) {
  const keys = active && points.get(active);
  if (!keys) return;
  const key = keyboard.get(active) ?? keys[0]!;
  const unique = uniquePoint(active.parentElement!, key);
  const selector = "." + active.getAttribute("class");
  return () => {
    const first = host.querySelector<SVGElement>(selector);
    const item = unique && first && uniquePoint(first.parentElement!, key);
    if (item) {
      keyboard.set(item, key);
      first.tabIndex = -1;
      item.tabIndex = 0;
    }
    (item ?? host.querySelector<HTMLElement>(".history-section") ?? host).focus({ preventScroll: true });
  };
}

function inspectPoint(index: number, summary: string, readout: Element) {
  const show = (event: Event) => {
    const key = event.currentTarget instanceof Element && points.get(event.currentTarget)?.[0];
    if (key) inspected.set(readout, key);
    readout.textContent = summary;
  };
  return {
    tabindex: index === 0 ? "0" : "-1",
    "aria-label": summary,
    onClick: show,
    onMouseEnter: show,
    onFocus: show,
    onKeyDown(event: KeyboardEvent & { currentTarget: SVGElement }) {
      const point = event.currentTarget;
      const next =
        event.key === "ArrowRight"
          ? point.nextElementSibling
          : event.key === "ArrowLeft"
            ? point.previousElementSibling
            : null;
      if (!(next instanceof SVGElement) || !next.hasAttribute("tabindex")) return;
      event.preventDefault();
      point.tabIndex = -1;
      next.tabIndex = 0;
      next.focus();
    },
  };
}

function ChartCard({ title, sub, kpi, children }: { title: string; sub: string; kpi: string; children?: Child }) {
  return (
    <figure>
      <div class="history-header">
        <h3>{title}</h3>
        <strong>{kpi}</strong>
      </div>
      <p class="chart-summary">{sub}</p>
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
        <strong>{uptimeLabel(uptime_percent)}</strong>
      </dd>
      <dd>
        {elapsed(up_ms)} up · {elapsed(down_ms)} down
      </dd>
      <dd>
        {elapsed(up_ms + down_ms)} covered · {elapsed(unknown_ms)} unknown
      </dd>
    </div>
  ));
}

function uptimeLabel(rate: number | null) {
  if (rate === null) return "No coverage";
  if (rate > 99.9 && rate < 100) return ">99.9% uptime";
  if (rate > 0 && rate < 0.1) return "<0.1% uptime";
  return (Math.round(rate * 10) / 10).toFixed(1) + "% uptime";
}

function AvailabilityStrip({ stats, kind }: ChartProps) {
  const slots = buildAvailabilitySlots(stats.chronological);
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
  const barW = Math.max(2, round1(step - gap));

  const readout = chartReadout();
  return (
    <ChartCard title="Sample pass rate" sub={countLabel + windowLabel} kpi={pctLabel}>
      <svg class="avail-svg" viewBox={`0 0 ${width} ${height}`} role="group" aria-labelledby="availability">
        <title id="availability">{`Sample pass rate: ${pctLabel} (${countLabel})`}</title>
        <desc>{`${stats.up} passing and ${stats.down} failing samples. Short bars failed. Medium bars are mixed.`}</desc>
        {slots.map((slot, idx) => {
          const x = round1(idx * step + gap / 2);
          const summary = formatSlotSummary(slot, kind);
          const barHeight = slot.tone === "ok" ? 32 : slot.tone === "warn" ? 22 : 12;
          return bindPoint(
            <rect
              class="avail-bar"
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
    </ChartCard>
  );
}

function LatencyChart({ stats, kind }: ChartProps) {
  const width = 600;
  const height = 170;
  // Allow an extra digit when rounding up the scale, plus the unit and gap.
  const pad = { top: 14, right: 12, bottom: 26, left: 40 + 9 * String(stats.maxMs).length };
  const series = buildLatencySeries(stats, width, height, pad);

  const successes = latencyStats(stats.chronological.filter((s) => s.outcome === "up"));
  const latency = successes
    ? `Successful probes · median ${successes.medianMs} ms · p95 ${successes.p95Ms} ms`
    : "No successful probes";
  const readout = chartReadout();
  return (
    <ChartCard
      title="Probe durations"
      sub={latency}
      kpi={stats.down ? `${stats.down} failed` : `${stats.total} passed`}>
      <svg class="chart-svg" viewBox={`0 0 ${width} ${height}`} role="group" aria-labelledby="latency">
        <title id="latency">{`Latency for ${stats.total} samples`}</title>
        <desc>{latency}. Outlined squares show failures.</desc>
        {series.yTicks.map((tick) => (
          <>
            <line class="chart-grid" x1={pad.left} y1={tick.y} x2={width - pad.right} y2={tick.y} />
            <text class="chart-axis" x={pad.left - 6} y={tick.y + 3} text-anchor="end">
              {`${tick.value} ms`}
            </text>
          </>
        ))}
        {series.linePath ? <path class="chart-line" d={series.linePath} /> : null}
        {series.points.map((pt, idx) => {
          const summary = formatSampleSummary(pt.sample, kind);
          return bindPoint(
            <rect
              class="chart-point"
              data-tone={pt.sample.outcome === "up" ? "ok" : "bad"}
              x={round1(pt.x - 4)}
              y={round1(pt.y - 4)}
              width={8}
              height={8}
              {...inspectPoint(idx, summary, readout)}>
              <title>{summary}</title>
            </rect>,
            [pt.sample],
          );
        })}
        <text class="chart-axis" x={pad.left} y={height - 6} text-anchor="start">
          {axisTime(series.startMs)}
        </text>
        {series.endMs !== series.startMs ? (
          <text class="chart-axis" x={width - pad.right} y={height - 6} text-anchor="end">
            {axisTime(series.endMs)}
          </text>
        ) : null}
      </svg>
      {readout}
      {stats.reasonCounts.length > 0 ? (
        <details class="chart-alt">
          <summary id="breakdown" data-focus="breakdown">
            Failure breakdown
          </summary>
          <ul>
            {stats.reasonCounts.map((item) => (
              <li>{`${item.label}: ${item.count}`}</li>
            ))}
          </ul>
        </details>
      ) : null}
    </ChartCard>
  );
}

function guestLink(id: string, name = id) {
  return (
    <a data-field={"guest:" + id} data-focus={"guest:" + id} data-check={id} href={`/checks?check=${id}`}>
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
    messages.push(message && source.kind !== "reported" ? message : [head, message].filter(Boolean).join(" "));
  }
  if (source.stale) {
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
  if (kind === "due") return captured >= stamp ? " · Overdue" : "";
  return " · " + span(captured - stamp) + (captured >= stamp ? " ago" : "");
}

function timedFact(label: string, stamp: number, captured: number, kind: "age" | "due") {
  return detailRow(
    label,
    time(stamp),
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

function policyTrend(detail: CheckDetail, samples: readonly Sample[], contact?: ContactTiming) {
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
    link = "/agents?q=" + encodeURIComponent(rule.agent);
    action = "View agent";
    facts =
      contact.last_contact_ms === null
        ? detailRow("Last contact", "Never seen")
        : timedFact("Last contact", contact.last_contact_ms, contact.captured_at_ms, "age");
  } else if (timing) {
    heading = "Job reports";
    link = "/sources?q=" + id;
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
    link = "/resources?resource=" + id + "&metric=" + metric;
    action = "View resource history";
  }
  const signal = (sample: Sample): string => {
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
  return (
    <section data-policy-trend="">
      <div class="history-header">
        <h3>{heading}</h3>
        <a data-focus="policy-link" href={link}>
          {action}
        </a>
      </div>
      {facts && <dl class="detail-grid">{facts}</dl>}
      {!samples.length ? (
        <p>No observations.</p>
      ) : (
        <dl class="detail-grid">
          {samples.slice(0, 5).map((sample, i) => {
            const prior = samples[i + 1];
            const gap =
              prior &&
              detail.kind !== "reported" &&
              sample.checked_at_ms - prior.checked_at_ms > 2 * detail.interval_ms + detail.timeout_ms;
            return (
              <div data-owner={["trend", detail.id, sample.checked_at_ms, sample.result?.run_id].join(":")}>
                <dt>{time(sample.checked_at_ms)}</dt>
                <dd>{signal(sample) + (gap ? " · After gap" : "")}</dd>
              </div>
            );
          })}
        </dl>
      )}
    </section>
  );
}

export function historyKey(id: string, filter: HistoryFilter) {
  return "history:" + id + ":" + filter;
}

export function CheckDetailPanel({
  expanded,
  source,
  detail,
  contact,
  services,
  tls,
  inStartupGrace,
  samples,
  historyFilter,
  page,
  onHistoryFilter,
  onLoadMore,
}: {
  expanded: Set<string>;
  source: CheckInfo | undefined;
  detail: CheckDetail | undefined;
  contact: ContactTiming | undefined;
  services: CheckInfo[];
  tls: ReturnType<typeof formatTlsExpiry> | null;
  inStartupGrace: boolean;
  samples: readonly Sample[];
  historyFilter: HistoryFilter;
  page: "loading" | "failed" | "ready" | undefined;
  onHistoryFilter: (next: HistoryFilter) => void;
  onLoadMore: () => void;
}) {
  if (!source) return <div hidden />;
  const guest = detail?.guest;
  const extUrl = safeHttpUrl(source.link);
  const latest = source.latest;
  const observation = {
    "data-version": [latest?.source, latest?.checked_at_ms, detail?.latest?.result?.run_id].join(":"),
  };
  const outcomeText = checkOutcomeLabel(source, inStartupGrace);
  const outcomeTone = checkOutcomeTone(source);

  const { messages, tone } = buildDiagnostics(source, detail);
  const alert = detail?.alert_policy;
  const probe = isProbe(source.kind);
  const stats = summarizeSamples(samples);
  const last = stats.chronological.at(-1);
  const separate =
    latest &&
    (latest.checked_at_ms !== last?.checked_at_ms ||
      latest.duration_ms !== last.duration_ms ||
      latest.status_code !== last.status_code);
  function history(filter: HistoryFilter) {
    const failures = filter === "failures" && samples.length > 0;
    const historyTable = (
      <HistoryTable
        check={source!}
        samples={failures ? samples.filter((s) => s.outcome === "down") : samples}
        emptyText={failures ? "No failed samples in the loaded history." : undefined}
      />
    );
    table.replaceChildren(historyTable);
    const body = table.querySelector("tbody");
    if (body) limitList(body, expanded, historyKey(source!.id, filter));
  }

  const table = <div data-vigilo-history="" />;
  history(historyFilter);
  return (
    <section data-owner={"detail:" + source.id} class="check-detail" aria-label="Check details">
      <div class="detail-header">
        <div>
          <h2>{source.name}</h2>
          {source.name !== source.id ? <code class="detail-id">{source.id}</code> : null}
        </div>
        <div class="detail-badges">
          <span {...observation} class="pill" data-tone={outcomeTone}>
            {outcomeText}
          </span>
          <span>{kindLabel(source.kind)}</span>
          {source.group ? <span>{source.group}</span> : null}
          {extUrl ? (
            <a data-focus="target" href={extUrl} rel="noopener noreferrer">
              Open target
            </a>
          ) : null}
        </div>
      </div>

      {messages.length > 0 ? (
        <div class="diag-callout" data-tone={tone} {...observation}>
          {messages.map((msg) => (
            <p>{msg}</p>
          ))}
        </div>
      ) : null}

      {guest && (
        <section class="guest-details">
          <h3>{`Guest ${guest.name} on ${guest.source}`}</h3>
          <dl class="detail-grid">
            {detailRow(
              "Runner",
              guestLink(guest.runner),
              " ",
              <span data-version={guest.runner + ":" + guest.observed_at_ms}>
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
                <span data-version={service.id + ":" + service.latest?.checked_at_ms}>
                  {checkOutcomeLabel(service, inStartupGrace)}
                </span>,
              ),
            )}
          </dl>
        </section>
      )}
      {detail && (
        <details class="settings">
          <summary id="settings" data-focus="settings">
            Check settings
          </summary>
          <dl class="detail-grid">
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
      <dl class="detail-grid" {...observation}>
        {latest && detailRow("Latest check", time(latest.checked_at_ms))}
        {probe && separate && detailRow("Duration", probeDuration(source.kind, latest))}
        {latest?.status_code != null && separate && detailRow("HTTP status", latest.status_code)}
        {tls &&
          detailRow(
            "TLS expiry",
            time(tls.expiresAtMs),
            " ",
            <span class="pill" data-tone={tls.tone}>
              {tls.summary}
            </span>,
          )}
        {detail && detailRow("Source", <span data-version="">{detail.source}</span>)}
      </dl>

      {detail?.availability && (
        <>
          <h3>Elapsed availability</h3>
          <dl data-availability="">{availabilityRows(source.id, detail.availability)}</dl>
        </>
      )}
      {detail && policyTrend(detail, samples, contact)}
      {detail && !samples.length && !page && <p>No results in the loaded history.</p>}
      {samples.length > stats.total && (
        <p>{samples.length - stats.total} skipped. Skipped results are excluded from the pass rate.</p>
      )}
      {stats.total > 0 && (
        <div class="charts-grid">
          <AvailabilityStrip stats={stats} kind={source.kind} />
          {probe && <LatencyChart stats={stats} kind={source.kind} />}
        </div>
      )}

      {(samples.length > 0 || page) && (
        <div data-focus="history" class="history-section" tabindex="-1">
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
