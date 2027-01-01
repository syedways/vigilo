import { expect, it } from "bun:test";
import { join } from "node:path";
import { routeFor } from "../../web/router";

it("keeps site surfaces, type, focus and status pairs aligned with the console", async () => {
  const css = (file: string) => Bun.file(join(import.meta.dir, "../..", file)).text();
  const [theme, site] = await Promise.all([css("web/theme.css"), css("site/src/styles/globals.css")]);
  const tokens = (block: string) => Object.fromEntries(
    Array.from(block.matchAll(/--([\w-]+):\s*([^;]+);/g), ([, role, value]) => [role, value]),
  );
  const light = tokens(/:root\s*\{([^}]+)\}/.exec(site)?.[1] ?? "");
  const dark = tokens(/\[data-mode="dark"\]\s*\{([^}]+)\}/.exec(site)?.[1] ?? "");
  const roles = {
    paper: "nb-background", panel: "nb-card", ink: "nb-foreground", muted: "ink-muted",
    soft: "nb-muted-foreground", brand: "nb-brand", subtle: "nb-muted", focus: "nb-ring",
    sky: "sky", hair: "hairline", line: "nb-border", bar: "bar", fail: "fail", amber: "amber",
    ok: "nb-success", "ok-bg": "nb-success-muted", warn: "nb-warning-foreground",
    "warn-bg": "nb-warning-muted", bad: "nb-danger", "bad-bg": "nb-danger-muted",
  };
  const dashboard = tokens(theme);
  for (const [role, key] of Object.entries(roles)) {
    expect([light[key], dark[key]], role).toEqual(
      /^light-dark\((#[\da-f]+),\s*(#[\da-f]+)\)$/.exec(dashboard["color-" + role] ?? "")?.slice(1) ?? [],
    );
  }
  for (const font of ["sans", "mono"]) expect(light["nb-font-" + font]).toBe(dashboard["font-" + font]);
  expect(light.heading?.replace("var(--nb-font-sans)", light["nb-font-sans"] ?? "")).toBe(dashboard["font-heading"]);
});

it("uses the documented names and canonical destinations for every dashboard tab", async () => {
  const guide = await Bun.file(join(import.meta.dir, "../../site/src/content/docs/operate/dashboard.mdx")).text();
  const routes = {
    "/": "Overview", "/checks": "Checks", "/resources": "Resources", "/incidents": "Incidents",
    "/reporting/sources": "Source reports", "/reporting/agents": "Agent check-ins",
  };
  for (const [path, title] of Object.entries(routes)) {
    expect(routeFor(path)?.title, path).toBe(title);
    expect(guide.replace(/\s+/g, " ")).toContain("**" + title + "**");
  }
  expect(guide).toContain("**Reporting**");
});

it("shares the collection controller only for well-formed detail paths", () => {
  expect(routeFor("/checks")?.styles).toEqual(["inventory"]);
  expect(routeFor("/checks/backup_1-eu")).toMatchObject({ path: "/checks", styles: ["charts"] });
  expect(routeFor("/resources/disk-1")).toEqual(routeFor("/resources"));
  expect(routeFor("/incidents/42")).toEqual(routeFor("/incidents"));
  for (const path of [
    "/checks/", "/checks/A", "/checks/%61", "/resources/nas/disk",
    "/incidents/0", "/incidents/01", "/incidents/disk", "/reporting/sources/nas",
  ]) expect(routeFor(path), path).toBeUndefined();
});
