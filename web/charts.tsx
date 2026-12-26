/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { absolute, axisTime, localTime, time } from "./time";
import { rememberView } from "./selection";
import { DataTable, limitList, rowToggle, ToggleGroup } from "./controls";
import { type Child, Fragment, h } from "./dom";
import {
  type CheckDetail,
  type CheckInfo,
  type HistoryFilter,
  type Sample,
  checkOutcomeLabel,
  checkOutcomeTone,
  formatDurationMs,
  formatUptime,
  formatExpectedStatus,
  formatTlsExpiry,
  kindLabel,
  outcomeLabel,
  probeDuration,
  reasonLabel,
  reportEvidence,
  safeHttpUrl,
  sampleKey,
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

function chartReadout(last: Sample) {
  return (
    <div class="chart-readout" aria-live="polite">
      Latest in range · {formatSampleSummary(last)}
    </div>
  );
}

type SampleStats = ReturnType<typeof summarizeSamples>;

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
  const reported = check.kind === "reported";
  const http = check.kind === "http" || samples.some((s) => s.status_code !== null || s.tls_expires_at_ms !== null);
  const fields = reported ? ["Run ID", "Evidence"] : http ? ["HTTP status", "TLS expiry", "Duration"] : ["Duration"];
  const columns = ["Time", "Result", "Reason", ...fields, "Detail"];
  return (
    <div class="table-scroll" data-focus="samples" tabindex="0">
      <DataTable columns={columns}>
        {samples.map((sample) => {
          const stamp = time(sample.checked_at_ms);
          const owner = ["sample", check.id, sample.source, sample.checked_at_ms, sample.result?.run_id].join(":");
          return (
            <tr data-owner={owner} data-attention={sample.outcome === "down"}>
              {[
                <>
                  {stamp}
                  <button {...rowToggle(owner, stamp.title)} />
                </>,
                <span
                  class="pill"
                  data-tone={sample.outcome === "up" ? "ok" : sample.outcome === "down" ? "bad" : "warn"}>
                  {outcomeLabel(sample)}
                </span>,
                reasonLabel(sample.reason) || "—",
                ...(reported
                  ? [sample.result?.run_id ?? "—", (sample.result && reportEvidence(sample.result)) || "—"]
                  : [
                      ...(http ? [sample.status_code ?? "—", time(sample.tls_expires_at_ms)] : []),
                      probeDuration(sample) ?? "—",
                    ]),
                sample.detail || "—",
              ].map((cell, index) => (
                <td
                  data-label={columns[index]}
                  data-field={
                    columns[index] === "Duration" ? "duration" : columns[index] === "Detail" ? "detail" : undefined
                  }
                  data-blank={cell === "—" && columns[index] !== "Duration"}>
                  {cell}
                </td>
              ))}
            </tr>
          );
        })}
      </DataTable>
    </div>
  );
}

function formatSlotSummary(slot: AvailabilitySlot): string {
  if (slot.total === 1) return formatSampleSummary(slot.samples[0]!);
  const range = `${localTime(slot.startMs)} to ${localTime(slot.endMs)}`;
  return `${range} with ${slot.up} of ${slot.total} up`;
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

function markInspection(readout: Element, point: Element, key = points.get(point)?.[0]) {
  readout.previousElementSibling?.querySelector("[data-inspected]")?.removeAttribute("data-inspected");
  point.setAttribute("data-inspected", "");
  if (key) inspected.set(readout, key);
  readout.textContent = point.getAttribute("aria-label");
}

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
      if (point) markInspection(readout, point, key);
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
      const next =
        event.key === "Home"
          ? point.parentElement?.querySelector("rect")
          : event.key === "End"
            ? point.parentElement?.querySelector("rect:last-of-type")
            : event.key === "ArrowRight"
              ? point.nextElementSibling
              : event.key === "ArrowLeft"
                ? point.previousElementSibling
                : null;
      if (!(next instanceof SVGElement) || !points.has(next)) return;
      event.preventDefault();
      point.tabIndex = -1;
      next.tabIndex = 0;
      next.focus();
    },
  };
}

