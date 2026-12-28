"""Disposable guest only. Seed the packaged schema, then measure the running server."""

import base64
import errno
import hashlib
import json
import math
import os
import shutil
import signal
import sqlite3
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from http.client import HTTPConnection
from pathlib import Path
from tempfile import TemporaryFile
from threading import Barrier

DB = Path("monitor.db")
PROBES = [f"endpoint-{n:02}" for n in range(23)]
LOCAL = [f"script-{n}" for n in range(4)]
RESOURCES = ("host", "filesystem", "network", "disk", "temperature", "systemd")
HOURS = 7 * 24
READER = "cd" * 32
TOKEN = "ab" * 32
ADMIN = "Basic " + base64.b64encode(b"admin:fixture-password").decode()
ADDRESS = "127.0.0.1:18080"
MIB = 1024**2


def now():
    return time.time_ns() // 1_000_000


def elapsed(start):
    return round((time.monotonic() - start) * 1000, 2)


def request(path, credential=ADMIN, data=None, expected=200):
    with closing(HTTPConnection(ADDRESS, timeout=30)) as conn:
        conn.request(
            "GET" if data is None else "POST",
            path,
            data,
            {"Authorization": credential, "Content-Type": "application/json"},
        )
        response = conn.getresponse()
        body = response.read()
        assert response.status == expected, (path, response.status, body[:256])
        return body


def read(path):
    return json.loads(request("/api/v1/" + path))


def wait_for(predicate):
    deadline = time.monotonic() + 45
    while not predicate():
        assert time.monotonic() < deadline, predicate
        time.sleep(0.2)


@contextmanager
def server(path=DB, *, crash=False):
    configure(path)
    with subprocess.Popen(
        ["vigilo", "server", "server.toml"], stdout=subprocess.DEVNULL
    ) as proc:

        def ready():
            assert proc.poll() is None, proc.returncode
            try:
                return read("readiness")["ready"]
            except ConnectionRefusedError:
                return False

        try:
            wait_for(ready)
            yield proc
        finally:
            if crash:
                proc.kill()
            else:
                proc.terminate()
            status = proc.wait(timeout=30)
            assert status == (-signal.SIGKILL if crash else 0), status


def configure(path):
    Path("reporter").write_text(TOKEN)
    Path("reader").write_text(READER)
    Path("admin").write_text("fixture-password")
    config = f"""
[server]
listen = "{ADDRESS}"
storage.path = "{path.absolute()}"
admin.username = "admin"
admin.password_file = "{Path("admin").absolute()}"
readers.monitor.token_file = "{Path("reader").absolute()}"
sources.host.token_file = "{Path("reporter").absolute()}"
incidents.failure_threshold = 1
actions.initial_backoff = "1h"
notifications.test.kind = "webhook"
notifications.test.method = "POST"
notifications.test.url = "http://127.0.0.1:1/unreachable"
"""
    for check in PROBES:
        config += f"""
[server.checks.{check}]
url = "http://{ADDRESS}/healthz"
interval = "30s"
"""
    for check in LOCAL:
        config += f"""
[server.checks.{check}]
kind = "reported"
source = "host"
collector = "script"
interval = "1m"
report_within = "1h"
"""
    for kind in RESOURCES:
        config += f"""
[server.checks.stats-{kind}]
kind = "reported"
source = "host"
collector = "{kind}"
interval = "5m"
report_within = "15m"
"""
    Path("server.toml").write_text(config)


def observation(check, at, run, failed=False):
    return {
        "source": "host",
        "check": check,
        "run_id": run,
        "observed_at_ms": at,
        "collector": "script",
        "outcome": "unhealthy" if failed else "healthy",
        "reason": "failed" if failed else "passed",
        "evidence": None,
    }


def submit(result, expected=204):
    request("/api/v1/report/results", "Bearer " + TOKEN, json.dumps(result), expected)


