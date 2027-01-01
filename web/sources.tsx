/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import {
  h,
  Fragment,
  reportTotals,
  age,
  exactTime,
  relativeLabel,
  rowToggle,
  listFilters,
  rememberReports,
  bootPage,
  stageMain,
  startLive,
  localizeReports,
  arrange,
  reportTable,
  setText,
  setCount,
  reportCount,
} from "./renderer";
import type { FetchPage } from "./connection";
import {
  type ExpectedCheck,
  type Source,
  type SourceBinding,
  type SourceFilter,
  isSources,
  matches,
  sourceBindings,
  reportGroups,
  reportCounts,
} from "./source";
import { reportEvidence } from "./model";

const timestamps = Object.entries({
  Observed: (check: ExpectedCheck) => check.latest?.observed_at_ms ?? null,
  Received: (check: ExpectedCheck) => check.received_at_ms,
  "Last success": (check: ExpectedCheck) => check.last_success_at_ms,
  "Report due": (check: ExpectedCheck) => check.report_due_at_ms,
  "Success due": (check: ExpectedCheck) => check.success_due_at_ms,
});
const columns = ["Check", "Outcome", ...timestamps.map(([label]) => label)];

function createRow(id: string, checkQuery: () => string) {
  const link = <a data-focus={"report:" + id}>{id}</a>;
  const collector = <small class="collector" />;
  const kind = <dd />;
  const outcome = <span class="pill" />;
  const warnings = <div class="warnings" />;
  const run = <dd data-field="Latest run" />;
  const evidence = <dd data-field="Evidence" />;
  const times = timestamps.map(([label]) => ({
    label,
    summary: <td data-label={label} />,
    exact: <dd data-field={label} />,
  }));
  const facts = times.map(({ label, exact }) => (
    <>
      <dt>{label}</dt>
      {exact}
    </>
  ));
  const drawer = "report-" + id;
  const row = (
    <tbody data-check-id={id} data-owner={"check:" + id}>
      <tr>
        <th scope="row" data-label="Check">
          {link}
          <button {...rowToggle(id, id, drawer)} />
          {collector}
          {warnings}
        </th>
        <td data-label="Outcome">{outcome}</td>
        {times.map((item) => item.summary)}
      </tr>
      <tr id={drawer} class="report-detail">
        <td colspan={columns.length}>
          <div class="report-facts">
            <dl>
              <dt class="mobile-detail">Type</dt>
              {kind}
              <dt>Latest run</dt>
              {run}
              <dt>Evidence</dt>
              {evidence}
            </dl>
            <dl>{facts.slice(0, 3)}</dl>
            <dl>{facts.slice(3)}</dl>
          </div>
        </td>
      </tr>
    </tbody>
  );
  let previous: ExpectedCheck | undefined;
  return (check: ExpectedCheck) => {
    const { latest, missing, stale } = check;
    link.setAttribute("href", "/checks/" + id + checkQuery());
    if (!previous) {
      kind.textContent = check.collector ?? "Job";
      collector.textContent = " " + kind.textContent;
    }
    if (!previous || previous.missing !== missing || previous.stale !== stale)
      warnings.replaceChildren(
        <>
          {missing && <span data-tone="warn">Missing report</span>}
          {stale && <span data-tone="warn">Success overdue</span>}
        </>,
      );
    const failed = matches(check, "failures");
    if (latest) {
      const version = [latest.source, latest.run_id, new Date(latest.observed_at_ms).toISOString()].join(":");
      if (row.dataset.version !== version) row.dataset.version = version;
    } else delete row.dataset.version;
    const result = latest?.outcome;
    if (!previous || result !== previous.latest?.outcome) {
      outcome.textContent = result ? result[0]!.toUpperCase() + result.slice(1) : "No current result";
      if (failed) outcome.dataset.tone = "bad";
      else if (result === "success" || result === "healthy") outcome.dataset.tone = "ok";
      else delete outcome.dataset.tone;
    }
    setText(run, latest?.run_id ?? "—");
    setText(evidence, (latest && reportEvidence(latest)) || "—");
    for (const [index, [label, read]] of timestamps.entries()) {
      const ms = read(check);
      const deadline = label === "Report due" ? "missing" : label === "Success due" ? "stale" : undefined;
      if (!previous || ms !== read(previous) || (deadline && previous[deadline] !== check[deadline])) {
        const { summary, exact } = times[index]!;
        const empty = deadline ? "Not set" : "—";
        if (label === "Received" && ms === null)
          summary.replaceChildren(
            <span class="report-dash">—</span>,
            <span class="report-none">No reports received</span>,
          );
        else summary.replaceChildren(age(ms, empty, deadline && check[deadline]));
        exact.replaceChildren(exactTime(ms, empty));
        exact.toggleAttribute("data-overdue", !!deadline && check[deadline]);
      }
    }
    previous = check;
    row.toggleAttribute("data-unreported", check.received_at_ms === null);
    row.toggleAttribute("data-attention", failed || missing || stale);
    return row;
  };
}

