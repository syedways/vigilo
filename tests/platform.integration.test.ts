import { expect, it } from "bun:test";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  checkServer, delayResponse, localReceiver, readProcess, request, temporaryDirectory, testTimeoutMs, waitUntil, writeConfig,
} from "./fixtures";

it("cancels a request before delivery when its caller has already stopped", async () => {
  let delivered = false;
  using receiver = localReceiver(() => {
    delivered = true;
    return new Response("unexpected");
  });
  const signal = AbortSignal.abort(new Error("caller stopped"));
  await expect(request(receiver.url.origin, "/", { signal })).rejects.toThrow("caller stopped");
  expect(delivered).toBe(false);
});

it("passes only the requested environment to test clients", async () => {
  await using dir = await temporaryDirectory();
  const config = await writeConfig(dir.path, { auth: "none" });
  await checkServer(config, async (_, { runClient }) => {
    const deadline = AbortSignal.timeout(4_000);
    const command = [process.execPath, "-e", 'console.log("PATH" in process.env, process.env.PATH === "fixture")'];
    expect("PATH" in process.env).toBe(true);
    const child = await runClient(command, deadline);
    expect(child.exitCode, child.stderr).toBe(0);
    expect(child.stdout.trim()).toBe("false false");
    const selected = await runClient(command, deadline, { env: { PATH: "fixture" } });
    expect(selected.exitCode, selected.stderr).toBe(0);
    expect(selected.stdout.trim()).toBe("true true");
  });
}, testTimeoutMs);

// Run the actual demo entry point with local stand-ins for the build and server.
async function startDemo(root: string, args: string[], go = 'console.log(JSON.stringify({ GOFLAGS: "", GOWORK: "" }));') {
  for (const file of ["tools/dev-demo.ts", "tools/dev-build.ts"]) {
    await Bun.write(join(root, file), Bun.file(join(import.meta.dir, "..", file)));
  }
  await writeFile(join(root, "lisette.toml"), "");
  await writeFile(join(root, "go"), `#!${process.execPath}\n${go}\n`, { mode: 0o700 });
  for (const command of ["bun", "lis"]) {
    await writeFile(join(root, command), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  }
  return Bun.spawn([process.execPath, "tools/dev-demo.ts", ...args], {
    cwd: root, env: { PATH: root, TMPDIR: root }, stderr: "pipe", timeout: 8_000, killSignal: "SIGKILL",
  });
}

it("stops a pending Go settings lookup when the demo is interrupted", async () => {
  await using dir = await temporaryDirectory();
  const child = await startDemo(dir.path, ["--fast"], `
import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => { writeFileSync("stopped", ""); process.exit(0); });
writeFileSync("ready", "");
setTimeout(() => process.exit(1), 4000);
`);
  const result = readProcess(child);
  try {
    await waitUntil(() => Bun.file(join(dir.path, "ready")).exists(), "Go settings lookup", 3_000);
  } finally {
    child.kill("SIGTERM");
    await result;
  }
  const { exitCode, stderr } = await result;
  expect(exitCode, stderr).toBe(0);
  expect(await Bun.file(join(dir.path, "stopped")).exists()).toBe(true);
  expect((await readdir(dir.path)).filter(name => name.startsWith("vigilo-demo-"))).toEqual([]);
}, testTimeoutMs);

async function demo(port: string, announced: string) {
  await using dir = await temporaryDirectory();
  const root = dir.path;
  await mkdir(join(root, "target/.lisette/bin"), { recursive: true });
  // Bound the stand-in even if the demo exits without stopping it.
  await writeFile(join(root, "target/.lisette/bin/vigilo"), `#!${process.execPath}
setTimeout(() => process.exit(1), 4_000);
console.log("server: listening on " + ${JSON.stringify(announced)});
`, { mode: 0o700 });
  const child = await startDemo(root, ["--port", port]);
  const result = await readProcess(child);
  expect(result.exitCode, result.stderr).toBe(1);
  return result.stderr;
}

it("keeps demo credentials away from an unrelated listener on the requested port", async () => {
  const paths: string[] = [];
  using other = localReceiver(req => {
    const path = new URL(req.url).pathname;
    paths.push(path);
    return new Response(null, { status: path === "/healthz" ? 200 : 401 });
  });
  const error = await demo(other.url.port, "http://127.0.0.1:0");
  expect(paths).toEqual([]);
  expect(error).toContain("did not become ready");
}, testTimeoutMs);

it("stops demo startup at a redirected heartbeat", async () => {
  const paths: string[] = [];
  using receiver = localReceiver(req => {
    const path = new URL(req.url).pathname;
    paths.push(path);
    return path === "/api/v1/report/heartbeat"
      ? Response.redirect(new URL("/unexpected", req.url), 307)
      : new Response(null, { status: path === "/healthz" ? 200 : 403 });
  });
  const error = await demo(receiver.url.port, receiver.url.origin);
  expect(paths).toEqual(["/api/v1/report/heartbeat"]);
  expect(error).toContain("dedi heartbeat failed with HTTP 307");
}, testTimeoutMs);

it("times out a stalled demo heartbeat before the server exits", async () => {
  const paths: string[] = [];
  using receiver = localReceiver(async req => {
    paths.push(new URL(req.url).pathname);
    await delayResponse(req, 3_000);
    return new Response(null, { status: 503 });
  });
  const error = await demo(receiver.url.port, receiver.url.origin);
  expect(paths).toEqual(["/api/v1/report/heartbeat"]);
  expect(error).toContain("TimeoutError");
}, testTimeoutMs);
