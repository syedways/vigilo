export type Guard<T> = (value: unknown) => value is T;
export type Decoded<G> = G extends Guard<infer T> ? T : never;
type Fields<T> = { [K in keyof T]: Guard<T[K]> };

export function shape<T>(fields: Fields<T>): Guard<T> {
  const entries = Object.entries<Guard<unknown>>(fields);
  return (value): value is T => record(value) && entries.every(([key, valid]) => valid(value[key]));
}

export function exact<T extends object>(fields: Fields<T>): Guard<T> {
  const matches = shape(fields);
  return (value): value is T => matches(value) && Object.keys(value).every((key) => Object.hasOwn(fields, key));
}

export function list<T>(valid: Guard<T>): Guard<T[]> {
  return (value): value is T[] => Array.isArray(value) && value.every(valid);
}

/* @__NO_SIDE_EFFECTS__ */
export function nullable<T>(valid: Guard<T>): Guard<T | null> {
  return (value): value is T | null => value === null || valid(value);
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function identity(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9_-]+$/.test(value);
}

export function reportId(value: unknown): value is string {
  return identity(value) && value.length <= 128;
}

export function nonemptyText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !/[\0\uD800-\uDFFF]/u.test(value);
}

export const cursor = nullable(nonemptyText);

const utf8 = new TextEncoder();

export function boundedText(value: unknown, bytes: number): value is string {
  return nonemptyText(value) && value.length <= bytes && utf8.encode(value).length <= bytes;
}

export function isDiagnostic(value: unknown): value is string | null {
  return value === null || boundedText(value, 256);
}

export function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function statusCode(value: unknown): value is number {
  return nonnegative(value) && value >= 100 && value <= 999;
}

export function duration(value: unknown): value is number {
  // maximum time.Duration converted from nanoseconds to milliseconds.
  return nonnegative(value) && value <= 9_223_372_036_854;
}

export function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

export function timestamp(value: unknown): value is number {
  return integer(value) && Math.abs(value) <= 8.64e15;
}

export function ordered<T>(rows: unknown, valid: Guard<T>, key: (row: T) => string): rows is T[] {
  if (!Array.isArray(rows)) return false;
  let previous = "";
  for (const row of rows) {
    if (!valid(row)) return false;
    const current = key(row);
    if (current <= previous) return false;
    previous = current;
  }
  return true;
}

export const bool = (value: unknown) => typeof value === "boolean";
export const text = (value: unknown) => typeof value === "string";
export const positive = (value: unknown): value is number => nonnegative(value) && value > 0;
export const maybeText = nullable(text);
export const maybeStatus = nullable(statusCode);
export const maybeTime = nullable(timestamp);
export const isAttemptOutcome = (v: unknown) =>
  v === "sent" || v === "retryable_error" || v === "permanent_error" || v === "interrupted";
