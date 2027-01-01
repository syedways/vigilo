import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  binary, checkServer, localReceiver, runVigilo, runVigiloAsync, tcpClient, tcpListener,
  temporaryDirectory, testTimeoutMs, timeBudget, writeConfig,
} from "./fixtures";
import { readFrom } from "./openapi";
import type { HistoryPage } from "../web/model";
import { isReport, type Report } from "../web/report";
import { bool, nonnegative, record, shape, text } from "../web/guards";

it("reports shell exit statuses and respects explicit job outcomes", () => {
  const args = ["report", "--source", "nas", "--check", "backup", "--exit-status"];
  for (const [status, outcome] of [[0, "success"], [23, "failure"], [255, "failure"]] as const) {
    const { stdout, stderr } = runVigilo([...args, String(status)]);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toMatchObject({ outcome, exit_status: status });
  }
  const named = runVigilo(["report", "--source", "-h", "--check", "--help", "--exit-status", "0"]);
  expect(JSON.parse(named.stdout)).toMatchObject({ source: "-h", check: "--help" });
  const skipped = runVigilo([...args, "3", "--outcome", "skipped"]);
  expect(JSON.parse(skipped.stdout)).toMatchObject({ outcome: "skipped", exit_status: 3 });
  for (const value of ["", "-1", "256", "private"]) {
    const result = runVigilo([...args, value], 1);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("private");
  }
});

it("rejects ambiguous flags before opening the queue or printing an observation", async () => {
  await using dir = await temporaryDirectory();
  const path = join(dir.path, "queue.db");
  const args = ["--source", "nas", "--queue", path];
  const report = ["report", ...args, "--check", "backup", "--outcome", "success"];
  for (const extra of [
    ["--source=other"], ["--queue", path], ["--outcome", "failure"], ["--run-id", ""],
    ["--exit-status="], ["--stage="], ["--duration-ms", "1", "--duration-ms=2"],
    ["--server-url", "https://example.org", "--server-url=private", "--token-file", "/tmp/token"],
    ["--server-url", "https://example.org", "--token-file", "--help"],
    ["--token-file", "/tmp/token", "--server-url", "-h"],
    ["--private"], ["--systemd=false", "--systemd=false"],
  ]) {
    const result = runVigilo([...report, ...extra], 1);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("private");
  }
  const repeated = runVigilo(["collect", ...args, "--flush", "--flush=false"], 1);
  expect(repeated.stderr).toContain("--flush only once");
  expect(await Bun.file(path).exists()).toBe(false);
});

it("parses observation times as positive decimal milliseconds", () => {
  const report = ["report", "--source", "nas", "--check", "backup", "--outcome", "success", "--observed-at-ms"];
  for (const [value, expected] of [["010", 10], ["00089", 89], ["1700000000001", 1700000000001]] as const) {
    expect(JSON.parse(runVigilo([...report, value]).stdout)).toMatchObject({ observed_at_ms: expected });
  }
  for (const value of ["", "000", "-1", "0x10", "0b10", "1_000", "9223372036854775808"]) {
    expect(runVigilo([...report, value], 1).stdout).toBe("");
  }
});

it("records measured zero separately from an omitted job duration", () => {
  const report = ["report", "--source", "nas", "--check", "restore", "--outcome", "skipped"];
  const omitted: unknown = JSON.parse(runVigilo(report).stdout);
  const measured: unknown = JSON.parse(runVigilo([...report, "--duration-ms", "0"]).stdout);
  expect(omitted).not.toHaveProperty("duration_ms");
  expect(measured).toHaveProperty("duration_ms", 0);
  for (const value of ["", "-1", "1.5", "0x10"]) {
    expect(runVigilo([...report, "--duration-ms", value], 1).stdout).toBe("");
  }
});

