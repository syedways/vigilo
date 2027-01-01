import { expect, it } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { nullable, record, shape, timestamp } from "../web/guards";
import { binary, temporaryDirectory, runVigilo, testTimeoutMs } from "./fixtures";

const isObservation = shape({ observed_at_ms: timestamp, evidence: nullable(record) });
const service = `LoadState=loaded
ActiveState=inactive
Type=oneshot
Result=success
ExecMainStartTimestampMonotonic=42`;

it("checks just one unit locally and bounds systemctl output", async () => {
  await using fixture = await temporaryDirectory();
  const unit = "copy@east.service";
  const args = ["--system", "--no-pager", "--no-ask-password", "show",
    "--property=LoadState,ActiveState,Type,Result,ExecMainStartTimestampMonotonic,CPUUsageNSec,MemoryCurrent", "--", unit];
  async function check(body: string, outcome: string, reason: string) {
    await writeFile(join(fixture.path, "systemctl"), `#!/bin/sh
[ "$*" = "${args.join(" ")}" ] && [ "$#" = "${args.length}" ] || exit 2
[ -z "$REPORT_TOKEN" ] || exit 3
${body}
`, { mode: 0o700 });
    const before = Date.now();
    const { stdout, stderr, exitCode } = Bun.spawnSync(
      [binary, "check", "systemd", "--expect", "oneshot", unit],
      { env: { PATH: fixture.path, REPORT_TOKEN: "private" }, timeout: 6000 },
    );
    expect(exitCode).toBe(outcome === "healthy" ? 0 : 1);
    expect(stderr.toString()).not.toContain("private");
    const result: unknown = JSON.parse(stdout.toString());
    if (!isObservation(result)) throw new Error("invalid systemd observation");
    expect(result).toMatchObject({ unit, expectation: "oneshot", outcome, reason });
    expect(result.observed_at_ms).toBeGreaterThanOrEqual(before);
    expect(result.observed_at_ms).toBeLessThanOrEqual(Date.now());
    if (outcome === "unavailable") expect(result.evidence).toBeNull();
    return result.evidence;
  }

  const evidence = await check(`echo '${service}'`, "healthy", "completed");
  expect(evidence).toEqual({
    load_state: "loaded", active_state: "inactive", service_type: "oneshot",
    result: "success", start_monotonic_us: 42,
  });
  const usage = await check(`echo '${service}\nCPUUsageNSec=12999999\nMemoryCurrent=0'`, "healthy", "completed");
  expect(usage).toEqual({ ...evidence, cpu_usage_ms: 12, memory_current_bytes: 0 });
  const absent = await check(`echo '${service}\nCPUUsageNSec=18446744073709551615\nMemoryCurrent=[not set]'`, "healthy", "completed");
  expect(absent).toEqual(evidence);
  await check(`echo '${service.replace("success", "exit-code")}'`, "unhealthy", "failed");
  await check("echo 'LoadState=not-found\nActiveState=inactive\nType='; exit 4", "unhealthy", "missing");
  await check(`echo '${service}'; echo 'Permission denied: private' >&2; exit 1`, "unavailable", "query_failed");
  for (const invalid of [
    "", "LoadState=loaded", service + "\nResult=success", service.replace("42", "-1"),
    service.replace("inactive", "bogus"), service.replace("oneshot", "bogus"),
    service.replace("success", "bogus"),
  ]) {
    await check(`echo '${invalid}'`, "unavailable", "invalid_evidence");
  }
  await check(`echo '${"a".repeat(4097)}'`, "unavailable", "query_failed");
  await check(`echo 'LoadState=not-found\nActiveState=inactive'
${Bun.which("sleep")} 0.2
printf '%04095d\n' 0
exit 4`, "unavailable", "query_failed");
}, testTimeoutMs);

it("requires an explicit expectation and a single literal service or timer", () => {
  for (const args of [
    ["x.service"], ["--expect", "unknown", "x.service"], ["--expect", "oneshot", "x.timer"],
    ["--expect", "active", "x.service", "y.service"],
    ...["*", "*.service", "[ab].service", "x?.service", "x@.service", "--host=x.service", "/x.service",
      "x".repeat(248) + ".service"].map(unit => ["--expect", "active", unit]),
  ]) {
    expect(runVigilo(["check", "systemd", ...args], 1).stdout).toBe("");
  }
});
