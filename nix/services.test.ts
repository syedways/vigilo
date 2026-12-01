import { expect, it } from "bun:test";
import { stat } from "node:fs/promises";
import { request } from "./fixtures";

const server = "vigilo-server.service";
const agent = "vigilo-agent.service";
const state = "/var/lib/vigilo";
const tokenFile = "/run/vigilo-token-test";

function command(args: string[], expectedCode = 0) {
  const result = Bun.spawnSync(args, {
    stderr: "pipe",
    timeout: 12_000,
    killSignal: "SIGKILL",
  });
  expect(result.exitCode, result.stderr.toString()).toBe(expectedCode);
  return result.stdout.toString().trim();
}

function property(unit: string, field: string) {
  return command(["systemctl", "show", unit, "--property", field, "--value"]);
}

it("delivers a protected token and records the agent's heartbeat", async () => {
  expect(command(["systemctl", "cat", agent])).toContain(
    `LoadCredential=vigilo-agent-token:${tokenFile}`,
  );
  const source = await stat(tokenFile);
  expect(source.uid).toBe(0);
  expect(source.mode & 0o777).toBe(0o600);

  const pid = property(agent, "MainPID");
  expect(Number(pid)).toBeGreaterThan(0);
  const deadline = performance.now() + 35_000;
  let acknowledged = false;
  while (performance.now() < deadline) {
    const journal = command(["journalctl", "--no-pager", `_SYSTEMD_UNIT=${agent}`, `_PID=${pid}`]);
    if (journal.includes("agent: heartbeat acknowledged")) {
      acknowledged = true;
      break;
    }
    await Bun.sleep(500);
  }
  expect(acknowledged).toBe(true);

  const page = await request("http://127.0.0.1:8080", "/agents", {
    headers: { authorization: `Basic ${btoa("admin:test-admin-password")}` },
  });
  expect(page.status).toBe(200);
  expect(page.body).toContain(">vm-agent</th><td>Online</td>");
}, 45_000);

it("isolates server state and stops both units cleanly", async () => {
  const db = `${state}/vigilo.db`;
  expect((await stat(state)).mode & 0o777).toBe(0o700);
  expect((await stat(db)).mode & 0o777).toBe(0o600);
  expect(property(server, "User")).toBe("vigilo-server");
  expect(property(agent, "User")).toBe("vigilo-agent");
  command(["runuser", "-u", "vigilo-agent", "--", "test", "!", "-r", db]);
  const pid = property(agent, "MainPID");
  const namespace = ["nsenter", "--target", pid, "--mount", "--"];
  command([...namespace, "test", "-d", state]);
  command([...namespace, "test", "!", "-e", db]);

  command(["systemctl", "stop", agent, server]);
  for (const unit of [agent, server]) {
    expect(property(unit, "ActiveState")).toBe("inactive");
    expect(property(unit, "Result")).toBe("success");
    expect(property(unit, "ExecMainStatus")).toBe("0");
  }
}, 18_000);
