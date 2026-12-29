import { describe, expect, it } from "bun:test";
import {
  type CheckDetail, type CheckInfo, type HistorySample, type Sample, type StatusSnapshot, UNGROUPED_KEY,
  checkOutcomeLabel, checkOutcomeTone, configuredGroups, filterAgents, filterChecks,
  formatDurationMs, formatExpectedStatus, formatTlsExpiry, formatUptime, historyFor, inventoryRows,
  isAgentList, isDetail, isStatus, kindLabel, reasonLabel, safeHttpUrl,
} from "../../web/model";
import { isGauge, isReport } from "../../web/report";
import { nonnegative, record, timestamp } from "../../web/guards";
import {
  createLoader, currentUptimeMs, deriveConnectionState, freezeUptimeClock,
  nextBackoffMs, selectStatusMessage, syncUptimeClock,
} from "../../web/connection";
import {
  buildAvailabilitySlots, buildLatencySeries, latencyStats, mergeHistorySamples, niceScaleMax, summarizeSamples,
} from "../../web/history";
import { policy, reportedPolicy, sampleDefaults, server } from "./fixtures";
import { api, db, inventory, now, queue } from "./inventory";

describe("Monitoring responses", () => {
  it("distinguishes objects, safe counters and signed dates at their limits", () => {
    expect(record({})).toBe(true);
    expect(record(null)).toBe(false);
    expect(record([])).toBe(false);
    expect(nonnegative(0)).toBe(true);
    expect(nonnegative(Number.MAX_SAFE_INTEGER)).toBe(true);
    for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) expect(nonnegative(value)).toBe(false);
    for (const sign of [-1, 1]) {
      expect(timestamp(sign * 8.64e15)).toBe(true);
      expect(timestamp(sign * (8.64e15 + 1))).toBe(false);
    }
  });

  it("rejects resource totals that cannot come from the reported inventory", () => {
    const resources = { total: 1, current: 0, highest_load_1m: null, least_free_percent: null, largest_cgroup_bytes: null };
    expect(isStatus({ ...inventory, resources })).toBe(false);
    const checks = [{ ...queue, kind: "reported" }];
    expect(isStatus({ ...inventory, checks, resources })).toBe(true);
    expect(isStatus({ ...inventory, checks, resources: { ...resources, current: 1 } })).toBe(false);
  });

  it("accepts threshold gauges only for their declared collector", () => {
    for (const [scope, name] of [
      ["host", "load_1_milli"], ["host", "memory_pressure_milli_percent"],
      ["filesystem", "available_bytes"], ["filesystem", "available_inodes"],
      ["filesystem", "quota_limit_bytes"], ["filesystem", "read_only"],
      ["temperature", "temperature_millicelsius"], ["systemd", "memory_current_bytes"],
    ] as const) {
      expect(isGauge(scope, name)).toBe(true);
      expect(isGauge("network", name)).toBe(false);
    }
    expect(isGauge("host", "cpu_busy_ticks")).toBe(false);
    expect(isGauge("host", "available_bytes")).toBe(false);
    expect(isGauge("disk", "read_bytes")).toBe(false);
    expect(isGauge("network", "received_bytes")).toBe(false);
    expect(isGauge("systemd", "cpu_usage_ms")).toBe(false);
    expect(isGauge("file", "available_bytes")).toBe(false);
  });

  function reading(collector: string, evidence: unknown) {
    const result = {
      source: "nas", check: "sample", run_id: "run", observed_at_ms: 1, outcome: "healthy",
      collector, reason: collector === "systemd" ? "active" : "measured", evidence,
    };
    return isReport(result, result.source, result.check);
  }

  it("validates filesystem capacity pairs without dropping false or zero", () => {
    const fs = { total_bytes: 12, available_bytes: 0, read_only: false };
    expect(reading("filesystem", fs)).toBe(true);
    expect(reading("filesystem", {
      ...fs, total_inodes: 1, available_inodes: 0, quota_used_bytes: 0, quota_limit_bytes: 0,
    })).toBe(true);
    for (const patch of [
      { available_bytes: 13 }, { read_only: 0 }, { available_inodes: 0 }, { total_inodes: 1 },
      { total_inodes: 1, available_inodes: 2 }, { quota_limit_bytes: 0 }, { load_1_milli: 0 },
    ]) {
      expect(reading("filesystem", { ...fs, ...patch }), JSON.stringify(patch)).toBe(false);
    }
    expect(reading("disk", fs)).toBe(false);
  });

  it("requires device epochs and accepts service epochs only with CPU evidence", () => {
    const epoch = "ab".repeat(16);
    const disk = { read_bytes: 0, write_bytes: 1 };
    expect(reading("disk", { ...disk, epoch })).toBe(true);
    expect(reading("disk", disk)).toBe(false);
    expect(reading("network", { ...disk, epoch })).toBe(false);
    const service = {
      load_state: "loaded", active_state: "active", service_type: "simple", result: "success", start_monotonic_us: 1,
    };
    expect(reading("systemd", { ...service, epoch })).toBe(false);
    expect(reading("systemd", { ...service, cpu_usage_ms: 0, epoch })).toBe(true);
    for (const invalid of [epoch.slice(1), epoch.toUpperCase(), "g".repeat(32)]) {
      expect(reading("disk", { ...disk, epoch: invalid })).toBe(false);
      expect(reading("systemd", { ...service, cpu_usage_ms: 0, epoch: invalid })).toBe(false);
    }
  });

  it("requires strictly increasing ASCII check IDs and agent names", () => {
    const status = { captured_at_ms: 10, server, checks: [], agents: [] };
    for (const [ids, valid] of [
      [[], true], [["-", "0", "_", "a", "aa", "z"], true], [["a", "a"], false], [["z", "a"], false],
    ] as const) {
      const checks = ids.map(id => ({ id, name: "DB", kind: "tcp", group: null, link: null, stale: false, latest: null }));
      const agents = ids.map(name => ({ name, online: false, last_contact_ms: null }));
      expect(isStatus({ ...status, checks })).toBe(valid);
      expect(isStatus({ ...status, agents })).toBe(valid);
    }
  });

  it("checks startup grace at millisecond boundaries", () => {
    const status = { captured_at_ms: 2000, server, checks: [], agents: [] };
    // the server can cross the deadline within the millisecond the API reports.
    for (const [uptime_ms, startup_grace_ms, in_startup_grace, valid] of [
      [9, 10, true, true], [9, 10, false, false],
      [10, 10, true, true], [10, 10, false, true],
      [11, 10, true, false], [11, 10, false, true],
      [0, 0, true, true], [0, 0, false, true],
    ] as const) {
      const info = { started_at_ms: 0, uptime_ms, startup_grace_ms, in_startup_grace };
      expect(isStatus({ ...status, server: info })).toBe(valid);
    }
    // uptime uses the monotonic clock even when the wall clock moved backward.
    expect(isStatus({ ...status, server: { ...server, started_at_ms: 3000 } })).toBe(true);
  });

  it("requires server capture time and checks heartbeat ages across clock rollback", () => {
    expect(isAgentList({ agents: [] })).toBe(false);
    expect(isAgentList({ captured_at_ms: 0.5, agents: [] })).toBe(false);
    for (const [last_contact_ms, online, valid] of [
      [2001, true, false], [2001, false, true], [2000, true, true], [2000, false, true],
      [1999, true, true], [1999, false, false], [1001, false, false], [1000, false, true], [1000, true, true],
    ] as const) {
      const list = { captured_at_ms: 2000, agents: [{ name: "host", last_contact_ms, online }] };
      expect(isAgentList(list)).toBe(valid);
      expect(isStatus({ ...list, server, checks: [] })).toBe(valid);
    }
  });

  const maxDuration = 9_223_372_036_854;
  const sample = {
    ...sampleDefaults, source: "server", checked_at_ms: 1, duration_ms: 2, outcome: "up",
  } satisfies Sample;
  const tcp = {
    id: "db", name: "DB", group: null, link: null, kind: "tcp", stale: true, latest: sample,
    ...policy, interval_ms: 1000, timeout_ms: 2, expected_status: null, follow_redirects: null,
  } satisfies CheckDetail;
  const snapshot = { captured_at_ms: 10, server, checks: [tcp], agents: [] } satisfies StatusSnapshot;
  const history = (item: object) => historyFor("db")({ samples: [{ ...item, id: 1 }], next_cursor: null, retained_since_ms: 0 });

  it("accepts only distinct positive history IDs in decreasing order, independent of observation time", () => {
    const accepts = (...ids: unknown[]) => historyFor("db")({
      samples: ids.map((id, i) => ({ ...sample, id, checked_at_ms: i + 1 })), next_cursor: null, retained_since_ms: 0,
    });
    const page = Array.from({ length: 100 }, (_, i) => 101 - i);
    expect(accepts(...page)).toBe(true);
    expect(accepts(...page, 1)).toBe(false);
    expect(accepts(8, 5, 1)).toBe(true);
    expect(accepts(8, 8)).toBe(false);
    expect(accepts(8, 5, 6)).toBe(false);
    for (const bad of [0, -1, 1.5, "2", null, undefined, Number.MAX_SAFE_INTEGER + 1]) expect(accepts(bad)).toBe(false);
  });

  it("requires ordered, nested availability windows with matching time totals and uptime", () => {
    const day = 86_400_000;
    const windows = policy.availability.windows.map(({ days }) => ({
      days, up_ms: 8, down_ms: 1, unknown_ms: days * day - 9, uptime_percent: 800 / 9,
    }));
    const valid = (rows: unknown, captured_at_ms = 0) =>
      isDetail({ ...tcp, availability: { captured_at_ms, windows: rows } });
    expect(valid(windows)).toBe(true);
    expect(valid(windows, Number.NaN)).toBe(false);
    expect(isDetail({ ...tcp, availability: null })).toBe(false);
    expect(isDetail({ ...tcp, ...reportedPolicy, kind: "reported", timeout_ms: 0, latest: null,
      availability: tcp.availability })).toBe(false);
    for (const rows of [null, [], windows.slice(1), windows.toReversed(), [...windows, null]]) {
      expect(valid(rows)).toBe(false);
    }
    for (const patch of [
      { up_ms: 0 }, { down_ms: -1 }, { unknown_ms: day }, { uptime_percent: 88.9 }, { uptime_percent: null },
      { up_ms: 0, down_ms: 0, unknown_ms: 7 * day, uptime_percent: 0 },
      { up_ms: 9, down_ms: 0, uptime_percent: 100 },
      { up_ms: 7, down_ms: 2, uptime_percent: 700 / 9 },
      { up_ms: 7 * day - 1, down_ms: 1, unknown_ms: 0, uptime_percent: 100 * (7 * day - 1) / (7 * day) },
    ]) {
      expect(valid([windows[0], { ...windows[1], ...patch }, windows[2]]), JSON.stringify(patch)).toBe(false);
    }
  });

  it("validates thresholds, dependencies and the bounds on probe times and statuses", () => {
    expect(history(sample)).toBe(true);
    expect(history({ ...sample, duration_ms: -1 })).toBe(false);
    expect(history({ ...sample, status_code: 1000 })).toBe(false);
    expect(history({ ...sample, checked_at_ms: 9e15 })).toBe(false);
    expect(history({ ...sample, reason: "timeout" })).toBe(false);
    expect(history({ ...sample, outcome: "down", reason: "unknown" })).toBe(false);
    expect(isDetail(tcp)).toBe(true);
    for (const invalid of [
      { failure_threshold: 1001 }, { recovery_threshold: 0 }, { reminder_interval_ms: 999 },
      { depends_on: ["db"] }, { depends_on: ["abc", "abc"] }, { depends_on: ["z", "a"] },
      { source: "host" }, { report_within_ms: 1000 }, { success_within_ms: 1000 },
    ]) expect(isDetail({ ...tcp, ...invalid })).toBe(false);
    expect(isDetail({ ...tcp, timeout_ms: -1 })).toBe(false);
    expect(isDetail({ ...tcp, interval_ms: maxDuration, timeout_ms: maxDuration })).toBe(true);
    expect(isDetail({ ...tcp, interval_ms: maxDuration + 1 })).toBe(false);
    expect(isDetail({ ...tcp, timeout_ms: maxDuration + 1 })).toBe(false);
    expect(history({ ...sample, duration_ms: maxDuration })).toBe(true);
    const http = { ...tcp, kind: "http", latest: { ...sample, status_code: 200 }, follow_redirects: false };
    expect(isDetail({ ...http, expected_status: [200, 204] })).toBe(true);
    for (const expected_status of [[], [99], [600], [200, 200], [204, 200]]) {
      expect(isDetail({ ...http, expected_status })).toBe(false);
    }
    expect(isDetail({ ...tcp, timeout_ms: 0 })).toBe(false);
    expect(isDetail({ ...tcp, follow_redirects: true })).toBe(false);
  });

  it("accepts the check ID as the name and rejects an empty name", () => {
    for (const [name, valid] of [[tcp.id, true], ["", false]] as const) {
      const check = { ...tcp, name };
      expect(isStatus({ ...snapshot, checks: [check] })).toBe(valid);
      expect(isDetail(check)).toBe(valid);
    }
  });

  it("uses the same raw limits for measured values and alert thresholds", () => {
    const reported = { ...tcp, ...reportedPolicy, kind: "reported", timeout_ms: 0, latest: null };
    const host = {
      epoch: "ab".repeat(16), cpu_busy_ticks: 0, cpu_total_ticks: 1, memory_total_bytes: 1, memory_available_bytes: 0,
      load_1_milli: 0, load_5_milli: 0, load_15_milli: 0,
    };
    for (const [collector, measurement, data, min, max] of [
      ["host", "memory_pressure_milli_percent", host, 0, 100000],
      ["temperature", "temperature_millicelsius", {}, -273150, 1000000],
    ] as const) {
      for (const value of [min - 1, min, 0.5, max, max + 1]) {
        const valid = value === min || value === max;
        const alert_policy = { name: "limit", collector, measurement, above: value, clear_at: min, sustain_ms: 0 };
        expect(reading(collector, { ...data, [measurement]: value })).toBe(valid);
        expect(isDetail({ ...reported, alert_policy })).toBe(valid);
      }
    }
  });

  it("checks alert variants against the registered input and timing", () => {
    const http = { ...tcp, kind: "http", follow_redirects: false };
    const contact = { ...tcp, kind: "agent", availability: null, timeout_ms: 0, latest: null };
    const reported = { ...tcp, ...reportedPolicy, kind: "reported", timeout_ms: 0, latest: null };
    const cert = { name: "expiry", certificate_within_ms: 1000 };
    const silence = { name: "heartbeat", agent: "host", silent_after_ms: 1000 };
    const age = { name: "daily", success_within_ms: 2000 };
    const memory = { name: "pressure", measurement: "memory_current_bytes", collector: "systemd", above: 100, clear_at: 0, sustain_ms: 0 };
    expect(isDetail({ ...http, alert_policy: cert })).toBe(true);
    expect(isDetail({ ...contact, alert_policy: silence })).toBe(true);
    const timing = { captured_at_ms: 2100, last_success_at_ms: null, success_due_at_ms: 2100, report_due_at_ms: 180100 };
    const job = { ...reported, success_within_ms: 2000, alert_policy: age, job_timing: timing };
    expect(isDetail(job)).toBe(true);
    const deadline = { ...sampleDefaults, source: "host", checked_at_ms: 2100, duration_ms: 0, outcome: "down", reason: "stale_success" };
    for (const report_due_at_ms of [180099, 180100, 180101]) {
      const job_timing = { ...timing, last_success_at_ms: 100, report_due_at_ms };
      expect(isDetail({ ...job, latest: deadline, job_timing })).toBe(report_due_at_ms >= 180100);
    }
    expect(isDetail({ ...reported, alert_policy: memory })).toBe(true);
    for (const invalid of [
      { ...tcp, alert_policy: cert }, { ...http, alert_policy: { ...cert, above: 1 } }, contact,
      { ...contact, alert_policy: { ...silence, silent_after_ms: 999 } },
      { ...contact, alert_policy: silence, latest: sample },
      { ...contact, alert_policy: silence, availability: policy.availability },
      { ...reported, alert_policy: age, success_within_ms: 1000 },
      { ...reported, job_timing: timing }, { ...job, job_timing: undefined },
      { ...job, job_timing: { ...timing, captured_at_ms: 2099 } },
      { ...job, stale: false }, { ...job, job_timing: { ...timing, last_success_at_ms: 101 } },
      { ...job, job_timing: { ...timing, last_success_at_ms: 100 } },
      { ...job, job_timing: { ...timing, report_due_at_ms: 180101 } },
      { ...job, job_timing: { ...timing, report_due_at_ms: null } },
      { ...reported, alert_policy: { ...memory, below: 1 } },
      { ...reported, alert_policy: { ...memory, collector: "file" } },
      { ...reported, alert_policy: { ...memory, measurement: "unregistered" } },
      { ...reported, alert_policy: { ...memory, collector: "filesystem", measurement: "read_only" } },
      { ...reported, alert_policy: { ...memory, clear_at: 101 } },
      { ...reported, alert_policy: { ...memory, sustain_ms: -1 } },
    ]) expect(isDetail(invalid)).toBe(false);
    expect(history({ ...sample, outcome: "down", reason: "certificate_expiring" })).toBe(false);
  });

  it("accepts summaries for status and requires complete samples for details and history", () => {
    expect(isStatus(snapshot)).toBe(true);
    const { detail, tls_expires_at_ms, ...summary } = sample;
    const compact = { ...tcp, latest: summary };
    expect(isStatus({ ...snapshot, checks: [compact] })).toBe(true);
    expect(isDetail(compact)).toBe(false);
    expect(history(summary)).toBe(false);
    for (const latest of [
      { ...summary, source: "host" }, { ...summary, source: "" },
      { ...summary, checked_at_ms: null }, { ...summary, duration_ms: -1 },
      { ...summary, reason: "timeout" }, { ...summary, outcome: "down" },
      { ...summary, outcome: "down", reason: "unknown" }, { ...summary, status_code: 1000 },
    ]) expect(isStatus({ ...snapshot, checks: [{ ...tcp, latest }] })).toBe(false);
  });

  it("keeps recorded HTTP codes distinct from accepted response codes across probe changes", () => {
    for (const [status_code, accepted, recorded] of [
      [99, false, false], [100, true, true], [599, true, true], [600, false, true],
      [999, false, true], [1000, false, false], [200.5, false, false],
    ] as const) {
      for (const [latest, valid] of [
        [{ ...sample, status_code }, accepted],
        [{ ...sample, status_code, outcome: "down", reason: "unexpected_response" }, recorded],
      ] as const) {
        expect(isStatus({ ...snapshot, checks: [{ ...tcp, latest }] })).toBe(valid);
        expect(isDetail({ ...tcp, latest })).toBe(valid);
        expect(history(latest)).toBe(valid);
      }
    }
    // a retained HTTP sample can be latest after the probe changes to TCP.
    const http = { ...sample, status_code: 200, tls_expires_at_ms: 42 };
    expect(isDetail({ ...tcp, latest: http })).toBe(true);
    expect(history(http)).toBe(true);
  });

  it("keeps reported results and probe evidence consistent with the source", () => {
    const result = { check: "db", source: "host", run_id: "1", observed_at_ms: 1, outcome: "success" };
    const job = { ...sample, source: "host", duration_ms: 0, result };
    const reported = { ...tcp, ...reportedPolicy, kind: "reported", timeout_ms: 0 };
    const maxId = "a".repeat(128);
    const tooLong = maxId + "a";
    const longest = { ...job, source: maxId, result: { ...result, check: maxId, source: maxId } };
    expect(isDetail({ ...reported, source: maxId, id: maxId, latest: longest })).toBe(true);
    expect(isDetail({ ...reported, id: tooLong, latest: null })).toBe(false);
    expect(isStatus({ ...snapshot, checks: [{ ...reported, id: tooLong, latest: null }] })).toBe(false);
    expect(isDetail({ ...tcp, id: tooLong })).toBe(true);
    expect(isDetail({ ...reported, latest: job, timeout_ms: 1 })).toBe(false);
    expect(isDetail({ ...reported, report_within_ms: null })).toBe(false);
    expect(isDetail({ ...reported, report_within_ms: 999 })).toBe(false);
    expect(isDetail({ ...reported, success_within_ms: 999 })).toBe(false);
    expect(isDetail({ ...reported, latest: { ...job, source: "server" } })).toBe(false);
    expect(isDetail({ ...tcp, latest: job })).toBe(false);
    for (const [check, latest] of [
      [reported, { ...job, source: tooLong }],
      [reported, { ...job, checked_at_ms: 0 }],
      [reported, { ...job, duration_ms: 500 }],
      [tcp, { ...sample, duration_ms: 0.5 }],
      [tcp, { ...sample, duration_ms: maxDuration + 1 }],
      [reported, { ...job, status_code: 503 }],
      [reported, { ...job, outcome: "down", reason: "tls" }],
      [tcp, { ...sample, outcome: "skipped" }],
      [tcp, { ...sample, outcome: "down", reason: "job_failed" }],
      [tcp, { ...sample, outcome: "down", reason: "missing_report" }],
      [tcp, { ...sample, outcome: "down", reason: "stale_success" }],
      [tcp, { ...sample, outcome: "down", reason: "timeout", status_code: 503 }],
      [tcp, { ...sample, outcome: "down", reason: "unexpected_response" }],
    ] as const) {
      expect(isStatus({ ...snapshot, checks: [{ ...check, latest }] })).toBe(false);
      expect(isDetail({ ...check, latest })).toBe(false);
      expect(history(latest)).toBe(false);
    }
    for (const latest of [job, sample]) {
      expect(history({ ...latest, tls_expires_at_ms: 42 })).toBe(false);
    }
  });

  it("rejects invalid identifiers, missing fields, cursors and inconsistent agent data", () => {
    const unseen = { name: "host", online: false, last_contact_ms: null };
    expect(isStatus({ ...snapshot, agents: [{ ...unseen, name: "a".repeat(1013) }] })).toBe(true);
    expect(isStatus({ ...snapshot, agents: [{ ...unseen, name: "a".repeat(1014) }] })).toBe(false);
    expect(isStatus({ ...snapshot, agents: [{ ...unseen, online: true }] })).toBe(false);
    for (const id of ["", "Bad", "../api", "\ud800"]) {
      const check = { ...tcp, id };
      expect(isStatus({ ...snapshot, checks: [check] })).toBe(false);
      expect(isDetail(check)).toBe(false);
      expect(isStatus({ ...snapshot, agents: [{ name: id, last_contact_ms: null, online: false }] })).toBe(false);
    }
    for (const next_cursor of ["", "\ud800"]) {
      expect(historyFor("db")({ samples: [{ ...sample, id: 1 }], next_cursor, retained_since_ms: 0 })).toBe(false);
    }
    for (const retained_since_ms of [undefined, sample.checked_at_ms + 1]) {
      expect(historyFor("db")({ samples: [{ ...sample, id: 1 }], next_cursor: null, retained_since_ms })).toBe(false);
    }
    for (const key of ["stale", "latest", "group", "link", "name"]) {
      const incomplete = { ...tcp };
      Reflect.deleteProperty(incomplete, key);
      expect(isDetail(incomplete), key).toBe(false);
      expect(isStatus({ ...snapshot, checks: [incomplete] }), key).toBe(false);
    }
    expect(isStatus({ ...snapshot, agents: [{ name: "nuc", last_contact_ms: null, online: "true" }] })).toBe(false);
  });
});

