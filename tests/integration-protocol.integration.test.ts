import Ajv2020 from "ajv/dist/2020";
import { expect, it } from "bun:test";
import { join } from "node:path";
import manifestSchema from "../site/public/integration/v1/manifest.json";
import requestSchema from "../site/public/integration/v1/request.json";
import responseSchema from "../site/public/integration/v1/response.json";
import collector from "../site/src/examples/integrations/python/manifest.json";
import requestExample from "../site/src/examples/integrations/python/request.json";
import responseExample from "../site/src/examples/integrations/python/response.json";
import { temporaryDirectory, runVigilo, testTimeoutMs } from "./fixtures";

const examples = join(import.meta.dir, "../site/src/examples/integrations");
const python = join(examples, "python");
const bash = join(examples, "bash");
const manifest = (dir: string) => join(dir, "manifest.json");
const bashConfig = join(bash, "checks.toml");
const pythonConfig = join(python, "checks.toml");
const request = join(python, "request.json");
const response = join(python, "response.json");
const check = (path: string, args: string[] = [], code = 0) =>
  runVigilo(["integration", "check", "--manifest", path, ...args], code);
const pair = (input: string, output: string) => ["--request", input, "--response", output];

it("publishes schemas for package authors and rejects malformed documents", () => {
  const ajv = new Ajv2020();
  const validManifest = ajv.compile(manifestSchema);
  const validRequest = ajv.compile(requestSchema);
  const validResponse = ajv.compile(responseSchema);
  expect(validManifest(collector)).toBe(true);
  expect(validManifest({ ...collector, mode: "exit-status" })).toBe(false);
  expect(validManifest({ ...collector, credentials: ["slot", "slot"] })).toBe(false);
  expect(validRequest(requestExample)).toBe(true);
  expect(validRequest({ ...requestExample, protocol: 2 })).toBe(false);
  expect(validResponse(responseExample)).toBe(true);
  expect(validResponse({ ...responseExample, stdout: "" })).toBe(false);
  expect(validResponse({ ...responseExample, results: { size: { state: "healthy" } } })).toBe(false);
  expect(validResponse({ ...responseExample, results: { size: { state: "unavailable" } } })).toBe(true);
});

const healthy = "valid results: 1 healthy, 0 unhealthy, 0 unavailable\n";
const offline = ["integration", "check"];
const generate = ["integration", "request"];

it("checks a normal exit status with or without a checks file or package", async () => {
  await using fixture = await temporaryDirectory();
  const saved = manifest(fixture.path);
  await Bun.write(saved, JSON.stringify({
    id: "example.nonempty", protocol: { min: 1, max: 1 }, mode: "exit-status",
    credentials: [], outputs: { nonempty: { measurements: {} } },
  }));
  runVigilo(["config", "check", bashConfig]);
  expect(runVigilo([...offline, "--config", bashConfig]).stdout).toBe("valid check\n");
  for (const flags of [[], ["--config", bashConfig], ["--manifest", saved]]) {
    const args = [...offline, ...flags, "--exit-status"];
    expect(runVigilo([...args, "0"]).stdout).toBe(healthy);
    for (const status of ["1", "2", "255"]) {
      expect(runVigilo([...args, status]).stdout).toContain("1 unhealthy");
    }
    expect(runVigilo([...args, ""], 1).stderr).toContain("invalid or repeated integration option");
    for (const invalid of ["-1", "256", "2.5", "private"]) {
      const rejected = runVigilo([...args, invalid], 1);
      expect(rejected.stderr).toContain("invalid exit status");
      expect(rejected.stdout + rejected.stderr).not.toContain(invalid);
    }
  }
  check(saved, pair(request, response), 1);
}, testTimeoutMs);

it("generates matching requests and validates piped and saved results", async () => {
  expect(runVigilo([...offline, "--help"]).stdout).toContain("--manifest");
  const config = ["--config", pythonConfig];
  runVigilo(["config", "check", pythonConfig]);
  const generated: unknown = JSON.parse(runVigilo([...generate, ...config]).stdout);
  expect(generated).toEqual(requestExample);
  expect(check(manifest(python)).stdout).toBe("valid manifest\n");
  await using fixture = await temporaryDirectory();
  const invalid = join(fixture.path, "out-of-range.json");
  const result = structuredClone(responseExample);
  result.results.size.measurements.length = -1;
  await Bun.write(invalid, JSON.stringify(result));
  const body = await Bun.file(response).text();
  for (const source of [config, ["--manifest", manifest(python), "--request", request]]) {
    const args = [...offline, ...source, "--response"];
    expect(runVigilo([...args, response]).stdout).toBe(healthy);
    expect(runVigilo([...args, "-"], 0, body).stdout).toBe(healthy);
    expect(runVigilo([...args, invalid], 1).stderr).toContain("outside declared bounds");
    for (const input of ["", "{}", body.padEnd(65537)]) {
      expect(runVigilo([...args, "-"], 1, input).stdout).toBe("");
    }
  }
});

