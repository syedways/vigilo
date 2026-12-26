This setup runs the server and the reporting source `nas` on one host.
Reserve `127.0.0.1:8080` and the new paths below. The server runs under
its own systemd account. Only the server and delivery service need the
source token.

Create a private directory and generate two independent secrets. Use the
first as a random admin password. The second authenticates reports.

```sh
sudo install -d -m 0700 /etc/vigilo/secrets
sudo /usr/local/bin/vigilo token create /etc/vigilo/secrets/admin
sudo /usr/local/bin/vigilo token create /etc/vigilo/secrets/nas
```
