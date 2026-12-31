import { shortTime } from "./time";

// Keep the full date and UTC offset available on touch and keyboard, without
// introducing an extra focus stop for each sample in a long history.
export function expandRow(button: Element | null | undefined, expanded = true) {
  if (!button) return;
  button.setAttribute("aria-expanded", String(expanded));
  for (const stamp of button
    .closest("tr,.incident-row")
    ?.querySelectorAll<HTMLTimeElement>("time:not([data-relative])") ?? []) {
    const text = expanded ? stamp.title : shortTime(Date.parse(stamp.dateTime));
    if (stamp.textContent !== text) stamp.textContent = text;
  }
}

export const OPEN_ROW = ".row-toggle[aria-expanded=true]";

// Reporting keeps the summary visible above a separate row of exact values.
export function rowToggle(owner: string, name: string, drawer?: string) {
  return {
    type: "button",
    class: drawer ? "row-toggle" : "row-toggle in-row",
    "aria-controls": drawer,
    "data-focus": "fields:" + owner,
    "aria-expanded": "false",
    "aria-label": "Details for " + name,
    onClick: ({ currentTarget }: { currentTarget: Element }) =>
      expandRow(currentTarget, !currentTarget.matches(OPEN_ROW)),
  } as const;
}
