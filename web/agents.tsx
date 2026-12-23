/** @jsxRuntime classic */
/** @jsx h */
import { localizeTimes, time } from "./time";
import { limitList, listFilters, DataTable, mountPage } from "./controls";
import { startLive } from "./live";
import { h } from "./dom";
import { type AgentFilter, type AgentInfo, AGENT_STATUS, agentStatus, filterAgents, isStatus } from "./model";

export function initAgents(doc: Document = document, fetchFn: typeof fetch = fetch) {
  const main = doc.querySelector<HTMLElement>('main[data-vigilo-page="agents"]');
  if (!main) return;
  localizeTimes(main);
  let agents: AgentInfo[] = [];
  const expanded = new Set<string>();
  const agentsHost = <div data-vigilo-agents="" />;
  const renderAgents = () => {
    const active = doc.activeElement?.closest("tr")?.getAttribute("data-agent-name");
    const more = doc.activeElement?.id === "more-agents";
    const filtered = filterAgents(agents, state.query, state.filter);
    if (filtered.length === 0) {
      agentsHost.replaceChildren(
        <p>{agents.length === 0 ? "No agents configured." : "No agents match the active filter."}</p>,
      );
      if (active || more) doc.getElementById("agent-search")?.focus();
      return;
    }
    const rows = filtered.map((agent) => {
      const status = AGENT_STATUS[agentStatus(agent)];
      return (
        <tr data-agent-name={agent.name} data-attention={!agent.online} tabindex="-1">
          <th scope="row">{agent.name}</th>
          <td>
            <span class="pill" data-tone={status.tone}>
              {status.label}
            </span>
          </td>
          <td>{time(agent.last_contact_ms)}</td>
        </tr>
      );
    });
    agentsHost.replaceChildren(<DataTable columns={["Agent", "Status", "Last contact"]}>{rows}</DataTable>);
    limitList(agentsHost.querySelector("tbody")!, expanded, "agents");
    if (more) (doc.getElementById("more-agents") ?? doc.getElementById("agent-search"))?.focus({ preventScroll: true });
    if (active) {
      const current = agentsHost.querySelector<HTMLElement>(`tr[data-agent-name="${CSS.escape(active)}"]`);
      if (current?.hidden) doc.getElementById("more-agents")?.click();
      (current ?? doc.getElementById("agent-search"))?.focus({ preventScroll: true });
    }
  };

  const { state, toolbar, popstate } = listFilters<AgentFilter>(
    doc,
    {
      id: "agent-search",
      placeholder: "Filter agents by name",
      label: "Search agents",
      groupLabel: "Filter agents by status",
      options: [
        ["all", "All"],
        ["online", "Online"],
        ["offline", "Offline"],
        ["never_seen", "Never seen"],
      ],
    },
    renderAgents,
  );
  let mounted = false;
  return startLive(doc, fetchFn, {
    popstate,
    async update(load, signal) {
      const status = await load("/api/v1/status?view=summary", isStatus);
      signal.throwIfAborted();
      if (!mounted) {
        mountPage(main, toolbar, agentsHost);
        mounted = true;
      }
      agents = status.agents;
      renderAgents();
    },
    unauthorized() {
      agents = [];
      main.replaceChildren(<h1>Agents</h1>);
    },
  });
}

if (typeof document !== "undefined") initAgents();
