import { expect, it } from "bun:test";
import { chmod, readFile, readdir, stat, symlink } from "node:fs/promises";
import { join } from "node:path";
import {
  binary, checkProcess, getJson, localReceiver, readinessLine, request, runVigilo, runVigiloAsync,
  tcpListener, temporaryDirectory, testTimeoutMs, timeBudget, waitUntil, writeConfig,
} from "./fixtures";
import { record } from "../web/guards";
import { historyFor } from "../web/model";

it("runs a disposable loopback demo and removes its state after shutdown", async () => {
  await using dir = await temporaryDirectory();
  for (let attempt = 1; ; attempt++) {
    const socket = tcpListener();
    const port = String(socket.port);
    socket.stop();
    try {
      await checkProcess("demo", port, readinessLine, async address => {
        expect(address).toBe("http://127.0.0.1:" + port);
        expect(runVigilo(["ready", address])).toEqual({ stdout: "ready\n", stderr: "" });
        expect((await request(address, "/")).status).toBe(200);
        await waitUntil(async () => {
          const page = await getJson(address, "/api/v1/checks/homepage/history", historyFor("homepage"));
          return page.samples[0]?.status_code === 200;
        }, "demo observation");
      }, { timeout: 10_000, env: { TMPDIR: dir.path } });
      break;
    } catch (error) {
      if (attempt >= 3 || !(error instanceof Error) ||
        !/^demo did not announce readiness[\s\S]*address already in use/.test(error.message)) throw error;
    }
  }
  expect(await readdir(dir.path)).toEqual([]);
}, testTimeoutMs);

it("checks readiness without redirecting or treating arbitrary pages as ready", async () => {
  const paths: string[] = [];
  using receiver = localReceiver(req => {
    paths.push(new URL(req.url).pathname);
    if (paths.length === 1) return Response.redirect(new URL("/login", req.url));
    if (paths.length === 2) return new Response("private", { status: 503 });
    if (paths.length === 3) return new Response(null, { status: 302, headers: { location: "/private%ZZ" } });
    return new Response("ok\nprivate");
  });
  const remaining = timeBudget();
  for (const diagnostic of ["HTTP 302", "HTTP 503", "request to /readyz failed", "unexpected /readyz"]) {
    const result = await runVigiloAsync(["ready", receiver.url.origin], 1, { timeout: remaining() });
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(diagnostic);
    expect(result.stderr).not.toContain("private");
  }
  for (const origin of ["http://example.org", receiver.url.origin + "/private", "https://user:private@example.org"]) {
    const result = runVigilo(["ready", origin], 1);
    expect(result.stderr).not.toContain("private");
  }
  expect(paths).toEqual(["/readyz", "/readyz", "/readyz", "/readyz"]);
}, testTimeoutMs);

it("keeps help and mistaken flags from creating files or starting commands", async () => {
  await using dir = await temporaryDirectory();
  for (const [args, code] of [
    [["token", "create", "-h"], 0],
    [["token", "create", "--typo"], 1],
    [["init", "--help", "https://example.org/"], 1],
    [["report", "--source", "nas", "--check", "backup", "--outcome", "success", "--queue", "--help"], 1],
    [["help", "init", "monitor", "https://example.org/"], 1],
    [["config", "systemd", "--apply", "--apply"], 1],
  ] as const) {
    const child = Bun.spawnSync([binary, ...args], { cwd: dir.path, env: {}, timeout: 2_000 });
    expect(child.exitCode).toBe(code);
    if (code === 0) {
      expect(child.stdout.toString()).toContain("Usage: vigilo token create PATH");
      expect(child.stderr.toString()).toBe("");
    } else {
      expect(child.stdout.toString()).toBe("");
      expect(child.stderr.toString().trim().split("\n")).toHaveLength(1);
    }
  }
  expect(await readdir(dir.path)).toEqual([]);
});

