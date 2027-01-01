/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { h, Fragment } from "preact";
import { countLabel } from "./shell";
import { sourceIcon, Icon, Table, Stamp, render as draw } from "./tables";
import { rowToggle, listFilters } from "./controls";
import { rememberInventory } from "./row-focus";
import { bootPage, stageMain, startLive } from "./live";
import type { FetchPage } from "./connection";
import {
  type ExpectedCheck,
  type Source,
  type SourceBinding,
  type SourceFilter,
  isSources,
  matches,
  needsAttention,
  sourceBindings,
  sourceRows,
} from "./source";
import { reportEvidence } from "./model";
import { localizeTimes } from "./time";

const timestamps = Object.entries({
  Observed: (check: ExpectedCheck) => check.latest?.observed_at_ms ?? null,
  "Last success": (check: ExpectedCheck) => check.last_success_at_ms,
  "Report due": (check: ExpectedCheck) => check.report_due_at_ms,
  "Success due": (check: ExpectedCheck) => check.success_due_at_ms,
});
const columns = ["Check", "Outcome", "Latest run", "Evidence", ...timestamps.map(([label]) => label)];

function checkRow(check: ExpectedCheck, hidden: boolean) {
  const { id, latest, collector } = check;
  const outcome = latest?.outcome;
  const tone = matches(check, "failures") ? "bad" : outcome === "success" || outcome === "healthy" ? "ok" : undefined;
  return (
    <tr
      key={id}
      data-check-id={id}
      data-owner={"check:" + id}
      data-version={latest && [latest.source, latest.run_id, new Date(latest.observed_at_ms).toISOString()].join(":")}
      hidden={hidden}>
      <th scope="row" data-label="Check" class="flex items-center gap-1.5 has-aria-expanded:flex-wrap">
        <a href={`/checks?check=${encodeURIComponent(id)}`}>{id}</a>
        <button {...rowToggle(id, id)} />
        <span class="collector text-small text-muted"> {collector ?? "Job"}</span>
        {check.missing && (
          <span data-tone="warn">
            Missing<span> report</span>
          </span>
        )}
        {check.stale && (
          <span data-tone="warn">
            <span>Success </span>overdue
          </span>
        )}
      </th>
      <td data-label="Outcome">
        <span class="pill" data-tone={tone}>
          {outcome ?? (
            <span>
              No <span>current </span>result
            </span>
          )}
        </span>
      </td>
      <td data-label="Latest run">{latest?.run_id}</td>
      <td data-label="Evidence">{latest && reportEvidence(latest)}</td>
      {timestamps.map(([label, read]) => (
        <td key={label} data-label={label}>
          <Stamp ms={read(check)} />
        </td>
      ))}
    </tr>
  );
}

export function initSources(doc: Document = document, fetchFn: FetchPage = fetch) {
  const main = stageMain(doc, "sources");
  const host = (main ?? doc).querySelector<HTMLElement>("[data-vigilo-sources]");
  if (!host) return;
  localizeTimes(host);
  let mounted = false;
  let sources: Source[] | undefined;
  let bindings = new Map<string, SourceBinding>();
  for (const row of host.querySelectorAll<HTMLElement>("[data-check-id]")) {
    const source = row.closest<HTMLElement>("[data-source]")?.dataset.source;
    if (source) bindings.set(row.dataset.checkId!, { source });
  }
  const expanded = new Set<string>();
  function render() {
    if (!sources || !host) return;
    const { restore } = rememberInventory(host, "#source-search");
    const groups = [];
    let matches = 0;
    let checks = 0;
    const search = state.query.trim().toLowerCase();
    for (const source of sources) {
      const rows = sourceRows(source, search, state.filter);
      checks += source.checks.length;
      if (!rows) continue;
      matches += rows.length;
      groups.push(
        <section key={source.id} data-source={source.id}>
          <h2 data-owner={"source:" + source.id}>
            {source.id}
            <Icon path={sourceIcon} />
          </h2>
          {rows.length ? (
            <>
              <div data-owner={"delivery:" + source.id}>
                Last delivery{" "}
                {source.last_report_at_ms === null ? "Never seen" : <Stamp ms={source.last_report_at_ms} />}
              </div>
              <Table
                id={source.id}
                rows={rows}
                attention={needsAttention}
                row={checkRow}
                expanded={expanded}
                refresh={render}
                focus={"source:" + source.id}
                columns={columns}
              />
            </>
          ) : (
            <p>No expected checks.</p>
          )}
        </section>,
      );
    }
    if (groups.length) {
      const count = (shown: number, total: number, noun: string) =>
        (shown === total ? "" : shown + " of ") + countLabel(total, noun);
      groups.unshift(
        <small role="status">
          {count(groups.length, sources.length, "source")} · {count(matches, checks, "expected check")}
        </small>,
      );
    } else
      groups.push(
        <p>
          {sources.length ? (
            "No sources match the active filter."
          ) : (
            <span>
              No sources configured.{" "}
              <a
                href="https://vigilo.syed.page/reference/server/#register-a-reporting-source"
                rel="noopener noreferrer">
                Register a reporting source
              </a>
            </span>
          )}
        </p>,
      );
    const scroll = new Map<string, number>();
    for (const section of host.querySelectorAll<HTMLElement>("section[data-source]")) {
      const left = section.querySelector(".table-scroll")?.scrollLeft;
      if (left) scroll.set(section.dataset.source!, left);
    }
    if (!mounted) {
      host.before(toolbar);
      host.replaceChildren();
      mounted = true;
    }
    draw(groups, host);
    restore();
    for (const [id, left] of scroll) {
      const table = host.querySelector(`[data-source="${id}"] .table-scroll`);
      if (table) table.scrollLeft = left;
    }
  }

  const { state, toolbar, popstate } = listFilters<SourceFilter>(
    doc,
    {
      id: "source-search",
      label: "Search sources and checks",
      placeholder: "Filter by source or check ID",
      groupLabel: "Filter reported checks",
      options: [
        ["all", "All"],
        ["failures", "Failures"],
        ["missing", "Missing reports"],
        ["stale", "Overdue successes"],
      ],
    },
    render,
  );
  return startLive(doc, fetchFn, {
    popstate,
    async update(load, signal, beforeCommit) {
      const body = await load("/api/v1/sources", isSources);
      await beforeCommit(signal);
      signal.throwIfAborted();
      bindings = sourceBindings(bindings, body.sources);
      sources = body.sources;
      render();
    },
    unauthorized() {
      sources = undefined;
      bindings.clear();
      toolbar.remove();
      host.replaceChildren();
    },
  });
}

bootPage("sources", initSources);
