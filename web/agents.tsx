/** @jsxRuntime classic */
/** @jsx h */
import { h } from "preact";
import { Table, Stamp, render as draw } from "./tables";
import {
  countLabel,
  pageTitle,
  rowToggle,
  listFilters,
  mountPage,
  rememberReports,
  bootPage,
  stageMain,
  startLive,
  localizeTimes,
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

export function initAgents(doc: Document = document, fetchFn: FetchPage = fetch) {
  const main = stageMain(doc, "agents");
  if (!main) return;
  localizeTimes(main);
  let agents: AgentInfo[] = [];
  const expanded = new Set<string>();
  const agentsHost = doc.createElement("div");
  agentsHost.dataset.vigiloAgents = "";
  const options = (["all", ...AGENT_STATUS_ORDER] as const).map((key): [AgentFilter, string, HTMLElement] => [
    key,
    key === "all" ? "All" : AGENT_STATUS[key].label,
    doc.createElement("strong"),
  ]);
  const renderAgents = () => {
    const restore = rememberReports(agentsHost, "#agent-search");
    const filtered = filterAgents(agents, state.query, state.filter);
    const counts = agentCounts(agents);
    for (const [key, , count] of options) {
      count.textContent = String(key === "all" ? agents.length : counts[key]);
      if (key !== "all" && counts[key]) count.dataset.tone = AGENT_STATUS[key].tone;
      else delete count.dataset.tone;
    }
    const row = (agent: AgentInfo, hidden: boolean) => {
      const status = AGENT_STATUS[agentStatus(agent)];
      return (
        <tr
          key={agent.name}
          data-agent-name={agent.name}
          data-owner={"agent:" + agent.name}
          data-version={agent.last_contact_ms && new Date(agent.last_contact_ms).toISOString()}
          hidden={hidden}
          tabIndex={-1}>
          <th scope="row" data-label="Agent">
            {agent.name}
            <button {...rowToggle(agent.name, agent.name)} />
          </th>
          <td data-label="Status">
            <span class="pill" data-tone={status.tone}>
              {status.label}
            </span>
          </td>
          <td data-label="Last contact">
            <Stamp ms={agent.last_contact_ms} />
          </td>
          <td data-label="Offline after">{formatUptime(agent.offline_after_ms, true)}</td>
        </tr>
      );
    };
    filtered.sort((a, b) => AGENT_STATUS[agentStatus(a)].rank - AGENT_STATUS[agentStatus(b)].rank);
    draw(
      filtered.length ? (
        <Table
          columns={["Agent", "Status", "Last contact", "Offline after"]}
          rows={filtered}
          id="agents"
          expanded={expanded}
          attention={(a) => !a.online}
          row={row}
          refresh={renderAgents}
        />
      ) : (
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
        </p>
      ),
      agentsHost,
    );
    restore();
  };

  const { state, toolbar, popstate } = listFilters<AgentFilter>(
    doc,
    {
      id: "agent-search",
      placeholder: "Filter agents by name",
      label: "Search agents",
      groupLabel: "Filter agents by status (totals for all agents)",
      options,
    },
    renderAgents,
  );
  let mounted = false;
  return startLive(doc, fetchFn, {
    popstate,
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
      pageTitle(doc, countLabel(agents.length, "agent") + " configured");
      renderAgents();
      if (previous) previous();
    },
    unauthorized() {
      agents = [];
      main.replaceChildren();
    },
  });
}

bootPage("agents", initAgents);