it("selects a check without executing programs, opening inputs or leaking settings", async () => {
  await using fixture = await temporaryDirectory();
  const path = join(fixture.path, "checks.toml");
  const marker = join(fixture.path, "started");
  await Bun.write(path, [
    "[checks.first]", "command = ['/bin/sh', '-c', 'touch " + marker + "']",
    "read_only_paths = ['/data/missing-file']",
    "[checks.second]", "command = ['/does/not/exist']", "settings.key = 'private value'",
    "outputs.ok = {}", "outputs.done = {}",
  ].join("\n"));
  const config = ["--config", path];
  const first = [...config, "--check", "first"];
  const second = [...config, "--check", "second"];
  runVigilo(["config", "check", path]);
  runVigilo(["server", path], 1);
  runVigilo(["agent", path], 1);
  runVigilo(["collect", "--source", "sample", ...config], 1);
  expect(runVigilo([...offline, ...first, "--exit-status", "0"]).stdout).toBe(healthy);
  expect(runVigilo([...offline, ...second])).toEqual({ stdout: "valid check\n", stderr: "" });
  const generated: unknown = JSON.parse(runVigilo([...generate, ...second]).stdout);
  expect(generated).toEqual({
    protocol: 1, instance: "second", outputs: ["done", "ok"], settings: { key: "private value" },
  });
  for (const args of [
    [...offline, ...config], [...generate, ...config], [...generate, ...first],
    [...offline, ...config, "--check", "unknown"], [...offline, ...second, "--exit-status", "0"],
    [...offline, ...first, "--response", "-"], [...offline, ...second, ...pair(request, response)],
    [...offline, ...second, "--manifest", manifest(python)],
    [...generate, ...second, "--response", response], [...offline, ...second, "--check", "first"],
  ]) {
    const result = runVigilo(args, 1);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("private");
  }
  expect(await Bun.file(marker).exists()).toBe(false);
});

it("rejects ambiguous flags and mismatched modes", () => {
  const noConfig = runVigilo([...offline, "--check", "first", "--exit-status", "0"], 1);
  expect(noConfig.stdout).toBe("");
  expect(noConfig.stderr).toContain("choose a script check");
  for (const extra of [
    ["--request", request], ["--response", response], [...pair(request, response), "--exit-status", "0"],
  ]) {
    const result = check(manifest(python), extra, 1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("choose a script check");
    expect(result.stderr).not.toContain(manifest(python));
  }
  const wrongMode = check(manifest(python), ["--exit-status", "0"], 1);
  expect(wrongMode.stdout).toBe("");
  expect(wrongMode.stderr).toContain("exit-status collector");
  for (const extra of [
    ["--manifest", manifest(python)], ["--response", "", "--request", request], ["--run", "private"], ["private"],
  ]) {
    const result = check(manifest(python), extra, 1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("invalid or repeated integration option");
    expect(result.stderr).not.toContain(extra.at(-1)!);
  }
  expect(check("private/missing", [], 1).stderr).not.toContain("private");
});

it("counts exactly 64 outputs without echoing any fixture data", async () => {
  await using fixture = await temporaryDirectory();
  const path = manifest(fixture.path);
  const input = join(fixture.path, "request");
  const output = join(fixture.path, "response");
  const args = pair(input, output);
  const names = Array.from({ length: 64 }, (_, i) => "private_" + i);
  const entries = (value: unknown) => Object.fromEntries(names.map(name => [name, value]));
  const writeManifest = () => Bun.write(path, JSON.stringify({
    id: "private.example", protocol: { min: 1, max: 1 }, mode: "json",
    credentials: ["private_slot"], outputs: entries({ measurements: {} }),
  }));
  await writeManifest();
  await Bun.write(input, JSON.stringify({ protocol: 1, instance: "private", outputs: names,
    settings: { key: "private setting" } }));
  const body = JSON.stringify({ protocol: 1, results: entries({ state: "unavailable", reason: "private" }) });
  await Bun.write(output, body);
  expect(check(path, args)).toEqual({
    stdout: "valid results: 0 healthy, 0 unhealthy, 64 unavailable\n", stderr: "",
  });
  for (const invalid of [
    body.padEnd(65537), body.replace("private_63", "private_64"),
    body.replace("private_63", "private_62"), body.replace("unavailable", "private state"),
    body.replace('"private"', "123456789e999"), "123456789e999", new Uint8Array([0xFF]),
  ]) {
    await Bun.write(output, invalid);
    const failed = check(path, args, 1);
    expect(failed.stdout).toBe("");
    expect(failed.stderr).not.toMatch(/private|123456789/);
  }
  names.push("excess");
  await writeManifest();
  check(path, [], 1);
});
