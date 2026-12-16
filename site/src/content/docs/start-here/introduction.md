---
title: Getting started
slug: docs/introduction
description: Deploy Vigilo on NixOS and verify your first HTTP check.
sidebar:
  order: 1
---

Set up Vigilo to check a website every minute and save the results across
reboots. You'll need a flake-based NixOS configuration on `x86_64-linux`.

For a temporary setup, [try Vigilo locally](/docs/try-locally/).

## Add the flake input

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

## Enable the server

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

## Add your first HTTP check

Replace `https://example.com/` with the URL you want to monitor. The check
appears as `homepage` in the dashboard.

```nix title="configuration.nix"
services.vigilo.server.settings.checks.homepage = {
  url = "https://example.com/";
  interval = "1m";
};
```

## Deploy and verify

From your flake directory, apply the configuration. Replace `my-host` with
your host's name in `nixosConfigurations`. The module validates the generated
TOML with `vigilo config check` during the build.

```sh
sudo nixos-rebuild switch --flake .#my-host
systemctl status vigilo-server
```

Open <http://127.0.0.1:8080/> on the server host and sign in as `admin`.
Select **Checks**, then **homepage**. Vigilo checks the URL at startup and
records **up** for a 2xx response. If you see a redirect, use the final URL in your configuration
and rebuild.

To monitor additional websites, give each [HTTP check](/reference/configuration/#monitor-an-http-endpoint)
a unique name under `services.vigilo.server.settings.checks`. To track whether
a machine has checked in, [connect an agent](/docs/run-on-nixos/#connect-an-agent).