def footprint(db):
    pages = dict(db.execute("SELECT name, sum(pgsize) FROM dbstat GROUP BY name"))
    indexes = db.execute("SELECT name FROM sqlite_schema WHERE type='index'")
    return {
        "database": DB.stat().st_size,
        "wal": Path("monitor.db-wal").stat().st_size,
        "indexes": sum(pages.get(name, 0) for (name,) in indexes),
        "history": pages["check_results"],
        "runs": pages["reporting_runs"],
        "free": shutil.disk_usage(".").free,
    }


def resource_observations(at, run):
    ticks = at // 100
    epoch = "ab" * 16
    evidence = {
        "host": {
            "epoch": epoch,
            "cpu_busy_ticks": ticks,
            "cpu_total_ticks": 4 * ticks,
            "memory_total_bytes": 4096 * MIB,
            "memory_available_bytes": 1250 * MIB,
            "memory_pressure_milli_percent": 25,
            "load_1_milli": 480,
            "load_5_milli": 310,
            "load_15_milli": 397,
        },
        "filesystem": {
            "total_bytes": 102400 * MIB,
            "available_bytes": 12800 * MIB,
            "total_inodes": 80000,
            "available_inodes": 15000,
            "read_only": False,
            "quota_used_bytes": 900 * MIB,
            "quota_limit_bytes": 1024 * MIB,
        },
        "network": {"epoch": epoch, "received_bytes": 20 * at, "transmitted_bytes": at},
        "disk": {"epoch": epoch, "read_bytes": at, "write_bytes": 2 * at},
        "temperature": {"temperature_millicelsius": 42000},
        "systemd": {
            "load_state": "loaded",
            "active_state": "active",
            "service_type": "simple",
            "result": "success",
            "start_monotonic_us": 1,
            "epoch": epoch,
            "cpu_usage_ms": at // 2,
            "memory_current_bytes": 42 * MIB,
        },
    }
    for kind in RESOURCES:
        yield {
            **observation(f"stats-{kind}", at, run),
            "collector": kind,
            "reason": "active" if kind == "systemd" else "measured",
            "evidence": evidence[kind],
        }


def local_hour(db, at, *, include_resources=False):
    for t in range(at, at + 3600000, 60000):
        # the collector shares one random run ID across checks in a batch.
        run = hashlib.sha256(str(t).encode()).hexdigest()[:26]
        batch = [observation(check, t, run) for check in LOCAL]
        if include_resources and (t - at) % 300000 == 0:
            batch.extend(resource_observations(t, run))
        for report in batch:
            check = report["check"]
            data = json.dumps(report, separators=(",", ":"))
            detail = f"{report['collector']} · {report['reason']} · run {run}"
            db.execute(
                """INSERT INTO check_results
                (check_name,source,checked_at_ms,duration_ms,outcome,detail,result,current_registration)
                VALUES (?,'host',?,0,'up',?,?,1)""",
                (check, t, detail, data),
            )
            db.execute(
                """INSERT INTO reporting_runs
                (check_name,run_id,digest,succeeded_at_ms,local_at_ms)
                VALUES (?,?,?,?,?)""",
                (check, run, hashlib.sha256(data.encode()).digest(), t, t),
            )


def seed(db):
    # group by hour to avoid a week-sized transaction and artificial WAL peak.
    start = now() - HOURS * 3600000
    # the initial server may have already written probe results.
    db.execute("DELETE FROM check_results")
    db.execute("CREATE TEMP TABLE probes(name)")
    db.executemany("INSERT INTO probes VALUES (?)", [(name,) for name in PROBES])
    db.commit()
    db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    result = {"baseline_bytes": footprint(db)}
    for hour in range(HOURS):
        at = start + hour * 3600000
        with db:
            db.execute(
                """
                WITH RECURSIVE ticks(t) AS (VALUES(?) UNION ALL
                  SELECT t+30000 FROM ticks WHERE t+30000 < ?)
                INSERT INTO check_results(check_name,source,checked_at_ms,duration_ms,
                                          outcome,status_code,tls_expires_at_ms)
                SELECT name,'server',t,42,'up',200,t+2592000000 FROM ticks CROSS JOIN probes
            """,
                (at, at + 3600000),
            )
            local_hour(db, at, include_resources=True)
        if hour in (23, HOURS - 1):
            db.execute("PRAGMA wal_checkpoint(PASSIVE)")
            result[f"day_{(hour + 1) // 24}_bytes"] = footprint(db)
    rows = dict(db.execute("SELECT source,count(*) FROM check_results GROUP BY source"))
    assert rows == {"server": 463680, "host": 40320 + 12096}, rows
    result["samples"] = rows
    return result


