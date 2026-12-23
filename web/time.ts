import { h } from "./dom";

export function dateFormats(locale?: string, timeZone?: string) {
  try {
    const parts: Intl.DateTimeFormatOptions = {
      timeZone,
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
    };
    const axis = new Intl.DateTimeFormat(locale, parts);
    const full = new Intl.DateTimeFormat(locale, { ...parts, year: "numeric", timeZoneName: "shortOffset" });
    return { axis: (ms: number) => axis.format(ms), full: (ms: number) => full.format(ms) };
  } catch {
    const utc = (ms: number) => new Date(ms).toISOString() + " UTC";
    return { axis: utc, full: utc };
  }
}

export const { axis: axisTime, full: localTime } = dateFormats();

const relativeFormat = new Intl.RelativeTimeFormat("en");

export function relativeTime(ms: number, now = Date.now()) {
  const delta = ms - now;
  const distance = Math.abs(delta);
  for (const [unit, size] of [
    ["day", 86400000],
    ["hour", 3600000],
    ["minute", 60000],
    ["second", 1000],
  ] as const) {
    if (distance >= size) return relativeFormat.format(Math.trunc(delta / size), unit);
  }
  return "now";
}

export function relative(ms: number, id: string) {
  const stamp = time(ms);
  stamp.title = stamp.textContent;
  stamp.dataset.relative = String(ms);
  stamp.textContent = relativeTime(ms);
  return h("details", { class: "stamp", "data-field": id }, h("summary", { id }, stamp), h("small", null, stamp.title));
}

export function time(ms: number): HTMLTimeElement;
export function time(ms: number | null): HTMLTimeElement | string;
export function time(ms: number | null) {
  if (ms === null) return "—";
  const element = document.createElement("time");
  element.setAttribute("datetime", new Date(ms).toISOString());
  element.textContent = localTime(ms);
  return element;
}

export function localizeTimes(main: HTMLElement) {
  for (const element of main.querySelectorAll("time")) {
    const ms = Date.parse(element.getAttribute("datetime") ?? "");
    if (Number.isFinite(ms)) element.textContent = localTime(ms);
  }
}
