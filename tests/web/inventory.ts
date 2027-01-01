import type { CheckInfo, Sample, StatusSnapshot } from "../../web/model";
import { sampleDefaults } from "./fixtures";

export const now = 1_797_382_800_000;
const sample = { ...sampleDefaults, source: "server", checked_at_ms: now + 30_000, outcome: "down" } as const;
export const api = {
  id: "api", name: "Public API", kind: "http", group: "Web", link: null, stale: false,
  latest: { ...sample, duration_ms: 5001, reason: "timeout" },
} satisfies CheckInfo<Sample>;
export const db = {
  id: "db", name: "Primary DB", kind: "tcp", group: "Storage", link: null, stale: false,
  latest: { ...sample, duration_ms: 45, reason: "connect" },
} satisfies CheckInfo<Sample>;
export const queue = {
  id: "queue", name: "queue", kind: "http", group: null, link: null, stale: false, latest: null,
} satisfies CheckInfo;

export const inventory = {
  captured_at_ms: now,
  server: { started_at_ms: now - 65_000, uptime_ms: 65_000, startup_grace_ms: 0, in_startup_grace: false },
  checks: [api, db, queue],
  agents: [
    { name: "backup", offline_after_ms: 90_000, last_contact_ms: null, online: false },
    { name: "nuc", offline_after_ms: 90_000, last_contact_ms: now, online: true },
  ],
} satisfies StatusSnapshot;
