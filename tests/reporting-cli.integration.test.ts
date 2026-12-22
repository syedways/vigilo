import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempDisposable, stat } from "node:fs/promises";
import { join } from "node:path";
import { binary, checkServer, fixturePrefix, tcpClient, request, runVigilo, testTimeoutMs, writeConfig } from "./fixtures";

it("parses observation times as positive decimal milliseconds", () => {
  const report = ["report", "--source", "nas", "--check", "backup", "--outcome", "success", "--observed-at-ms"];
  for (const [value, expected] of [["010", 10], ["00089", 89], ["1700000000001", 1700000000001]] as const) {
    expect(JSON.parse(runVigilo([...report, value]).stdout).observed_at_ms).toBe(expected);
  }
  for (const value of ["", "000", "-1", "0x10", "0b10", "1_000", "9223372036854775808"]) {
    expect(runVigilo([...report, value], 1).stdout).toBe("");
  }
});

it("preserves local observations through offline delivery, rotation and replay", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  const token = randomBytes(32).toString("hex");
  const tokenFile = join(fixture.path, "token");
  const queue = join(fixture.path, "queue.db");
  const source = "nas";
  const observed = Date.now();
  const common = ["--source", source, "--run-id", "run-1", "--observed-at-ms", String(observed)];
  const first = runVigilo(["report", ...common, "--check", "backup", "--outcome", "failure", "--stage", "copy", "--exit-status", "23"]);
  const second = runVigilo(["report", ...common, "--check", "cleanup", "--outcome", "success"]);
  const results = [JSON.parse(first.stdout), JSON.parse(second.stdout)];
  const input = JSON.stringify(results);
  expect(results[0]).toMatchObject({ run_id: "run-1", observed_at_ms: observed, exit_status: 23 });
  const local = ["collect", "--source", source, "--queue", queue];
  const report = ["report", ...common, "--check", "backup", "--outcome", "success"];
  for (const flags of [
    ["--queue", ""], ["--server-url=", "--token-file="], ["--token-credential", ""], ["--token-file", ""],
  ]) {
    const emptyReport = runVigilo([...report, "--queue", queue, ...flags], 1);
    const emptyCollect = runVigilo([...local, ...flags], 1, input);
    for (const rejected of [emptyReport, emptyCollect]) {
      expect(rejected.stderr).toContain("must not be empty");
      expect(rejected.stdout).toBe("");
    }
  }
  const remote = [...local, "--token-file", tokenFile, "--server-url"];
  await Bun.write(tokenFile, token);
  using listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  using client = await tcpClient(listener.port);
  const unavailable = `http://127.0.0.1:${client.localPort}`;
  const failed = runVigilo([...remote, unavailable], 1, input);
  expect(JSON.parse(failed.stdout)).toEqual(results);
  expect(failed.stderr).toContain("retained for retry");
  expect(failed.stderr).not.toContain(token);
  expect(await Bun.file(queue).text()).not.toContain(token);
  expect((await stat(queue)).mode & 0o777).toBe(0o600);
  const wrong = runVigilo(["collect", "--source", "other", "--queue", queue], 1, input);
  expect(wrong.stderr).toContain("must belong");
  const newToken = randomBytes(32).toString("hex");
  const serverToken = join(fixture.path, "server-token");
  await Bun.write(serverToken, newToken);
  const job = { kind: "reported", source, interval: "6h", report_within: "8h" };
  const config = await writeConfig(fixture.path, {
    auth: "none",
    storage: { path: join(fixture.path, "state.db") },
    sources: { nas: { token_file: serverToken } },
    checks: { backup: job, cleanup: job },
  });
  await checkServer(config, "SIGTERM", async (address) => {
    const flush = [...remote, address, "--flush"];
    expect(runVigilo(flush, 1).stderr).toContain("HTTP 401");
    await Bun.write(tokenFile, newToken);
    runVigilo(flush);
    const beforeReplay = await request(address, "/api/v1/sources/nas");
    expect(JSON.parse(beforeReplay.body).checks.map((check) => check.latest)).toEqual(results);
    runVigilo([...remote, address], 0, input);
    runVigilo(flush);

    for (const result of results) {
      const page = await request(address, `/api/v1/checks/${result.check}/history`);
      expect(page.status).toBe(200);
      const { samples } = JSON.parse(page.body);
      expect(samples).toHaveLength(1);
      expect(samples[0].result).toEqual(result);
    }

    // a temporarily fast source clock must not quarantine valid evidence
    const future = Date.now() + 500;
    const skewed = JSON.stringify([{ ...results[0], observed_at_ms: future, run_id: "skew" }]);
    expect(runVigilo([...remote, address], 1, skewed).stderr).toContain("retained for retry");
    expect(JSON.parse(runVigilo([...local, "--status"]).stdout)).toMatchObject({ queued: 1, rejected: 0 });
    await Bun.sleep(Math.max(0, future - Date.now() + 1));
    using clock = new Database(queue, { create: false });
    clock.run("UPDATE batches SET retry_at = 1");
    runVigilo([...flush, "--due-only"]);
    expect(JSON.parse(runVigilo([...local, "--status"]).stdout).queued).toBe(0);

    // a reused run id with different evidence is irrecoverable
    const conflict = join(fixture.path, "conflict.db");
    const isolated = ["collect", "--source", source, "--queue", conflict];
    const corrected = JSON.stringify([{ ...results[0], observed_at_ms: observed + 1 }]);
    runVigilo(isolated, 0, corrected);
    runVigilo(isolated, 0, input);
    expect(runVigilo([...isolated, "--flush", "--token-file", tokenFile, "--server-url", address], 1).stderr).toContain("rejected");
    expect(JSON.parse(runVigilo([...isolated, "--quiesce"]).stdout)).toMatchObject({
      queued: 1, rejected: 1, last_rejection_http: 400, drained: false,
    });

    // Fill the queue with two ready batches and 254 exhausted ones.
    using db = new Database(queue, { create: false });
    db.run("INSERT INTO batches(payload) VALUES (?), (?)", input, input);
    db.run(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n < 254)
      INSERT INTO batches(payload, failures) SELECT ?, 32 FROM seq`, input);
    const next = JSON.stringify([{ ...results[0], run_id: "run-2" }]);
    const full = runVigilo(local, 1, next);
    expect(full.stderr).toContain("queue full");
    expect(JSON.parse(full.stdout)).toEqual(JSON.parse(next));
    const failedWrite = (args: string[], body: string) => {
      const result = Bun.spawnSync([binary, ...args], {
        env: {}, stdin: Buffer.from(body), stdout: Bun.file("/dev/full"), stderr: "pipe", timeout: 8_000,
      });
      expect(result.exitCode).toBe(1);
      const message = result.stderr.toString();
      expect(message).toContain("stdout");
      return message;
    };
    expect(failedWrite(local, next)).toContain("queue full");

    let requests = 0;
    let sameCredential = false;
    let savedBeforeSecondResponse = false;
    using receiver = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(request) {
        if (++requests === 1) {
          await Bun.write(tokenFile, token);
          return new Response(null, { status: 204 });
        }
        sameCredential = request.headers.get("authorization") === "Bearer " + newToken;
        savedBeforeSecondResponse = !!db.query("SELECT 1 FROM batches WHERE payload=?").get(next);
        return new Response(null, { status: 503 });
      },
    });
    const partial = Bun.spawn([binary, ...remote, receiver.url.origin], {
      env: {}, stdin: Buffer.from(next), stdout: "pipe", stderr: "pipe", timeout: 8_000,
    });
    expect(await partial.exited).toBe(1);
    expect(await new Response(partial.stderr).text()).toContain("retained for retry");
    expect((await new Response(partial.stdout).text()).trim()).toBe(next);
    expect(requests).toBe(2);
    expect(savedBeforeSecondResponse).toBe(true);
    expect(sameCredential).toBe(true);
    await Bun.write(tokenFile, newToken);
    const pending = db.query("SELECT payload FROM batches WHERE failures=0 ORDER BY id");
    expect(pending.all()).toEqual([{ payload: next }]);

    // Recover space in the full queue before a stdout error can interrupt saving.
    const last = JSON.stringify([{ ...results[0], run_id: "run-3" }]);
    failedWrite([...remote, address], last);
    expect(pending.all()).toEqual([{ payload: next }, { payload: last }]);
  });
}, testTimeoutMs);

it("skips rejected batches, observes retry deadlines and drains before retirement", async () => {
  await using directory = await mkdtempDisposable(fixturePrefix);
  const path = join(directory.path, "queue.db");
  const args = ["collect", "--source", "nas", "--queue", path];
  const status = (flag = "--status") => JSON.parse(runVigilo([...args, flag]).stdout);
  runVigilo([...args, "--status"], 1);
  expect(await Bun.file(path).exists()).toBe(false);
  const save = (check: string, code = 0) => runVigilo([
    "report", "--source", "nas", "--queue", path, "--check", check, "--outcome", "success",
  ], code);
  save("bad");
  save("good");
  const token = join(directory.path, "token");
  await Bun.write(token, randomBytes(32).toString("hex"));
  const checks: string[] = [];
  let response = 503;
  using receiver = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const batch = await request.json() as { check: string };
      checks.push(batch.check);
      return new Response(null, { status: batch.check === "good" ? 204 : response });
    },
  });
  async function send(code: number, flag = "--due-only") {
    const proc = Bun.spawn([binary, ...args, "--flush", flag, "--server-url", receiver.url.origin, "--token-file", token],
      { env: {}, stderr: "pipe", timeout: 8000 });
    expect(await proc.exited, await new Response(proc.stderr).text()).toBe(code);
  }
  await send(1);
  const deferred = status();
  expect(deferred.next_attempt_ms).toBeGreaterThan(Date.now());
  await send(0);
  expect(checks).toEqual(["bad"]);
  using db = new Database(path, { create: false });
  db.run("UPDATE batches SET retry_at = 1");
  response = 204;
  await send(0);
  expect(checks).toEqual(["bad", "bad", "good"]);
  expect(status("--quiesce")).toMatchObject({ capacity: 256, queued: 0, drained: true, quiesced: true });
  expect(save("late", 1).stderr).toContain("quiesced");
  expect(status("--resume").quiesced).toBe(false);
  save("bad");
  save("good");
  response = 409;
  await send(1);
  expect(status("--quiesce")).toMatchObject({ queued: 1, rejected: 1, last_rejection_http: 409, drained: false });
  expect(checks.at(-1)).toBe("good");
  response = 204;
  await send(0, "--retry-exhausted");
  expect(status().drained).toBe(true);
}, testTimeoutMs);
