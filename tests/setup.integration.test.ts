import { expect, it } from "bun:test";
import { chmod, mkdtempDisposable, readFile, readdir, stat, symlink } from "node:fs/promises";
import { join } from "node:path";
import { binary, checkProcess, fixturePrefix, readinessLine, request, runVigilo, waitFor, writeConfig } from "./fixtures";

it("runs a disposable loopback demo and removes its state after shutdown", async () => {
  await using dir = await mkdtempDisposable(fixturePrefix);
  const socket = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = String(socket.port);
  socket.stop();
  await checkProcess("demo", port, readinessLine, "SIGTERM", async address => {
    expect(address).toBe("http://127.0.0.1:" + port);
    expect((await request(address, "/")).status).toBe(200);
    await waitFor(async () => {
      const page = await request(address, "/api/v1/checks/homepage/history");
      return JSON.parse(page.body).samples[0]?.status_code === 200 || undefined;
    }, "demo observation");
  }, 10000, { TMPDIR: dir.path });
  expect(await readdir(dir.path)).toEqual([]);
}, 12000);

it("creates a private server and rotates bearer tokens with one protected overlap", async () => {
  await using dir = await mkdtempDisposable(fixturePrefix);
  const path = join(dir.path, "server");
  const url = "https://example.org/";
  runVigilo(["init", path, url, url], 1);
  expect(await readdir(dir.path)).toEqual([]);
  const result = runVigilo(["init", path, url, "https://example.net/"]);
  const file = join(path, "vigilo.toml");
  const password = join(path, "admin.password");
  const initial = (await readFile(password, "utf8")).trim();
  expect(initial.length).toBeGreaterThanOrEqual(20);
  expect(result.stdout.trim()).toBe(file);
  expect(result.stderr + result.stdout + await readFile(file, "utf8")).not.toContain(initial);
  expect((await stat(path)).mode & 0o777).toBe(0o700);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect((await stat(password)).mode & 0o777).toBe(0o600);
  runVigilo(["config", "check", file]);
  expect(Object.keys(JSON.parse(runVigilo(["config", "show", file]).stdout))).toHaveLength(2);
  runVigilo(["init", path, url], 1);
  const token = join(path, "source.token");
  const previous = token + ".previous";
  const create = runVigilo(["token", "create", token]);
  const before = await readFile(token, "utf8");
  expect(before.trim()).toMatch(/^[0-9a-f]{64}$/);
  runVigilo(["token", "create", token], 1);
  const rotate = runVigilo(["token", "rotate", token]);
  const after = await readFile(token, "utf8");
  expect(after).not.toBe(before);
  expect(await readFile(previous, "utf8")).toBe(before);
  expect(create.stdout + create.stderr + rotate.stdout + rotate.stderr).toBe("");
  runVigilo(["token", "rotate", token], 1);
  expect(await readFile(token, "utf8")).toBe(after);
  for (const name of [token, previous]) expect((await stat(name)).mode & 0o777).toBe(0o600);
  const link = join(path, "alias");
  await symlink(token, link);
  runVigilo(["token", "rotate", link], 1);
  await chmod(path, 0o755);
  runVigilo(["token", "create", join(path, "public")], 1);
});

it("tests only the selected notification, honors dry-run and never schedules actions", async () => {
  await using dir = await mkdtempDisposable(fixturePrefix);
  const messages: string[] = [];
  let status = 204;
  using receiver = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      messages.push(path);
      expect(req.headers.get("x-vigilo-test")).toBe("true");
      expect(req.headers.get("x-vigilo-event-id")).toStartWith("test-");
      if (path === "/hook") expect(await req.json()).toMatchObject({ event: "test" });
      else expect(req.headers.get("title")).toBe("[TEST] Vigilo");
      return new Response(null, { status });
    },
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
      phone: { kind: "ntfy", base_url: origin + "/ntfy", topic_file: topic },
    },
    automations: { wake: { kind: "http_get", checks: ["api"], url: origin + "/wake" } },
  });
  const file = await setup(true);
  const args = (id: string) => ["notification", "test", id, file];
  expect(runVigilo(args("hook")).stdout).toContain("dry run");
  runVigilo(args("wake"), 1);
  expect(messages).toEqual([]);
  await setup(false);
  for (const id of ["hook", "phone", "hook"]) {
    const proc = Bun.spawn([binary, ...args(id)], { env: {}, stderr: "pipe", timeout: 5000 });
    expect(await proc.exited, await proc.stderr.text()).toBe(status === 204 ? 0 : 1);
    if (id === "phone") status = 503;
  }
  expect(messages).toEqual(["/hook", "/ntfy/sample", "/hook"]);
  expect(await Bun.file(store).exists()).toBe(false);
});
