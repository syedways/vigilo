/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import {
  h,
  Fragment,
  countLabel,
  pageTitle,
  relative,
  rowToggle,
  listFilters,
  rememberReports,
  bootPage,
  stageMain,
  startLive,
  localizeTimes,
} from "./renderer";
import { arrange, DataTable, limitList } from "./controls";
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
const columns = ["Check", "Outcome", "Latest run", "Evidence", ...timestamps.map(([label]) => label)];

function setText(node: Element, text: string) {
  if (node.textContent !== text) node.textContent = text;
}

function createRow({ id, collector }: ExpectedCheck) {
  const name = (
    <th scope="row" data-label="Check">
      <a href={"/checks?check=" + encodeURIComponent(id)}>{id}</a>
      <button {...rowToggle(id, id)} />
      <small class="collector"> {collector ?? "Job"}</small>
    </th>
  );
  const outcome = <span class="pill" />;
  const run = <td data-label="Latest run" />;
  const evidence = <td data-label="Evidence" />;
  const times = timestamps.map(([label]) => <td data-label={label} />);
  const row = (
    <tr data-check-id={id} data-owner={"check:" + id}>
      {name}
      <td data-label="Outcome">{outcome}</td>
      {run}
      {evidence}
      {times}
    </tr>
  );
  let previous: ExpectedCheck | undefined;
  return (check: ExpectedCheck) => {
    const { latest, missing, stale } = check;
    if (!previous || previous.missing !== missing || previous.stale !== stale) {
      name.querySelector(".warnings")?.remove();
      if (missing || stale)
        name.append(
          <div class="warnings">
            {missing && <span data-tone="warn">Missing report</span>}
            {stale && <span data-tone="warn">Success overdue</span>}
          </div>,
        );
    }
    const failed = matches(check, "failures");
    if (latest || previous?.latest || !previous) {
      if (latest) {
        const version = [latest.source, latest.run_id, new Date(latest.observed_at_ms).toISOString()].join(":");
        if (row.dataset.version !== version) row.dataset.version = version;
      } else delete row.dataset.version;
      const result = latest?.outcome;
      if (!previous || result !== previous.latest?.outcome) {
        outcome.textContent = result ?? "No current result";
        if (failed) outcome.dataset.tone = "bad";
        else if (result === "success" || result === "healthy") outcome.dataset.tone = "ok";
        else delete outcome.dataset.tone;
      }
      setText(run, latest?.run_id ?? "");
      setText(evidence, latest ? reportEvidence(latest) : "");
    }
    for (const [index, [label, read]] of timestamps.entries()) {
      const ms = read(check);
      if (!previous || ms !== read(previous))
        times[index]!.replaceChildren(ms !== null ? relative(ms) : label.endsWith(" due") ? "Not set" : "None");
    }
    previous = check;
    row.removeAttribute("hidden");
    row.toggleAttribute("data-attention", failed || missing || stale);
    return row;
  };
}

type Group = ReturnType<typeof reportGroups>[number];

