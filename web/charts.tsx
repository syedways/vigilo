/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { DataTable, ToggleGroup } from "./controls";
import { Fragment, h } from "./dom";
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
  formatUtcTimestamp,
  kindLabel,
  outcomeLabel,
  probeDuration,
  reasonLabel,
  round1,
  safeHttpUrl,
  summarizeSamples,
} from "./model";

const READOUT_HINT = "Hover or use the left and right arrow keys to inspect samples.";

type SampleStats = ReturnType<typeof summarizeSamples>;

function HistoryTable({ samples, emptyText = "No results yet." }: { samples: readonly Sample[]; emptyText?: string }) {
  if (samples.length === 0) return <p>{emptyText}</p>;
  return (
    <DataTable columns={["Time (UTC)", "Result", "Reason", "HTTP status", "TLS expiry", "Duration", "Detail"]}>
      {samples.map((sample) => {
        const stamp = formatUtcTimestamp(sample.checked_at_ms);
        const tlsStamp = sample.tls_expires_at_ms != null ? formatUtcTimestamp(sample.tls_expires_at_ms) : null;
        return (
          <tr>
            <td>
              <time datetime={stamp}>{stamp}</time>
            </td>
            <td>{outcomeLabel(sample)}</td>
            <td>{reasonLabel(sample.reason) || "—"}</td>
            <td>{sample.status_code != null ? String(sample.status_code) : "—"}</td>
            <td>{tlsStamp ? <time datetime={tlsStamp}>{tlsStamp}</time> : "—"}</td>
            <td>{probeDuration(sample) ?? "—"}</td>
            <td>{sample.detail || "—"}</td>
          </tr>
        );
      })}
    </DataTable>
  );
}

function formatSlotSummary(slot: AvailabilitySlot): string {
  if (slot.sample) return formatSampleSummary(slot.sample);
  const range = `${formatUtcTimestamp(slot.startMs)} to ${formatUtcTimestamp(slot.endMs)}`;
  return `${range} — ${slot.up}/${slot.total} up`;
}

function formatSampleSummary(sample: Sample): string {
  const reason = reasonLabel(sample.reason);
  const parts = [
    formatUtcTimestamp(sample.checked_at_ms),
    outcomeLabel(sample),
    probeDuration(sample),
    sample.status_code != null ? `HTTP ${sample.status_code}` : null,
    reason || null,
  ].filter(Boolean);
  return parts.join(" · ");
}

function inspectPoint(index: number, summary: string, readout: () => HTMLElement) {
  const show = () => {
    readout().textContent = summary;
  };
  return {
    tabindex: index === 0 ? "0" : "-1",
    "aria-label": summary,
    onMouseEnter: show,
    onFocus: show,
    onKeyDown(event: KeyboardEvent) {
      const point = event.currentTarget as SVGElement;
      const next = (
        event.key === "ArrowRight"
          ? point.nextElementSibling
          : event.key === "ArrowLeft"
            ? point.previousElementSibling
            : null
      ) as SVGElement | null;
      if (next?.getAttribute("tabindex") == null) return;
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
  children?: unknown;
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

function DetailRow({ label, children }: { label: string; children?: unknown }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function AvailabilityStrip({ stats }: { stats: SampleStats }) {
  const slots = buildAvailabilitySlots(stats.chronological);
  const pctLabel = stats.availabilityPct != null ? `${stats.availabilityPct.toFixed(1)}%` : "—";
  const countLabel = stats.total > 0 ? `${stats.up}/${stats.total} up` : "No samples";
  const windowLabel = stats.spanMs > 0 ? `Over ${formatDurationMs(stats.spanMs)}` : "Loaded samples";
  let readoutEl!: HTMLElement;

  if (slots.length === 0) {
    return (
      <ChartCard label="Availability history" title="Availability" sub="Loaded samples" kpi="—">
        <p class="chart-empty">No availability samples yet.</p>
      </ChartCard>
    );
  }

  const width = 600;
  const height = 40;
  const gap = 2;
  const step = width / slots.length;
  const barW = Math.max(2, round1(step - gap));

  return (
    <ChartCard label="Availability history" title="Availability" sub={`${countLabel} · ${windowLabel}`} kpi={pctLabel}>
      <div
        class="chart-readout"
        ref={(el: HTMLElement) => {
          readoutEl = el;
        }}>
        {READOUT_HINT}
      </div>
      <svg
        class="avail-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="group"
        aria-labelledby="avail-title"
        aria-describedby="avail-desc">
        <title id="avail-title">{`Availability: ${pctLabel} (${countLabel})`}</title>
        <desc id="avail-desc">
          {`${slots.length} chronological sample buckets showing ${stats.up} passing and ${stats.down} failing samples.`}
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
              {...inspectPoint(idx, summary, () => readoutEl)}>
              <title>{summary}</title>
            </rect>
          );
        })}
      </svg>
    </ChartCard>
  );
}

