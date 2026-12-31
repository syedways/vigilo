/** @jsxRuntime classic */
/** @jsx h */
import {
  h,
  age,
  exactTime,
  relativeLabel,
  pageTitle,
  rowToggle,
  listFilters,
  mountPage,
  rememberReports,
  bootPage,
  stageMain,
  startLive,
  localizeReports,
  reportTable,
  setText,
  setCount,
  reportCount,
} from "./renderer";
import type { FetchPage } from "./connection";
import {
  type AgentFilter,
  type AgentInfo,
  AGENT_STATUS,
  AGENT_STATUS_ORDER,
  agentCounts,
  agentStatus,
  filterAgents,
  formatUptime,
  isAgentList,
} from "./model";

function agentRow(name: string) {
  const status = <span class="pill" />;
  const contact = <td data-label="Last contact" />;
  const threshold = <td data-label="Offline after" />;
  const when = <dd data-field="Last contact" />;
  const limit = <dd />;
  const id = "contact-" + name;
  const row = (
    <tbody data-agent-name={name} data-owner={"agent:" + name}>
      <tr>
        <th scope="row" data-label="Agent">
          {name}
          <button {...rowToggle(name, name, id)} />
        </th>
        <td data-label="Status">{status}</td>
        {contact}
        {threshold}
      </tr>
      <tr id={id} class="report-detail">
        <td colspan="4">
          <dl>
            <dt>Last contact</dt>
            {when}
            <dt class="mobile-window">Offline after</dt>
            {limit}
          </dl>
        </td>
      </tr>
    </tbody>
  );
  let previous: AgentInfo | undefined;
  return (agent: AgentInfo) => {
    const state = AGENT_STATUS[agentStatus(agent)];
    setText(status, state.label);
    status.dataset.tone = state.tone;
    row.toggleAttribute("data-attention", !agent.online);
    const last = agent.last_contact_ms;
    if (last !== previous?.last_contact_ms) {
      if (last !== null) row.dataset.version = new Date(last).toISOString();
      else delete row.dataset.version;
      contact.replaceChildren(age(last));
      when.replaceChildren(exactTime(last));
    }
    if (agent.offline_after_ms !== previous?.offline_after_ms) {
      threshold.textContent = limit.textContent = formatUptime(agent.offline_after_ms, true);
    }
    previous = agent;
    return row;
  };
}

export function initAgents(doc: Document = document, fetchFn: FetchPage = fetch) {
  const main = stageMain(doc, "agents");
  if (!main) return;
  localizeReports(main);
  let agents: AgentInfo[] = [];
  const agentsHost = doc.createElement("div");
  agentsHost.dataset.vigiloAgents = "";
  const options = (["all", ...AGENT_STATUS_ORDER] as const).map((key): [AgentFilter, string, HTMLElement] => [
    key,
    key === "all" ? "All" : AGENT_STATUS[key].label,
    doc.createElement("strong"),
  ]);
  const table = reportTable<AgentInfo>(
    ["Agent", "Status", "Last contact", "Offline after"],
    "agents",
    (agent) => agent.name,
    agentRow,
    new Set(),
  );
  function renderAgents() {
    const restore = rememberReports(agentsHost, "#agent-search");
    const filtered = filterAgents(agents, state.query, state.filter);
    pageTitle(doc, reportCount(agents.length, filtered.length, "agent"));
    if (filtered.length) {
      if (table.scroll.parentElement !== agentsHost) agentsHost.replaceChildren(table.scroll);
      table.update(filtered);
    } else {
      table.update([]);
      agentsHost.replaceChildren(
        <p>
          {agents.length ? (
            "No agents match the active filter."
          ) : (
            <span>
              No agents configured.{" "}
              <a href="https://vigilo.syed.page/reference/server/#agent-registrations" rel="noopener noreferrer">
                Register an agent
              </a>
            </span>
          )}
        </p>,
      );
    }
    restore();
  }

  const { state, toolbar, popstate } = listFilters<AgentFilter>(
    doc,
    {
      id: "agent-search",
      placeholder: "Agent name",
      label: "Search agents",
      groupLabel: "Filter agents by status (totals for all agents)",
      options,
    },
    renderAgents,
  );
  let mounted = false;
  return startLive(doc, fetchFn, {
    popstate,
    relativeLabel,
    async update(load, signal, beforeCommit) {
      const list = await load("/api/v1/agents", isAgentList);
      await beforeCommit(signal);
      signal.throwIfAborted();
      const previous = !mounted && rememberReports(main, "#agent-search");
      if (!mounted) {
        mountPage(main, toolbar, agentsHost);
        mounted = true;
      }
      agents = list.agents;
      const counts = agentCounts(agents);
      for (const [key, , count] of options) {
        if (key === "all") setCount(count, agents.length);
        else setCount(count, counts[key], AGENT_STATUS[key].tone);
      }
      renderAgents();
      if (previous) previous();
    },
    unauthorized() {
      agents = [];
      table.update([]);
      main.replaceChildren();
    },
  });
}

bootPage("agents", initAgents);
