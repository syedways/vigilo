Validate the plan and preview the changes. Stop if you see unexpected
removals. Applying a plan replaces the units for that source.

```sh
sudo /usr/local/bin/vigilo config check "$plan"
sudo /usr/local/bin/vigilo config systemd "$plan"
```

On this **new installation only**, export the check definitions to a new
server configuration. The shell's `-C` option protects an existing
`/etc/vigilo/server.toml` from being overwritten. Stop if the file
already exists. The server gets the IDs and deadlines. The local unit
names stay on the source.

```sh
sudo sh -C -c '/usr/local/bin/vigilo config export "$1" > /etc/vigilo/server.toml' sh "$plan" &&
  sudo tee -a /etc/vigilo/server.toml <<'TOML'

[server.admin]
username = "admin"
password_credential = "admin"

[server.sources.nas]
token_credential = "nas"
TOML
sudo /usr/local/bin/vigilo config check /etc/vigilo/server.toml
```

Save this unit with `sudo -e /etc/systemd/system/vigilo-server.service`.
Systemd gives the server a private state directory and loads both secrets
at startup.

```ini title="/etc/systemd/system/vigilo-server.service"
[Unit]
Description=Vigilo monitoring server

[Service]
DynamicUser=yes
StateDirectory=vigilo
StateDirectoryMode=0700
LoadCredential=admin:/etc/vigilo/secrets/admin
LoadCredential=nas:/etc/vigilo/secrets/nas
ExecStart=/usr/local/bin/vigilo server /etc/vigilo/server.toml
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

Install the reporting units, reload systemd and start the server. A second
preview should print `[]`. The server starts counting deadlines now.

```sh
sudo /usr/local/bin/vigilo config systemd --apply "$plan"
sudo systemctl daemon-reload
sudo /usr/local/bin/vigilo config systemd "$plan"
sudo systemctl enable --now vigilo-server.service
systemctl is-active vigilo-server.service
```

Expect `active`. If the server exits, check
`sudo journalctl -u vigilo-server -b -n 30` for a busy port or an unreadable
configuration or credential. Fix the cause and restart the service.