type Group = ReturnType<typeof reportGroups>[number];

function sourceSection(id: string, expanded: Set<string>, checkQuery: () => string) {
  const heading = (
    <h2 id={"reports-for-" + id} data-owner={"source:" + id}>
      {id}
    </h2>
  );
  const count = <span class="source-count" />;
  const delivery = <span data-owner={"delivery:" + id} />;
  const warnings = <span class="warnings" />;
  const table = reportTable<ExpectedCheck>(
    columns,
    id,
    (check) => check.id,
    (name) => createRow(name, checkQuery),
    expanded,
    heading.id,
  );
  const container = (
    <section data-source={id}>
      <details>
        <summary data-focus={"group:" + id}>
          {heading}
          {count}
          {warnings}
          {delivery}
        </summary>
        {table.scroll}
      </details>
    </section>
  );
  const details = container.querySelector("details")!;
  let previous: Group | undefined;
  // A large fleet can have hundreds of checks behind closed summaries. Build
  // each table on first use, then keep its controls connected across refreshes.
  let loaded = false;
  details.addEventListener("toggle", () => {
    if (!loaded && details.open && previous) {
      table.update(previous.rows);
      loaded = true;
    }
  });
  function update(group: Group, open: boolean | undefined, visible: ReadonlySet<string>) {
    const { source, rows, counts } = group;
    if (open !== undefined) details.open = open;
    const received = source.last_report_at_ms;
    if (received !== previous?.source.last_report_at_ms) {
      delivery.replaceChildren(<span class="source-context">Last report · </span>, age(received, "Never seen"));
    }
    const { all: total, failures, missing, stale } = counts;
    if (total !== previous?.counts.all || rows.length !== previous.rows.length) {
      count.replaceChildren(
        rows.length === total ? String(total) : rows.length + " of " + total,
        <span class="source-context">{total === 1 ? " check" : " checks"}</span>,
      );
    }
    if (
      !previous ||
      (total !== rows.length) !== (previous.counts.all !== previous.rows.length) ||
      failures !== previous.counts.failures ||
      missing !== previous.counts.missing ||
      stale !== previous.counts.stale
    )
      warnings.replaceChildren(
        <>
          {rows.length !== total && failures + missing + stale > 0 && "All checks · "}
          {failures > 0 && <span data-tone="bad">{failures} failed</span>}
          {missing > 0 && <span data-tone="warn">{missing} missing</span>}
          {stale > 0 && (
            <span data-tone="warn">
              {stale} {stale === 1 ? "success" : "successes"} overdue
            </span>
          )}
        </>,
      );
    // A server Times disclosure can still be open inside a collapsed source.
    if (details.open || loaded || (!previous && visible.size && rows.some((row) => visible.has("check:" + row.id)))) {
      table.update(rows, visible);
      loaded = true;
    }
    previous = group;
    return container;
  }
  return { update, scroll: table.scroll };
}

