import { relativeTime, shortTime } from "./time";

// Keep the full date and UTC offset available on touch and keyboard, without
// introducing an extra focus stop for each sample in a long history.
export function expandRow(button: Element | null | undefined, expanded = true) {
  if (!button) return;
  button.setAttribute("aria-expanded", String(expanded));
  for (const stamp of button.closest("tr")?.querySelectorAll<HTMLTimeElement>("time") ?? []) {
    const ms = stamp.dataset.relative;
    if (ms) stamp.toggleAttribute("data-exact", expanded);
    const text = expanded ? stamp.title : ms ? relativeTime(Number(ms)) : shortTime(Date.parse(stamp.dateTime));
    if (stamp.textContent !== text) stamp.textContent = text;
  }
}

export const OPEN_ROW = ".row-toggle[aria-expanded=true]";

// Both the DOM and Preact tables use the same in-row disclosure.
export function rowToggle(owner: string, name: string) {
  return {
    type: "button",
    class: "row-toggle",
    "data-focus": "fields:" + owner,
    "aria-expanded": "false",
    "aria-label": "Details for " + name,
    onClick: ({ currentTarget }: { currentTarget: Element }) =>
      expandRow(currentTarget, !currentTarget.matches(OPEN_ROW)),
  } as const;
}