it("creates a private server and rotates bearer tokens with one protected overlap", async () => {
  await using dir = await temporaryDirectory();
  const path = join(dir.path, "server");
  const url = "https://example.org/?a=1&b=2";
  const named = "homepage=https://example.net/?c=3";
  for (const targets of [[url, url], [url, "home=" + url], [named, "homepage=" + url], ["bad.id=" + url], ["--url=" + url]]) {
    runVigilo(["init", path, ...targets], 1);
  }
  expect(await readdir(dir.path)).toEqual([]);
  const result = runVigilo(["init", path, url, named]);
  const file = join(path, "vigilo.toml");
  const password = join(path, "admin.password");
  const initial = (await readFile(password, "utf8")).trim();
  expect(initial.length).toBeGreaterThanOrEqual(20);
  expect(result.stdout.trim()).toBe(file);
  const config = await readFile(file, "utf8");
  expect(Bun.TOML.parse(config)).toMatchObject({ server: { listen: "127.0.0.1:8080" } });
  expect(result.stderr + result.stdout + config).not.toContain(initial);
  expect((await stat(path)).mode & 0o777).toBe(0o700);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect((await stat(password)).mode & 0o777).toBe(0o600);
  runVigilo(["config", "check", file]);
  const shown: unknown = JSON.parse(runVigilo(["config", "show", file]).stdout);
  if (!record(shown)) throw new Error("invalid configuration summary");
  const ids = Object.keys(shown).sort();
  expect(ids).toEqual(["homepage", expect.stringMatching(/^site-[a-f0-9]{16}$/)]);
  expect(Bun.TOML.parse(config)).toMatchObject({
    server: { checks: { homepage: { url: "https://example.net/?c=3" }, [ids[1]!]: { url } } },
  });
  runVigilo(["init", path, url], 1);
  const token = join(path, "source.token");
  const previous = token + ".previous";
  const alias = join(path, "jump");
  await symlink(dir.path, alias);
  runVigilo(["init", join(alias, "unexpected"), url], 1);
  expect(await readdir(dir.path)).toEqual(["server"]);
  const create = runVigilo(["token", "create", token]);
  const before = await readFile(token, "utf8");
  expect(before.trim()).toMatch(/^[0-9a-f]{64}$/);
  runVigilo(["token", "create", token], 1);
  for (const invalid of [alias + "/../source.token", token + "/", token + "/."]) {
    runVigilo(["token", "rotate", invalid], 1);
    expect(await Bun.file(previous).exists()).toBe(false);
  }
  expect(await readFile(token, "utf8")).toBe(before);
  const rotate = runVigilo(["token", "rotate", token]);
  const after = await readFile(token, "utf8");
  expect(after).not.toBe(before);
  expect(await readFile(previous, "utf8")).toBe(before);
  expect(create.stdout + create.stderr + rotate.stdout + rotate.stderr).toBe("");
  runVigilo(["token", "rotate", token], 1);
  expect(await readFile(token, "utf8")).toBe(after);
  expect(await readFile(previous, "utf8")).toBe(before);
  for (const name of [token, previous]) expect((await stat(name)).mode & 0o777).toBe(0o600);
  const link = join(path, "alias");
  await symlink(token, link);
  runVigilo(["token", "rotate", link], 1);
  await chmod(path, 0o755);
  runVigilo(["token", "create", join(path, "public")], 1);
}, testTimeoutMs);

