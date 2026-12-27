/** @jsxRuntime automatic */
/** @jsxImportSource preact */
import { agentIcon, Icon, Table, Stamp, render as draw } from "./tables";
import { rememberInventory } from "./inventory";
import { localizeTimes } from "./time";
import { countLabel, pageTitle } from "./shell";
import { listFilters, mountPage, rowToggle } from "./controls";
import { type FetchPage, startLive } from "./live";
import {
  type AgentFilter,
  type AgentInfo,
  AGENT_STATUS,
  AGENT_STATUS_ORDER,
  agentCounts,
  agentStatus,
  filterAgents,
  isStatus,
} from "./model";

export function initAgents(doc: Document = document, fetchFn: FetchPage = fetch) {
  const main = doc.querySelector<HTMLElement>('main[data-vigilo-page="agents"]');
  if (!main) return;
  localizeTimes(main);
  let agents: AgentInfo[] = [];
  const expanded = new Set<string>();
  const agentsHost = doc.createElement("div");
  agentsHost.dataset.vigiloAgents = "";
  const renderAgents = () => {
    const { restore } = rememberInventory(doc, agentsHost, "#agent-search");
    const filtered = filterAgents(agents, state.query, state.filter);
    const counts = agentCounts(agents);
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
          <th scope="row" data-label="Agent" class="identity">
            <span class="overflow-hidden text-ellipsis">{agent.name}</span>
            <Icon path={agentIcon} />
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
        </tr>
      );
    };
    filtered.sort((a, b) => Number(a.online) - Number(b.online));
    draw(
      <>
        {agents.length > 0 && (
          <div class="metrics">
            {AGENT_STATUS_ORDER.map((key) => (
              <div key={key} class="phone:flex-col phone:items-start">
                <strong data-tone={counts[key] ? AGENT_STATUS[key].tone : undefined}>{counts[key]}</strong>
                {AGENT_STATUS[key].label}
              </div>
            ))}
          </div>
        )}
        {filtered.length ? (
          <Table
            columns={["Agent", "Status", "Last contact"]}
            rows={filtered}
            id="agents"
            expanded={expanded}
            attention={(a) => !a.online}
            row={row}
            refresh={renderAgents}
          />
        ) : (
          <p>{agents.length ? "No agents match the active filter." : "No agents configured."}</p>
        )}
      </>,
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
      groupLabel: "Filter agents by status",
      options: [
        ["all", "All"],
        ...AGENT_STATUS_ORDER.map((key): [AgentFilter, string] => [key, AGENT_STATUS[key].label]),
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
      const previous = !mounted && rememberInventory(doc, main, "#agent-search");
      if (!mounted) {
        mountPage(main, toolbar, agentsHost);
        mounted = true;
      }
      agents = status.agents;
      pageTitle(doc, countLabel(agents.length, "agent") + " configured");
      renderAgents();
      if (previous) previous.restore();
    },
    unauthorized() {
      agents = [];
      main.replaceChildren();
    },
  });
}

if (typeof document !== "undefined") initAgents();
