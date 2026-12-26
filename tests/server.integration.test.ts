import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { chmod, mkdtempDisposable } from "node:fs/promises";
import { join } from "node:path";

import { certificate, waitFor, checkServer, fixturePrefix, tcpClient, readinessLine, request, runVigilo, testTimeoutMs, writeConfig, writeToml } from "./fixtures";

describe("Server integration", () => {
  it("advertises the server command syntax", () => {
    const { stdout } = runVigilo(["server", "--help"]);
    expect(stdout).toContain("Usage: vigilo server [path]");
  }, testTimeoutMs);

  it("checks config without opening the password file", async () => {
    await using fixture = await mkdtempDisposable(fixturePrefix);
    const configPath = await writeConfig(fixture.path, {
      admin: { username: "admin", password_file: join(fixture.path, "missing-password") },
    });

    runVigilo(["config", "check", configPath]);
    const startup = runVigilo(["server", configPath], 1);
    expect(startup.stderr).toContain("open admin password");
    expect(startup.stdout).not.toMatch(readinessLine);
  }, 2 * testTimeoutMs);

  it("serves health requests and shuts down cleanly on SIGTERM", async () => {
    await using fixture = await mkdtempDisposable(fixturePrefix);
    const configPath = await writeConfig(fixture.path, { auth: "none" });
    await checkServer(configPath, "SIGTERM", async (address) => {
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
    await using fixture = await mkdtempDisposable(fixturePrefix);
    const password = "integration-test-password";
    const passwordPath = join(fixture.path, "admin-password");
    await Bun.write(passwordPath, `${password}\n`);
    const configPath = await writeConfig(fixture.path, {
      admin: { username: "admin", password_file: passwordPath },
    });

    await checkServer(configPath, "SIGTERM", async (address) => {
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
    await using fixture = await mkdtempDisposable(fixturePrefix);
    const { certPath, keyPath } = await certificate(fixture.path);
    const configPath = await writeConfig(fixture.path, {
      auth: "none",
      tls: { certificate_file: certPath, key_file: keyPath },
    });

    await checkServer(configPath, "SIGTERM", async (address) => {
      expect(new URL(address).protocol).toBe("https:");
      const health = await request(address, "/healthz", {
        tls: { ca: Bun.file(certPath), rejectUnauthorized: true },
      });
      expect(health.status).toBe(200);
      expect(health.body).toBe("ok\n");
    });
  }, 45_000);

  it("shuts down cleanly on SIGINT", async () => {
    await using fixture = await mkdtempDisposable(fixturePrefix);
    const dbPath = join(fixture.path, "unused.db");
    const configPath = await writeConfig(fixture.path, { auth: "none", storage: { path: dbPath } });
    await checkServer(configPath, "SIGINT", async (address) => {
      const checks = await request(address, "/checks");
      expect(checks.status).toBe(200);
      expect(checks.body).toContain("No checks configured.");
    });
    expect(await Bun.file(dbPath).exists()).toBe(false);
  }, testTimeoutMs);

  it("refuses to send any active local credential to the observer", async () => {
    await using fixture = await mkdtempDisposable(fixturePrefix);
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
    await using fixture = await mkdtempDisposable(fixturePrefix);
    const dir = fixture.path;
    const token_file = join(dir, "token");
    const password_file = join(dir, "admin");
    const readerToken = "cd".repeat(32);
    const reader_file = join(dir, "reader");
    await Bun.write(password_file, "password");
    await Bun.write(token_file, "ab".repeat(32));
    await Bun.write(reader_file, readerToken);
    const events: (string | null)[] = [];
    using sink = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch(req) {
        events.push(req.headers.get("x-vigilo-event-id"));
        return new Response(null, { status: 204 });
      },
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
    await checkServer(observer, "SIGTERM", async server_url => {
      const primary = await writeToml(dir, "primary.toml", { server: {
        listen: "127.0.0.1:0", admin: { username: "admin", password_file },
        readers: { all: { token_file: reader_file, scopes: ["monitoring", "incidents", "actions"] } },
        storage: { path: join(dir, "primary.db") },
        actions: { dry_run: true },
        readiness: { interval: "1s" },
        heartbeat: { server_url, token_file, source: "primary", check: "progress", interval: "1s" },
      } });
      await checkServer(primary, "SIGTERM", async address => {
        expect(await request(address, "/readyz")).toMatchObject({ status: 200, body: "ok\n" });
        expect((await request(address, "/api/v1/readiness")).status).toBe(401);
        expect((await request(address, "/api/v1/readiness", {
          headers: { authorization: "Bearer " + readerToken },
        })).status).toBe(403);
        const headers = { authorization: "Basic " + btoa("admin:password") };
        // Sampling can advance between the observer and primary reads.
        const { latest, sampled_at_ms } = await waitFor(async () => {
          const [source, diagnostics] = await Promise.all([
            request(server_url, "/api/v1/sources/primary"),
            request(address, "/api/v1/readiness", { headers }),
          ]);
          expect(source.status).toBe(200);
          expect(diagnostics.status).toBe(200);
          const { latest } = JSON.parse(source.body).checks[0];
          const { sampled_at_ms } = JSON.parse(diagnostics.body);
          return latest && latest.observed_at_ms === sampled_at_ms ? { latest, sampled_at_ms } : undefined;
        }, "progress report matching the primary readiness sample");
        expect(latest).toEqual({
          source: "primary", check: "progress", outcome: "success",
          observed_at_ms: sampled_at_ms, run_id: "progress-" + sampled_at_ms,
        });
        expect(events).toEqual([]);
      });
      await waitFor(async () => events[0], "observer outage notification", 12_000);
      await checkServer(primary, "SIGTERM", async () => {
        await waitFor(async () => events[1], "observer recovery notification");
        expect(events).toEqual(["incident:1:open:hook", "incident:1:recover:hook"]);
      });
    }, 2 * testTimeoutMs);
  }, 2 * testTimeoutMs);

  it("keeps authenticated HTTP check history across a restart", async () => {
    await using fixture = await mkdtempDisposable(fixturePrefix);
    let status = 200;
    using target = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("fixture", { status }),
    });
    const passwordPath = join(fixture.path, "admin-password");
    const password = "integration-test-password";
    await Bun.write(passwordPath, password);
    const configPath = await writeConfig(fixture.path, {
      admin: { username: "admin", password_file: passwordPath },
      storage: { path: join(fixture.path, "checks.db") },
      checks: { site: { url: target.url.href, interval: "1s" } },
    });
    const route = "/api/v1/checks/site/history";
    const headers = { authorization: `Basic ${btoa(`admin:${password}`)}` };
    type Sample = {
      source: string;
      checked_at_ms: number;
      duration_ms: number;
      outcome: string;
      reason: string | null;
      status_code: number | null;
      tls_expires_at_ms: number | null;
      detail: string | null;
    };

    async function history(address: string): Promise<Sample[]> {
      const response = await request(address, route, { headers });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      return JSON.parse(response.body).samples;
    }

    function waitForSample(address: string, code: number) {
      return waitFor(async () => (await history(address)).find((row) => row.status_code === code), `HTTP status ${code}`, 4_000);
    }

    let beforeRestart: Sample[] = [];
    await checkServer(configPath, "SIGTERM", async (address) => {
      expect((await request(address, route)).status).toBe(401);
      expect((await request(address, "/checks")).status).toBe(401);
      expect((await request(address, route, { method: "POST", headers })).status).toBe(405);
      expect((await request(address, "/api/v1/checks/unknown/history", { headers })).status).toBe(404);
      const up = await waitForSample(address, 200);
      expect(up.source).toBe("server");
      expect(up.outcome).toBe("up");
      expect(up.reason).toBeNull();
      expect(up.detail).toBeNull();
      status = 503;
      const down = await waitForSample(address, 503);
      expect(down.outcome).toBe("down");
      expect(down.reason).toBe("unexpected_response");
      expect(down.detail).toBe("unexpected HTTP status 503");
      expect(down.duration_ms).toBeGreaterThanOrEqual(0);
      beforeRestart = [up, down];
    });
    await checkServer(configPath, "SIGTERM", async (address) => {
      expect(await history(address)).toEqual(expect.arrayContaining(beforeRestart));
      const overview = await request(address, "/", { headers });
      expect(overview.body).toContain("href='/checks'");
      const checks = await request(address, "/checks?check=site", { headers });
      expect(checks.status).toBe(200);
      expect(checks.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(checks.body).toContain("<h2>History for site</h2>");
      expect(checks.body).toContain("<td>HTTP</td>");
      expect(checks.body).toContain("<td>Up</td>");
      expect(checks.body).toContain("<td>Down</td>");
      expect(checks.body).toContain("<td>Unexpected response</td>");
      expect(checks.body).toContain("<td>503</td>");
      expect(checks.body).toContain("<td data-field='detail'>unexpected HTTP status 503</td>");
      expect((await request(address, "/checks?check=unknown", { headers })).status).toBe(404);
    });
  }, testTimeoutMs);

  it("refuses to start with a newer history schema without switching it to WAL", async () => {
    await using fixture = await mkdtempDisposable(fixturePrefix);
    const dbPath = join(fixture.path, "checks.db");
    {
      using database = new Database(dbPath);
      database.run("PRAGMA user_version = 9");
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
    expect(database.query("PRAGMA user_version").get()).toEqual({ user_version: 9 });
    expect(database.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
    expect(database.query("SELECT name FROM sqlite_schema WHERE type = 'table'").all()).toEqual([]);
  }, testTimeoutMs);

  it("reports a bind failure before announcing readiness", async () => {
    await using fixture = await mkdtempDisposable(fixturePrefix);
    using occupied = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data() {} },
    });
    const configPath = await writeConfig(fixture.path, { auth: "none" }, occupied.port);
    const { stdout, stderr } = runVigilo(["server", configPath], 1);
    expect(stderr).toContain("listen");
    expect(stderr).toContain("address already in use");
    expect(stdout).not.toMatch(readinessLine);
  }, testTimeoutMs);

  it("enforces the configured HTTP timeout", async () => {
    await using fixture = await mkdtempDisposable(fixturePrefix);
    using target = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch() {
        await Bun.sleep(200);
        return new Response("late");
      },
    });
    const config = await writeConfig(fixture.path, {
      auth: "none", storage: { path: join(fixture.path, "probes.db") },
      checks: { slow: { url: target.url.href, interval: "1h", timeout: "40ms" } },
    });
    await checkServer(config, "SIGTERM", async (address) => {
      expect(await latest(address, "slow")).toMatchObject({ outcome: "down", reason: "timeout", status_code: null });
    });
  }, testTimeoutMs);

  function latest(address: string, id: string) {
    return waitFor(async () => JSON.parse((await request(address, "/api/v1/checks/" + id)).body).latest ?? undefined, id);
  }

  it("records verified TLS expiry and classifies untrusted TLS failures", async () => {
    await using fixture = await mkdtempDisposable(fixturePrefix);
    const { certPath, keyPath } = await certificate(fixture.path);
    using target = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: Bun.file(certPath), key: Bun.file(keyPath) },
      fetch: () => new Response("secure"),
    });
    const configPath = await writeConfig(fixture.path, {
      auth: "none",
      storage: { path: join(fixture.path, "tls.db") },
      checks: { https_site: { url: target.url.href, interval: "1h" } },
    });

    await checkServer(
      configPath,
      "SIGTERM",
      async (address) => {
        const sample = await latest(address, "https_site");
        expect(sample.outcome).toBe("up");
        expect(sample.reason).toBeNull();
        expect(sample.status_code).toBe(200);
        expect(sample.tls_expires_at_ms).toBeGreaterThan(Date.now());
        const page = (await request(address, "/checks?check=https_site")).body;
        const expiryIso = new Date(sample.tls_expires_at_ms).toISOString();
        expect(page).toContain(`<time datetime='${expiryIso}'>${expiryIso} UTC</time>`);
      },
      undefined,
      { SSL_CERT_FILE: certPath },
    );

    const untrustedConfig = await writeToml(fixture.path, "untrusted.toml", {
      server: {
        listen: "127.0.0.1:0",
        auth: "none",
        storage: { path: join(fixture.path, "tls-untrusted.db") },
        checks: { https_site: { url: target.url.href, interval: "1h" } },
      },
    });
    await checkServer(untrustedConfig, "SIGTERM", async (address) => {
      const sample = await latest(address, "https_site");
      expect(sample.outcome).toBe("down");
      expect(sample.reason).toBe("tls");
      expect(sample.tls_expires_at_ms).toBeNull();
      expect((await request(address, "/checks?check=https_site")).body).toContain("<td>TLS</td>");
    });
  }, 45_000);

  it("probes IPv4 and IPv6 TCP listeners and classifies connection refused", async () => {
    await using fixture = await mkdtempDisposable(fixturePrefix);
    using v4 = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });

    using client = await tcpClient(v4.port);
    let v6: ReturnType<typeof Bun.listen> | undefined;
    try {
      v6 = Bun.listen({ hostname: "::1", port: 0, socket: { data() {} } });
    } catch {
      v6 = undefined;
    }

    try {
      const checks: Record<string, unknown> = {
        tcp_v4: { address: `127.0.0.1:${v4.port}`, interval: "1h" },
        tcp_closed: { address: `127.0.0.1:${client.localPort}`, interval: "1h" },
      };
      if (v6) {
        checks.tcp_v6 = { address: `[::1]:${v6.port}`, interval: "1h" };
      }
      const configPath = await writeConfig(fixture.path, {
        auth: "none",
        storage: { path: join(fixture.path, "tcp.db") },
        checks,
      });

      await checkServer(configPath, "SIGTERM", async (address) => {
        const items = await waitFor<Array<{ id: string; kind: string; latest: Record<string, unknown> | null }>>(
          async () => {
            const rows = JSON.parse((await request(address, "/api/v1/checks")).body).checks;
            return rows.every((c: { latest: unknown }) => c.latest !== null) ? rows : undefined;
          },
          "TCP probe samples",
          4_000,
        );

        const byId = Object.fromEntries(items.map((c) => [c.id, c]));
        expect(byId.tcp_v4.kind).toBe("tcp");
        expect(byId.tcp_v4.latest).toMatchObject({ outcome: "up", reason: null, status_code: null });
        expect(byId.tcp_closed.latest).toMatchObject({
          outcome: "down",
          reason: "connect",
          status_code: null,
          detail: "connection refused",
        });
        if (v6) {
          expect(byId.tcp_v6.latest).toMatchObject({ outcome: "up", reason: null, status_code: null });
        }
        const page = (await request(address, "/checks?check=tcp_closed")).body;
        expect(page).toContain("<td>TCP</td>");
        expect(page).toContain("<td>Connection failed</td>");
        expect(page).toContain("<td data-field='detail'>connection refused</td>");
      });
    } finally {
      v6?.stop(true);
    }
  }, testTimeoutMs);

  it("enforces startup grace without manufacturing successes", async () => {
    await using fixture = await mkdtempDisposable(fixturePrefix);
    using target = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("ok", { status: 200 }),
    });
    const configPath = await writeConfig(fixture.path, {
      auth: "none",
      startup_grace: "300ms",
      storage: { path: join(fixture.path, "grace.db") },
      checks: { site: { url: target.url.href, interval: "1h" } },
    });

    await checkServer(configPath, "SIGTERM", async (address) => {
      const duringGrace = JSON.parse((await request(address, "/api/v1/server")).body);
      expect(duringGrace.startup_grace_ms).toBe(300);
      expect(duringGrace.in_startup_grace).toBe(true);
      const pending = JSON.parse((await request(address, "/api/v1/checks/site")).body);
      expect(pending.latest).toBeNull();
      expect(pending.stale).toBe(false);
      expect((await request(address, "/checks")).body).toContain("Startup grace");

      const detail = await waitFor(async () => {
        const row = JSON.parse((await request(address, "/api/v1/checks/site")).body);
        return row.latest !== null ? row : undefined;
      }, "sample after startup grace", 3_000);

      expect(detail.latest).toMatchObject({ outcome: "up", status_code: 200 });
      const afterGrace = JSON.parse((await request(address, "/api/v1/server")).body);
      expect(afterGrace.in_startup_grace).toBe(false);
    });
  }, testTimeoutMs);

  it("bounds concurrent probes and isolates slow targets", async () => {
    await using fixture = await mkdtempDisposable(fixturePrefix);
    let active = 0;
    let maxSeen = 0;
    using target = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        active += 1;
        if (active > maxSeen) maxSeen = active;
        try {
          if (new URL(req.url).pathname.startsWith("/slow")) {
            await Bun.sleep(200);
          }
          return new Response("ok", { status: 200 });
        } finally {
          active -= 1;
        }
      },
    });
    const base = target.url.href.replace(/\/$/, "");
    const configPath = await writeConfig(fixture.path, {
      auth: "none",
      max_concurrent_probes: 2,
      storage: { path: join(fixture.path, "bounded.db") },
      checks: {
        slow_a: { url: `${base}/slow1`, interval: "1h" },
        slow_b: { url: `${base}/slow2`, interval: "1h" },
        fast_a: { url: `${base}/fast1`, interval: "1h" },
        fast_b: { url: `${base}/fast2`, interval: "1h" },
      },
    });

    await checkServer(configPath, "SIGTERM", async (address) => {
      const checks = await waitFor<Array<{ id: string; latest: { outcome: string } | null }>>(
        async () => {
          const rows = JSON.parse((await request(address, "/api/v1/checks")).body).checks;
          return rows.every((c: { latest: unknown }) => c.latest !== null) ? rows : undefined;
        },
        "bounded probe samples",
        4_000,
      );

      expect(checks.every((c) => c.latest?.outcome === "up")).toBe(true);
      expect(maxSeen).toBeGreaterThanOrEqual(1);
      expect(maxSeen).toBeLessThanOrEqual(2);
    });
  }, testTimeoutMs);

  it("preserves check history across display label edits", async () => {
    await using fixture = await mkdtempDisposable(fixturePrefix);
    using target = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("ok", { status: 200 }),
    });
    const dbPath = join(fixture.path, "labels.db");
    const firstConfig = await writeToml(fixture.path, "first.toml", {
      server: {
        listen: "127.0.0.1:0",
        auth: "none",
        storage: { path: dbPath },
        checks: {
          site: { url: target.url.href, name: "Original Site", group: "web", interval: "1h" },
        },
      },
    });

    let firstTimestamp = 0;
    await checkServer(firstConfig, "SIGTERM", async (address) => {
      firstTimestamp = await waitFor(async () => {
        const detail = JSON.parse((await request(address, "/api/v1/checks/site")).body);
        return detail.latest?.checked_at_ms;
      }, "initial site sample", 3_000);
      expect(firstTimestamp).toBeGreaterThan(0);
    });

    const editedConfig = await writeToml(fixture.path, "edited.toml", {
      server: {
        listen: "127.0.0.1:0",
        auth: "none",
        storage: { path: dbPath },
        checks: {
          site: {
            url: target.url.href,
            name: "Renamed Site",
            group: "edge",
            link: "https://status.example.test/site",
            interval: "1h",
          },
        },
      },
    });

    await checkServer(editedConfig, "SIGTERM", async (address) => {
      const detail = JSON.parse((await request(address, "/api/v1/checks/site")).body);
      expect(detail.name).toBe("Renamed Site");
      expect(detail.group).toBe("edge");
      expect(detail.link).toBe("https://status.example.test/site");

      const history = JSON.parse((await request(address, "/api/v1/checks/site/history")).body).samples;
      expect(history.some((s: { checked_at_ms: number }) => s.checked_at_ms === firstTimestamp)).toBe(true);

      const page = (await request(address, "/checks?check=site")).body;
      expect(page).toContain("Renamed Site");
      expect(page).toContain("<td>edge</td>");
      expect(page).toContain("<h2>History for Renamed Site</h2>");
      expect(page).toContain("href='https://status.example.test/site'");
    });
  }, testTimeoutMs);
});
