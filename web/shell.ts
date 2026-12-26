export function bindTheme(doc: Document, signal: AbortSignal) {
  const button = doc.querySelector<HTMLButtonElement>(".theme");
  const win = doc.defaultView;
  if (!button || !win) return;
  const root = doc.documentElement;
  const system = win.matchMedia("(prefers-color-scheme: dark)");
  const sync = () => {
    const dark = root.dataset.theme ? root.dataset.theme === "dark" : system.matches;
    button.setAttribute("aria-pressed", String(dark));
    button.title = dark ? "Use light theme" : "Use dark theme";
  };
  button.addEventListener(
    "click",
    () => {
      root.dataset.theme = button.getAttribute("aria-pressed") === "true" ? "light" : "dark";
      sync();
      try {
        win.localStorage.setItem("vigilo-theme", root.dataset.theme);
      } catch {
        // The toggle still works when storage is blocked.
      }
    },
    { signal },
  );
  // A restored page may predate a theme change made on another screen.
  const restore = () => {
    try {
      const saved = win.localStorage.getItem("vigilo-theme");
      if (saved === "light" || saved === "dark") root.dataset.theme = saved;
      else delete root.dataset.theme;
      sync();
    } catch {
      // Keep this page's setting.
    }
  };
  win.addEventListener(
    "pageshow",
    (e) => {
      if (e.persisted) restore();
    },
    { signal },
  );
  win.addEventListener(
    "storage",
    (e) => {
      if (!e.key || e.key === "vigilo-theme") restore();
    },
    { signal },
  );
  system.addEventListener("change", sync, { signal });
  sync();
  button.hidden = false;
}

export function pageTitle(doc: Document, description: string, detail?: { title: string; back: string }) {
  const band = doc.querySelector<HTMLElement>(".page-title");
  if (!band) return;
  const heading = band.querySelector("h1")!;
  const sub = band.querySelector("p")!;
  const crumb = band.querySelector<HTMLElement>(".crumb")!;
  const title = detail?.title ?? band.dataset.page!;
  band.toggleAttribute("data-long", title.length > 36 || description.length > 58);
  if (heading.textContent !== title) {
    heading.textContent = title;
    doc.title = title + " (Vigilo)";
  }
  if (sub.textContent !== description) sub.textContent = description;
  if (!detail && crumb.contains(doc.activeElement)) doc.querySelector<HTMLElement>("main")?.focus();
  crumb.hidden = !detail;
  const link = crumb.querySelector("a")!;
  if (detail) link.href = detail.back;
  else link.removeAttribute("href");
}

export function countLabel(count: number, noun: string) {
  return count + " " + noun + (count === 1 ? "" : "s");
}
