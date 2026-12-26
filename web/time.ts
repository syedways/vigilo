import { h } from "./dom";

export function dateFormats(locale?: string, timeZone?: string) {
  try {
    const format = (options: Intl.DateTimeFormatOptions) => {
      const formatter = new Intl.DateTimeFormat(locale, { timeZone, ...options });
      return (ms: number) => formatter.format(ms);
    };
    const date = { month: "short", day: "numeric" } as const;
    const clock = { hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit" } as const;
    const day = format(date);
    const dated = format({ ...date, year: "numeric" });
    const hours = format(clock);
    const zoned = format({ ...clock, timeZoneName: "shortOffset" });
    return {
      axis: (ms: number) => day(ms) + " · " + hours(ms),
      dated: (ms: number) => dated(ms) + " · " + hours(ms),
      full: (ms: number) => dated(ms) + " · " + zoned(ms),
    };
  } catch {
    const utc = (ms: number) => new Date(ms).toISOString() + " UTC";
    return { axis: utc, dated: utc, full: utc };
  }
}

const formats = dateFormats();
export const { axis: axisTime, full: localTime } = formats;

export function shortTime(ms: number) {
  return new Date(ms).getFullYear() === new Date().getFullYear() ? axisTime(ms) : formats.dated(ms);
}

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

export function absolute(ms: number | null, id: string) {
  return ms === null ? "—" : disclosure(time(ms), id);
}

export function relative(ms: number, id: string) {
  const stamp = time(ms);
  stamp.dataset.relative = String(ms);
  stamp.textContent = relativeTime(ms);
  return disclosure(stamp, id);
}

function disclosure(stamp: HTMLTimeElement, id: string) {
  return h("details", { class: "stamp", "data-field": id }, h("summary", { id }, stamp), h("small", null, stamp.title));
}

export function time(ms: number): HTMLTimeElement;
export function time(ms: number | null): HTMLTimeElement | string;
export function time(ms: number | null) {
  if (ms === null) return "—";
  const element = document.createElement("time");
  element.dateTime = new Date(ms).toISOString();
  element.title = localTime(ms);
  element.textContent = shortTime(ms);
  return element;
}

export function localizeTimes(main: HTMLElement) {
  for (const element of main.querySelectorAll("time")) {
    const ms = Date.parse(element.getAttribute("datetime") ?? "");
    // The server fallback has no disclosure for the offset.
    if (Number.isFinite(ms)) element.textContent = element.title = localTime(ms);
  }
}
