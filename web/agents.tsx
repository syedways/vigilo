/** @jsxRuntime automatic */
/** @jsxImportSource preact */
import { Table, Stamp, render as draw } from "./tables";
import { localizeTimes } from "./time";
import { listFilters, mountPage } from "./controls";
import { startLive } from "./live";
import { type AgentFilter, type AgentInfo, AGENT_STATUS, agentStatus, filterAgents, isStatus } from "./model";

export function initAgents(doc: Document = document, fetchFn: typeof fetch = fetch) {
  const main = doc.querySelector<HTMLElement>('main[data-vigilo-page="agents"]');
  if (!main) return;
  localizeTimes(main);
  let agents: AgentInfo[] = [];
  const expanded = new Set<string>();
  const agentsHost = doc.createElement("div");
  agentsHost.dataset.vigiloAgents = "";
  const renderAgents = () => {
    const active = doc.activeElement?.closest("tr")?.getAttribute("data-agent-name");
    const more = doc.activeElement?.id === "more-agents";
    const filtered = filterAgents(agents, state.query, state.filter);
    const row = (agent: AgentInfo, hidden: boolean) => {
      const status = AGENT_STATUS[agentStatus(agent)];
      return (
        <tr key={agent.name} data-agent-name={agent.name} hidden={hidden} tabIndex={-1}>
          <th scope="row">{agent.name}</th>
          <td>
            <span class="pill" data-tone={status.tone}>
              {status.label}
            </span>
          </td>
          <td>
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
            {(["online", "offline", "never_seen"] as const).map((key) => {
              const count = agents.filter((a) => agentStatus(a) === key).length;
              return (
                <div key={key}>
                  <strong data-tone={count ? AGENT_STATUS[key].tone : undefined}>{count}</strong>
                  {AGENT_STATUS[key].label}
                </div>
              );
            })}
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
      main.replaceChildren();
      draw(<h1>Agents</h1>, main);
    },
  });
}

if (typeof document !== "undefined") initAgents();
