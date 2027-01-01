import { expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

import type { CheckInfo, HistoryPage, Sample } from "../web/model";
import {
  certificate, checkServer, localReceiver, request, tcpClient, tcpListener, temporaryDirectory, waitFor, writeConfig,
} from "./fixtures";
import { reader } from "./openapi";

type HttpOptions = { expected_status?: number[]; follow_redirects?: boolean };

it("verifies 14 HTTP/TLS and 3 TCP probe expectations across restart", async () => {
  await using fixture = await temporaryDirectory();
  const dir = fixture.path;

  const { certPath, keyPath } = await certificate(dir);
  using httpTarget = localReceiver((req) => {
    const path = new URL(req.url).pathname;
    if (path === "/redirect") {
      return new Response(null, { status: 302, headers: { location: "/status/200" } });
    }
    if (path.startsWith("/status/")) {
      const code = Number(path.slice("/status/".length));
      return new Response(code === 204 ? null : `status ${code}`, { status: code });
    }
    return new Response("not found", { status: 404 });
  });
  using httpsTarget = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert: Bun.file(certPath), key: Bun.file(keyPath) },
    fetch: () => new Response("secure", { status: 200 }),
  });

  using tcpA = tcpListener();
  using tcpB = tcpListener();
  using client = await tcpClient(tcpA.port);

  const readerToken = randomBytes(32).toString("hex");
  const adminPassword = randomBytes(16).toString("hex");
  await Bun.write(join(dir, "reader"), readerToken);
  await Bun.write(join(dir, "admin"), adminPassword);

  function http(path: string, outcome: "up" | "down", status_code: number, options: HttpOptions = {}) {
    return {
      target: { url: new URL(path, httpTarget.url).href, ...options },
      kind: "http",
      group: outcome === "up" ? "http-ok" : "http-fail",
      latest: { outcome, reason: outcome === "up" ? null : "unexpected_response", status_code },
    } as const;
  }

  function tcp(port: number, outcome: "up" | "down") {
    return {
      target: { address: `127.0.0.1:${port}` },
      kind: "tcp",
      group: "tcp",
      latest: { outcome, reason: outcome === "up" ? null : "connect", status_code: null },
    } as const;
  }

  const probes = Object.entries({
    https_tls: http(httpsTarget.url.href, "up", 200),
    exact_200: http("/status/200", "up", 200, { expected_status: [200] }),
    exact_200_rejects_204: http("/status/204", "down", 204, { expected_status: [200] }),
    exact_204: http("/status/204", "up", 204, { expected_status: [204] }),
    intentional_401: http("/status/401", "up", 401, { expected_status: [401] }),
    intentional_405: http("/status/405", "up", 405, { expected_status: [405] }),
    multi_401_405: http("/status/405", "up", 405, { expected_status: [401, 405] }),
    redirect_reject: http("/redirect", "down", 302),
    redirect_follow: http("/redirect", "up", 200, { follow_redirects: true }),
    unexpected_500: http("/status/500", "down", 500),
    default_2xx_1: http("/status/200", "up", 200),
    default_2xx_2: http("/status/201", "up", 201),
    default_2xx_3: http("/status/202", "up", 202),
    default_2xx_4: http("/status/204", "up", 204),
    tcp_a: tcp(tcpA.port, "up"),
    tcp_b: tcp(tcpB.port, "up"),
    tcp_closed: tcp(client.localPort, "down"),
  }).map(([id, { target, group, kind, latest }]) => ({
    id, target, kind, latest,
    labels: { name: `Check ${id}`, group, link: `https://status.example.test/checks/${id}` },
  }));
  expect(probes).toHaveLength(17);

  const configPath = await writeConfig(dir, {
    max_concurrent_probes: 8,
    storage: { path: join(dir, "exit.db") },
    admin: { username: "admin", password_file: join(dir, "admin") },
    readers: { audit: { token_file: join(dir, "reader") } },
    checks: Object.fromEntries(probes.map(({ id, target, labels }) => [id, { ...target, ...labels, interval: "1s" }])),
  });

  const { read } = reader(`Bearer ${readerToken}`);
  const adminHeaders = { authorization: `Basic ${btoa(`admin:${adminPassword}`)}` };
  const recordedTimestamps = new Map<string, number>();

  await checkServer(configPath, async (address) => {
    const sampled = await waitFor(async () => {
      const { checks }: { checks: CheckInfo<Sample>[] } = await read(address, "/status");
      return checks.length === probes.length && checks.every(check => check.latest !== null) ? checks : undefined;
    }, "first sample for every probe", 15_000);
    const byId = new Map(sampled.map(check => [check.id, check]));
    expect(byId.get("redirect_reject")?.latest?.detail).toBe("unexpected redirect (HTTP 302)");
    expect(byId.get("https_tls")?.latest?.tls_expires_at_ms).toBeGreaterThan(Date.now());
    for (const { id, labels, kind, latest } of probes) {
      const check = byId.get(id);
      if (!check?.latest) throw new Error(`Missing sample for ${id}`);
      expect(check, id).toMatchObject({ ...labels, kind, stale: false, latest });
      recordedTimestamps.set(id, check.latest.checked_at_ms);
    }

    const checksPage = await request(address, "/checks", { headers: adminHeaders });
    expect(checksPage.status).toBe(200);
    expect(checksPage.body).toContain("Check https_tls");
    expect(checksPage.body).toContain("Check tcp_closed");
    const detail = await request(address, "/checks?check=exact_200", { headers: adminHeaders });
    expect(detail.body).toContain("Check exact_200");
    expect(detail.body).not.toContain("Check tcp_closed");
  }, { timeout: 25_000, env: { SSL_CERT_FILE: certPath } });

  await checkServer(configPath, async (address) => {
    for (const [id, checkedAt] of recordedTimestamps) {
      const { samples }: HistoryPage = await read(address, `/checks/${id}/history`);
      expect(samples.map(sample => sample.checked_at_ms), id).toContain(checkedAt);
    }
  }, { timeout: 20_000, env: { SSL_CERT_FILE: certPath } });
}, 45_000);