describe("Inventory", () => {
  it("allows only HTTP and HTTPS targets", () => {
    expect(safeHttpUrl("https://example.com/ok")).toBe("https://example.com/ok");
    expect(safeHttpUrl("http://127.0.0.1:8080/")).toBe("http://127.0.0.1:8080/");
    expect(safeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpUrl("  ")).toBeNull();
  });

  it("separates reserved group names and applies filters before sorting", () => {
    const { checks, agents } = inventory;
    const groups = configuredGroups(checks);
    expect(groups.map(g => g.key)).toEqual(["group:Storage", "group:Web", UNGROUPED_KEY]);
    expect(groups.map(g => g.label)).toEqual(["Storage", "Web", "Ungrouped"]);
    const reserved = [{ ...api, group: "all" }, { ...db, group: "__ungrouped__" }, queue];
    const ids = (key: string) => filterChecks(reserved, "", "all", key).map(c => c.id);
    expect(ids("all")).toEqual(["api", "db", "queue"]);
    expect(ids("group:all")).toEqual(["api"]);
    expect(ids("group:__ungrouped__")).toEqual(["db"]);
    expect(ids("__ungrouped__")).toEqual(["queue"]);
    expect(configuredGroups(reserved).map(g => g.key).sort()).toEqual(["__ungrouped__", "group:__ungrouped__", "group:all"]);
    expect(filterAgents(agents, "nuc", "online").map(agent => agent.name)).toEqual(["nuc"]);
    expect(filterChecks(checks, "", "attention").map(c => c.id)).toEqual(["api", "db"]);
    expect(inventoryRows(checks, "", "all", "all", "name").map(c => c.id)).toEqual(["db", "api", "queue"]);
    expect(inventoryRows(checks, "", "all", "all", "duration").map(c => c.id)).toEqual(["api", "db", "queue"]);
  });

  it("labels pending and stale checks independently of their last outcome", () => {
    expect(checkOutcomeLabel(queue, true)).toBe("Startup grace");
    expect(checkOutcomeLabel({ ...queue, kind: "reported" }, true)).toBe("Pending");
    expect(checkOutcomeLabel(queue, false)).toBe("Pending");
    const stale = {
      ...queue, stale: true,
      latest: { ...sampleDefaults, source: "server", checked_at_ms: 0, duration_ms: 1, outcome: "up" },
    } satisfies CheckInfo<Sample>;
    expect(checkOutcomeLabel(stale)).toBe("Up (Stale)");
    expect(checkOutcomeTone(stale)).toBe("warn");
    expect(kindLabel("http")).toBe("HTTP");
    expect(kindLabel("tcp")).toBe("TCP");
    expect(reasonLabel("unexpected_response")).toBe("Unexpected response");
    expect(reasonLabel("timeout")).toBe("Timed out");
    expect(reasonLabel(null)).toBe("");
  });

  it("formats probe settings and TLS expiry", () => {
    expect(formatDurationMs(500)).toBe("500 ms");
    expect(formatDurationMs(15_000)).toBe("15s");
    expect(formatDurationMs(1_500)).toBe("1.5s");
    expect(formatExpectedStatus(null)).toBe("2xx (default)");
    expect(formatExpectedStatus([401, 405])).toBe("401, 405");
    expect(formatTlsExpiry(now + 5 * 86_400_000, now).tone).toBe("warn");
    expect(formatTlsExpiry(now - 2 * 86_400_000, now)).toMatchObject({ tone: "bad", summary: "Expired 2d ago" });
    expect(formatTlsExpiry(now + 30 * 86_400_000, now).tone).toBe("ok");
  });
});

