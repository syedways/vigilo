import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { chmod, mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { join, resolve } from "node:path";
import type { FailureReason } from "../web/model";
import { refreshDemoBinary } from "./dev-build";

const args = process.argv.slice(2).values();
let port = 8080;
let fast = false;
for (const arg of args) {
  if (arg === "--help" || arg === "-h") {
    console.log("usage: bun run tools/dev-demo.ts [--fast] [--port <1-65535>]");
    console.log("  --fast  speed up synthetic failures and recovery");
    process.exit(0);
  }
  if (arg === "--fast") {
    fast = true;
    continue;
  }
  if (arg !== "--port") {
    console.error(`unknown argument: ${arg}`);
    process.exit(2);
  }
  const raw = args.next().value ?? "";
  port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`invalid --port value: ${raw}`);
    process.exit(2);
  }
}

const root = resolve(import.meta.dir, "..");
const issueInterval = (seconds: number) => fast ? "1s" : `${seconds}s`;
const flakySeconds = fast ? 5 : 45;
const warmupSeconds = fast ? 2 : 25;

await using directory = await mkdtempDisposable(join(tmpdir(), "vigilo-demo-"));
const demoDir = directory.path;
await chmod(demoDir, 0o700);

const lifetime = new AbortController();
const { signal } = lifetime;
for (const event of ["SIGINT", "SIGTERM"]) process.on(event, () => lifetime.abort());

const startedAt = Date.now();
let flakyStartedAt = startedAt;
// A delayed mock response must not keep the demo alive after its clients disconnect.
const latency = (ms: number) => sleep(ms, undefined, { ref: false });

const loopback = { hostname: "127.0.0.1", port: 0 };
await using fixtures = new AsyncDisposableStack();
const httpFixture = Bun.serve({
  ...loopback,
  idleTimeout: 60,
  async fetch(req, server) {
    switch (new URL(req.url).pathname) {
      case "/ok":
        await latency(15);
        return new Response("ok\n");
      case "/auth":
        return new Response("unauthorized\n", { status: 401 });
      case "/flaky": {
        const up = Math.floor((Date.now() - flakyStartedAt) / (flakySeconds * 1000)) % 2 === 0;
        return new Response(up ? "ok\n" : "degraded\n", { status: up ? 200 : 503 });
      }
      case "/down":
        return new Response("service unavailable\n", { status: 503 });
      case "/redirect":
        return Response.redirect(new URL("/ok", server.url), 302);
      case "/slow":
        await latency(2_000);
        return new Response("slow ok\n");
      case "/pending":
        await latency(warmupSeconds * 1000);
        return new Response("finally ready\n");
      default:
        return new Response("not found\n", { status: 404 });
    }
  },
});
fixtures.defer(() => httpFixture.stop(true));

const socket = { data() {} };
using tcpFixture = Bun.listen({ ...loopback, socket });
// The client keeps its local port reserved without listening on it.
using refused = await Bun.connect({ hostname: loopback.hostname, port: tcpFixture.port, socket });

const randomToken = () => randomBytes(32).toString("hex");
const tokens = { dedi: randomToken(), nuc: randomToken(), archive: randomToken() };
async function tokenFile(name: string, token: string) {
  const token_file = join(demoDir, `${name}.token`);
  await Bun.write(token_file, `${token}\n`);
  await chmod(token_file, 0o600);
  return { token_file };
}
const agents: Record<string, { token_file: string }> = {};
for (const [name, token] of Object.entries(tokens)) agents[name] = await tokenFile(name, token);

// reports use their own credential, even on the same demo host.
const sourceToken = randomToken();
const reported = { source: "dedi", group: "Resources", kind: "reported", interval: "5m", report_within: "15m" };
const resources = {
  node: { ...reported, name: "Host usage", collector: "host" },
  data: { ...reported, name: "Data volume", collector: "filesystem" },
  runner: {
    ...reported, name: "Web VM", collector: "systemd",
    guest: { name: "web", expected: "expected-running", services: ["web-home"] },
  },
  sensor: { ...reported, name: "CPU package", collector: "temperature" },
};