function sourceSection(id: string, expanded: Set<string>) {
  const heading = (
    <h2 id={"reports-for-" + id} data-owner={"source:" + id}>
      {id}
    </h2>
  );
  const count = <span class="source-count" />;
  const delivery = <span data-owner={"delivery:" + id} />;
  const warnings = <span class="warnings" />;
  const scroll = (
    <div class="table-scroll" data-focus={"source:" + id} tabindex="0">
      <DataTable columns={columns} labelledBy={heading.id} />
    </div>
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
        {scroll}
      </details>
    </section>
  );
  const details = container.querySelector("details")!;
  const body = scroll.querySelector("tbody")!;
  let limit: ReturnType<typeof limitList>;
  let views = new Map<string, ReturnType<typeof createRow>>();
  let previous: Group | undefined;
  function update(group: Group, open?: boolean) {
    const { source, rows, counts } = group;
    if (open !== undefined) details.open = open;
    const received = source.last_report_at_ms;
    if (received !== previous?.source.last_report_at_ms) {
      delivery.replaceChildren(
        <span class="source-context">Last delivery across checks · </span>,
        received === null ? "Never seen" : relative(received),
      );
    }
    const total = source.checks.length;
    if (total !== previous?.source.checks.length || rows.length !== previous.rows.length) {
      count.replaceChildren(
        rows.length === total ? String(total) : rows.length + " of " + total,
        <span class="source-context">{total === 1 ? " check" : " checks"}</span>,
      );
    }
    const { failures, missing, stale } = counts;
    if (
      !previous ||
      failures !== previous.counts.failures ||
      missing !== previous.counts.missing ||
      stale !== previous.counts.stale
    )
      warnings.replaceChildren(
        <>
          {failures > 0 && <span data-tone="bad">{countLabel(failures, "failure")}</span>}
          {missing > 0 && <span data-tone="warn">{countLabel(missing, "missing report")}</span>}
          {stale > 0 && (
            <span data-tone="warn">
              {stale} {stale === 1 ? "success" : "successes"} overdue
            </span>
          )}
        </>,
      );
    previous = group;
    const next = new Map<string, ReturnType<typeof createRow>>();
    arrange(
      body,
      rows.map((check) => {
        const updateRow = views.get(check.id) ?? createRow(check);
        next.set(check.id, updateRow);
        return updateRow(check);
      }),
    );
    views = next;
    if (limit) limit();
    else limit = limitList(body, expanded, id, new Set());
    return container;
  }
  return { update, scroll };
}

export function initSources(doc: Document = document, fetchFn: FetchPage = fetch) {
  const main = stageMain(doc, "sources");
  const host = (main ?? doc).querySelector<HTMLElement>("[data-vigilo-sources]");
  if (!host) return;
  localizeTimes(host);
  let mounted = false;
  let sources: Source[] | undefined;
  let sections = new Map<string, ReturnType<typeof sourceSection>>();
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
      <span>Last delivery across checks</span>
    </div>
  );
  function render(filtered = false) {
    if (!sources || !host) return;
    const restore = rememberReports(host, "#source-search");
    const matches = reportGroups(sources, state.query, state.filter);
    const next = new Map<string, ReturnType<typeof sourceSection>>();
    const scroll = new Map<JSX.Element, number>();
    const groups = matches.map((group) => {
      const id = group.source.id;
      if (!group.rows.length)
        return (
          <section data-source={id}>
            <h2 data-owner={"source:" + id}>{id}</h2>
            <p>No expected checks.</p>
          </section>
        );
      const known = sections.get(id);
      const view = known ?? sourceSection(id, expanded);
      next.set(id, view);
      // Keep the operator's disclosures during polling, including the first read.
      let open = !known || filtered ? matches.length <= 4 : undefined;
      if (!mounted) {
        const previous = host.querySelector('[data-source="' + id + '"]');
        const offset = previous?.querySelector(".table-scroll")?.scrollLeft;
        if (offset) scroll.set(view.scroll, offset);
        if (!state.query && state.filter === "all") open = previous?.querySelector("details")?.open ?? open;
      }
      return view.update(group, open);
    });
    sections = next;
    if (groups.length > 4) groups.unshift(header);
    if (!groups.length)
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
    ["all", "All checks"],
    ["failures", "Failures"],
    ["missing", "Missing reports"],
    ["stale", "Success overdue"],
  ] as const;
  const options: [SourceFilter, string, HTMLElement][] = labels.map((option) => [
    ...option,
    doc.createElement("strong"),
  ]);
  const { state, toolbar, popstate } = listFilters<SourceFilter>(
    doc,
    {
      id: "source-search",
      label: "Search sources and checks",
      placeholder: "Filter by source or check ID",
      groupLabel: "Filter reported checks (totals for all checks)",
      options,
    },
    () => render(true),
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
      const counts = reportCounts(sources.flatMap((source) => source.checks));
      for (const [key, , count] of options) setText(count, String(counts[key]));
      pageTitle(doc, countLabel(sources.length, "source") + " · " + countLabel(counts.all, "expected check"));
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
