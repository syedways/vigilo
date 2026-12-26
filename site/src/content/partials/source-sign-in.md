On the host, open [the dashboard](http://127.0.0.1:8080/). For a remote
host, run `ssh -N -L 8081:127.0.0.1:8080 my-host` on your workstation,
replacing `my-host` with your SSH destination. Keep the tunnel open and
use [the forwarded dashboard](http://127.0.0.1:8081/).

Sign in as `admin`. Read the password on the host with
`sudo cat /etc/vigilo/secrets/admin` in a private terminal.
