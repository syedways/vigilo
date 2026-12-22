---
title: Getting started
slug: docs/introduction
description: Monitor your first website with the Vigilo binary or the NixOS module.
sidebar:
  order: 1
---

Use [the local demo](/docs/try-locally/) to explore the dashboard with
one command. To monitor your own sites, give Vigilo one URL per website.
The server makes the requests and keeps the results in SQLite.

## Start with the binary

With Vigilo on your path, replace the example URL and run these commands
from a directory where you want to keep your configuration.

```sh
vigilo init monitor https://example.com/
vigilo server monitor/vigilo.toml
```

Open <http://127.0.0.1:8080/> and sign in as `admin` using the password
in `monitor/admin.password`. Keep this file private. Open **Checks** to see
the first result. To monitor services or scheduled jobs on another machine,
[describe a source](/guides/source-plan/).

## Deploy on NixOS

The following steps assume a flake-based NixOS configuration on
`x86_64-linux`.

### Add the flake input

In your existing `flake.nix`, add `vigilo` to the inputs and the arguments
to `outputs`. Include `vigilo.nixosModules.default` in your server's
`modules` list.

```nix title="flake.nix"
{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    vigilo.url = "github:syedways/vigilo";
  };

  outputs = { nixpkgs, vigilo, ... }: {
    nixosConfigurations.my-host = nixpkgs.lib.nixosSystem {
      modules = [
        ./configuration.nix
        vigilo.nixosModules.default
      ];
    };
  };
}
```

### Enable the server

Save your admin password (at least six characters) in
`/run/secrets/vigilo-admin`. Keep the file outside the Nix store, owned by
`root:root` with mode `0600`. Since `/run` is temporary, make sure your
secrets manager creates the file at each boot before Vigilo starts.

```nix title="configuration.nix"
services.vigilo.server = {
  enable = true;
  admin.passwordFile = "/run/secrets/vigilo-admin";
  settings.admin.username = "admin";
};
```

When the service starts, systemd passes the password to Vigilo through
`LoadCredential`. The server listens on `127.0.0.1:8080` and keeps its
SQLite database in `/var/lib/vigilo`.

### Add your first HTTP check

Replace `https://example.com/` with the URL you want to monitor. The check
appears as `homepage` in the dashboard.

```nix title="configuration.nix"
services.vigilo.server.settings.checks.homepage = {
  url = "https://example.com/";
  interval = "1m";
};
```

### Deploy and verify

From your flake directory, apply the configuration. Replace `my-host` with
your host's name in `nixosConfigurations`. The module validates the generated
TOML with `vigilo config check` during the build.

```sh
sudo nixos-rebuild switch --flake .#my-host
systemctl status vigilo-server
```

Open <http://127.0.0.1:8080/> on the server host and sign in as `admin`.
Select **Checks**, then **homepage**. Vigilo checks the URL at startup and
shows **up** for an HTTP 2xx response. By default, Vigilo reports redirects
as **down**. Use the final URL or set `follow_redirects = true;` in the
check configuration and rebuild.

To monitor additional targets, give each [check](/reference/configuration/#monitor-http-and-tcp-endpoints)
a unique name under `services.vigilo.server.settings.checks`. To track whether
a machine has checked in, [connect an agent](/docs/run-on-nixos/#connect-an-agent).

To check a unit, file, mount or MicroVM runner, [schedule local checks](/docs/run-on-nixos/#schedule-local-checks)
on the host. One shared declaration generates the collection timer and
the matching server expectations. For a custom condition such as a nonempty
backup index, [schedule a script](/docs/run-on-nixos/#schedule-a-script).
Start with a command and its exit status.

For a scheduled job, [register a source and an expected result](/reference/configuration/#register-a-reporting-source).
You can [report completion from systemd](/docs/run-on-nixos/#monitor-a-scheduled-job)
or [submit results directly](/reference/reporting-cli/) without a resident agent.

For a guest with a web or TCP service, [link its probes to the runner](/docs/run-on-nixos/#link-guest-services).
Open either check to compare the service result with the host observation.
The guest needs no agent for these checks.

## Find a failed or overdue check

Open **Sources** and search by source or check ID. Matching ignores case.
Choose a filter to narrow the results within each source.

- **Failures** shows a job that failed, a local check that found an
  unhealthy target, or a collector that could not get a result
  (`unavailable`). Compare the run ID and evidence with the producer's log.
- **Missing reports** shows checks past **Report due**. Compare the source's
  **Last report** (when the server received a delivery) with **Observed**
  (when the check ran). Another check or a delayed delivery can account
  for recent contact.
- **Stale successes** shows checks past **Success due**. A job that keeps
  failing can report on time and still miss this deadline. A check can
  appear under more than one filter.

Select a check ID for its history. Choose **All** and clear the search to
see every source, including those without expected checks.

Sources refreshes every five seconds from the [sources API](/api/operations/listsources/).
Use **Pause** to hold a result while you investigate, **Refresh** to check
once and **Resume** to restart automatic updates. If disconnected, check
**Updated** for the last successful refresh.
