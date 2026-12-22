/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { axisTime, localTime, time } from "./time";
import { DataTable, ToggleGroup } from "./controls";
import { type Child, Fragment, h } from "./dom";
import {
  type CheckDetail,
  type CheckInfo,
  type HistoryFilter,
  type Sample,
  type AvailabilitySlot,
  buildAvailabilitySlots,
  buildLatencySeries,
  checkDisplayName,
  checkOutcomeLabel,
  checkOutcomeTone,
  formatDurationMs,
  formatExpectedStatus,
  formatRelativeAge,
  formatTlsExpiry,
  kindLabel,
  outcomeLabel,
  probeDuration,
  reasonLabel,
  round1,
  safeHttpUrl,
  summarizeSamples,
} from "./model";

function chartReadout() {
  return <div class="chart-readout">Tap, hover or use arrow keys to inspect samples.</div>;
}

type SampleStats = ReturnType<typeof summarizeSamples>;

function HistoryTable({
  samples,
  emptyText = "No results yet.",
}: {
  samples: readonly Sample[];
  emptyText?: string | undefined;
}) {
  if (samples.length === 0) return <p>{emptyText}</p>;
  return (
    <DataTable columns={["Time", "Result", "Reason", "HTTP status", "TLS expiry", "Duration", "Detail"]}>
      {samples.map((sample) => (
        <tr>
          {[
            time(sample.checked_at_ms),
            outcomeLabel(sample),
            reasonLabel(sample.reason) || "—",
            sample.status_code ?? "—",
            time(sample.tls_expires_at_ms),
            probeDuration(sample) ?? "—",
            sample.detail || "—",
          ].map((cell) => (
            <td>{cell}</td>
          ))}
        </tr>
      ))}
    </DataTable>
  );
}

function formatSlotSummary(slot: AvailabilitySlot): string {
  if (slot.sample) return formatSampleSummary(slot.sample);
  const range = `${localTime(slot.startMs)} to ${localTime(slot.endMs)}`;
  return `${range} — ${slot.up}/${slot.total} up`;
}

function formatSampleSummary(sample: Sample): string {
  const reason = reasonLabel(sample.reason);
  const parts = [
    localTime(sample.checked_at_ms),
    outcomeLabel(sample),
    probeDuration(sample),
    sample.status_code != null ? `HTTP ${sample.status_code}` : null,
    reason || null,
  ].filter(Boolean);
  return parts.join(" · ");
}

