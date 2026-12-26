For a fresh host, generate a random admin password and an independent
source token. Keep both outside the flake and the Nix store. Skip this
step if the two secrets already exist.

```sh
package=$(nix build --no-link --print-out-paths github:syedways/vigilo)
sudo install -d -m 0700 /etc/vigilo/secrets
sudo "$package/bin/vigilo" token create /etc/vigilo/secrets/admin
sudo "$package/bin/vigilo" token create /etc/vigilo/secrets/nas
```

In a Git-backed flake, run `git add monitoring.nix source.nix` so Nix can
see both new files. Apply the configuration on the host.

```sh
sudo nixos-rebuild switch --flake .#my-host
systemctl is-active vigilo-server.service vigilo-deliver-nas.timer
```

Expect `active` for both. If startup fails, check
`sudo journalctl -u vigilo-server -b -n 30` and the secret paths.
