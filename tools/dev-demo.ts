import { Database } from "bun:sqlite";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
let port = 8080;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--port") {
    const raw = args[i + 1] ?? "";
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      console.error(`invalid --port value: ${raw}`);
      process.exit(2);
    }
    port = parsed;
    i++;
  } else if (args[i] === "--help" || args[i] === "-h") {
    console.log("usage: bun run tools/dev-demo.ts [--port <1-65535>]");
    process.exit(0);
  } else {
    console.error(`unknown argument: ${args[i]}`);
    process.exit(2);
  }
}

const root = resolve(import.meta.dir, "..");
const demoDir = await mkdtemp(join(tmpdir(), "vigilo-demo-"));
await chmod(demoDir, 0o700);

function randomHexToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

const startedAt = Date.now();
const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
function sleepAbortable(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      resolveSleep();
    }, ms);
    pendingTimers.add(timer);
  });
}

const httpFixture = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 60,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    switch (path) {
      case "/ok":
        await sleepAbortable(15);
        return new Response("ok\n", { status: 200 });
      case "/auth":
        return new Response("unauthorized\n", { status: 401 });
      case "/flaky": {
        const up = Math.floor((Date.now() - startedAt) / 45_000) % 2 === 0;
        return new Response(up ? "ok\n" : "degraded\n", { status: up ? 200 : 503 });
      }
      case "/down":
        return new Response("service unavailable\n", { status: 503 });
      case "/redirect":
        return Response.redirect(`http://127.0.0.1:${httpFixture.port}/ok`, 302);
      case "/slow":
        await sleepAbortable(2_000);
        return new Response("slow ok\n", { status: 200 });
      case "/pending":
        await sleepAbortable(25_000);
        return new Response("finally ready\n", { status: 200 });
      default:
        return new Response("not found\n", { status: 404 });
    }
  },
});

const tcpFixture = Bun.listen({
  hostname: "127.0.0.1",
  port: 0,
  socket: {
    open(socket) {
      socket.end();
    },
    data() {},
  },
});

const closedTcp = Bun.listen({
  hostname: "127.0.0.1",
  port: 0,
  socket: { data() {} },
});
const closedPort = closedTcp.port;
closedTcp.stop(true);

const tokens = {
  dedi: randomHexToken(),
  nuc: randomHexToken(),
  archive: randomHexToken(),
};
for (const [name, token] of Object.entries(tokens)) {
  const tokenPath = join(demoDir, `${name}.token`);
  await Bun.write(tokenPath, `${token}\n`);
  await chmod(tokenPath, 0o600);
}

const dbPath = join(demoDir, "vigilo.db");
const configPath = join(demoDir, "vigilo.toml");
const httpBase = `http://127.0.0.1:${httpFixture.port}`;
const configObj = {
  server: {
    listen: `127.0.0.1:${port}`,
    auth: "none",
    storage: { path: dbPath },
    agents: {
      dedi: { token_file: join(demoDir, "dedi.token") },
      nuc: { token_file: join(demoDir, "nuc.token") },
      archive: { token_file: join(demoDir, "archive.token") },
    },
    checks: {
      "web-home": { name: "Home web", group: "Web", link: `${httpBase}/ok`, url: `${httpBase}/ok`, interval: "15s" },
      "smlight-auth": { name: "SMLight coordinator", group: "Hardware", url: `${httpBase}/auth`, expected_status: [401], interval: "20s" },
      "flaky-edge": { name: "Flaky edge", group: "Web", url: `${httpBase}/flaky`, interval: "15s" },
      "legacy-redirect": { name: "Legacy redirect", group: "Web", url: `${httpBase}/redirect`, interval: "20s" },
      "failing-api": { name: "Failing API", group: "API", url: `${httpBase}/down`, interval: "15s" },
      "slow-upstream": { name: "Slow upstream", group: "API", url: `${httpBase}/slow`, timeout: "500ms", interval: "20s" },
      "cold-warmup": { name: "Cold warmup", group: "API", url: `${httpBase}/pending`, timeout: "30s", interval: "45s" },
      "ssh-dedi": { name: "Dedi SSH", group: "Hosts", address: `127.0.0.1:${tcpFixture.port}`, interval: "15s" },
      "ssh-unreachable": { name: "Unreachable SSH", group: "Hosts", address: `127.0.0.1:${closedPort}`, interval: "20s" },
      "status-ping": { name: "Ungrouped health ping", url: `${httpBase}/ok`, interval: "20s" },
    },
  },
};
await Bun.write(configPath, Bun.TOML.stringify(configObj));

async function runStep(cmd: string[], label: string): Promise<void> {
  const proc = Bun.spawn(cmd, { cwd: root, stdout: "inherit", stderr: "inherit" });
  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(`${label} failed with exit code ${code}`);
  }
}

let serverProc: ReturnType<typeof Bun.spawn> | undefined;
let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
let shuttingDown = false;

