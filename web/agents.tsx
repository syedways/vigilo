/** @jsxRuntime classic */
/** @jsx h */
import { localizeTimes, time } from "./time";
import { DataTable, FilterToolbar, mountPage } from "./controls";
import { startLive } from "./live";
import { h } from "./dom";
import { type AgentFilter, type AgentInfo, AGENT_STATUS, agentStatus, filterAgents, isStatus } from "./model";

export function initAgents(doc: Document = document, fetchFn: typeof fetch = fetch) {
  const main = doc.querySelector<HTMLElement>('main[data-vigilo-page="agents"]');
  if (!main) return;
  localizeTimes(main);
  let agents: AgentInfo[] = [];
  let query = "";
  let filter: AgentFilter = "all";
  const agentsHost = <div data-vigilo-agents="" />;
  const renderAgents = () => {
    const active = doc.activeElement?.closest("tr")?.getAttribute("data-agent-name");
    const filtered = filterAgents(agents, query, filter);
    if (filtered.length === 0) {
      agentsHost.replaceChildren(
        <p>{agents.length === 0 ? "No agents configured." : "No agents match the active filter."}</p>,
      );
      if (active) doc.getElementById("agent-search")?.focus();
      return;
    }
    const rows = filtered.map((agent) => {
      const status = AGENT_STATUS[agentStatus(agent)];
      return (
        <tr data-agent-name={agent.name} tabindex="-1">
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
    agentsHost.replaceChildren(<DataTable columns={["Machine", "Status", "Last contact"]}>{rows}</DataTable>);
    if (active) {
      const current = agentsHost.querySelector<HTMLElement>(`tr[data-agent-name="${CSS.escape(active)}"]`);
      (current ?? doc.getElementById("agent-search"))?.focus({ preventScroll: true });
    }
  };

  const toolbar = (
    <FilterToolbar
      id="agent-search"
      placeholder="Filter agents by name"
      label="Search agents"
      groupLabel="Filter agents by status"
      options={[
        ["all", "All"],
        ["online", "Online"],
        ["offline", "Offline"],
        ["never_seen", "Never seen"],
      ]}
      initialFilter={filter}
      onSearch={(q) => {
        query = q;
        renderAgents();
      }}
      onFilter={(next) => {
        filter = next;
        renderAgents();
      }}
    />
  );
  mountPage(main, toolbar, agentsHost);
  return startLive(doc, fetchFn, {
    async update(load, signal) {
      const status = await load("/api/v1/status?view=summary", isStatus);
      signal.throwIfAborted();
      agents = status.agents;
      renderAgents();
    },
    unauthorized() {
      agents = [];
      agentsHost.replaceChildren();
    },
  });
}

if (typeof document !== "undefined") initAgents();
