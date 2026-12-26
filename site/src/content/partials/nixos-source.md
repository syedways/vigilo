For a new installation, put the following module beside `flake.nix`.
It starts a password-protected server on `127.0.0.1:8080` and a reporter
on the same machine. The plan in `source.nix` supplies both sides.

```nix title="monitoring.nix"
{ config, vigilo, ... }:
let
  plan = vigilo.lib.mkPlan { sources.nas = import ./source.nix; };
in
{
  environment.systemPackages = [ config.services.vigilo.server.package ];
  services.vigilo = {
    server = {
      enable = true;
      admin.passwordFile = "/etc/vigilo/secrets/admin";
      settings.admin.username = "admin";
      inherit (plan) sources;
      settings.checks = plan.checks;
    };
    reporters.nas = plan.reporters.nas;
    checks = plan.scripts.nas;
  };
}
```
