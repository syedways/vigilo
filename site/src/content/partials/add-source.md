Only follow this section if `nas` is already reporting. Keep your
credentials, server and existing plan. Skip the fresh installation
steps below. On NixOS, copy just the new check or job from the
`source.nix` example below into the existing plan and rebuild.

On standalone Linux, copy just the new check or job table from the
`source.toml` example below into
`/etc/vigilo/source.toml`. Keep the others in place. Applying a plan
that omits earlier entries can remove their timers or hooks.

```sh
plan=/etc/vigilo/source.toml
sudo /usr/local/bin/vigilo config export "$plan"
sudo /usr/local/bin/vigilo config systemd "$plan"
```

Copy only the new `[server.checks.…]` table into your server file.
If the preview shows no unexpected removals, validate the server file
and apply the combined plan. These commands assume the paths and
service names below. Start the timers listed for your installation.

```sh
sudo /usr/local/bin/vigilo config check /etc/vigilo/server.toml &&
  sudo systemctl restart vigilo-server.service &&
  sudo /usr/local/bin/vigilo config systemd --apply "$plan" &&
  sudo systemctl daemon-reload
```
