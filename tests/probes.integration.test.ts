import Ajv from "ajv/dist/2020";
import { $ } from "bun";
import { expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempDisposable } from "node:fs/promises";
import { join } from "node:path";

import spec from "../site/public/openapi.json";
import { checkServer, fixturePrefix, request, writeToml } from "./fixtures";

type CheckExpectation = {
  id: string;
  name: string;
  kind: "http" | "tcp";
  group: string;
  link: string;
  outcome: "up" | "down";
  reason: string | null;
  statusCode: number | null;
  hasTlsExpiry?: boolean;
};

type SnapshotCheck = {
  id: string;
  name: string;
  kind: string;
  group: string | null;
  link: string | null;
  stale: boolean;
  latest: {
    checked_at_ms: number;
    outcome: string;
    reason: string | null;
    status_code: number | null;
    tls_expires_at_ms: number | null;
  } | null;
};

it("verifies 20 HTTP/TLS and 3 TCP probe expectations across restart", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  const dir = fixture.path;

  const goRoot = (await $`go env GOROOT`.text()).trim();
  const generator = join(goRoot, "src/crypto/tls/generate_cert.go");
  await $`CGO_ENABLED=0 go run ${generator} -host 127.0.0.1 -duration 24h -ed25519`.cwd(dir).quiet();
  const certPath = join(dir, "cert.pem");
  const keyPath = join(dir, "key.pem");

  using httpTarget = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/redirect") {
        return new Response(null, { status: 302, headers: { location: "/status/200" } });
      }
      if (path.startsWith("/status/")) {
        const code = Number(path.slice("/status/".length));
        return new Response(code === 204 ? null : `status ${code}`, { status: code });
      }
      return new Response("not found", { status: 404 });
    },
  });
  using httpsTarget = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert: Bun.file(certPath), key: Bun.file(keyPath) },
    fetch: () => new Response("secure", { status: 200 }),
  });

  const tcpA = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const tcpB = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const closedProbe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const closedPort = closedProbe.port;
  closedProbe.stop(true);

  try {
    const readerToken = randomBytes(32).toString("hex");
    const adminPassword = randomBytes(16).toString("hex");
    await Bun.write(join(dir, "reader"), readerToken);
    await Bun.write(join(dir, "admin"), adminPassword);

    const baseUrl = httpTarget.url.href.replace(/\/$/, "");
    const checks: Record<string, Record<string, unknown>> = {};
    const expected: CheckExpectation[] = [];

    function addHttpCheck(
      id: string,
      pathOrUrl: string,
      specFields: Record<string, unknown>,
      expectation: Omit<CheckExpectation, "id" | "name" | "kind" | "group" | "link">,
    ) {
      const name = `Check ${id}`;
      const group = expectation.outcome === "up" ? "http-ok" : "http-fail";
      const link = `https://status.example.test/checks/${id}`;
      const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${baseUrl}${pathOrUrl}`;
      checks[id] = { url, interval: "30s", name, group, link, ...specFields };
      expected.push({ id, name, kind: "http", group, link, ...expectation });
    }

    addHttpCheck("https_tls", httpsTarget.url.href, {}, {
      outcome: "up", reason: null, statusCode: 200, hasTlsExpiry: true,
    });
    addHttpCheck("exact_200", "/status/200", { expected_status: [200] }, {
      outcome: "up", reason: null, statusCode: 200,
    });
    addHttpCheck("exact_200_rejects_204", "/status/204", { expected_status: [200] }, {
      outcome: "down", reason: "unexpected_response", statusCode: 204,
    });
    addHttpCheck("exact_204", "/status/204", { expected_status: [204] }, {
      outcome: "up", reason: null, statusCode: 204,
    });
    addHttpCheck("intentional_401", "/status/401", { expected_status: [401] }, {
      outcome: "up", reason: null, statusCode: 401,
    });
    addHttpCheck("intentional_405", "/status/405", { expected_status: [405] }, {
      outcome: "up", reason: null, statusCode: 405,
    });
    addHttpCheck("multi_401_405", "/status/405", { expected_status: [401, 405] }, {
      outcome: "up", reason: null, statusCode: 405,
    });
    addHttpCheck("redirect_reject", "/redirect", {}, {
      outcome: "down", reason: "unexpected_response", statusCode: 302,
    });
    addHttpCheck("redirect_follow", "/redirect", { follow_redirects: true }, {
      outcome: "up", reason: null, statusCode: 200,
    });
    addHttpCheck("unexpected_500", "/status/500", {}, {
      outcome: "down", reason: "unexpected_response", statusCode: 500,
    });

    const default2xxCodes = [200, 201, 202, 204, 200, 201, 202, 204, 200, 201];
    for (const [index, code] of default2xxCodes.entries()) {
      addHttpCheck(`default_2xx_${index + 1}`, `/status/${code}`, {}, {
        outcome: "up", reason: null, statusCode: code,
      });
    }

    const tcpTargets = [
      { id: "tcp_a", port: tcpA.port, outcome: "up" as const, reason: null },
      { id: "tcp_b", port: tcpB.port, outcome: "up" as const, reason: null },
      { id: "tcp_closed", port: closedPort, outcome: "down" as const, reason: "connect" },
    ];
    for (const target of tcpTargets) {
      const name = `Check ${target.id}`;
      const group = "tcp";
      const link = `https://status.example.test/checks/${target.id}`;
      checks[target.id] = { address: `127.0.0.1:${target.port}`, interval: "30s", name, group, link };
      expected.push({
        id: target.id, name, kind: "tcp", group, link,
        outcome: target.outcome, reason: target.reason, statusCode: null,
      });
    }
    expect(expected).toHaveLength(23);

    const dbPath = join(dir, "exit.db");
    const configPath = await writeToml(dir, "vigilo.toml", {
      server: {
        listen: "127.0.0.1:0",
        max_concurrent_probes: 8,
        storage: { path: dbPath },
        admin: { username: "admin", password_file: join(dir, "admin") },
        readers: { audit: { token_file: join(dir, "reader") } },
        checks,
      },
    });

    const ajv = new Ajv({ validateFormats: false }).addKeyword("components");
    const validateStatus = ajv.compile({
      ...spec.paths["/api/v1/status"].get.responses["200"].content["application/json"].schema,
      components: spec.components,
    });

    const authHeaders = { authorization: `Bearer ${readerToken}` };
    const adminHeaders = { authorization: `Basic ${btoa(`admin:${adminPassword}`)}` };
    const recordedTimestamps = new Map<string, number>();

    await checkServer(
      configPath,
      "SIGTERM",
      async (address) => {
        const deadline = performance.now() + 15_000;
        let snapshot: { captured_at_ms: number; checks: SnapshotCheck[] } | null = null;
        do {
          const res = await request(address, "/api/v1/status", { headers: authHeaders });
          expect(res.status).toBe(200);
          snapshot = JSON.parse(res.body);
          if (snapshot!.checks.length === 23 && snapshot!.checks.every((c) => c.latest !== null)) {
            break;
          }
          await Bun.sleep(50);
        } while (performance.now() < deadline);

        expect(validateStatus(snapshot), JSON.stringify(validateStatus.errors)).toBe(true);
        const byId = new Map(snapshot!.checks.map((c) => [c.id, c]));
        for (const item of expected) {
          const got = byId.get(item.id);
          expect(got, item.id).toBeDefined();
          expect(got!.name).toBe(item.name);
          expect(got!.kind).toBe(item.kind);
          expect(got!.group).toBe(item.group);
          expect(got!.link).toBe(item.link);
          expect(got!.stale).toBe(false);
          expect(got!.latest, item.id).not.toBeNull();
          expect(got!.latest!.outcome, item.id).toBe(item.outcome);
          expect(got!.latest!.reason, item.id).toBe(item.reason);
          expect(got!.latest!.status_code, item.id).toBe(item.statusCode);
          if (item.hasTlsExpiry) {
            expect(got!.latest!.tls_expires_at_ms).toBeGreaterThan(Date.now());
          }
          recordedTimestamps.set(item.id, got!.latest!.checked_at_ms);
        }

        const checksPage = await request(address, "/checks?check=exact_200", { headers: adminHeaders });
        expect(checksPage.status).toBe(200);
        expect(checksPage.body).toContain("Check https_tls");
        expect(checksPage.body).toContain("Check tcp_closed");
      },
      25_000,
      { SSL_CERT_FILE: certPath },
    );

    await checkServer(
      configPath,
      "SIGTERM",
      async (address) => {
        for (const item of expected) {
          const res = await request(address, `/api/v1/checks/${item.id}/history`, { headers: authHeaders });
          expect(res.status).toBe(200);
          const samples = JSON.parse(res.body).samples as Array<{ checked_at_ms: number }>;
          const initialTs = recordedTimestamps.get(item.id);
          expect(samples.some((s) => s.checked_at_ms === initialTs), item.id).toBe(true);
        }
      },
      20_000,
      { SSL_CERT_FILE: certPath },
    );
  } finally {
    tcpA.stop(true);
    tcpB.stop(true);
  }
}, 45_000);
