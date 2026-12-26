Use this section for an existing NixOS plan or a standalone
`/etc/vigilo/source.toml` for `nas`. Keep your server, credentials and
other checks. Skip the fresh installation steps below.

**If a standalone script already uses `nas`**, stop here. Its installed
`check.toml` needs a dedicated source. Applying a different plan under
the same ID can remove its timer. Use a separate source ID and token
for other checks, or try the fresh installation on a different host.

On **NixOS**, copy just the new check or job from the `source.nix`
example below into the existing plan and rebuild.

On **standalone Linux**, copy just the new check or job table from the
`source.toml` example below into your existing `/etc/vigilo/source.toml`.
Omitting earlier entries can remove their timers or hooks.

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