export function initSources(doc: Document = document, fetchFn: FetchPage = fetch) {
  const main = stageMain(doc, "sources");
  const host = (main ?? doc).querySelector<HTMLElement>("[data-vigilo-sources]");
  if (!host) return;
  localizeReports(host);
  let mounted = false;
  let sources: Source[] | undefined;
  let totalChecks = 0;
  let sections = new Map<string, ReturnType<typeof sourceSection> | Element>();
  let bindings = new Map<string, SourceBinding>();
  for (const row of host.querySelectorAll<HTMLElement>("[data-check-id]")) {
    const source = row.closest<HTMLElement>("[data-source]")?.dataset.source;
    if (source) bindings.set(row.dataset.checkId!, { source });
  }
  const expanded = new Set<string>();
  const header = (
    <div class="source-head" aria-hidden="true">
      <span>Source</span>
      <span>Checks</span>
      <span>Needs attention</span>
      <span>Last report</span>
    </div>
  );
  const noSources = (
    <p>
      No sources configured.{" "}
      <a href="https://vigilo.syed.page/reference/server/#register-a-reporting-source" rel="noopener noreferrer">
        Register a reporting source
      </a>
    </p>
  );
  const noMatch = <p>No sources match the active filter.</p>;
  let checkQuery = "";
  function render(filtered = false) {
    if (!sources || !host) return;
    const { visible, restore } = rememberReports(!mounted && main ? main : host, "#source-search");
    const matches = reportGroups(sources, state.query, state.filter, state.source);
    const filters = new URLSearchParams({ from: "sources" });
    if (state.query) filters.set("q", state.query);
    if (state.source) filters.set("source", state.source);
    if (state.filter !== "all") filters.set("status", state.filter);
    checkQuery = `?${filters}`;
    const shown = matches.reduce((sum, group) => sum + group.rows.length, 0);
    reportTotals(
      doc,
      reportCount(sources.length, matches.length, "source"),
      " · " + reportCount(totalChecks, shown, "expected check"),
    );
    const next = new Map<string, ReturnType<typeof sourceSection> | Element>();
    const scroll = new Map<JSX.Element, number>();
    const groups = matches.map((group) => {
      const id = group.source.id;
      const known = sections.get(id);
      if (!group.rows.length) {
        const empty =
          known instanceof Element ? (
            known
          ) : (
            <section data-source={id}>
              <h2 data-owner={"source:" + id}>{id}</h2>
              <p>No expected checks</p>
            </section>
          );
        next.set(id, empty);
        return empty;
      }
      const existing = known instanceof Element ? undefined : known;
      const view = existing ?? sourceSection(id, expanded, () => checkQuery);
      next.set(id, view);
      // Keep the operator's disclosures during polling, including the first read.
      let open = !existing || filtered ? group.exact || matches.length <= 4 : undefined;
      if (!mounted) {
        const previous = host.querySelector<HTMLDetailsElement>('[data-source="' + id + '"] > details');
        const offset = previous?.querySelector(".table-scroll")?.scrollLeft;
        if (offset) scroll.set(view.scroll, offset);
        open = previous?.open ?? open;
      }
      return view.update(group, open, visible);
    });
    sections = next;
    if (groups.length > 4) groups.unshift(header);
    if (!groups.length) groups.push(sources.length ? noMatch : noSources);
    if (!mounted) {
      host.before(toolbar);
      host.replaceChildren();
      mounted = true;
    }
    arrange(host, groups);
    restore();
    for (const [table, left] of scroll) table.scrollLeft = left;
  }

  const labels = [
    ["all", "All"],
    ["failures", "Failed"],
    ["missing", "Missing"],
    ["stale", "Overdue"],
  ] as const;
  const options: [SourceFilter, string, HTMLElement][] = labels.map((option) => [
    ...option,
    doc.createElement("strong"),
  ]);
  const { state, toolbar, popstate } = listFilters<SourceFilter>(
    doc,
    {
      id: "source-search",
      sources: true,
      label: "Search sources and checks",
      placeholder: "Source or check ID",
      groupLabel: "Filter checks by failure, missing report or overdue success (totals for all checks)",
      options,
    },
    () => render(true),
  );
  return startLive(doc, fetchFn, {
    popstate,
    relativeLabel,
    async update(load, signal, beforeCommit) {
      const body = await load("/api/v1/sources", isSources);
      await beforeCommit(signal);
      signal.throwIfAborted();
      bindings = sourceBindings(bindings, body.sources);
      sources = body.sources;
      const counts = reportCounts(sources.flatMap((source) => source.checks));
      totalChecks = counts.all;
      render();
      for (const [key, , count] of options)
        setCount(count, counts[key], key === "all" ? undefined : key === "failures" ? "bad" : "warn");
    },
    unauthorized() {
      sources = undefined;
      bindings.clear();
      sections.clear();
      toolbar.remove();
      host.replaceChildren();
    },
  });
}

bootPage("sources", initSources);