async function cleanup(exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
  for (const t of pendingTimers) clearTimeout(t);
  pendingTimers.clear();
  if (serverProc && serverProc.exitCode === null && serverProc.signalCode === null) {
    serverProc.kill("SIGTERM");
    await serverProc.exited;
  }
  httpFixture.stop(true);
  tcpFixture.stop(true);
  await rm(demoDir, { recursive: true, force: true });
  process.exit(exitCode);
}

process.on("SIGINT", () => void cleanup(0));
process.on("SIGTERM", () => void cleanup(0));

try {
  await runStep(["bun", "run", "tools/build-web.ts"], "web:build");
  await runStep(["lis", "build"], "lis build");

  const binary = join(root, "target/.lisette/bin/vigilo");
  serverProc = Bun.spawn([binary, "server", configPath], {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
  });

  const serverUrl = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 60; i++) {
    if (shuttingDown || serverProc.exitCode !== null) break;
    try {
      const res = await fetch(`${serverUrl}/healthz`, { proxy: false });
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      // server still starting
    }
    await sleepAbortable(100);
  }
  if (!ready) {
    throw new Error("vigilo demo server did not become ready");
  }

  async function sendHeartbeat(name: keyof typeof tokens): Promise<void> {
    if (shuttingDown) return;
    await fetch(`${serverUrl}/api/v1/report/heartbeat`, {
      method: "POST",
      proxy: false,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${tokens[name]}`,
      },
      body: JSON.stringify({ name }),
    });
  }

  await sendHeartbeat("dedi");
  await sendHeartbeat("nuc");
  // Backdate `nuc` and seed recent history so Overview, configured groups, and drill-down views start populated.
  const db = new Database(dbPath, { create: false });
  db.run("PRAGMA busy_timeout=2000");
  const nowMs = Date.now();
  const fiveMinutesAgoNs = BigInt(nowMs - 5 * 60_000) * 1_000_000n;
  const futureTlsMs = nowMs + 60 * 86_400_000;
  const expiringTlsMs = nowMs + 7 * 86_400_000;
  const insertSample = db.query(
    `INSERT INTO check_results (
      check_name, source, checked_at_ms, duration_ms,
      outcome, reason, status_code, tls_expires_at_ms, detail
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const seedHistory = db.transaction(() => {
    db.query("UPDATE agent_contacts SET contacted_at_ns = ? WHERE name = 'nuc'").run(fiveMinutesAgoNs);
    const total = 24;
    for (let i = total; i >= 1; i--) {
      const checkedAt = nowMs - i * 30_000;
      const idx = total - i;
      function sample(id: string, duration: number, status: number | null, reason: string | null = null,
        detail: string | null = null, tls: number | null = null) {
        insertSample.run(id, "server", checkedAt, duration, reason ? "down" : "up", reason, status, tls, detail);
      }
      sample("web-home", 14 + (idx % 7) * 5, 200, null, null, futureTlsMs);
      sample("smlight-auth", 11 + (idx % 4) * 3, 401);
      const flakyUp = idx < 8 || (idx >= 12 && idx < 19);
      sample("flaky-edge", flakyUp ? 18 + (idx % 5) * 4 : 35 + (idx % 3) * 10,
        flakyUp ? 200 : 503, flakyUp ? null : "unexpected_response",
        flakyUp ? null : "expected 200, got 503", futureTlsMs);
      sample("legacy-redirect", 9 + (idx % 3) * 4, 302, "unexpected_response", "expected 200, got 302");
      sample("failing-api", 22 + (idx % 6) * 6, 503, "unexpected_response", "expected 200, got 503", expiringTlsMs);
      if (idx === 5 || idx === 17) sample("slow-upstream", 420, 200);
      else sample("slow-upstream", 501, null, "timeout", "context deadline exceeded");
      sample("ssh-dedi", 3 + (idx % 4), null);
      sample("ssh-unreachable", 4 + (idx % 3), null, "connect", "connection refused");
      sample("status-ping", 12 + (idx % 5) * 3, 200);
    }
  });
  seedHistory();
  db.close();

  heartbeatTimer = setInterval(() => {
    void sendHeartbeat("dedi").catch(() => {});
  }, 25_000);

  console.log(`\nVigilo demo running at ${serverUrl}/ (Ctrl-C to stop)`);
  console.log("  Checks: web-home (200), smlight-auth (401), flaky-edge (toggles 45s),");
  console.log("          legacy-redirect (302), failing-api (503 + expiring TLS), slow-upstream (timeout),");
  console.log("          cold-warmup (starts Pending ~25s), ssh-dedi (TCP up), ssh-unreachable (TCP refused),");
  console.log("          status-ping (ungrouped 200)");
  console.log("  Agents: dedi (Online), nuc (Offline), archive (Never seen)\n");

  const code = await serverProc.exited;
  await cleanup(shuttingDown ? 0 : code);
} catch (err) {
  console.error(err);
  await cleanup(1);
}