it("tests only the selected notification, honors dry-run and never schedules actions", async () => {
  await using dir = await temporaryDirectory();
  const messages: [string, string, string | null][] = [];
  let status = 204;
  using receiver = localReceiver(async (req) => {
    const path = new URL(req.url).pathname;
    messages.push([path, req.method, req.headers.get("content-type")]);
    expect(req.headers.get("x-vigilo-test")).toBe("true");
    expect(req.headers.get("x-vigilo-event-id")).toStartWith("test-");
    if (path === "/get") expect(await req.text()).toBe("");
    else if (path === "/hook" || path === "/put") expect(await req.json()).toMatchObject({ event: "test" });
    else expect(req.headers.get("title")).toBe("[TEST] Vigilo");
    return new Response(null, { status });
  });
  const topic = join(dir.path, "topic");
  await Bun.write(topic, "sample");
  const origin = receiver.url.origin;
  const store = join(dir.path, "server.db");
  const setup = (dry_run: boolean) => writeConfig(dir.path, {
    auth: "none", storage: { path: store }, actions: { dry_run },
    checks: { api: { url: origin } },
    notifications: {
      hook: { kind: "webhook", url: origin + "/hook", method: "POST" },
      "-h": { kind: "webhook", url: origin + "/hook", method: "POST" },
      put: { kind: "webhook", url: origin + "/put", method: "PUT" },
      get: { kind: "webhook", url: origin + "/get", method: "GET" },
      phone: { kind: "ntfy", base_url: origin + "/ntfy", topic_file: topic },
    },
    automations: { wake: { kind: "http_get", checks: ["api"], url: origin + "/wake" } },
  });
  for (const extra of [
    { headers: { "x-vigilo-test": "true" } },
    { header_secrets: { "x-vigilo-test": { value_file: topic } } },
  ]) {
    const bad = await writeConfig(dir.path, {
      auth: "none", storage: { path: store },
      notifications: { hook: { kind: "webhook", url: origin, method: "POST", ...extra } },
    });
    expect(runVigilo(["config", "check", bad], 1).stderr.toLowerCase()).toContain("header");
  }
  const file = await setup(true);
  const args = (id: string) => ["notification", "test", id, file];
  expect(runVigilo(args("hook")).stdout).toContain("dry run");
  runVigilo(args("wake"), 1);
  runVigilo(args("-h"), 1);
  expect(runVigilo(["notification", "test", "--", "-h", file]).stdout).toContain("dry run");
  expect(messages).toEqual([]);
  await setup(false);
  const remaining = timeBudget();
  for (const id of ["hook", "put", "get", "phone", "hook"]) {
    await runVigiloAsync(args(id), status === 204 ? 0 : 1, { timeout: remaining(5_000) });
    if (id === "phone") status = 503;
  }
  expect(messages).toEqual([
    ["/hook", "POST", "application/json"],
    ["/put", "PUT", "application/json"],
    ["/get", "GET", null],
    ["/ntfy/sample", "POST", "text/plain; charset=utf-8"],
    ["/hook", "POST", "application/json"],
  ]);
  expect(await Bun.file(store).exists()).toBe(false);
}, testTimeoutMs);

it("reserves content-type for JSON webhooks and accepts configured values on GET", async () => {
  await using dir = await temporaryDirectory();
  const mediaType = "application/vnd.example+json";
  const file = join(dir.path, "media-type");
  const received: [string, string | null, string | null][] = [];
  using receiver = localReceiver((req) => {
    received.push([req.method, req.headers.get("content-type"), req.headers.get("x-control")]);
    return new Response(null, { status: 204 });
  });
  for (const extra of [
    { headers: { "content-type": "application/json", "x-control": "literal" } },
    { headers: { "x-control": "file" }, header_secrets: { "content-type": { value_file: file } } },
  ]) {
    for (const method of ["POST", "PUT", "GET"]) {
      const config = await writeConfig(dir.path, {
        auth: "none", storage: { path: join(dir.path, "server.db") },
        notifications: { hook: { kind: "webhook", url: receiver.url.origin, method, ...extra } },
      });
      if (method !== "GET") {
        const { stderr } = runVigilo(["config", "check", config], 1);
        expect(stderr).toContain(`notification hook reserves content-type for ${method}`);
        continue;
      }
      // keep the secret file absent until both rejected methods have been checked
      if (extra.header_secrets) await Bun.write(file, mediaType);
      const { stdout, stderr } = await runVigiloAsync(["notification", "test", "hook", config], 0, { timeout: 5_000 });
      if (extra.header_secrets) expect(stdout + stderr).not.toContain(mediaType);
    }
  }
  expect(received).toEqual([
    ["GET", "application/json", "literal"],
    ["GET", mediaType, "file"],
  ]);
}, testTimeoutMs);
