import { expect, it } from "bun:test";
import { symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { shape, timestamp } from "../web/guards";
import { temporaryDirectory, runVigilo } from "./fixtures";

const hasObservationTime = shape({ observed_at_ms: timestamp });

function check(args: string[], outcome: string, reason: string, stage: string, ...targets: string[]) {
  const before = Date.now();
  const { stdout, stderr } = runVigilo(["check", ...args], outcome === "healthy" ? 0 : 1);
  const output = stdout + stderr;
  for (const path of [args.at(-1)!, ...targets]) expect(output).not.toContain(path);
  if ([...args, ...targets].some(arg => arg.includes("private"))) expect(output).not.toContain("private");
  const report: unknown = JSON.parse(stdout);
  if (!hasObservationTime(report)) throw new Error("missing filesystem observation time");
  expect(report).toMatchObject({ check: args[0], outcome, reason, evidence: { stage } });
  expect(report.observed_at_ms).toBeGreaterThanOrEqual(before);
  expect(report.observed_at_ms).toBeLessThanOrEqual(Date.now());
  return report;
}

it("checks regular files without following symlinks or revealing paths", async () => {
  await using dir = await temporaryDirectory();
  const file = join(dir.path, "private");
  const present = ["file", "--expect", "present"];
  const absent = ["file", "--expect", "absent"];
  check([...present, file], "unhealthy", "missing", "file");
  check([...absent, file], "healthy", "absent", "file");
  await writeFile(file, "private");
  await utimes(file, 123, 123);
  check([...absent, file], "unhealthy", "unexpected_entry", "file");
  check([...present, file], "healthy", "present", "file");
  const stale = check([...present, "--max-age", "24h", file], "unhealthy", "stale", "file");
  expect(stale).toMatchObject({ expectation: "present", evidence: { modified_at_ms: 123000 } });
  check([...present, dir.path], "unhealthy", "wrong_type", "file");
  const link = join(dir.path, "link");
  await symlink(file, link);
  check([...present, link], "unhealthy", "unsafe_path", "file", file);
  const alias = join(dir.path, "alias");
  await symlink(dir.path, alias);
  check([...absent, join(alias, "missing")], "unhealthy", "unsafe_path", "file", dir.path);
  check(["mount", alias], "unhealthy", "unsafe_path", "mount", dir.path);
  check(["mount", "--writable", dir.path], "unhealthy", "not_mounted", "mount");
});

it("checks the exact mountpoint and its sentinel", () => {
  check(["mount", "--fs-type", "proc", "/proc"], "healthy", "mounted", "mount");
  check(["mount", "--mount-source", "private", "/proc"], "unhealthy", "wrong_source", "mount");
  check(["mount", "--fs-type", "pro", "/proc"], "unhealthy", "wrong_fs_type", "mount");
  check(["mount", "--sentinel", "self/status", "/proc"], "unhealthy", "unsafe_path", "sentinel");
  check(["mount", "--sentinel", "1", "/proc"], "unhealthy", "wrong_type", "sentinel");
  check(["mount", "--sentinel", "private", "/proc"], "unhealthy", "missing", "sentinel");
});

it("rejects invalid requirements before looking up a path", () => {
  for (const args of [
    ["file", "/x"], ["file", "--expect", "present", "x"],
    ["file", "--expect", "absent", "--max-age", "24h", "/x"],
    ...["0", "-1h", "bad"].map(age => ["file", "--expect", "present", "--max-age", age, "/x"]),
    ["mount", "--writable", "--writable", "/x"],
    ["mount", "/x/../y"], ["mount", "--fs-type", "", "/x"],
    ...["", ".", "..", "../private", "a/../private", "/private", "a//private"].map(
      path => ["mount", "--sentinel", path, "/x"],
    ),
  ]) {
    const { stdout, stderr } = runVigilo(["check", ...args], 1);
    expect(stdout).toBe("");
    expect(stderr).toBe(`error: vigilo check ${args[0]}: invalid filesystem check arguments\n`);
  }
});