function LatencyChart({ stats }: { stats: SampleStats }) {
  const width = 600;
  const height = 170;
  const pad = { top: 14, right: 12, bottom: 26, left: 48 };
  const series = buildLatencySeries(stats.chronological, width, height, pad);
  let readoutEl!: HTMLElement;

  if (series.points.length === 0) {
    return (
      <ChartCard label="Latency chart" title="Latency" sub="Response time (ms)" kpi="—">
        <p class="chart-empty">No samples recorded yet.</p>
      </ChartCard>
    );
  }

  return (
    <ChartCard
      label="Latency chart"
      title="Latency"
      sub={`Min ${stats.minMs} ms · Median ${stats.medianMs} ms · p95 ${stats.p95Ms} ms · Max ${stats.maxMs} ms`}
      kpi={`${stats.latestMs ?? 0} ms`}>
      <div
        class="chart-readout"
        ref={(el: HTMLElement) => {
          readoutEl = el;
        }}>
        {READOUT_HINT}
      </div>
      <svg
        class="chart-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="group"
        aria-labelledby="latency-title"
        aria-describedby="latency-desc">
        <title id="latency-title">{`Response latency across ${stats.total} samples`}</title>
        <desc id="latency-desc">
          {`Minimum ${stats.minMs} ms, median ${stats.medianMs} ms, 95th percentile ${stats.p95Ms} ms, maximum ${stats.maxMs} ms. Circles represent passing checks and squares represent failures.`}
        </desc>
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
                {...inspectPoint(idx, summary, () => readoutEl)}>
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
              {...inspectPoint(idx, summary, () => readoutEl)}>
              <title>{summary}</title>
            </rect>
          );
        })}
        <text class="chart-axis" x={pad.left} y={height - 6} text-anchor="start">
          {formatUtcTimestamp(series.startMs)}
        </text>
        {series.endMs !== series.startMs ? (
          <text class="chart-axis" x={width - pad.right} y={height - 6} text-anchor="end">
            {formatUtcTimestamp(series.endMs)}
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
          Jump to sample history table
        </a>
      </p>
    </ChartCard>
  );
}

function buildDiagnostics(source: CheckInfo, latest: Sample | null, tls: ReturnType<typeof formatTlsExpiry> | null) {
  const messages: string[] = [];
  let tone = "warn";
  if (latest?.outcome === "down") {
    tone = "bad";
    const reason = reasonLabel(latest.reason);
    const head = [
      outcomeLabel(latest),
      reason ? `(${reason})` : null,
      latest.status_code != null ? `HTTP ${latest.status_code}` : null,
    ]
      .filter(Boolean)
      .join(" ");
    messages.push(latest.detail ? `${head}: ${latest.detail}` : head);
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
    messages.push(`TLS certificate: ${tls.summary} (${tls.iso}).`);
  }
  return { messages, tone };
}

export function CheckDetailPanel({
  source,
  inStartupGrace,
  samples,
  historyFilter,
  hasMoreHistory,
  loadingMoreHistory,
  nowMs,
  onHistoryFilter,
  onLoadMore,
}: {
  source?: CheckDetail | CheckInfo;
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

  const displayName = checkDisplayName(source);
  const extUrl = safeHttpUrl(source.link);
  const detail = "interval_ms" in source ? source : undefined;
  const latest = source.latest ?? null;
  const outcomeText = checkOutcomeLabel(source, inStartupGrace);
  const outcomeTone = checkOutcomeTone(source);
  const tls = latest?.tls_expires_at_ms != null ? formatTlsExpiry(latest.tls_expires_at_ms, nowMs) : null;

  const { messages, tone } = buildDiagnostics(source, latest, tls);
  const stats = summarizeSamples(samples);
  let table!: HTMLElement;
  function history(filter: HistoryFilter) {
    const failures = filter === "failures" && samples.length > 0;
    return (
      <HistoryTable
        samples={failures ? samples.filter((s) => s.outcome === "down") : samples}
        emptyText={failures ? "No failed samples in the loaded history." : undefined}
      />
    );
  }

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

      <dl class="detail-grid">
        {detail ? (
          <>
            <DetailRow label="Interval">{formatDurationMs(detail.interval_ms)}</DetailRow>
            {detail.kind !== "reported" ? (
              <DetailRow label="Timeout">{formatDurationMs(detail.timeout_ms)}</DetailRow>
            ) : null}
            {detail.kind === "http" ? (
              <>
                <DetailRow label="Expected status">{formatExpectedStatus(detail.expected_status)}</DetailRow>
                <DetailRow label="Follow redirects">{detail.follow_redirects ? "Yes" : "No"}</DetailRow>
              </>
            ) : null}
          </>
        ) : null}
        <DetailRow label="Latest check">
          {latest ? (
            <>
              <time datetime={formatUtcTimestamp(latest.checked_at_ms)}>
                {formatUtcTimestamp(latest.checked_at_ms)}
              </time>
              {" ("}
              <span class="sample-age">{formatRelativeAge(latest.checked_at_ms, nowMs)}</span>
              {")"}
            </>
          ) : (
            "—"
          )}
        </DetailRow>
        {source.kind !== "reported" ? <DetailRow label="Duration">{probeDuration(latest) ?? "—"}</DetailRow> : null}
        {latest?.status_code != null ? <DetailRow label="HTTP status">{String(latest.status_code)}</DetailRow> : null}
        {tls ? (
          <DetailRow label="TLS expiry">
            <time datetime={tls.iso}>{tls.iso}</time>{" "}
            <span class="pill" data-tone={tls.tone}>
              {tls.summary}
            </span>
          </DetailRow>
        ) : null}
        <DetailRow label="Source">{latest?.source ?? "—"}</DetailRow>
      </dl>

      <div class="charts-grid">
        <AvailabilityStrip stats={stats} />
        {source.kind !== "reported" ? <LatencyChart stats={stats} /> : null}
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
        <div
          data-vigilo-history=""
          ref={(el: HTMLElement) => {
            table = el;
          }}>
          {history(historyFilter)}
        </div>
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
