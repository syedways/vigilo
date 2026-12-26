import { nonnegative, record, statusCode, timestamp } from "./model";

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

export function nullable<T>(valid: Guard<T>): Guard<T | null> {
  return (value): value is T | null => value === null || valid(value);
}

export const bool = (value: unknown) => typeof value === "boolean";
export const text = (value: unknown) => typeof value === "string";
export const positive = (value: unknown): value is number => nonnegative(value) && value > 0;
export const maybeText = nullable(text);
export const maybeStatus = nullable(statusCode);
export const maybeTime = nullable(timestamp);
export const isAttemptOutcome = (v: unknown) =>
  v === "sent" || v === "retryable_error" || v === "permanent_error" || v === "interrupted";