def aggregate(db):
    # standalone size experiment, never replace history or discard evidence.
    start = time.monotonic()
    db.execute("ATTACH 'buckets.db' AS model")
    with db:
        db.execute("""CREATE TABLE model.buckets(
            name TEXT, slot INTEGER, total INTEGER, failures INTEGER, max_ms INTEGER,
            PRIMARY KEY(name,slot)) WITHOUT ROWID""")
        db.execute("""INSERT INTO model.buckets
            SELECT check_name, checked_at_ms/300000, count(*), sum(outcome='down'), max(duration_ms)
            FROM check_results WHERE source='server' GROUP BY 1,2""")
    duration = elapsed(start)
    assert db.execute("SELECT sum(total) FROM model.buckets").fetchone() == (463680,)
    db.execute("DETACH model")
    return {"elapsed_ms": duration, "bytes": Path("buckets.db").stat().st_size}


def check_resources():
    inventory = read("resources")["resources"]
    assert len(inventory) == len(RESOURCES)
    assert all(item["measurements"] and not item["stale"] for item in inventory)
    host = next(item for item in inventory if item["id"] == "stats-host")
    current = {m["metric"]: m["value"] for m in host["measurements"]}
    assert current["cpu_utilization"] == 25, current
    history = read("resources/stats-host?window=7d")
    assert len(history["observed_at_ms"]) == HOURS
    cpu = next(s for s in history["series"] if s["metric"] == "cpu_utilization")
    assert cpu["values"] == [25] * HOURS, cpu


def workload(db):
    # exercise the live registration and its predecessor in the seeded history.
    submit(list(resource_observations(now(), "current-resources")))
    check_resources()
    # round-trip one seeded result through the server's duplicate detection.
    history = f"checks/{LOCAL[0]}/history?limit=2"
    samples = read(history)["samples"]
    assert len(samples) == 2, samples
    latest = samples[0]
    assert latest["detail"] == f"script · passed · run {latest['result']['run_id']}"
    submit(latest["result"])
    assert read(history)["samples"] == samples

    start_pair = Barrier(2, timeout=30)

    def timed_read(path, key):
        start_pair.wait()
        start = time.monotonic()
        body = read(path)
        end = time.monotonic()
        assert body[key]
        return start, end

    # start a dashboard request alongside each batch, even on a slow guest.
    paths = [
        ("status?view=summary", "checks"),
        (f"checks/{PROBES[0]}/history", "samples"),
        ("resources", "resources"),
        ("resources/stats-host?window=24h", "series"),
    ]
    timings = {path: [] for path, _ in paths}
    timings["four_reports"] = []
    with ThreadPoolExecutor(1) as pool:
        for i, (path, key) in enumerate(paths * 20):
            batch = [observation(check, now(), f"live-{i}") for check in LOCAL]
            reader = pool.submit(timed_read, path, key)
            start_pair.wait()
            start = time.monotonic()
            submit(batch)
            end = time.monotonic()
            read_start, read_end = reader.result()
            if read_start < end and start < read_end:
                timings["four_reports"].append(round((end - start) * 1000, 2))
                timings[path].append(round((read_end - read_start) * 1000, 2))
    assert all(timings.values()), "no overlapping requests for a dashboard endpoint"
    assert db.execute(
        "SELECT count(*) FROM reporting_runs WHERE run_id LIKE 'live-%'"
    ).fetchone() == (len(paths) * 20 * len(LOCAL),)
    return {
        key: {
            "overlapping_requests": len(values),
            "p95": sorted(values)[math.ceil(len(values) * 0.95) - 1],
            "maximum": max(values),
        }
        for key, values in timings.items()
    }