const dbPath = join(demoDir, "vigilo.db");
const configPath = join(demoDir, "vigilo.toml");
const httpBase = httpFixture.url.origin;
const config = {
  server: {
    listen: `127.0.0.1:${port}`,
    auth: "none",
    storage: { path: dbPath },
    agents,
    sources: { dedi: await tokenFile("reports", sourceToken) },
    checks: {
      ...resources,
      "web-home": { name: "Home web", group: "Web", link: `${httpBase}/ok`, url: `${httpBase}/ok`, interval: "15s" },
      "smlight-auth": {
        name: "SMLight coordinator", group: "Hardware", url: `${httpBase}/auth`, expected_status: [401], interval: "20s",
      },
      "flaky-edge": { name: "Flaky edge", group: "Web", url: `${httpBase}/flaky`, interval: issueInterval(15) },
      "legacy-redirect": { name: "Legacy redirect", group: "Web", url: `${httpBase}/redirect`, interval: issueInterval(20) },
      "failing-api": { name: "Failing API", group: "API", url: `${httpBase}/down`, interval: issueInterval(15) },
      "slow-upstream": { name: "Slow upstream", group: "API", url: `${httpBase}/slow`, timeout: "500ms", interval: issueInterval(20) },
      "cold-warmup": { name: "Cold warmup", group: "API", url: `${httpBase}/pending`, timeout: "30s", interval: "45s" },
      "ssh-dedi": { name: "Dedi SSH", group: "Hosts", address: `127.0.0.1:${tcpFixture.port}`, interval: "15s" },
      "ssh-unreachable": { name: "Unreachable SSH", group: "Hosts", address: `127.0.0.1:${refused.localPort}`, interval: issueInterval(20) },
      "status-ping": { name: "Ungrouped health ping", url: `${httpBase}/ok`, interval: "20s" },
    },
  },
};
await Bun.write(configPath, Bun.TOML.stringify(config));

type SeededCheck = Exclude<keyof typeof config.server.checks, "cold-warmup" | keyof typeof resources>;
type Sample = {
  duration: number;
  status?: number;
  tls?: number;
  failure?: { reason: FailureReason; detail: string };
};

function unexpected(status: number) {
  return { status, failure: { reason: "unexpected_response", detail: `expected 200, got ${status}` } } as const;
}

function historyAt(i: number, now: number): Record<SeededCheck, Sample> {
  const day = 86_400_000;
  const tls = now + 60 * day;
  const flakyUp = i < 8 || (i >= 12 && i < 19);
  return {
    "web-home": { duration: 14 + (i % 7) * 5, status: 200, tls },
    "smlight-auth": { duration: 11 + (i % 4) * 3, status: 401 },
    "flaky-edge": flakyUp
      ? { duration: 18 + (i % 5) * 4, status: 200, tls }
      : { duration: 35 + (i % 3) * 10, ...unexpected(503), tls },
    "legacy-redirect": { duration: 9 + (i % 3) * 4, ...unexpected(302) },
    "failing-api": { duration: 22 + (i % 6) * 6, ...unexpected(503), tls: now + 7 * day },
    "slow-upstream": i === 5 || i === 17
      ? { duration: 420, status: 200 }
      : { duration: 501, failure: { reason: "timeout", detail: "context deadline exceeded" } },
    "ssh-dedi": { duration: 3 + (i % 4) },
    "ssh-unreachable": { duration: 4 + (i % 3), failure: { reason: "connect", detail: "connection refused" } },
    "status-ping": { duration: 12 + (i % 5) * 3, status: 200 },
  };
}

