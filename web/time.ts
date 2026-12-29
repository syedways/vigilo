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
    function format(options: Intl.DateTimeFormatOptions) {
      const dates = new Intl.DateTimeFormat(locale, options);
      return (ms: number) => dates.format(ms);
    }
    return { axis: format(parts), full: format({ ...parts, year: "numeric", timeZoneName: "shortOffset" }) };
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
  element.dateTime = new Date(ms).toISOString();
  element.textContent = localTime(ms);
  return element;
}

export function localizeTimes(main: HTMLElement) {
  for (const element of main.querySelectorAll("time")) {
    const ms = Date.parse(element.dateTime);
    if (Number.isFinite(ms)) element.textContent = localTime(ms);
  }
}
