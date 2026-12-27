const hidden = "[hidden],.sr-only,details:not([open]) > :not(summary)";

// Resolve both endpoints against the same visible fields, even when the browser
// keeps a native range alive in a reused row. Never guess among duplicate owners.
export function rememberSelection(root: Element) {
  const doc = root.ownerDocument;
  const selection = doc.getSelection();
  if (
    !selection ||
    selection.isCollapsed ||
    !root.contains(selection.anchorNode) ||
    !root.contains(selection.focusNode)
  )
    return;
  const range = selection.getRangeAt(0);
  const selected = range.toString();
  const backward = selection.anchorNode === range.endContainer && selection.anchorOffset === range.endOffset;

  function endpoint(node: Node, offset: number) {
    const parent = node instanceof Element ? node : node.parentElement;
    const owner = parent?.closest<HTMLElement>("[data-owner]");
    if (!owner || !parent || !root.contains(owner)) return;
    const selector = '[data-owner="' + CSS.escape(owner.dataset.owner!) + '"]';
    const tag = parent.tagName;
    const text = parent.textContent;
    const role = (el: Element) => el.closest<HTMLElement>("[data-field]")?.dataset.field ?? el.closest("td")?.cellIndex;
    const field = role(parent);
    const named = parent.hasAttribute("data-field");
    // Inventory labels are stable. Resolve the nearest observation at the
    // selected field, so adjacent metadata can survive an evidence update.
    const revision = (el: Element) => el.closest<HTMLElement>("th,[data-version]")?.dataset.version;
    const version = revision(parent);
    const common = range.commonAncestorContainer;
    if (!owner.contains(common)) return () => undefined;
    function resolve() {
      const owners = root.querySelectorAll<HTMLElement>(selector);
      const item = owners[0];
      if (!item || owners.length !== 1) return;
      const candidates = named ? "[data-field]" : tag;
      const matches = [item, ...item.querySelectorAll(candidates)].filter(
        (el) =>
          (named || el.tagName === tag) &&
          role(el) === field &&
          revision(el) === version &&
          el.closest("[data-owner]") === item &&
          !el.closest(hidden) &&
          el.textContent === text,
      );
      return matches.length === 1 ? matches[0] : undefined;
    }
    if (resolve() !== parent) return () => undefined;
    // Preserve an element boundary or the exact text child. Walking through
    // concatenated text could land on a hidden label or a neighbouring field.
    const child = node === parent ? -1 : Array.from<Node>(parent.childNodes).indexOf(node);
    const value = node.nodeValue;
    return () => {
      const target = resolve();
      const next = child < 0 ? target : target?.childNodes[child];
      if (next && next.nodeValue === value && offset <= (value?.length ?? next.childNodes.length))
        return { node: next, offset };
    };
  }
  if (!selected) return;
  const start = endpoint(range.startContainer, range.startOffset);
  const end = endpoint(range.endContainer, range.endOffset);
  // Leave unowned native text alone. A replaced node loses its range naturally.
  if (!start || !end) return;
  return () => {
    const a = start(),
      b = end();
    if (a && b) {
      const next = doc.createRange();
      next.setStart(a.node, a.offset);
      next.setEnd(b.node, b.offset);
      if (next.toString() === selected) {
        const [anchor, focus] = backward ? [b, a] : [a, b];
        if (
          selection.anchorNode === anchor.node &&
          selection.anchorOffset === anchor.offset &&
          selection.focusNode === focus.node &&
          selection.focusOffset === focus.offset
        )
          return;
        selection.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset);
        return;
      }
    }
    selection.removeAllRanges();
  };
}

const defaultFocus = "#check-search";

// Capture immediately before a synchronous replacement. The caller settles list
// visibility first and can supply its own navigation or chart focus decision.
export function rememberView(root: Element, fallback = defaultFocus) {
  const doc = root.ownerDocument;
  const selection = rememberSelection(root);
  const current = doc.activeElement;
  const active = current instanceof HTMLElement && root.contains(current) ? current : null;
  const key = active?.dataset.focus;
  const id = active?.id;
  const open = Array.from(root.querySelectorAll("details[open] > summary[id]"), (n) => n.id);
  return (focus?: () => void) => {
    for (const name of open) {
      const details = root.querySelector("#" + CSS.escape(name))?.closest("details");
      if (details) details.open = true;
    }
    if (focus) focus();
    else if (active) {
      const target = active.isConnected
        ? active
        : key
          ? root.querySelector<HTMLElement>(`[data-focus="${CSS.escape(key)}"]`)
          : id
            ? root.querySelector<HTMLElement>("#" + CSS.escape(id))
            : null;
      if (target && !target.closest(hidden) && target !== doc.activeElement) target.focus({ preventScroll: true });
      if (!target || target !== doc.activeElement || target.closest(hidden))
        (doc.querySelector<HTMLElement>(fallback) ?? root.closest<HTMLElement>("[tabindex]"))?.focus();
    }
    selection?.();
  };
}

// A focused check link may move to a collapsed healthy group. A time
// disclosure below the limit falls back to the control that reveals it.
export function rememberInventory(host: Element, fallback = defaultFocus) {
  const doc = host.ownerDocument;
  const restore = rememberView(host, fallback);
  const active = doc.activeElement;
  const row = active && host.contains(active) && active.closest("tr");
  const owner = row && row.dataset.owner;
  const column = active?.closest("td")?.cellIndex;
  const external = active?.closest("[data-check-ext]");
  const check = row && active.closest("a") && row.dataset.checkId;
  function focus() {
    const current = host.querySelector<HTMLTableRowElement>(`tr[data-owner="${CSS.escape(owner || "")}"]`);
    const group = current?.closest("details");
    if (group && check) group.open = true;
    const target = current?.hidden
      ? current.closest(".table-scroll")?.nextElementSibling
      : (column !== undefined && current?.cells[column]?.querySelector("summary")) ||
        (external && current?.querySelector("[data-check-ext] a")) ||
        current?.querySelector("a") ||
        current;
    if (target instanceof HTMLElement) target.focus({ preventScroll: true });
    else doc.querySelector<HTMLElement>(fallback)?.focus();
  }
  return { check, restore: () => restore(owner ? focus : undefined) };
}

// Leave native links, text drags and controls alone. Forward clicks on the rest of a linked row.
export function followRow(e: MouseEvent) {
  if (
    e.defaultPrevented ||
    e.button > 1 ||
    !(e.target instanceof Element) ||
    e.target.closest("a,button,input,select,summary,.stamp")
  )
    return;
  const row = e.target.closest("tr,article.event");
  if (!row) return;
  const link = row.querySelector<HTMLAnchorElement>(":scope>th>a:first-child,:scope>a,:scope>.history-header>a");
  if (!link || row.ownerDocument.getSelection()?.toString()) return;
  if (e.button === 1 || e.ctrlKey || e.metaKey || e.shiftKey) {
    e.preventDefault();
    row.ownerDocument.defaultView?.open(link.href, "_blank", "noopener");
  } else if (!e.altKey) link.click();
}
