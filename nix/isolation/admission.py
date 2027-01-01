"""Exercise the release CLI, installed checks and launch refusal paths."""

import subprocess
import time
from pathlib import Path

from guest import attempt, check, command, journal, prepare, release

prepare()
command(release, "run", "probe", "ok", "production", success=False)
command(release, "helper", "invalid", success=False)
assert not journal.exists()
for name, flags in (
    ("bash", ["--exit-status", "0"]),
    ("python", ["--response", "/etc/python/response.json"]),
):
    output = command(
        release,
        "integration",
        "check",
        "--config",
        f"/etc/{name}/checks.toml",
        *flags,
    )
    assert output.strip() == "valid results: 1 healthy, 0 unhealthy, 0 unavailable"
unhealthy = command(
    release,
    "integration",
    "check",
    "--manifest",
    "/etc/probe/manifest.json",
    "--exit-status",
    "23",
)
assert unhealthy.strip() == "valid results: 0 healthy, 1 unhealthy, 0 unavailable"

command("sysctl", "-w", "vm.panic_on_oom=2")
check("incompatible", "refused")
assert Path("/proc/sys/vm/panic_on_oom").read_text().strip() == "2"
command("sysctl", "-w", "vm.panic_on_oom=0")
for script in ("installed", "units"):
    started = time.monotonic()
    subprocess.run(["python", "-u", f"/etc/isolation/{script}.py"], timeout=120, check=True)
    print(script, f"completed in {time.monotonic() - started:.2f}s")
check("bash", name="bash")
check("python", name="python")
check("malformed-json", "invalid", name="python")
check("missing-json", "invalid", name="python")
check("failed-json", "invalid", 23, name="python")
started = time.monotonic()
for fault in (
    "silent",
    "empty",
    "malformed",
    "oversize",
    "duplicate",
    "version",
    "stale",
    "limits",
    "device",
    "user",
    "extra-mount",
    "undeclared",
    "privileges",
    "revoked",
    "ineligible",
    "revised",
):
    check(fault, "refused")
print("refusal checks", f"completed in {time.monotonic() - started:.2f}s")
# a silent helper has a one-second budget. an explicit setup failure
# should return promptly even with the normal thirty-second task budget.
for scenario, expected in (("short-silent", "timeout"), ("socket-error", "refused")):
    started = time.monotonic()
    check(scenario, expected)
    elapsed = time.monotonic() - started
    assert elapsed < 4, (scenario, elapsed)
    print(scenario, f"completed in {elapsed:.2f}s")
    assert attempt(scenario)["launch"] == "reserved"