def full_disk(db):
    # probe writes can prune history independently. only a job transaction
    # can expire local run IDs, so use those to check atomic cleanup.
    expired = now() - 8 * 86400000
    with db:
        local_hour(db, expired)
    retry = observation(LOCAL[1], now(), "retry")

    def counts():
        return db.execute(
            """SELECT
            (SELECT count(*) FROM reporting_runs WHERE local_at_ms BETWEEN ? AND ?),
            (SELECT count(*) FROM reporting_runs WHERE run_id='retry')""",
            (expired, expired + 3600000),
        ).fetchone()

    # force the next commit to allocate blocks instead of reusing WAL space.
    assert db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone() == (0, 0, 0)
    with TemporaryFile(dir=".") as file:
        for block in (MIB, os.statvfs(".").f_frsize):
            while True:
                try:
                    os.posix_fallocate(file.fileno(), file.tell(), block)
                    file.seek(block, 1)
                except OSError as exc:
                    if exc.errno != errno.ENOSPC:
                        raise
                    break
        assert shutil.disk_usage(".").free == 0
        wait_for(lambda: read("readiness")["storage"] == "failed")
        assert request("/readyz", "", expected=503) == b"not ready\n"
        request("/healthz", "")
        request("/api/v1/readiness", "Bearer " + READER, expected=403)
        submit(retry, expected=503)
        assert counts() == (240, 0)
    start = time.monotonic()
    submit(retry)
    cleanup = elapsed(start)
    assert counts() == (0, 1)
    assert db.execute(
        "SELECT count(*) FROM check_results WHERE checked_at_ms BETWEEN ? AND ?",
        (expired, expired + 3600000),
    ).fetchone() == (0,)
    samples = read(f"checks/{LOCAL[1]}/history")["samples"]
    assert samples[0]["result"] == retry
    assert samples[0]["detail"] == "script · passed · run retry"
    assert sum(sample["result"] == retry for sample in samples) == 1
    submit(retry)
    assert counts() == (0, 1)
    assert read(f"checks/{LOCAL[1]}/history")["samples"] == samples
    wait_for(lambda: read("readiness")["ready"])
    assert request("/readyz", "") == b"ok\n"
    return cleanup


def downtime():
    cutoff = now() - HOURS * 3600000
    result = {"peak_wal_bytes": 0, "min_free_bytes": shutil.disk_usage(".").free}

    def measure():
        wal = Path("monitor.db-wal").stat().st_size
        free = shutil.disk_usage(".").free
        result["peak_wal_bytes"] = max(result["peak_wal_bytes"], wal)
        result["min_free_bytes"] = min(result["min_free_bytes"], free)

    def backlog(db):
        return db.execute(
            """SELECT (SELECT count(*) FROM check_results WHERE checked_at_ms < ?),
                      (SELECT count(*) FROM reporting_runs WHERE local_at_ms < ?)""",
            (cutoff, cutoff),
        ).fetchone()

    with closing(sqlite3.connect(DB)) as db:
        before = backlog(db)
        assert before[0] > 490000 and before[1] > 39000, before
        result["expired_history_and_runs"] = before

    retry = observation(LOCAL[0], now(), "after-downtime")
    start = time.monotonic()
    with server(crash=True):
        result["startup_ms"] = elapsed(start)
        assert request("/readyz", "") == b"ok\n"
        request("/api/v1/readiness", "Bearer " + READER, expected=403)
        # deadline evaluation at startup adds one new failure.
        deadlines = read(f"checks/{LOCAL[0]}/history")["samples"]
        assert [sample["reason"] for sample in deadlines] == ["missing_report"]
        assert not read("resources/stats-host?window=7d")["series"]
        submit(retry)
        measure()
        with closing(sqlite3.connect(DB)) as db:
            pending = backlog(db)
            assert all(0 < left < total for left, total in zip(pending, before)), (
                pending
            )
            result["before_crash"] = pending
    # reopen with the release binary first, leaving its WAL in place.
    assert Path("monitor.db-wal").stat().st_size > 0
    start = time.monotonic()
    with server(), closing(sqlite3.connect(DB)) as db:
        result["restart_ms"] = elapsed(start)
        measure()
        assert read(f"checks/{LOCAL[0]}/history")["samples"][0]["result"] == retry
        # duplicate reports exercise cleanup without adding new evidence.
        # each commit prunes up to 4096 samples and 256 local fingerprints.
        # bound retries by the backlog after the crash, including resources.
        samples_left, runs_left = backlog(db)
        limit = max(math.ceil(samples_left / 4096), math.ceil(runs_left / 256))
        for attempts in range(1, limit + 1):
            submit(retry)
            measure()
            if (attempts % 10 == 0 or attempts == limit) and backlog(db) == (0, 0):
                break
        else:
            raise AssertionError(backlog(db))
        result["replays"] = attempts
        result["restart_and_drain_ms"] = elapsed(start)
        samples = read(f"checks/{LOCAL[0]}/history")["samples"]
        assert samples[0]["result"] == retry and samples[1:] == deadlines
        assert db.execute("SELECT run_id FROM reporting_runs").fetchall() == [
            ("after-downtime",)
        ]
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
        assert read("readiness")["ready"]
    print(json.dumps({"downtime": result}, indent=2))
    assert result["peak_wal_bytes"] <= 16 * MIB, result