it("preserves local observations through offline delivery, rotation and replay", async () => {
  await using fixture = await temporaryDirectory();
  const token = randomBytes(32).toString("hex");
  const tokenFile = join(fixture.path, "token");
  const queue = join(fixture.path, "queue.db");
  const source = "nas";
  const observed = Date.now();
  const common = ["--source", source, "--run-id", "run-1", "--observed-at-ms", String(observed)];
  const first = runVigilo(["report", ...common, "--check", "backup", "--outcome", "failure", "--stage", "copy", "--exit-status", "23", "--duration-ms", "041203"]);
  const second = runVigilo(["report", ...common, "--check", "cleanup", "--outcome", "success"]);
  const results = [first, second].map(({ stdout }) => {
    const result: unknown = JSON.parse(stdout);
    if (!record(result) || !text(result.check) || !isReport(result, source, result.check)) {
      throw new Error("invalid job report");
    }
    return result;
  });
  const input = JSON.stringify(results);
  expect(results[0]).toMatchObject({ run_id: "run-1", observed_at_ms: observed, exit_status: 23, duration_ms: 41_203 });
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
  using listener = tcpListener();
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
  await checkServer(config, async (address) => {
    const flush = [...remote, address, "--flush"];
    expect(runVigilo(flush, 1).stderr).toContain("HTTP 401");
    await Bun.write(tokenFile, newToken);
    runVigilo(flush);
    const read = readFrom(address);
    const { checks }: { checks: { latest: Report | null }[] } = await read("/sources/nas");
    expect(checks.map(check => check.latest)).toEqual(results);
    runVigilo([...remote, address], 0, input);
    runVigilo(flush);

    for (const result of results) {
      const { samples }: HistoryPage = await read(`/checks/${result.check}/history`);
      expect(samples.map(sample => sample.result)).toEqual([result]);
    }

    // a temporarily fast source clock must not quarantine valid evidence
    const future = Date.now() + 3_600_000;
    const skewed = JSON.stringify([{ ...results[0], observed_at_ms: future, run_id: "skew" }]);
    const ahead = ["collect", "--source", source, "--queue", join(fixture.path, "ahead.db")];
    expect(runVigilo([...ahead, "--token-file", tokenFile, "--server-url", address], 1, skewed).stderr).toContain("retained for retry");
    expect(JSON.parse(runVigilo([...ahead, "--status"]).stdout)).toMatchObject({ queued: 1, rejected: 0 });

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
    const ready = results.map(result => JSON.stringify([result]));
    db.run("INSERT INTO batches(payload) VALUES (?), (?)", ready);
    db.run(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n < 254)
      INSERT INTO batches(payload, failures) SELECT ?, 32 FROM seq`, [input]);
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

    const requests: { body: string; authorized: boolean }[] = [];
    let savedBeforeSecondResponse = false;
    using receiver = localReceiver(async (request) => {
      requests.push({
        body: await request.text(),
        authorized: request.headers.get("authorization") === "Bearer " + newToken,
      });
      if (requests.length === 1) {
        await Bun.write(tokenFile, token);
        return new Response(null, { status: 204 });
      }
      savedBeforeSecondResponse = !!db.query("SELECT 1 FROM batches WHERE payload=?").get(next);
      return new Response(null, { status: 503 });
    });
    const { stdout, stderr } = await runVigiloAsync([...remote, receiver.url.origin], 1, { input: next });
    expect(stderr).toContain("retained for retry");
    expect(stdout.trim()).toBe(next);
    expect(requests).toEqual(ready.map(body => ({ body, authorized: true })));
    expect(savedBeforeSecondResponse).toBe(true);
    await Bun.write(tokenFile, newToken);
    const pending = db.query("SELECT payload FROM batches WHERE failures=0 ORDER BY id");
    expect(pending.all()).toEqual([{ payload: next }]);

    // Recover space in the full queue before a stdout error can interrupt saving.
    const last = JSON.stringify([{ ...results[0], run_id: "run-3" }]);
    failedWrite([...remote, address], last);
    expect(pending.all()).toEqual([{ payload: next }, { payload: last }]);
  }, { timeout: testTimeoutMs });
}, 2 * testTimeoutMs);

it("skips rejected batches, observes retry deadlines and drains before retirement", async () => {
  await using directory = await temporaryDirectory();
  const path = join(directory.path, "queue.db");
  const args = ["collect", "--source", "nas", "--queue", path];
  const isStatus = shape({ next_attempt_ms: nonnegative, quiesced: bool, drained: bool });
  function status(flag = "--status") {
    const value: unknown = JSON.parse(runVigilo([...args, flag]).stdout);
    if (!isStatus(value)) throw new Error("invalid queue status");
    return value;
  }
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
  let response = 400;
  using receiver = localReceiver(async (request) => {
    const batch: unknown = await request.json();
    if (!record(batch) || !text(batch.check)) throw new Error("missing reported check");
    checks.push(batch.check);
    const status = batch.check === "good" ? 204 : response;
    return new Response(null, { status, headers: status === 400 ? { "Retry-After": "1" } : {} });
  });
  const remaining = timeBudget();
  async function send(code: number, flag = "--due-only") {
    const command = [...args, "--flush", flag, "--server-url", receiver.url.origin, "--token-file", token];
    await runVigiloAsync(command, code, { timeout: remaining() });
  }
  await send(1);
  expect(status().next_attempt_ms).toBeGreaterThan(0);
  using db = new Database(path, { create: false });
  db.run("UPDATE batches SET retry_at = ?", [Date.now() + 120_000]);
  await send(0);
  expect(checks).toEqual(["bad"]);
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