describe("History", () => {
  const up = { ...sampleDefaults, id: 2, source: "server", checked_at_ms: 2000, duration_ms: 10, outcome: "up" } satisfies HistorySample;
  const down = { ...up, id: 1, checked_at_ms: 1000, duration_ms: 20, outcome: "down", reason: "timeout" } satisfies HistorySample;

  it("deduplicates overlapping pages without dropping identical observations", () => {
    const page = [{ ...up }, down];
    const repeated = { ...up, id: 3 };
    const probes = [repeated, up];
    expect(mergeHistorySamples([up], page)).toEqual([up, down]);
    expect(mergeHistorySamples(probes, page)).toEqual([repeated, up, down]);
    expect(mergeHistorySamples(probes, probes, page)).toEqual([repeated, up, down]);
  });

  it("summarizes ties, empty histories and mixed availability buckets", () => {
    expect(summarizeSamples([])).toMatchObject({ total: 0, availabilityPct: null });
    expect(summarizeSamples([{ ...up, outcome: "skipped" }])).toMatchObject({ total: 0, down: 0, availabilityPct: null });
    expect(latencyStats([])).toBeNull();
    const tied = summarizeSamples([{ ...up, duration_ms: 42 }, up]);
    expect(latencyStats(tied.chronological)).toEqual({ medianMs: 26, p95Ms: 42 });
    expect(tied.chronological.map((sample) => sample.duration_ms)).toEqual([10, 42]);
    const sampleStats = summarizeSamples([up, down]);
    expect(sampleStats.availabilityPct).toBe(50);
    expect(sampleStats.maxMs).toBe(20);
    expect(sampleStats.reasonCounts).toEqual([{ reason: "timeout", label: "Timed out", count: 1 }]);
    expect(buildAvailabilitySlots(sampleStats.chronological, 60).map((s) => s.tone)).toEqual(["bad", "ok"]);
    const alternating = Array.from({ length: 120 }, (_, i) => ({
      ...(i % 2 === 0 ? up : down), checked_at_ms: i * 1000, duration_ms: 10,
    }));
    expect(buildAvailabilitySlots(alternating, 10).map(slot => slot.tone)).toEqual(Array(10).fill("warn"));
    expect(buildAvailabilitySlots([], 10)).toEqual([]);
    expect(buildAvailabilitySlots(alternating, 0)).toEqual([]);
    const uneven = alternating.slice(0, 7);
    const slots = buildAvailabilitySlots(uneven, 3);
    expect(slots.map(slot => slot.total)).toEqual([2, 2, 3]);
    expect(slots.flatMap(slot => slot.samples)).toEqual(uneven);
  });

  it("plots backdated samples, gaps and single points against the latency scale", () => {
    expect(niceScaleMax(0)).toBe(10);
    expect(niceScaleMax(42)).toBe(50);
    expect(niceScaleMax(210)).toBe(250);
    const plot = (samples: HistorySample[]) =>
      buildLatencySeries(summarizeSamples(samples), 600, 170, { top: 14, right: 12, bottom: 26, left: 48 });
    const series = plot([{ ...up, checked_at_ms: 1500 }, up, down]);
    expect(series.yTicks[0]?.value).toBe(20);
    expect(series.points.map((p) => p.x)).toEqual([48, 318, 588]);
    expect(series.linePath).toStartWith("M");
    expect(series.linePath.split(" L")).toHaveLength(2);
    const gap = plot([up, down, { ...up, checked_at_ms: 500 }]);
    expect(gap.linePath.match(/M/g)).toHaveLength(2);
    expect(gap.linePath).not.toContain("L");
    expect(plot([up]).points.map(point => point.x)).toEqual([318]);
  });
});