def check_budgets(result):
    # indexes are in the database. the backup includes committed pages still in the WAL.
    database = max(
        result["day_7_bytes"]["database"],
        result["live_bytes"]["database"],
        result["backup_bytes"],
    )
    rss = result["peak_rss_kib"]
    free = result["free_with_backup_bytes"]
    assert database <= 100 * MIB, f"database is {database} bytes, maximum 100 MiB"
    assert rss <= 64 * 1024, f"peak server RSS is {rss} KiB, maximum 64 MiB"
    assert free >= 128 * MIB, f"{free} bytes free after backup, minimum 128 MiB"


def main():
    if (
        Path.cwd() != Path("/state/test")
        or not os.path.ismount("/state")
        or shutil.disk_usage(".").total > 512 * MIB
        or not __debug__
    ):
        raise RuntimeError("requires the disposable state disk and enabled assertions")
    os.umask(0o077)
    if sys.argv[1:] == ["--downtime"]:
        return downtime()
    with open("other-state", "xb") as file:
        os.posix_fallocate(file.fileno(), 0, 128 * MIB)
    # let the release binary migrate the empty database and register all checks.
    with server():
        assert read("readiness")["active_probes"] == len(PROBES)
    with closing(sqlite3.connect(DB)) as db:
        db.execute("PRAGMA foreign_keys=ON")
        result = seed(db)
        result["five_minute_probe_model"] = aggregate(db)
        db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        with server() as proc:
            result["latency_ms"] = workload(db)
            submit(observation(LOCAL[0], now(), "outage", True))
            wait_for(
                lambda: db.execute(
                    "SELECT count(*) FROM notifications WHERE status='pending' AND attempt_count>0"
                ).fetchone()[0]
            )
            result["live_bytes"] = footprint(db)
            with closing(sqlite3.connect("backup.db")) as backup:
                db.backup(backup)
            result["backup_bytes"] = Path("backup.db").stat().st_size
            result["free_with_backup_bytes"] = shutil.disk_usage(".").free
            result["retry_with_cleanup_ms"] = full_disk(db)
            result["peak_rss_kib"] = int(
                Path(f"/proc/{proc.pid}/status")
                .read_text()
                .split("VmHWM:")[1]
                .split()[0]
            )
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    # restore into a fresh path so sidecars from the later generation cannot follow.
    shutil.copyfile("backup.db", "restored.db")
    with server(Path("restored.db")), closing(sqlite3.connect("restored.db")) as db:
        result["free_with_restore_bytes"] = shutil.disk_usage(".").free
        check_resources()
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
        assert db.execute(
            "SELECT count(*) FROM reporting_runs WHERE run_id='retry'"
        ).fetchone() == (0,)
        sample = read(f"checks/{LOCAL[0]}/history")["samples"][0]
        assert sample["result"]["run_id"] == "outage"
        assert read("incidents")["incidents"][0]["state"] == "firing"
        assert read("notifications")["notifications"][0]["status"] == "pending"
    print(json.dumps(result, indent=2))
    check_budgets(result)


if __name__ == "__main__":
    main()
