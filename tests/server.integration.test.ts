import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { chmod } from "node:fs/promises";
import { join } from "node:path";

import type { CheckInfo, HistoryPage, Sample } from "../web/model";
import { record } from "../web/guards";
import { isReadiness } from "../web/readiness";
import { isSources, type Source } from "../web/source";
import {
  certificate, checkServer, delayResponse, getJson, localReceiver, openServerDatabase, readinessLine, request, runVigilo,
  tcpClient, tcpListener, temporaryDirectory, testTimeoutMs, waitFor, waitUntil, writeConfig, writeToml,
} from "./fixtures";
import { reader, readFrom } from "./openapi";

function ipv6Listener() {
  try {
    return tcpListener("::1");
  } catch (error) {
    if (error instanceof Error && "code" in error && ["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes(String(error.code))) return;
    throw error;
  }
}

function waitForSamples(address: string, count: number) {
  const read = readFrom(address);
  return waitFor(async () => {
    const { checks }: { checks: CheckInfo<Sample>[] } = await read("/checks");
    return checks.length === count && checks.every(check => check.latest !== null) ? checks : undefined;
  }, `samples for all ${count} probes`, 4_000);
}

describe("Server integration", () => {
  it("advertises the server command syntax", () => {
    const { stdout } = runVigilo(["server", "--help"]);
    expect(stdout).toContain("Usage: vigilo server [path]");
  }, testTimeoutMs);

  it("checks config without opening the password file", async () => {
    await using fixture = await temporaryDirectory();
    const configPath = await writeConfig(fixture.path, {
      admin: { username: "admin", password_file: join(fixture.path, "missing-password") },
    });

    runVigilo(["config", "check", configPath]);
    const startup = runVigilo(["server", configPath], 1);
    expect(startup.stderr).toContain("open admin password");
    expect(startup.stdout).not.toMatch(readinessLine);
  }, 2 * testTimeoutMs);

  it("serves health requests and shuts down cleanly on SIGTERM", async () => {
    await using fixture = await temporaryDirectory();
    const configPath = await writeConfig(fixture.path, { auth: "none" });
    await checkServer(configPath, async (address) => {
      const health = await request(address, "/healthz");
      expect(health.status).toBe(200);
      expect(health.body).toBe("ok\n");
      const ready = await request(address, "/readyz");
      expect(ready.status).toBe(200);
      expect(ready.body).toBe("ok\n");
      expect(ready.headers.get("cache-control")).toBe("no-store");
      expect((await request(address, "/readyz", { method: "POST" })).status).toBe(405);
      expect((await request(address, "/readyz", { headers: { host: "example.com" } })).status).toBe(403);
      expect((await request(address, "/api/v1/readiness")).status).toBe(403);

      const post = await request(address, "/healthz", { method: "POST" });
      expect(post.status).toBe(405);
      expect(post.headers.get("allow")).toBe("GET");

      expect((await request(address, "/unknown")).status).toBe(404);
    });
  }, testTimeoutMs);

  it("serves the overview after authentication and keeps health public", async () => {
    await using fixture = await temporaryDirectory();
    const password = "integration-test-password";
    const passwordPath = join(fixture.path, "admin-password");
    await Bun.write(passwordPath, `${password}\n`);
    const configPath = await writeConfig(fixture.path, {
      admin: { username: "admin", password_file: passwordPath },
    });

    await checkServer(configPath, async (address) => {
      expect((await request(address, "/healthz")).status).toBe(200);
      expect((await request(address, "/readyz")).status).toBe(200);
      expect((await request(address, "/api/v1/readiness")).status).toBe(401);
      const credentials = { authorization: "Basic " + btoa("admin:" + password) };
      const diagnostics = await request(address, "/api/v1/readiness", { headers: credentials });
      expect(JSON.parse(diagnostics.body)).toMatchObject({
        ready: true, storage: "unused", actions: null, sampled_at_ms: null, overdue_probes: [],
      });

      const cases = [
        { name: "no credentials", supplied: undefined, status: 401 },
        { name: "wrong password", supplied: "wrong", status: 401 },
        { name: "correct password", supplied: password, status: 200 },
      ];
      for (const { name, supplied, status } of cases) {
        const headers = new Headers();
        if (supplied !== undefined) {
          headers.set("authorization", `Basic ${btoa(`admin:${supplied}`)}`);
        }
        const response = await request(address, "/", { headers });
        expect(response.status, name).toBe(status);
        if (status === 401) {
          expect(response.headers.get("www-authenticate"), name).toMatch(/^Basic\b/);
        } else {
          expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
          expect(response.body).toContain("<h1>Overview</h1>");
          expect(response.body).toContain("<dt>Uptime</dt>");
          expect(response.body).toMatch(/datetime='\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z'/);
        }
      }
    });
  }, testTimeoutMs);

  it("serves HTTPS with the configured certificate and key", async () => {
    await using fixture = await temporaryDirectory();
    const { certPath, keyPath } = await certificate(fixture.path);
    const configPath = await writeConfig(fixture.path, {
      auth: "none",
      tls: { certificate_file: certPath, key_file: keyPath },
    });

    await checkServer(configPath, async (address) => {
      expect(new URL(address).protocol).toBe("https:");
      const health = await request(address, "/healthz", {
        tls: { ca: Bun.file(certPath), rejectUnauthorized: true },
      });
      expect(health.status).toBe(200);
      expect(health.body).toBe("ok\n");
    });
  }, 45_000);

  it("shuts down cleanly on SIGINT", async () => {
    await using fixture = await temporaryDirectory();
    const dbPath = join(fixture.path, "unused.db");
    const configPath = await writeConfig(fixture.path, { auth: "none", storage: { path: dbPath } });
    await checkServer(configPath, async (address) => {
      const checks = await request(address, "/checks");
      expect(checks.status).toBe(200);
      expect(checks.body).toContain("No checks configured.");
      expect((await request(address, "/checks/unknown")).status).toBe(404);
      for (const path of ["/checks/", "/checks/a/b", "/checks/a%2Fb", "/resources/a/", "/incidents/01", "/incidents/1/actions"]) {
        expect((await request(address, path)).status, path).toBe(404);
      }
    }, { signal: "SIGINT" });
    expect(await Bun.file(dbPath).exists()).toBe(false);
  }, testTimeoutMs);

  it("refuses to send any active local credential to the observer", async () => {
    await using fixture = await temporaryDirectory();
    const dir = fixture.path;
    const token_file = join(dir, "outbound");
    const local = join(dir, "local");
    const other = join(dir, "other");
    await Bun.write(token_file, "ab".repeat(32));
    await Bun.write(local, "AB".repeat(32));
    await Bun.write(other, "cd".repeat(32));
    const current = { token_file: local };
    const rotated = { token_file: other, previous_token_file: local };
    for (const grants of [
      { readers: { ops: current } }, { readers: { ops: rotated } },
      { sources: { data: current } }, { sources: { data: rotated } },
      { agents: { vm: current } },
      { auth: "password", admin: { username: "admin", password_file: local } },
    ]) {
      const path = await writeConfig(dir, {
        auth: "none", ...grants,
        heartbeat: { server_url: "https://observer.example", source: "primary", check: "progress", token_file },
      });
      runVigilo(["config", "check", path]);
      const { stderr, stdout } = runVigilo(["server", path], 1);
      expect(stdout).not.toMatch(readinessLine);
      expect(stderr).toMatch(/server heartbeat must use a distinct reporting token|admin password must differ/);
      expect(stderr).not.toMatch(/[a-f0-9]{64}/i);
    }
  }, testTimeoutMs);

  it("lets a second server notify on a missing heartbeat and recover after restart", async () => {
    await using fixture = await temporaryDirectory();
    const dir = fixture.path;
    const token_file = join(dir, "token");
    const password_file = join(dir, "admin");
    const readerToken = "cd".repeat(32);
    const reader_file = join(dir, "reader");
    await Bun.write(password_file, "password");
    await Bun.write(token_file, "ab".repeat(32));
    await Bun.write(reader_file, readerToken);
    const events: (string | null)[] = [];
    using sink = localReceiver((req) => {
      events.push(req.headers.get("x-vigilo-event-id"));
      return new Response(null, { status: 204 });
    });
    const observer = await writeConfig(dir, {
      auth: "none", storage: { path: join(dir, "observer.db") },
      sources: { primary: { token_file } },
      checks: { progress: {
        kind: "reported", source: "primary", interval: "1s", report_within: "2s",
        failure_threshold: 1, recovery_threshold: 1, reminder_interval: "6h",
      } },
      notifications: { hook: { kind: "webhook", method: "POST", url: sink.url.href } },
    });
    // allow two primary lifetimes and the outage wait before shutting down the observer
    await checkServer(observer, async server_url => {
      const primary = await writeToml(dir, "primary.toml", { server: {
        listen: "127.0.0.1:0", admin: { username: "admin", password_file },
        readers: { all: { token_file: reader_file, scopes: ["monitoring", "incidents", "actions"] } },
        storage: { path: join(dir, "primary.db") },
        actions: { dry_run: true },
        readiness: { interval: "1s" },
        heartbeat: { server_url, token_file, source: "primary", check: "progress", interval: "1s" },
      } });
      await checkServer(primary, async address => {
        expect(await request(address, "/readyz")).toMatchObject({ status: 200, body: "ok\n" });
        expect((await request(address, "/api/v1/readiness")).status).toBe(401);
        expect((await request(address, "/api/v1/readiness", {
          headers: { authorization: "Bearer " + readerToken },
        })).status).toBe(403);
        const headers = { authorization: "Basic " + btoa("admin:password") };
        const isSource = (value: unknown): value is Source => isSources({ sources: [value] });
        // Sampling can advance between the observer and primary reads.
        const { latest, sampled_at_ms } = await waitFor(async () => {
          const [source, { sampled_at_ms }] = await Promise.all([
            getJson(server_url, "/api/v1/sources/primary", isSource),
            getJson(address, "/api/v1/readiness", isReadiness, { headers }),
          ]);
          const latest = source.checks[0]?.latest;
          return latest && latest.observed_at_ms === sampled_at_ms ? { latest, sampled_at_ms } : undefined;
        }, "progress report matching the primary readiness sample");
        expect(latest).toEqual({
          source: "primary", check: "progress", outcome: "success",
          observed_at_ms: sampled_at_ms, run_id: "progress-" + sampled_at_ms,
        });
        expect(events).toEqual([]);
      });
      await waitFor(() => events[0], "observer outage notification", 12_000);
      await checkServer(primary, async () => {
        await waitFor(() => events[1], "observer recovery notification");
        expect(events).toEqual(["incident:1:open:hook", "incident:1:recover:hook"]);
      });
    }, { timeout: 32_000 });
  }, 3 * testTimeoutMs);

  it("reports a failed coverage cutoff and closes the interval on restart", async () => {
    await using fixture = await temporaryDirectory();
    using target = tcpListener();
    const path = join(fixture.path, "checks.db");
    const settings = {
      auth: "none",
      storage: { path },
      checks: { site: { address: `127.0.0.1:${target.port}`, interval: "1h", timeout: "1s" } },
    };
    const config = await writeConfig(fixture.path, settings);
    let start = 0;
    await checkServer(config, async (address) => {
      const sample = await latest(address, "site");
      expect(sample.outcome).toBe("up");
      start = sample.checked_at_ms;
      const read = readFrom(address);
      await waitUntil(async () => (await read("/status")).captured_at_ms > start, "a live coverage interval");
      using db = openServerDatabase(path);
      db.run("CREATE TRIGGER reject_cutoff BEFORE UPDATE OF end_ms ON probe_intervals " +
        "BEGIN SELECT RAISE(ABORT, 'cutoff rejected'); END");
    }, { shutdownError: /end probe coverage: .*cutoff rejected/ });

    {
      using db = openServerDatabase(path);
      expect(db.query("SELECT start_ms, end_ms FROM probe_intervals WHERE check_name='site'").get())
        .toEqual({ start_ms: start, end_ms: start + 7_201_000 });
      db.run("DROP TRIGGER reject_cutoff");
    }
    const restart = await writeConfig(fixture.path, { ...settings, startup_grace: "1h" });
    await checkServer(restart, async (address) => {
      const read = readFrom(address);
      const { started_at_ms } = await read("/server");
      const { availability } = await read("/checks/site");
      expect(availability.windows[0]).toMatchObject({ up_ms: started_at_ms - start, down_ms: 0 });
    });
  }, 2 * testTimeoutMs);

  it("keeps HTTP failure and recovery history across a restart after init", async () => {
    await using fixture = await temporaryDirectory();
    let status = 200;
    using target = localReceiver(() => new Response(null, { status }));
    const dir = join(fixture.path, "monitor");
    runVigilo(["init", dir, target.url.href]);
    const configPath = join(dir, "vigilo.toml");
    const password = (await Bun.file(join(dir, "admin.password")).text()).trim();
    const shown: unknown = JSON.parse(runVigilo(["config", "show", configPath]).stdout);
    if (!record(shown)) throw new Error("invalid configuration summary");
    const ids = Object.keys(shown);
    expect(ids).toEqual([expect.stringMatching(/^site-/)]);

    // choose a stable ID before the first run and keep the live test short and isolated
    const config = (await Bun.file(configPath).text())
      .replace(`[server.checks.${ids[0]}]`, "[server.checks.site]")
      .replace("127.0.0.1:8080", "127.0.0.1:0")
      .replace("interval = '30s'", "interval = '1s'");
    expect(Bun.TOML.parse(config)).toMatchObject({
      server: { listen: "127.0.0.1:0", storage: { path: join(dir, "vigilo.db") } },
    });
    await Bun.write(configPath, config);
    runVigilo(["config", "check", configPath]);
    const route = "/api/v1/checks/site/history";
    const headers = { authorization: `Basic ${btoa(`admin:${password}`)}` };
    const { read } = reader(headers.authorization);
    async function history(address: string) {
      const page: HistoryPage = await read(address, "/checks/site/history");
      return page.samples;
    }

    function waitForSample(address: string, code: number) {
      return waitFor(async () => {
        const [latest] = await history(address);
        return latest?.status_code === code ? latest : undefined;
      }, `latest HTTP status ${code}`, 4_000);
    }

    let beforeRestart: Sample[] = [];
    await checkServer(configPath, async (address) => {
      expect((await request(address, route)).status).toBe(401);
      expect((await request(address, "/checks")).status).toBe(401);
      expect((await request(address, route, { method: "POST", headers })).status).toBe(405);
      expect((await request(address, "/api/v1/checks/unknown/history", { headers })).status).toBe(404);
      const up = await waitForSample(address, 200);
      expect(up).toMatchObject({ source: "server", outcome: "up", reason: null, detail: null });
      status = 503;
      const down = await waitForSample(address, 503);
      expect(down).toMatchObject({ outcome: "down", reason: "unexpected_response", detail: "unexpected HTTP status 503" });
      expect(down.duration_ms).toBeGreaterThanOrEqual(0);
      status = 200;
      const recovered = await waitForSample(address, 200);
      expect(recovered.outcome).toBe("up");
      expect(recovered.id).toBeGreaterThan(down.id);
      beforeRestart = [up, down, recovered];
    }, { signal: "SIGINT" });

    status = 204;
    await checkServer(configPath, async (address) => {
      const fresh = await waitForSample(address, 204);
      expect(fresh.outcome).toBe("up");
      expect(await history(address)).toEqual(expect.arrayContaining([...beforeRestart, fresh]));
      const overview = await request(address, "/", { headers });
      expect(overview.body).toContain("href='/checks'");
      const list = await request(address, "/checks", { headers });
      expect(list.body).toContain("data-check-id='site'");
      expect(list.body).toContain("<td data-field='kind'>HTTP</td>");
      expect(list.body).not.toContain("data-check-settings");
      const checks = await request(address, "/checks/site", { headers });
      expect(checks.status).toBe(200);
      expect(checks.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(checks.body).toContain("<h2>History for site</h2>");
      expect(checks.body).toContain("data-check-settings='site'");
      expect(checks.body).not.toContain("data-check-id=");
      expect(checks.body).toContain("href='/incidents?check=site'");
      expect(checks.body).toContain("<span data-field='kind'>HTTP</span>");
      expect(checks.body).toContain("<td>Up</td>");
      expect(checks.body).toContain("<td>Down</td>");
      expect(checks.body).toContain("<td>Unexpected response</td>");
      expect(checks.body).toContain("<td data-caption='HTTP'>503</td>");
      expect(checks.body).toContain("<td data-caption='HTTP'>204</td>");
      expect(checks.body).not.toContain("unexpected HTTP status 503");
      expect((await request(address, "/checks/unknown", { headers })).status).toBe(404);
    });
  }, 2 * testTimeoutMs);

  it("refuses to start with a newer history schema without switching it to WAL", async () => {
    await using fixture = await temporaryDirectory();
    const dbPath = join(fixture.path, "checks.db");
    {
      using database = new Database(dbPath);
      database.run("PRAGMA user_version = 2147483647");
    }
    await chmod(dbPath, 0o600);
    const configPath = await writeConfig(fixture.path, {
      auth: "none",
      storage: { path: dbPath },
      checks: { site: { url: "http://127.0.0.1:0/" } },
    });

    const { stdout, stderr } = runVigilo(["server", configPath], 1);
    expect(stderr).toContain("open server database: database schema is newer");
    expect(stdout).not.toMatch(readinessLine);

    using database = new Database(dbPath, { readonly: true });
    expect(database.query("PRAGMA user_version").get()).toEqual({ user_version: 2147483647 });
    expect(database.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
    expect(database.query("SELECT name FROM sqlite_schema WHERE type = 'table'").all()).toEqual([]);
  }, testTimeoutMs);

  it("reports a bind failure before announcing readiness", async () => {
    await using fixture = await temporaryDirectory();
    using occupied = tcpListener();
    const configPath = await writeConfig(fixture.path, { auth: "none" }, occupied.port);
    const { stdout, stderr } = runVigilo(["server", configPath], 1);
    expect(stderr).toContain("listen");
    expect(stderr).toContain("address already in use");
    expect(stdout).not.toMatch(readinessLine);
  }, testTimeoutMs);

  it("shares the HTTP timeout across redirects and recovers on the next probe", async () => {
    await using fixture = await temporaryDirectory();
    let canceled = false;
    using target = localReceiver(async (req) => {
      if (canceled) return new Response(null, { status: 204 });
      // Each response fits the timeout alone, but the pair exceeds it.
      if (new URL(req.url).pathname === "/") {
        await delayResponse(req, 300);
        return Response.redirect(new URL("/slow", req.url).href);
      }
      await delayResponse(req, 500);
      canceled = req.signal.aborted;
      return new Response("late");
    });
    const config = await writeConfig(fixture.path, {
      auth: "none", storage: { path: join(fixture.path, "probes.db") },
      max_concurrent_probes: 1,
      checks: { slow: { url: target.url.href, follow_redirects: true, interval: "2s", timeout: "600ms" } },
    });
    await checkServer(config, async (address) => {
      const read = readFrom(address);
      const [second, first] = await waitFor(async () => {
        const { samples }: HistoryPage = await read("/checks/slow/history");
        return samples.length >= 2 ? samples.slice(-2) : undefined;
      }, "first two HTTP probes", 5_000);
      expect(first).toMatchObject({ outcome: "down", reason: "timeout", status_code: null });
      expect(canceled).toBe(true);
      expect(second).toMatchObject({ outcome: "up", reason: null, status_code: 204 });
    });
  }, testTimeoutMs);

  function latest(address: string, id: string, timeout?: number) {
    const read = readFrom(address);
    return waitFor(async () => {
      const { latest }: CheckInfo<Sample> = await read(`/checks/${id}`);
      return latest ?? undefined;
    }, id, timeout);
  }

  it("records verified TLS expiry and classifies untrusted TLS failures", async () => {
    await using fixture = await temporaryDirectory();
    const { certPath, keyPath } = await certificate(fixture.path);
    using intermediate = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (): Response => Response.redirect(target.url.href),
    });
    using target = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: Bun.file(certPath), key: Bun.file(keyPath) },
      fetch: (req): Response => new URL(req.url).pathname === "/redirect"
        ? Response.redirect(intermediate.url.href) : new Response("secure"),
    });
    const configPath = await writeConfig(fixture.path, {
      auth: "none",
      storage: { path: join(fixture.path, "tls.db") },
      alert_policies: { renew: { certificate_within: "48h" } },
      checks: {
        https_site: { url: target.url.href, interval: "1h", alert_policy: "renew", failure_threshold: 1 },
        mixed: {
          url: new URL("/redirect", target.url).href, interval: "1h",
          follow_redirects: true, alert_policy: "renew", failure_threshold: 1,
        },
      },
    });

    await checkServer(configPath, async (address) => {
      const sample = await latest(address, "https_site");
      expect(sample).toMatchObject({ outcome: "up", reason: null, status_code: 200 });
      if (sample.tls_expires_at_ms === null) throw new Error("missing certificate expiry");
      expect(sample.tls_expires_at_ms).toBeGreaterThan(Date.now());
      const read = readFrom(address);
      expect((await read("/checks/https_site")).alert_policy).toEqual({ name: "renew", certificate_within_ms: 172_800_000 });
      expect(await read("/checks/https_site/incident")).toMatchObject({ state: "firing", reason: "certificate_expiring" });
      expect(await latest(address, "mixed")).toMatchObject({ outcome: "up", reason: null, tls_expires_at_ms: null });
      expect(await read("/checks/mixed/incident")).toMatchObject({ state: "firing", reason: "certificate_unverified" });
      const page = (await request(address, "/checks/https_site")).body;
      const expiryIso = new Date(sample.tls_expires_at_ms).toISOString();
      const expiryText = expiryIso.slice(0, 19).replace("T", " ");
      expect(page).toContain(`<time datetime='${expiryIso}'>${expiryText} UTC</time>`);
    }, { env: { SSL_CERT_FILE: certPath } });

    const untrustedConfig = await writeConfig(fixture.path, {
      auth: "none",
      storage: { path: join(fixture.path, "tls-untrusted.db") },
      checks: { https_site: { url: target.url.href, interval: "1h" } },
    });
    await checkServer(untrustedConfig, async (address) => {
      const sample = await latest(address, "https_site");
      expect(sample).toMatchObject({ outcome: "down", reason: "tls", tls_expires_at_ms: null });
      expect((await request(address, "/checks/https_site")).body).toContain("<td>TLS</td>");
    });
  }, 45_000);

  it("probes IPv4 and IPv6 TCP listeners and classifies connection refused", async () => {
    await using fixture = await temporaryDirectory();
    using v4 = tcpListener();
    using v6 = ipv6Listener();
    using client = await tcpClient(v4.port);
    const config = await writeConfig(fixture.path, {
      auth: "none",
      storage: { path: join(fixture.path, "tcp.db") },
      checks: {
        tcp_v4: { address: `127.0.0.1:${v4.port}`, interval: "1h" },
        tcp_closed: { address: `127.0.0.1:${client.localPort}`, interval: "1h" },
        ...(v6 && { tcp_v6: { address: `[::1]:${v6.port}`, interval: "1h" } }),
      },
    });

    await checkServer(config, async (address) => {
      const items = await waitForSamples(address, v6 ? 3 : 2);
      const byId = new Map(items.map(check => [check.id, check]));
      const open = { kind: "tcp", latest: { outcome: "up", reason: null, status_code: null } };
      expect(byId.get("tcp_v4")).toMatchObject(open);
      if (v6) expect(byId.get("tcp_v6")).toMatchObject(open);
      expect(byId.get("tcp_closed")?.latest).toMatchObject({
        outcome: "down", reason: "connect", status_code: null, detail: "connection refused",
      });
      const page = (await request(address, "/checks/tcp_closed")).body;
      expect(page).toContain("<span data-field='kind'>TCP</span>");
      expect(page).toContain("<td>Connection failed</td>");
      expect(page).toContain("<td data-field='detail'>connection refused</td>");
    });
  }, testTimeoutMs);

  it("enforces startup grace without manufacturing successes", async () => {
    await using fixture = await temporaryDirectory();
    using target = localReceiver(() => new Response("ok", { status: 200 }));
    const configPath = await writeConfig(fixture.path, {
      auth: "none",
      startup_grace: "1s",
      storage: { path: join(fixture.path, "grace.db") },
      checks: { site: { url: target.url.href, interval: "1h" } },
    });

    await checkServer(configPath, async (address) => {
      const [server, site, page] = await Promise.all([
        request(address, "/api/v1/server"),
        request(address, "/api/v1/checks/site"),
        request(address, "/checks"),
      ]);
      expect(JSON.parse(server.body)).toMatchObject({ startup_grace_ms: 1_000, in_startup_grace: true });
      expect(JSON.parse(site.body)).toMatchObject({ latest: null, stale: false });
      expect(page.body).toContain("Startup grace");

      expect(await latest(address, "site", 3_000)).toMatchObject({ outcome: "up", status_code: 200 });
      expect(JSON.parse((await request(address, "/api/v1/server")).body)).toMatchObject({ in_startup_grace: false });
    });
  }, testTimeoutMs);

  it("bounds concurrent probes and isolates slow targets", async () => {
    await using fixture = await temporaryDirectory();
    let active = 0;
    let maxSeen = 0;
    let firstRequestAt: number | undefined;
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    using target = localReceiver(async (req) => {
      firstRequestAt ??= performance.now();
      active += 1;
      maxSeen = Math.max(active, maxSeen);
      try {
        const path = new URL(req.url).pathname;
        if (path === "/slow1") await first.promise;
        if (path === "/slow2") await second.promise;
        return new Response("ok", { status: 200 });
      } finally {
        active -= 1;
      }
    });
    const base = target.url.origin;
    const configPath = await writeConfig(fixture.path, {
      auth: "none",
      max_concurrent_probes: 2,
      storage: { path: join(fixture.path, "bounded.db") },
      checks: {
        a_slow: { url: `${base}/slow1`, interval: "1h" },
        b_slow: { url: `${base}/slow2`, interval: "1h" },
        fast_a: { url: `${base}/fast1`, interval: "1h" },
        fast_b: { url: `${base}/fast2`, interval: "1h" },
      },
    });

    await checkServer(configPath, async (address) => {
      try {
        // The four probes start up to 250 ms apart, after database initialization.
        await waitUntil(
          () => active === 2 && firstRequestAt !== undefined && performance.now() - firstRequestAt >= 1_000,
          "two blocked probes through the last scheduled start",
          4_000,
        );
        first.resolve();
        expect((await latest(address, "fast_a", 3_000)).outcome).toBe("up");
        expect(active).toBe(1);
      } finally {
        first.resolve();
        second.resolve();
      }
      const checks = await waitForSamples(address, 4);
      expect(checks.every((c) => c.latest?.outcome === "up")).toBe(true);
      expect(maxSeen).toBe(2);
    });
  }, testTimeoutMs);

  it("preserves check history across display label edits", async () => {
    await using fixture = await temporaryDirectory();
    using target = localReceiver(() => new Response("ok", { status: 200 }));
    const dbPath = join(fixture.path, "labels.db");
    const configure = (labels: { name: string; group: string; link?: string }) => writeConfig(fixture.path, {
      auth: "none",
      storage: { path: dbPath },
      checks: { site: { url: target.url.href, interval: "1h", ...labels } },
    });
    let firstTimestamp = 0;
    const firstConfig = await configure({ name: "Original Site", group: "web" });
    await checkServer(firstConfig, async (address) => {
      firstTimestamp = (await latest(address, "site", 3_000)).checked_at_ms;
      expect(firstTimestamp).toBeGreaterThan(0);
    });

    const labels = { name: "Renamed Site", group: "edge", link: "https://status.example.test/site" };
    const editedConfig = await configure(labels);
    await checkServer(editedConfig, async (address) => {
      const read = readFrom(address);
      expect(await read("/checks/site")).toMatchObject(labels);
      const { samples }: HistoryPage = await read("/checks/site/history");
      expect(samples.map(sample => sample.checked_at_ms)).toContain(firstTimestamp);

      const page = (await request(address, "/checks/site")).body;
      expect(page).toContain("Renamed Site");
      expect(page).toContain("<code class='detail-id'>site</code>");
      expect(page).toContain("<span>edge</span>");
      expect(page).toContain("<h2>History for Renamed Site</h2>");
      expect(page).toContain("href='https://status.example.test/site'");
    });
  }, 2 * testTimeoutMs);
});