function ChartCard({
  title,
  sub,
  kpi,
  control,
  children,
}: {
  title: string;
  sub: string;
  kpi: string;
  control?: Child;
  children?: Child;
}) {
  return (
    <figure>
      <div class="history-header">
        <h3>{title}</h3>
        {control}
      </div>
      <div class="numbers">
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

function AvailabilityStrip({ stats, limit, control }: { stats: SampleStats; limit: number; control: Child }) {
  const slots = buildAvailabilitySlots(stats.chronological, limit || 60);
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

  const readout = chartReadout(stats.chronological.at(-1)!);
  return (
    <ChartCard
      title="Sample pass rate"
      sub={countLabel + windowLabel + (stats.down ? " · " + stats.down + " failed" : "")}
      kpi={pctLabel}
      control={control}>
      <svg
        class="avail-svg"
        preserveAspectRatio="none"
        viewBox={`0 0 ${width} ${height}`}
        role="group"
        aria-labelledby="availability">
        <title id="availability">{`Sample pass rate: ${pctLabel} (${countLabel})`}</title>
        <desc>{`${stats.up} passing and ${stats.down} failing samples. Short bars failed. Medium bars are mixed.`}</desc>
        {slots.map((slot, idx) => {
          const x = round1(idx * step + (step - barW) / 2);
          const summary = formatSlotSummary(slot);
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
      {stats.spanMs > 0 && (
        <div class="bounds">
          {[stats.chronological[0]!, stats.chronological.at(-1)!].map(({ checked_at_ms: ms }) => (
            <time datetime={new Date(ms).toISOString()} title={localTime(ms)}>
              {axisTime(ms)}
            </time>
          ))}
        </div>
      )}
      {stats.total > slots.length && (
        <small>
          {slots.length} bars group {stats.total} results. Medium bars contain mixed outcomes.
        </small>
      )}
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

function LatencyChart({ stats }: { stats: SampleStats }) {
  const width = 600;
  const height = 170;
  // Allow an extra digit when rounding up the scale, plus the unit and gap.
  const pad = { top: 14, right: 12, bottom: 26, left: 40 + 9 * String(stats.maxMs).length };
  const series = buildLatencySeries(stats, width, height, pad);
  const plotWidth = width - pad.left - pad.right;

  const successes = latencyStats(stats.chronological.filter((s) => s.outcome === "up"));
  const latency = successes
    ? `Successful probes · median ${successes.medianMs} ms · p95 ${successes.p95Ms} ms`
    : "No successful probes";
  const readout = chartReadout(stats.chronological.at(-1)!);
  return (
    <ChartCard title="Probe durations" sub={latency} kpi={`${stats.chronological.at(-1)!.duration_ms} ms`}>
      <svg class="chart-svg" height={height} role="group" aria-labelledby="latency">
        <title id="latency">{`Latency for ${stats.total} samples`}</title>
        <desc>{latency}. Outlined squares show failures.</desc>
        {series.yTicks.map((tick) => (
          <>
            <line class="chart-grid" x1={pad.left} y1={tick.y} x2="100%" y2={tick.y} />
            <text class="chart-axis" x={pad.left - 6} y={tick.y + 3} text-anchor="end">
              {`${tick.value} ms`}
            </text>
          </>
        ))}
        <svg x={pad.left} width={`calc(100% - ${pad.left + pad.right}px)`} height={height} overflow="visible">
          {series.linePath && (
            <svg viewBox={`${pad.left} 0 ${plotWidth} ${height}`} preserveAspectRatio="none" overflow="visible">
              <path class="chart-line" d={series.linePath} vector-effect="non-scaling-stroke" />
            </svg>
          )}
          {series.points.map((pt, idx) => {
            const summary = formatSampleSummary(pt.sample);
            return bindPoint(
              <rect
                class="chart-point"
                data-tone={pt.sample.outcome === "up" ? "ok" : "bad"}
                x={((pt.x - pad.left) * 100) / plotWidth + "%"}
                transform="translate(-4)"
                y={round1(pt.y - 4)}
                width={8}
                height={8}
                {...inspectPoint(idx, summary, readout)}>
                <title>{summary}</title>
              </rect>,
              [pt.sample],
            );
          })}
        </svg>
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
      {stats.down > 0 && <small class="failure-key">Squares show failed probes with measured durations.</small>}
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

export function historyKey(id: string, filter: HistoryFilter) {
  return "history:" + id + ":" + filter;
}

export function CheckDetailPanel({
  expanded,
  source,
  detail,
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
  expanded: Set<string>;
  source: CheckInfo | undefined;
  detail: CheckDetail | undefined;
  services: CheckInfo[];
  tls: ReturnType<typeof formatTlsExpiry> | null;
  inStartupGrace: boolean;
  samples: readonly Sample[];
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
  const report = latestReport ?? samples.find((s) => s.result)?.result;
  const evidence = latestReport && reportEvidence(latestReport);
  const observation = {
    "data-version": [latest?.source, latest?.checked_at_ms, detail?.latest?.result?.run_id].join(":"),
  };
  const outcomeText = checkOutcomeLabel(source, inStartupGrace);
  const outcomeTone = checkOutcomeTone(source);

  const { messages, tone } = buildDiagnostics(source, detail);
  // Window by receipt order, like the history endpoint. Plot the retained observations by timestamp.
  const windowed = limit ? samples.slice(0, limit) : samples;
  const stats = summarizeSamples(windowed);
  const control = (samples.length > 15 || limit > 0) && (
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
  function history(filter: HistoryFilter) {
    const failures = filter === "failures" && samples.length > 0;
    const historyTable = (
      <HistoryTable
        check={source!}
        samples={failures ? samples.filter((s) => s.outcome === "down") : samples}
        emptyText={failures ? "No failed samples in the loaded history." : undefined}
      />
    );
    const restore = rememberView(table);
    table.replaceChildren(historyTable);
    const body = table.querySelector("tbody");
    if (body) limitList(body, expanded, historyKey(source!.id, filter));
    restore();
  }

  const table = <div data-vigilo-history="" />;
  history(historyFilter);
  return (
    <section data-owner={"detail:" + source.id} class="check-detail" aria-labelledby="check-name">
      <div class="detail-header">
        <div class="check-identity">
          <h2 id="check-name">{source.name}</h2>
          {source.name !== source.id ? <code class="detail-id">{source.id}</code> : null}
        </div>
        <div class="detail-badges">
          <span {...observation} class="pill" data-tone={outcomeTone}>
            {outcomeText}
          </span>
          <span>{report ? (report.collector ?? "Job") : kindLabel(source.kind)}</span>
          {source.group ? <span>{source.group}</span> : null}
          <a data-focus="incidents" href={"/incidents?check=" + encodeURIComponent(source.id)}>
            Incident history
          </a>
          {extUrl ? (
            <a data-focus="target" href={extUrl} rel="noopener noreferrer">
              Open target
            </a>
          ) : null}
        </div>
        <a href="#check-search" data-focus="find" data-find-check="">
          Find a check
        </a>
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
            {detailRow("Last host observation", absolute(guest.observed_at_ms, "guest-observed"))}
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
      <div class="results">
        {detail && !samples.length && !page && <p class="panel">No results in the loaded history.</p>}
        {windowed.length > stats.total && (
          <p class="skipped">
            {windowed.length - stats.total} skipped. Skipped results are excluded from the pass rate.
          </p>
        )}
        {!stats.total && control && (
          <div class="panel history-header">
            <span>No pass rate in this window.</span>
            {control}
          </div>
        )}
        {stats.total > 0 && (
          <div class="charts-grid">
            <AvailabilityStrip stats={stats} limit={limit} control={control} />
            {source.kind !== "reported" && <LatencyChart stats={stats} />}
          </div>
        )}
      </div>
      <aside class="detail-grid">
        {detail && (
          <details class="settings" open>
            <summary id="settings" data-focus="settings">
              Check settings
            </summary>
            <dl class="detail-grid">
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
            </dl>
          </details>
        )}
        <dl class="latest" {...observation}>
          {latest && detailRow("Latest check", absolute(latest.checked_at_ms, "latest-check"))}
          {source.kind !== "reported" && latest && detailRow("Duration", probeDuration(latest))}
          {latestReport && detailRow("Run ID", <code>{latestReport.run_id}</code>)}
          {evidence && detailRow("Evidence", evidence)}
          {latest?.status_code != null && detailRow("HTTP status", latest.status_code)}
          {tls &&
            detailRow(
              "TLS expiry",
              absolute(tls.expiresAtMs, "tls-expiry"),
              " ",
              <span class="pill" data-tone={tls.tone}>
                {tls.summary}
              </span>,
            )}
          {detail &&
            detailRow(
              "Source",
              detail.source === "server" ? (
                <span data-version="">Vigilo server</span>
              ) : (
                <a data-version="" data-focus="source" href={"/sources?q=" + encodeURIComponent(detail.source)}>
                  {detail.source}
                </a>
              ),
            )}
        </dl>
      </aside>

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
