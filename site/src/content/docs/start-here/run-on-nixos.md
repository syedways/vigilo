---
title: Run on NixOS
slug: docs/run-on-nixos
description: Deploy the Vigilo server and agent with the NixOS flake module.
sidebar:
  order: 2
---

Vigilo's flake provides a NixOS module (`x86_64-linux`) that generates TOML
configuration, validates it with `vigilo config check` during the build, and
runs `vigilo-server` and `vigilo-agent` as isolated, hardened systemd services.

## Add the flake input

Add Vigilo to your flake inputs and include `vigilo.nixosModules.default` in
each host that runs the server or an agent.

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

Provision an admin password file (at least 6 characters, owned by `root:root`,
mode `0600`) outside the Nix store, then enable `services.vigilo.server`:

```nix title="configuration.nix"
services.vigilo.server = {
  enable = true;
  admin.passwordFile = "/run/secrets/vigilo-admin";
  settings.admin.username = "admin";
};
```

The module loads secrets at runtime through systemd's `LoadCredential`, so
passwords and tokens never enter the Nix store. By default, the server listens
on `127.0.0.1:8080` and manages its SQLite database in `/var/lib/vigilo`.

## Connect an agent

Skip this section if you only need HTTP checks.

Generate a 64-character hex token and provision it at
`/run/secrets/vigilo-web-01` (`root:root`, mode `0600`) on both the server and
the monitored host:

```sh
umask 077
openssl rand -hex 32 > vigilo-web-01
```

Register the host on the server:

```nix title="Server configuration"
services.vigilo.server.agents.web-01.tokenFile = "/run/secrets/vigilo-web-01";
```

Enable the agent with the matching machine name:

```nix title="Agent configuration"
services.vigilo.agent = {
  enable = true;
  tokenFile = "/run/secrets/vigilo-web-01";
  settings = {
    name = "web-01";
    server_url = "http://127.0.0.1:8080";
  };
};
```

:::tip[Agents on separate hosts]
The example above runs both roles on one machine over loopback HTTP. For an
agent on another host, point `server_url` at the server's HTTPS origin, either
by configuring [TLS directly in Vigilo](/reference/configuration/#https-directly-from-vigilo)
or placing an HTTPS reverse proxy in front of its loopback listener.
:::

## Deploy and verify

Switch the server host first so registrations are live before agents report:

```sh
sudo nixos-rebuild switch --flake .#my-host
```

Verify the deployment:

- Open <http://127.0.0.1:8080/> on the server host and sign in.
- If you enabled an agent, open **Agents** and confirm the host shows **Online**.
- Check service health with `systemctl status vigilo-server` and
  `systemctl status vigilo-agent`.

## Customize settings

Any key from [All settings](/reference/configuration/#all-settings) works under
`services.vigilo.server.settings` or `services.vigilo.agent.settings`. For
example, to add an HTTP check:

```nix title="configuration.nix"
services.vigilo.server.settings.checks.homepage = {
  url = "https://example.com/";
  interval = "1m";
};
```

For a read-only API client, generate a separate 64-character hex token and set
`services.vigilo.server.readers.dashboard.tokenFile = "/run/secrets/vigilo-dashboard";`.
Restart the server after rotating the token.

Keep secret paths in `admin.passwordFile`, `server.agents.<name>.tokenFile`,
and `agent.tokenFile` rather than setting `password_file`, `token_file`, or
`*_credential` inside `settings`; combining both triggers a module assertion.

## Rotate secrets

Secrets are read at service startup, so restart the affected units after
replacing a file:

- **Admin password**: replace the password file, then run
  `sudo systemctl restart vigilo-server`.
- **Agent token**: replace the token file on both hosts, then restart
  `vigilo-server` and `vigilo-agent`.
