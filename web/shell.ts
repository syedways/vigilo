export function bindTheme(doc: Document, signal: AbortSignal) {
  const button = doc.querySelector<HTMLButtonElement>(".theme");
  const win = doc.defaultView;
  if (!button || !win) return;
  const { dataset } = doc.documentElement;
  const system = win.matchMedia("(prefers-color-scheme: dark)");
  const key = "vigilo-theme";
  const options = { signal };
  const isDark = () => (dataset.theme ? dataset.theme === "dark" : system.matches);
  const sync = () => {
    const dark = isDark();
    button.setAttribute("aria-pressed", String(dark));
    button.title = dark ? "Use light theme" : "Use dark theme";
  };
  const toggle = () => {
    dataset.theme = isDark() ? "light" : "dark";
    sync();
    try {
      win.localStorage.setItem(key, dataset.theme);
    } catch {
      // The toggle still works when storage is blocked.
    }
  };
  // Background tabs and restored pages may predate a change on another screen.
  const restore = (event: PageTransitionEvent | StorageEvent) => {
    if ("persisted" in event ? !event.persisted : event.key && event.key !== key) return;
    try {
      const theme = win.localStorage.getItem(key);
      if (theme === "light" || theme === "dark") dataset.theme = theme;
      else delete dataset.theme;
    } catch {
      // Keep this page's setting.
    }
    sync();
  };
  const preloadAlt = () => {
    new win.Image().src = isDark() ? "/assets/day.webp" : "/assets/night.webp";
  };
  button.addEventListener("pointerenter", preloadAlt, { once: true, signal });
  button.addEventListener("focus", preloadAlt, { once: true, signal });
  button.addEventListener("click", toggle, options);
  for (const type of ["pageshow", "storage"] as const) win.addEventListener(type, restore, options);
  system.addEventListener("change", sync, options);
  sync();
  button.hidden = false;
}

// Lazy pages can still call a previous runtime in an open tab. Its second
// argument is the subtitle, even when the current header omits that line.
export function pageTitle(
  doc: Document,
  _subtitle: string,
  detail?: { title: string; back: string; backLabel?: string | undefined },
) {
  const band = doc.querySelector<HTMLElement>(".page-title");
  if (!band) return;
  const heading = band.querySelector("h1")!;
  // Navigation and access loss both discard the previous inventory count.
  band.querySelector("[role=status]")?.replaceChildren();
  const page = band.dataset.page!;
  const title = detail?.title ?? page;
  band.toggleAttribute("data-long", title.length > 36);
  if (heading.textContent !== title) {
    heading.textContent = title;
    doc.title = title + " (Vigilo)";
  }
  const label = detail ? (detail.backLabel ?? "Back to " + page.toLowerCase()) : page;
  for (const back of doc.querySelectorAll<HTMLElement>(".crumb, .list-return")) {
    if (!detail && back.contains(doc.activeElement)) doc.querySelector("main")?.focus();
    back.hidden = !detail;
    const link = back.querySelector("a")!;
    if (link.textContent !== label) link.textContent = label;
    if (detail) link.href = detail.back;
    else link.removeAttribute("href");
  }
}

export function countLabel(count: number, noun: string) {
  return count + " " + noun + (count === 1 ? "" : "s");
}
