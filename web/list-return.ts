import { expandRow, OPEN_ROW } from "./disclosure";

// Re-find the row after a poll. A server change can reuse an incident number.
export function listReturn(doc: Document) {
  const row = (key: string) => doc.querySelector<HTMLElement>(`[data-owner="${CSS.escape(key)}"]`);
  let top = 0;
  let parent: string | undefined;
  let open = false;
  return {
    owner: "",
    save(key: string) {
      const source = row(key);
      this.owner = source ? key : "";
      if (!source) return;
      parent = source.dataset.parent;
      open = !!source.querySelector(OPEN_ROW);
      top = source.getBoundingClientRect().top;
    },
    restore(fallback: string) {
      const target = this.owner && row(this.owner);
      const link = target && target.dataset.parent === parent && target.querySelector("a");
      if (!target || !link || link.closest("[hidden]")) {
        const input = doc.querySelector<HTMLElement>(fallback);
        (input && !input.closest("[hidden]") ? input : doc.querySelector("main"))?.focus();
        return;
      }
      if (open) expandRow(target.querySelector(".row-toggle"));
      link.focus({ preventScroll: true });
      // Let native history scroll restoration finish before correcting for moved rows.
      const win = doc.defaultView;
      win?.requestAnimationFrame(() => {
        if (doc.activeElement === link) win.scrollBy(0, target.getBoundingClientRect().top - top);
      });
    },
  };
}
