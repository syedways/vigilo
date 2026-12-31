import { expect, it } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { checkServer, localReceiver, readProcess, temporaryDirectory, testTimeoutMs, writeConfig } from "./fixtures";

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
async function demo(port: string, announced: string) {
  await using dir = await temporaryDirectory();
  const root = dir.path;
  const script = join(root, "tools/dev-demo.ts");
  await Bun.write(script, Bun.file(join(import.meta.dir, "../tools/dev-demo.ts")));
  for (const command of ["bun", "lis"]) {
    await writeFile(join(root, command), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  }
  await mkdir(join(root, "target/.lisette/bin"), { recursive: true });
  // Bound the stand-in even if the demo exits without stopping it.
  await writeFile(join(root, "target/.lisette/bin/vigilo"), `#!${process.execPath}
setTimeout(() => process.exit(1), 4_000);
console.log("server: listening on " + ${JSON.stringify(announced)});
`, { mode: 0o700 });
  const child = Bun.spawn([process.execPath, script, "--port", port], {
    cwd: root, env: { PATH: root, TMPDIR: root }, stderr: "pipe", timeout: 8_000,
  });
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
