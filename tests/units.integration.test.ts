import { expect, it } from "bun:test";
import { mkdir, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { list, shape, text } from "../web/guards";
import { temporaryDirectory, runVigilo } from "./fixtures";

const example = join(import.meta.dir, "../site/src/examples/source.toml");
const isChangeList = list(shape({ action: text, path: text }));

it("binds only declared host interfaces into an isolated collection service", async () => {
  await using dir = await temporaryDirectory();
  const source = join(dir.path, "source.toml");
  const header = (await readFile(example, "utf8")).split("[jobs.backup]")[0];
  const config = `${header}[checks.machine]\nresource = 'host'\n`;
  await writeFile(source, config);
  const args = ["config", "systemd", "--directory", dir.path, "--apply", source];
  const changes: unknown = JSON.parse(runVigilo(args).stdout);
  const units = (await readdir(dir.path, { withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.endsWith("-collect.service"));
  const [unit] = units;
  if (!unit || units.length !== 1) throw new Error("expected one installed collection service");
  expect(changes).toContainEqual(expect.objectContaining({ path: unit.name }));
  const installed = () => readFile(join(dir.path, unit.name), "utf8");
  const hostOnly = await installed();
  const view = "Environment=VIGILO_NETWORK_VIEW=1\nTemporaryFileSystem=/run/vigilo-network:ro,nosuid,nodev,noexec";
  expect(hostOnly).toContain("PrivateNetwork=yes");
  expect(hostOnly).toContain(view);
  expect(hostOnly).not.toContain("BindReadOnlyPaths=");

  const interfaces = ["lo", "vlan.42", "eth0", "vlan.42"].map((name, i) =>
    `[checks.nic${i}]\nresource = 'network'\ndevice = '${name}'\n`
  );
  await writeFile(source, config + interfaces.join(""));
  runVigilo(args);
  const text = await installed();
  expect(text).toContain(view);
  expect(text.split("\n").filter(line => line.startsWith("BindReadOnlyPaths="))).toEqual([
    "BindReadOnlyPaths=-/sys/class/net/eth0:/run/vigilo-network/eth0:norbind",
    "BindReadOnlyPaths=-/sys/class/net/lo:/run/vigilo-network/lo:norbind",
    "BindReadOnlyPaths=-/sys/class/net/vlan.42:/run/vigilo-network/vlan.42:norbind",
  ]);
  await writeFile(source, config);
  runVigilo(args);
  expect(await installed()).toEqual(hostOnly);
});

it("previews, installs and reconciles only owned systemd resources", async () => {
  await using dir = await temporaryDirectory();
  const source = join(dir.path, "source.toml");
  const config = await readFile(example, "utf8");
  await writeFile(source, config);
  const args = ["config", "systemd", "--directory", dir.path];
  function changes(apply = false) {
    const rows: unknown = JSON.parse(runVigilo([...args, ...(apply ? ["--apply"] : []), source]).stdout);
    if (!isChangeList(rows)) throw new Error("expected systemd changes with action and path");
    return rows;
  }
  await using alias = await temporaryDirectory();
  await mkdir(join(alias.path, "nested"));
  await writeFile(join(alias.path, "source.toml"), config.replace('"nas"', '"other"'));
  await symlink(join(alias.path, "nested"), join(dir.path, "current"));
  expect(runVigilo([...args, "--apply", dir.path + "/current/../source.toml"], 1).stderr).toContain("parent traversal");
  const preview = changes();
  expect(preview).toHaveLength(7);
  expect(JSON.stringify(preview)).not.toMatch(/secrets|example\.org|--token|ExecStart/);
  expect((await readdir(dir.path)).sort()).toEqual(["current", "source.toml"]);
  expect(changes(true)).toEqual(preview);
  const unit = (suffix: string) => join(dir.path, preview.find(row => row.path.endsWith(suffix))!.path);
  const delivery = unit("deliver.service");
  await writeFile(source, config.replace("backup.service", delivery.split("/").at(-1)!));
  expect(runVigilo([...args, "--apply", source], 1).stderr).toContain("cannot target a managed service");
  await writeFile(source, config);
  const installed = await stat(delivery);
  expect(await readFile(unit("@.service"), "utf8")).toContain("StartLimitIntervalSec=0");
  const overrides = delivery + ".d";
  await mkdir(overrides);
  await writeFile(join(overrides, "local.conf"), "# administrator override");
  expect(await readFile(unit("collect.service"), "utf8")).not.toMatch(/PrivateTmp|DynamicUser|ProtectSystem/);
  expect(changes(true)).toEqual([]);
  expect((await stat(delivery)).ino).toBe(installed.ino);
  expect(await readFile(delivery, "utf8")).toContain("LoadCredential=token:/run/secrets/vigilo-nas");
  for (const { path } of preview) {
    const body = await readFile(join(dir.path, path), "utf8");
    if (!path.endsWith("deliver.service"))
      expect(body).not.toMatch(/secrets|example\.org|--token/);
    if (path.endsWith(".service")) {
      expect(path).toStartWith("vigilo-047de0f543c7e359-");
      expect(body).toContain("User=vigilo-r-047de0f543c7e359\nGroup=vigilo-r-047de0f543c7e359\n");
      expect(body).toContain("StateDirectory=vigilo-reports-nas\n");
      expect(body).toContain("--source nas --queue /var/lib/vigilo-reports-nas/queue.db");
    }
  }
  const hook = await readFile(unit("nas-backup.conf"), "utf8");
  expect(hook).toContain("@success.service");
  expect(hook).toContain("@failure.service");
  expect(await readFile(unit("nas-backup@.service"), "utf8")).toContain("report --systemd --check nas-backup");
  const local = join(dir.path, "backup.service.d", "local.conf");
  await writeFile(local, "# local edit");
  await writeFile(source, config.split("[checks.nginx]")[0]!.replace("monitor.example", "other.example"));
  const updated = changes(true);
  expect(updated.filter(row => row.action === "remove")).toHaveLength(2);
  expect(updated.filter(row => row.action === "update")).toHaveLength(2);
  expect(changes()).toEqual([]);
  expect(await readFile(local, "utf8")).toBe("# local edit");
  expect(await readFile(join(overrides, "local.conf"), "utf8")).toBe("# administrator override");
  await writeFile(delivery, "# edited");
  await writeFile(source, config);
  expect(runVigilo([...args, "--apply", source], 1).stderr).toContain("modified unit");
  expect(await readFile(delivery, "utf8")).toBe("# edited");
  expect(await Bun.file(unit("collect.service")).exists()).toBe(false);
});

it("refuses symlinked drop-ins, ambiguous paths and missing source grants", async () => {
  await using dir = await temporaryDirectory();
  await using outside = await temporaryDirectory();
  await symlink(outside.path, join(dir.path, "backup.service.d"));
  const apply = ["config", "systemd", "--directory", dir.path, "--apply"];
  expect(runVigilo([...apply, example], 1).stderr).toContain("trusted unit directory");
  const other = join(dir.path, "other.toml");
  await writeFile(other, (await readFile(example, "utf8")).replace("backup.service", "new.service"));
  expect(runVigilo([...apply, other], 1).stderr).toContain("trusted unit directory");
  expect(await readdir(outside.path)).toEqual([]);
  expect((await readdir(dir.path)).sort()).toEqual(["backup.service.d", "other.toml"]);
  const bad = join(dir.path, "bad.toml");
  const config = await readFile(example, "utf8");
  for (const [text, diagnostic] of [
    [config.replace("/run/secrets", "/run/%n"), "unsafe systemd"],
    [config.slice(config.indexOf("[checks.nginx]")), "reporting server"],
    [config + '\n[checks.script]\ncommand = ["/bin/true"]\n', "installed isolated runtime"],
    [config.replace("monitor", "a".repeat(65500)), "unit too large"],
  ] as const) {
    await writeFile(bad, text);
    const result = runVigilo(["config", "systemd", "--directory", outside.path, "--apply", bad], 1);
    expect(result.stderr).toContain(diagnostic);
    expect(await readdir(outside.path)).toEqual([]);
  }
});
