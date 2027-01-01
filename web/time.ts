export function dateFormats(locale?: string, timeZone?: string) {
  try {
    const format = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, { timeZone, ...options });
    const date = { month: "short", day: "numeric" } as const;
    const clock = { hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit" } as const;
    const dated = format({ ...date, year: "numeric" });
    const hours = format(clock);
    const resolved = hours.resolvedOptions().timeZone;
    const zone = resolved === "Etc/UTC" ? "UTC" : resolved || "UTC";
    function combine(day: Intl.DateTimeFormat, time = hours, suffix = "") {
      return (ms: number) => day.format(ms) + " · " + time.format(ms) + suffix;
    }
    return {
      axis: combine(format(date)),
      dated: combine(dated),
      full:
        zone === "UTC"
          ? combine(dated, hours, " UTC")
          : combine(dated, format({ ...clock, timeZoneName: "shortOffset" })),
      zone,
    };
  } catch {
    const utc = (ms: number) => new Date(ms).toISOString() + " UTC";
    return { axis: utc, dated: utc, full: utc, zone: "UTC" };
  }
}

const formats = dateFormats();
export const { axis: axisTime, full: localTime, zone: localTimeZone } = formats;

export function shortTime(ms: number) {
  return new Date(ms).getFullYear() === new Date().getFullYear() ? axisTime(ms) : formats.dated(ms);
}

const relativeFormat = new Intl.RelativeTimeFormat("en");

export function relativeTime(ms: number, now = Date.now(), compact = false) {
  const delta = ms - now;
  const distance = Math.abs(delta);
  for (const [unit, size] of [
    ["day", 86400000],
    ["hour", 3600000],
    ["minute", 60000],
    ["second", 1000],
  ] as const) {
    if (distance >= size) {
      const amount = Math.trunc(delta / size);
      return compact && amount < 0 ? -amount + unit[0]! : relativeFormat.format(amount, unit);
    }
  }
  return "now";
}

export function relative(ms: number, compact = false) {
  const stamp = time(ms);
  stamp.dataset.relative = String(ms);
  stamp.toggleAttribute("data-compact", compact);
  stamp.textContent = relativeTime(ms, Date.now(), compact);
  return stamp;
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

export function localizeTimes(main: HTMLElement, display?: (ms: number) => string) {
  for (const element of main.querySelectorAll("time")) {
    const ms = Date.parse(element.dateTime);
    if (Number.isFinite(ms)) {
      element.title = localTime(ms);
      element.textContent = display ? display(ms) : element.title;
    }
  }
}
