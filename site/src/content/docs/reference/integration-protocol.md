---
title: Integration protocol
description: Validate a one-shot collector and its saved results offline.
---

Use `vigilo integration check` to test a collector independently of a server,
reporting source or running agent. It reads only the files you specify. It
never executes the collector, resolves credentials or sends results. The
release binary supports offline validation only.

## Check fixtures

From [the examples directory](https://github.com/syedways/vigilo/tree/main/examples/integrations),
check the Bash manifest and two normal exit statuses.

```sh
vigilo integration check --manifest bash/manifest.json
vigilo integration check --manifest bash/manifest.json --exit-status 0
vigilo integration check --manifest bash/manifest.json --exit-status 2
```

The check exits successfully for **valid evidence**, including unhealthy and
unavailable observations. It prints a manifest confirmation or counts by
state and omits identifiers, settings, reasons and measurements. Invalid input
or a read error exits with status 1. Use synthetic fixtures without secrets.

The Bash example tests whether a file is nonempty. To capture its actual
exit status, run it separately with a file of your choice.

```sh
code=0
bash bash/check.sh bash/manifest.json || code=$?
case "$code" in
  0|1) vigilo integration check --manifest bash/manifest.json --exit-status "$code" ;;
  *) echo "Unexpected termination" >&2 ;;
esac
```

For a JSON collector supply both files. Repeat with
`python/out-of-range.json` as the response to see a validation failure.

```sh
vigilo integration check --manifest python/manifest.json \
  --request python/request.json --response python/response.json
```

To produce a fresh response, use Python 3 with `six` installed or build
the standalone package with Nix. It counts the UTF-8 bytes in the request’s
`message` setting and marks an empty message unhealthy. Neither example
requires rebuilding Vigilo.

```sh
nix-build -E 'with import <nixpkgs> {}; callPackage ./python {}'
result/bin/collector < python/request.json > actual.json &&
  vigilo integration check --manifest python/manifest.json \
    --request python/request.json --response actual.json
```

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
For existing producers see the [reporting CLI](/reference/reporting-cli/).
