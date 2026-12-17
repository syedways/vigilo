import { expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempDisposable } from "node:fs/promises";
import { join } from "node:path";
import { checkServer, fixturePrefix, request, writeConfig } from "./fixtures";

it("checks monitoring reads against OpenAPI with Schemathesis", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  const dir = fixture.path;
  const token = randomBytes(32).toString("hex");
  await Bun.write(join(dir, "reader"), token);
  await Bun.write(join(dir, "agent"), randomBytes(32).toString("hex"));
  await Bun.write(join(dir, "admin"), randomBytes(24).toString("hex"));
  const config = await writeConfig(dir, {
    storage: { path: join(dir, "state.db") },
    admin: { username: "admin", password_file: join(dir, "admin") },
    readers: { client: { token_file: join(dir, "reader"), scopes: ["monitoring", "incidents", "deliveries"] } },
    agents: { web: { token_file: join(dir, "agent") } },
    checks: {
      api: {
        url: "http://127.0.0.1:0/",
        name: "API endpoint",
        group: "core",
        link: "https://status.example.test/api",
        interval: "1h",
        failure_threshold: 1,
      },
      tcp: { address: "127.0.0.1:1", interval: "1h" },
    },
    silences: {
      planned: {
        ends_at: "2099-01-01T00:00:00Z",
        checks: ["api"],
        reason: "Contract validation window",
      },
    },
  });
  await checkServer(config, "SIGTERM", async (address) => {
    const headers = { authorization: "Bearer " + token };
    for (let i = 0; i < 100; i++) {
      const incident = await request(address, "/api/v1/incidents/1", { headers });
      if (incident.status === 200) break;
      await Bun.sleep(20);
    }
    const spec = join(import.meta.dir, "../site/public/openapi.json");
    const child = Bun.spawn([
      "st", "run", spec, "--url", address,
      "--header", "Authorization: Bearer " + token,
      "--phases", "examples,coverage", "--mode", "positive",
      "--checks", "not_a_server_error,status_code_conformance,content_type_conformance,response_schema_conformance",
      "--generation-deterministic", "--no-color",
    ], { cwd: dir, timeout: 45000, stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH, HOME: dir } });
    const [code, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    if (code === 0) console.log(out.replaceAll(token, "[reader]"));
    expect(code, (out + err).replaceAll(token, "[reader]")).toBe(0);
  }, 50000);
}, 55000);