describe("Live status", () => {
  it("discards a response superseded while reading its body", async () => {
    const controller = new AbortController();
    const reason = new Error("superseded");
    const response = new Response();
    response.json = async () => {
      controller.abort(reason);
      return {};
    };
    const load = createLoader(async () => response, controller.signal, () => {});
    await expect(load("/status", record)).rejects.toBe(reason);
  });

  it("keeps uptime monotonic across small delays, resets on restart and freezes when offline", () => {
    expect(formatUptime(3_661_000)).toBe("1h1m1s");
    const started = { ...inventory.server, started_at_ms: 1000 };
    let clock = syncUptimeClock(undefined, { ...started, uptime_ms: 10_000 }, 20_000);
    expect(currentUptimeMs(clock, "live", 23_400)).toBe(13_400);
    clock = syncUptimeClock(clock, { ...started, uptime_ms: 14_800 }, 25_000);
    expect(currentUptimeMs(clock, "live", 25_000)).toBe(15_000);
    clock = syncUptimeClock(clock, { ...started, started_at_ms: 30_000, uptime_ms: 1_000 }, 31_000);
    expect(currentUptimeMs(clock, "live", 32_000)).toBe(2_000);
    const frozen = freezeUptimeClock(clock, 34_000);
    for (const state of ["disconnected", "stale", "paused", "unauthorized"] as const) {
      expect(currentUptimeMs(frozen, state, 40_000)).toBe(4_000);
    }
  });

  it("caps exponential backoff and flags stale data", () => {
    expect([0, 1, 2, 3, 4, 5].map(nextBackoffMs)).toEqual([
      5_000, 10_000, 20_000, 40_000, 60_000, 60_000,
    ]);
    expect(deriveConnectionState("live", false, 30_000)).toBe("live");
    expect(deriveConnectionState("live", false, 30_001)).toBe("stale");
    expect(selectStatusMessage("stale", 0).banner).toContain("fresh data");
  });
});
