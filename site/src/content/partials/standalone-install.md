Use an x86-64 Linux host with systemd, `/usr/bin/systemd-sysusers` and
`sudo`. These commands assume a fresh installation. Skip the binary
installation if you already have a permanent, administrator-owned
copy of Vigilo. Substitute its absolute path throughout.

With Nix and flakes enabled, install the static binary at a stable path.
Check that the destination is unused first.

```sh
package=$(nix build --no-link --print-out-paths github:syedways/vigilo) &&
  sudo install -D -m 0755 "$package/bin/vigilo" /usr/local/bin/vigilo
```
