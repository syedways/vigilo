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
