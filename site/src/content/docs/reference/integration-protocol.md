---
title: Script checks and collectors
description: Define a check by command, test a script offline, or publish a reusable collector.
---

Start with a [built-in check](/reference/local-checks/) for file freshness,
mounts or systemd units. For example, check whether a backup index exists and
was updated in the past day.

```sh
vigilo check file --expect present --max-age 24h /data/backup/index
```

For a job that already knows its outcome, use the
[reporting CLI](/reference/reporting-cli/) when the job finishes.

## Check a script by exit status

When you need a different condition, give the program a name and an argument
list in a separate file. A script that already checks the backup needs only
its command.

```toml title="checks.toml"
[checks.backup]
command = ["/bin/check-backup", "--verify"]
```

```sh
vigilo config check checks.toml
vigilo integration check --config checks.toml --exit-status 0
vigilo integration check --exit-status 2
```

A **normal exit** of 0 means healthy. Statuses 1–255 mean unhealthy. The
output key is the check name. You can try a known status without a config
file. Only supply a status from a confirmed normal exit. A shell can turn a
signal or launch failure into a number in the same range.

Both validation commands work offline. They never run the program, inspect
declared inputs, resolve credentials or send results. They exit successfully
for valid declarations or evidence, including unhealthy and unavailable
results. `integration check` prints only a confirmation or counts by state.
Invalid input or a read error exits with status 1.

### Declare inputs and timing

For example, the [Bash check](https://github.com/syedways/vigilo/tree/main/examples/integrations/bash)
uses `[[ -s "$1" ]]` to test that the backup index is nonempty. The
interpreter and script belong to the check's runtime. Declare the index
as a separate input.

```toml title="checks.toml"
[checks.nonempty]
command = ["/bin/bash", "/bin/check.sh", "/data/backup/index"]
read_only_paths = ["/data/backup/index"]
interval = "5m"
timeout = "10s"
```

- Use 1–64 lowercase ASCII letters, digits, hyphens or underscores for each
  check name, starting with a letter or digit. With multiple checks in one
  file, pass `--check NAME` to either integration command.
- Use a clean absolute path for the program. Each following string is a
  literal argument. Vigilo performs no shell expansion.
- `interval` defaults to `5m` and `timeout` to `10s`. Use a positive integer
  without leading zeros and one unit, `s`, `m` or `h`. The timeout must fit
  within the interval.
- `read_only_paths` defaults to an empty list. Declare up to 16 individual
  files. Use clean absolute paths without repeated separators, trailing
  slashes, `.` or `..` components. Inputs cannot duplicate or contain one
  another or overlap the program or a reserved location.

Reserved locations include `/bin`, `/dev`, `/etc`, `/grant`, `/helper`,
`/nix`, `/proc`, `/root`, `/run`, `/scratch`, `/sys`, `/tmp`,
`/var/lib/vigilo` and `/var/lib/vigilo-checks`. Validation checks the path
spelling only. It cannot establish whether a file exists or is safe to grant.

## Return structured results

Declare `outputs` when a script returns several observations or measurements.
This selects the JSON protocol. Each output has a table of measurements.
Use `outputs.ready = {}` for a state alone. The example below declares one
output named `size` with a measurement named `length`.

```toml title="checks.toml"
[checks.sample]
command = ["/bin/collector"]
settings.message = "sample"
outputs.size.length = { type = "integer", unit = "bytes", min = 0, max = 65536 }
```

Vigilo uses the check name as the instance, includes every output in sorted
order and generates the request. Optional `settings` values are strings.
**Keep secrets out of settings and arguments.** The request command writes
the settings to standard output.

From [the examples directory](https://github.com/syedways/vigilo/tree/main/examples/integrations),
build the Python example with its own `six` dependency. The script counts
the UTF-8 bytes in the message and marks an empty message unhealthy.
This Bash pipeline invokes the example program directly on your machine.
Use only trusted test programs and synthetic inputs.

```bash
nix-build -E 'with import <nixpkgs> {}; callPackage ./python {}'
set -o pipefail
vigilo integration request --config python/checks.toml |
  result/bin/collector |
  vigilo integration check --config python/checks.toml --response -
```

Test a complete response with every declared measurement. Even if the
request fits and each map has at most 64 entries, the full JSON response
can exceed the 64 KiB limit, which includes whitespace.

Use `--response PATH` to check saved output. The validator checks the JSON
alone. Also check the pipeline's exit status to detect a failed program
that still printed valid JSON.

## Package a collector

A reusable package can ship a manifest declaring its own output contract.
The [Python package](https://github.com/syedways/vigilo/tree/main/examples/integrations/python)
exposes `collector.check` when imported as `collector` in Nix. It includes
the command, runtime dependency, sample settings and output declarations
derived from its manifest. The operator can use that declaration directly.

As a package author, validate the manifest on its own or supply a saved
request and response together. Replace `response.json` with
`out-of-range.json` to check that the invalid length fails validation.

```sh
vigilo integration check --manifest python/manifest.json
vigilo integration check --manifest python/manifest.json \
  --request python/request.json --response python/response.json
```

For a package declaring `exit-status`, use `--manifest PATH --exit-status N`.
Choose one source of declarations, either `--manifest` or `--config`.

## Protocol 1

The collector protocol is versioned independently of the monitoring and
reporting APIs. Each file holds one UTF-8 JSON object of at most 65,536 bytes
including whitespace. Reject duplicate keys at any depth, unknown fields,
trailing data and nulls. IDs use 1–128 lowercase ASCII letters, digits,
hyphens or underscores. Lists and maps of IDs contain at most 64 distinct
entries. Serialize integers as decimal digits with an optional minus sign.

The JSON Schemas describe individual documents. Also use the command to
check byte limits, duplicate fields, version compatibility, range order and
relationships across documents.

### [Manifest](/integration/v1/manifest.json)

`id` is a namespace and name separated by a period. `protocol.min` and
`protocol.max` are inclusive positive versions and must include 1.
`credentials` lists required slot IDs only. Supplying a credential grants the
collector access to its entire value. Keep secrets out of request settings.

`outputs` maps one to 64 output IDs to declarations. Each declaration has a
`measurements` map, empty when there are none. Each measurement specifies
its `type`, a `unit` ID and inclusive `min` and `max`. Use `integer` for
exact whole values from −9007199254740991 to 9007199254740991 and `number`
for finite binary64 values. Use the same type for both bounds and readings.

- `exit-status` requires one output with no measurements. A normal exit of 0
  means healthy. Normal exits 1 through 255 mean unhealthy. There are no JSON
  messages in this mode.
- `json` requires a request on standard input, a normal exit of 0 and a
  response on standard output. Reserve standard error for local diagnostics.

A timeout, signal, launch failure or invalid response supplies no valid
observation. Only use `--exit-status` for a confirmed normal exit. A shell
may translate a signal into a number in the same range.

### [Request](/integration/v1/request.json)

Send `protocol` 1, a local `instance` ID, a `settings` map of IDs to strings
and an `outputs` list naming each declared output exactly once.

### [Response](/integration/v1/response.json)

Return `protocol` 1 and a `results` map covering exactly those outputs.
Each result may include a short `reason` ID. For a `state` of `healthy`
or `unhealthy`, include every declared measurement exactly once in
`measurements`. Use an empty object when there are none. Use `unavailable`
without `measurements` when the collector cannot observe that output.
A missing key invalidates the entire response.

The operator owns the source, check mapping, timing and reporting credentials.
