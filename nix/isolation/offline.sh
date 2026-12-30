set -eu
echo private-probe-output
echo private-probe-error >&2
input=/data/backup/index
[ ! -O / ] && [ -O "$input" ] && [ -r "$input" ] && [ ! -w "$input" ] || exit 1
[ ! -e /data/backup/other ] && [ ! -e /run/unit-report-token ] || exit 1
[ ! -e /etc/vigilo ] && [ ! -e /var/lib/vigilo-checks ] || exit 1
[ -s "$input" ]