function seedHistory() {
  using db = new Database(dbPath, { create: false });
  db.run("PRAGMA busy_timeout=2000");
  const now = Date.now();
  const insert = db.query(`INSERT INTO check_results (
    check_name, source, checked_at_ms, duration_ms, outcome, reason, status_code, tls_expires_at_ms, detail
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const seed = db.transaction(() => {
    const fiveMinutesAgoNs = BigInt(now - 5 * 60_000) * 1_000_000n;
    db.query("UPDATE agent_contacts SET contacted_at_ns = ? WHERE name = 'nuc'").run(fiveMinutesAgoNs);
    const total = 24;
    for (let i = 0; i < total; i++) {
      const checkedAt = now - (total - i) * 30_000;
      for (const [id, { duration, status, tls, failure }] of Object.entries(historyAt(i, now))) {
        insert.run(id, "server", checkedAt, duration, failure ? "down" : "up",
          failure?.reason ?? null, status ?? null, tls ?? null, failure?.detail ?? null);
      }
    }
  });
  seed();
}

const fiveMinutes = 300_000;
const epoch = randomBytes(16).toString("hex");
function measurements(i: number) {
  // leave an actual gap in the history and a shorter gap in sensor coverage.
  if (i >= 90 && i < 99) return [];
  const at = startedAt + (i - 288) * fiveMinutes;
  const load = Math.round(300 * (1 + Math.sin(i / 12)) + 50 * Math.cos(i / 3));
  const usage = Math.round(160000 * (1 + Math.sin(i / 12)) + 17000 * (1 + Math.cos(i / 3)));
  const mib = 1024 ** 2;
  function reading(check: keyof typeof resources, evidence: object) {
    return {
      source: "dedi", check, run_id: String(at), observed_at_ms: at, collector: resources[check].collector,
      outcome: "healthy", reason: check === "runner" ? "active" : "measured", evidence,
    };
  }
  const values = [
    reading("node", {
      epoch, cpu_total_ticks: (i + 4) * 120000, cpu_busy_ticks: (i + 4) * 36000 + usage,
      memory_total_bytes: 8192 * mib, memory_available_bytes: (2980 - load) * mib,
      load_1_milli: 650 + load * 3, load_5_milli: 700 + load * 2, load_15_milli: 850 + load,
      memory_pressure_milli_percent: 300 + load * 5,
    }),
    reading("data", {
      total_bytes: 512 * 1024 * mib, available_bytes: (145000 - (i % 320) * 120 - load) * mib,
      total_inodes: 8000000, available_inodes: 2000000 - load * 100,
      read_only: false, quota_used_bytes: (12000 + load) * mib, quota_limit_bytes: 16384 * mib,
    }),
    reading("runner", {
      load_state: "loaded", active_state: "active", service_type: "simple", result: "success",
      epoch, start_monotonic_us: 1, cpu_usage_ms: (i + 1) * 80000 + usage,
      memory_current_bytes: (1090 + load) * mib,
    }),
  ];
  if (i < 215 || i >= 232) values.push(reading("sensor", { temperature_millicelsius: 39000 + 25 * load }));
  return values;
}

const serverUrl = `http://127.0.0.1:${port}`;
const stopped = new AbortController();

async function sendReport(route: "heartbeat" | "results", token: string, data: unknown, label: string) {
  const response = await fetch(`${serverUrl}/api/v1/report/${route}`, {
    method: "POST", proxy: false, redirect: "manual",
    signal: AbortSignal.any([signal, stopped.signal, AbortSignal.timeout(2_000)]),
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify(data),
  });
  if (response.status !== 204) throw new Error(`${label} failed with HTTP ${response.status}`);
}

function sendMeasurements(latest: number, count: number) {
  const reports = Array.from({ length: count }, (_, index) => measurements(latest - index)).flat();
  return sendReport("results", sourceToken, reports, "demo measurements");
}

function sendHeartbeat(name: keyof typeof tokens) {
  return sendReport("heartbeat", tokens[name], { name }, `${name} heartbeat`);
}

async function runStep(cmd: string[], label: string, stdout: "inherit" | "pipe" = "inherit") {
  signal.throwIfAborted();
  const child = Bun.spawn(cmd, { cwd: root, stdout, stderr: "inherit", signal });
  const [code, output] = await Promise.all([
    child.exited,
    child.stdout ? new Response(child.stdout).text() : "",
  ]);
  signal.throwIfAborted();
  if (code !== 0) throw new Error(`${label} failed with exit code ${code}`);
  return output;
}

// A successful health check could belong to another process on the requested port.
function watchServer(stdout: ReadableStream<Uint8Array<ArrayBuffer>>) {
  const started = Promise.withResolvers<boolean>();
  let firstLine = "";
  const done = stdout.pipeThrough(new TextDecoderStream()).pipeTo(new WritableStream<string>({
    write(chunk) {
      process.stdout.write(chunk);
      if (firstLine.includes("\n")) return;
      firstLine += chunk;
      if (firstLine.includes("\n")) started.resolve(firstLine.startsWith(`server: listening on ${serverUrl}\n`));
    },
  }));
  const timeout = setTimeout(() => started.resolve(false), 6_000);
  const ready = Promise.race([started.promise, done]).finally(() => clearTimeout(timeout));
  return { ready, done };
}

let server: Bun.Subprocess<"ignore", "pipe", "inherit"> | undefined;
let output: ReturnType<typeof watchServer> | undefined;
let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
let reportTimer: ReturnType<typeof setInterval> | undefined;

try {
  await runStep(["bun", "run", "tools/dev-web.ts"], "web:build");
  // Include effective settings, even when configured with go env -w.
  const goSettings = await runStep([
    "go", "env", "-json", "GOVERSION", "GOOS", "GOARCH", "GOAMD64", "GOARM64", "CGO_ENABLED", "GOEXPERIMENT", "GOFLAGS", "GOWORK",
  ], "go env", "pipe");
  const binary = await refreshDemoBinary(root, JSON.parse(goSettings), async () => {
    await runStep(["lis", "build", "--go-flags", "-trimpath"], "lis build");
  });

  // a cold build can outlast a whole fast cycle.
  if (fast) flakyStartedAt = Date.now();
  signal.throwIfAborted();
  server = Bun.spawn([binary, "server", configPath], {
    cwd: root, env: {}, signal, onExit: () => stopped.abort(),
  });
  output = watchServer(server.stdout);
  if (!(await output.ready)) throw new Error("vigilo demo server did not become ready");

  await sendHeartbeat("dedi");
  await sendHeartbeat("nuc");
  seedHistory();
  // backfill the last day, newest first, within the 64-result batch limit.
  for (let i = 288; i > 0; i -= 16) await sendMeasurements(i, 16);
  reportTimer = setInterval(() => {
    const latest = 288 + Math.floor((Date.now() - startedAt) / fiveMinutes);
    void sendMeasurements(latest, 1).catch(() => {});
  }, fiveMinutes);

  heartbeatTimer = setInterval(() => void sendHeartbeat("dedi").catch(() => {}), 25_000);

  console.log(`\nVigilo demo running at ${serverUrl}/ (Ctrl-C to stop)`);
  console.log(`  Checks: web-home (200), smlight-auth (401), flaky-edge (toggles ${flakySeconds}s),`);
  console.log("          legacy-redirect (302), failing-api (503 + expiring TLS), slow-upstream (timeout),");
  console.log(`          cold-warmup (starts Pending ~${warmupSeconds}s), ssh-dedi (TCP up), ssh-unreachable (TCP refused),`);
  console.log("          status-ping (ungrouped 200)");
  console.log("  Resources: host, data volume, web VM and CPU temperature");
  console.log("  Agents: dedi (Online), nuc (Offline), archive (Never seen)\n");

  const code = await server.exited;
  if (!signal.aborted) process.exitCode = code;
} catch (error) {
  if (!signal.aborted) throw error;
} finally {
  clearInterval(reportTimer);
  clearInterval(heartbeatTimer);
  lifetime.abort();
  await Promise.all([server?.exited, output?.done]);
}