function inspectPoint(index: number, summary: string, readout: Element) {
  const show = () => {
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

function ChartCard({
  label,
  title,
  sub,
  kpi,
  children,
}: {
  label: string;
  title: string;
  sub: string;
  kpi: string;
  children?: Child;
}) {
  return (
    <figure class="chart-card" aria-label={label}>
      <div class="chart-header">
        <div>
          <h3>{title}</h3>
          <p class="chart-sub">{sub}</p>
        </div>
        <div class="chart-kpi">{kpi}</div>
      </div>
      {children}
    </figure>
  );
}

function detailRow(label: string, ...children: Child[]) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function AvailabilityStrip({ stats }: { stats: SampleStats }) {
  const chart = { label: "Availability history", title: "Availability" };
  const slots = buildAvailabilitySlots(stats.chronological);
  const pctLabel = stats.availabilityPct != null ? `${stats.availabilityPct.toFixed(1)}%` : "—";
  const countLabel = `${stats.up}/${stats.total} up`;
  const windowLabel = stats.spanMs > 0 ? `Over ${formatDurationMs(stats.spanMs)}` : "Loaded samples";

  if (slots.length === 0) {
    return (
      <ChartCard {...chart} sub="Loaded samples" kpi="—">
        <p class="chart-empty">No availability samples yet.</p>
      </ChartCard>
    );
  }

  const width = 600;
  const height = 40;
  const gap = 2;
  const step = width / slots.length;
  const barW = Math.max(2, round1(step - gap));

  const readout = chartReadout();
  return (
    <ChartCard {...chart} sub={`${countLabel} · ${windowLabel}`} kpi={pctLabel}>
      {readout}
      <svg
        class="avail-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="group"
        aria-labelledby="avail-title"
        aria-describedby="avail-desc">
        <title id="avail-title">{`Availability: ${pctLabel} (${countLabel})`}</title>
        <desc id="avail-desc">
          {`${slots.length} chronological sample buckets showing ` +
            `${stats.up} passing and ${stats.down} failing samples.`}
        </desc>
        {slots.map((slot, idx) => {
          const x = round1(idx * step + gap / 2);
          const summary = formatSlotSummary(slot);
          return (
            <rect
              class="avail-bar"
              data-tone={slot.tone}
              x={x}
              y={4}
              width={barW}
              height={height - 8}
              rx={2}
              {...inspectPoint(idx, summary, readout)}>
              <title>{summary}</title>
            </rect>
          );
        })}
      </svg>
    </ChartCard>
  );
}

function LatencyChart({ stats }: { stats: SampleStats }) {
  const chart = { label: "Latency chart", title: "Latency" };
  const width = 600;
  const height = 170;
  const pad = { top: 14, right: 12, bottom: 26, left: 48 };
  const series = buildLatencySeries(stats.chronological, width, height, pad);

  if (series.points.length === 0) {
    return (
      <ChartCard {...chart} sub="Response time (ms)" kpi="—">
        <p class="chart-empty">No samples recorded yet.</p>
      </ChartCard>
    );
  }

  const latency = `Minimum ${stats.minMs} ms · Median ${stats.medianMs} ms · 95th percentile ${stats.p95Ms} ms · Maximum ${stats.maxMs} ms`;
  const readout = chartReadout();
  return (
    <ChartCard {...chart} sub={latency} kpi={`${stats.latestMs ?? 0} ms`}>
      {readout}
      <svg
        class="chart-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="group"
        aria-labelledby="latency-title"
        aria-describedby="latency-desc">
        <title id="latency-title">{`Response latency across ${stats.total} samples`}</title>
        <desc id="latency-desc">{latency}. Circles represent passing checks and squares represent failures.</desc>
        {series.yTicks.map((tick) => (
          <>
            <line class="chart-grid" x1={pad.left} y1={tick.y} x2={width - pad.right} y2={tick.y} />
            <text class="chart-axis" x={pad.left - 6} y={tick.y + 3} text-anchor="end">
              {`${tick.value} ms`}
            </text>
          </>
        ))}
        {series.areaPath ? <path class="chart-area" d={series.areaPath} /> : null}
        {series.linePath ? <path class="chart-line" d={series.linePath} /> : null}
        {series.points.map((pt, idx) => {
          const summary = formatSampleSummary(pt.sample);
          if (pt.sample.outcome === "up") {
            return (
              <circle
                class="chart-point"
                data-tone="ok"
                cx={pt.x}
                cy={pt.y}
                r={3.5}
                {...inspectPoint(idx, summary, readout)}>
                <title>{summary}</title>
              </circle>
            );
          }
          return (
            <rect
              class="chart-point"
              data-tone="bad"
              x={round1(pt.x - 4)}
              y={round1(pt.y - 4)}
              width={8}
              height={8}
              transform={`rotate(45 ${pt.x} ${pt.y})`}
              {...inspectPoint(idx, summary, readout)}>
              <title>{summary}</title>
            </rect>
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
      {stats.reasonCounts.length > 0 ? (
        <details class="chart-alt">
          <summary>Failure breakdown</summary>
          <ul>
            {stats.reasonCounts.map((item) => (
              <li>{`${item.label}: ${item.count}`}</li>
            ))}
          </ul>
        </details>
      ) : null}
      <p class="chart-alt">
        <a class="history-jump" href="#check-history-table">
          Jump to sample history
        </a>
      </p>
    </ChartCard>
  );
}

function buildDiagnostics(
  source: CheckInfo,
  detail: CheckDetail | undefined,
  tls: ReturnType<typeof formatTlsExpiry> | null,
) {
  const latest = source.latest;
  const messages: string[] = [];
  let tone = "warn";
  if (latest?.outcome === "down") {
    tone = "bad";
    const head = `Down (${reasonLabel(latest.reason)})` + (latest.status_code ? ` HTTP ${latest.status_code}` : "");
    const message = detail?.latest?.detail;
    messages.push(message ? `${head}: ${message}` : head);
  }
  if (source.stale) {
    messages.push(
      source.kind === "reported"
        ? "A report or success deadline has passed. See Sources for details."
        : "Sample is stale. No recent result has arrived.",
    );
  }
  if (tls && tls.tone !== "ok") {
    if (tls.tone === "bad") tone = "bad";
    messages.push(`TLS certificate: ${tls.summary} (${localTime(tls.expiresAtMs)}).`);
  }
  return { messages, tone };
}

export function CheckDetailPanel({
  source,
  detail,
  services,
  tls,
  inStartupGrace,
  samples,
  historyFilter,
  hasMoreHistory,
  loadingMoreHistory,
  nowMs,
  onHistoryFilter,
  onLoadMore,
}: {
  source: CheckInfo | undefined;
  detail: CheckDetail | undefined;
  services: CheckInfo[];
  tls: ReturnType<typeof formatTlsExpiry> | null;
  inStartupGrace: boolean;
  samples: readonly Sample[];
  historyFilter: HistoryFilter;
  hasMoreHistory: boolean;
  loadingMoreHistory: boolean;
  nowMs: number;
  onHistoryFilter: (next: HistoryFilter) => void;
  onLoadMore: () => void;
}) {
  if (!source) {
    return (
      <section class="check-detail" aria-label="Check details">
        <p>No checks configured.</p>
      </section>
    );
  }

  const guest = detail?.guest;
  const displayName = checkDisplayName(source);
  const extUrl = safeHttpUrl(source.link);
  const latest = source.latest;
  const outcomeText = checkOutcomeLabel(source, inStartupGrace);
  const outcomeTone = checkOutcomeTone(source);

  const { messages, tone } = buildDiagnostics(source, detail, tls);
  const stats = summarizeSamples(samples);
  function history(filter: HistoryFilter) {
    const failures = filter === "failures" && samples.length > 0;
    return (
      <HistoryTable
        samples={failures ? samples.filter((s) => s.outcome === "down") : samples}
        emptyText={failures ? "No failed samples in the loaded history." : undefined}
      />
    );
  }

  const table = <div data-vigilo-history="">{history(historyFilter)}</div>;
  return (
    <section class="check-detail" aria-label="Check details">
      <div class="detail-header">
        <div>
          <h2>{displayName}</h2>
          {displayName !== source.id ? <p class="detail-id">{`ID: ${source.id}`}</p> : null}
        </div>
        <div class="detail-badges">
          <span class="pill" data-tone={outcomeTone}>
            {outcomeText}
          </span>
          <span class="pill">{kindLabel(source.kind)}</span>
          {source.group ? <span class="pill">{source.group}</span> : null}
          {extUrl ? (
            <a href={extUrl} rel="noopener noreferrer">
              Open target
            </a>
          ) : null}
        </div>
      </div>

      {messages.length > 0 ? (
        <div class="diag-callout" data-tone={tone}>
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
              <a href={`/checks?check=${guest.runner}`}>{guest.runner}</a>,
              " · ",
              guest.state === "missing" ? "missing host evidence" : guest.state,
            )}
            {detailRow("Expectation", guest.expected.replaceAll("-", " "))}
            {detailRow("Last host observation", time(guest.observed_at_ms))}
            {services.map((service) =>
              detailRow(
                "Service",
                <a href={`/checks?check=${service.id}`}>{service.name}</a>,
                " · ",
                checkOutcomeLabel(service, inStartupGrace),
              ),
            )}
          </dl>
        </section>
      )}
      <dl class="detail-grid">
        {detail ? (
          <>
            {detailRow("Interval", formatDurationMs(detail.interval_ms))}
            {detail.kind !== "reported" && detailRow("Timeout", formatDurationMs(detail.timeout_ms))}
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
          </>
        ) : null}
        {detailRow(
          "Latest check",
          latest ? (
            <>
              {time(latest.checked_at_ms)}
              {" ("}
              <span class="sample-age">{formatRelativeAge(latest.checked_at_ms, nowMs)}</span>
              {")"}
            </>
          ) : (
            "—"
          ),
        )}
        {source.kind !== "reported" && detailRow("Duration", probeDuration(latest) ?? "—")}
        {latest?.status_code != null && detailRow("HTTP status", latest.status_code)}
        {tls &&
          detailRow(
            "TLS expiry",
            time(tls.expiresAtMs),
            " ",
            <span class="pill" data-tone={tls.tone}>
              {tls.summary}
            </span>,
          )}
        {detailRow("Source", detail?.source ?? latest?.source ?? "—")}
      </dl>

      <div class="charts-grid">
        <AvailabilityStrip stats={stats} />
        {source.kind !== "reported" && <LatencyChart stats={stats} />}
      </div>

      <div id="check-history-table" class="history-section" tabindex="-1">
        <div class="history-header">
          <h2>{`History for ${displayName}`}</h2>
          <ToggleGroup<HistoryFilter>
            label="Filter check history"
            options={[
              ["all", `All (${samples.length})`],
              ["failures", `Failures only (${stats.down})`],
            ]}
            selected={historyFilter}
            onChange={(filter) => {
              onHistoryFilter(filter);
              table.replaceChildren(history(filter));
            }}
          />
        </div>
        {table}
        {hasMoreHistory ? (
          <div class="history-actions">
            <button type="button" aria-disabled={String(loadingMoreHistory)} onClick={onLoadMore}>
              {loadingMoreHistory ? "Loading..." : "Load older samples"}
            </button>
          </div>
        ) : null}
      </div>
    </section>
  );
}
