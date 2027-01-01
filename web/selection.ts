import { expandRow, OPEN_ROW } from "./disclosure";

const hidden = "[hidden],.sr-only,details:not([open]) > :not(summary)";

function unique<T>(items: ArrayLike<T>) {
  return items.length === 1 ? items[0] : undefined;
}

function lookup(root: Element, attribute: string, value: string) {
  return unique(root.querySelectorAll<HTMLElement>(`[${attribute}="${CSS.escape(value)}"]`));
}

// Resolve both endpoints against the same visible fields, even when the browser
// keeps a native range alive in a reused row. Never guess among duplicate owners.
export function rememberSelection(root: Element) {
  // An empty host cannot own a text range. Reading the selection here forces layout.
  if (!root.firstChild) return;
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
    const key = owner.dataset.owner!;
    const tag = parent.tagName;
    const text = parent.textContent;
    const date = parent.getAttribute("datetime");
    const overdue = parent.hasAttribute("data-overdue");
    const role = (el: Element) => el.closest<HTMLElement>("[data-field]")?.dataset.field ?? el.closest("td")?.cellIndex;
    const field = role(parent);
    const named = parent.hasAttribute("data-field");
    // Inventory labels are stable. Resolve the nearest observation at the
    // selected field, so adjacent metadata can survive an evidence update.
    const revision = (el: Element) => el.closest<HTMLElement>("th,[data-version]")?.dataset.version;
    const version = revision(parent);
    if (!owner.contains(range.commonAncestorContainer)) return () => undefined;
    function resolve() {
      const item = lookup(root, "data-owner", key);
      if (!item) return;
      const candidates = named ? "[data-field]" : tag;
      const matches = [item, ...item.querySelectorAll<HTMLElement>(candidates)].filter(
        (el) =>
          (named || el.tagName === tag) &&
          role(el) === field &&
          revision(el) === version &&
          el.closest("[data-owner]") === item &&
          !el.closest(hidden) &&
          (date ? el.getAttribute("datetime") === date : el.textContent === text),
      );
      const match = unique(matches);
      // A deadline can expire without changing the run or its timestamp.
      if (!match || match.hasAttribute("data-overdue") !== overdue) return;
      // The live table may hide a server field or shorten a timestamp.
      if (!match.checkVisibility() || (date && match.textContent !== text && match.title === text))
        expandRow(item.querySelector(".row-toggle"));
      // A refresh may have changed just the age of the same selected instant.
      // The live clock will catch up after the user clears the range.
      if (date && match.dataset.relative && match.textContent !== text) match.firstChild!.nodeValue = text;
      return match.textContent === text ? match : undefined;
    }
    if (resolve() !== parent) return () => undefined;
    // Preserve an element boundary or the exact text child. Walking through
    // concatenated text could land on a hidden label or a neighbouring field.
    const child = Array.from<Node>(parent.childNodes).indexOf(node);
    const value = node.nodeValue;
    return () => {
      const target = resolve();
      let next = child < 0 ? target : target?.childNodes[child];
      // The live label may wrap the server's bare text to fit an icon or badge.
      if (value !== null && next instanceof HTMLSpanElement && !next.closest(hidden)) next = unique(next.childNodes);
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

// Capture immediately before a synchronous replacement. The caller settles list
// visibility first and can supply its own navigation or chart focus decision.
export function rememberView(root: Element, fallback = "#check-search") {
  const doc = root.ownerDocument;
  const selection = rememberSelection(root);
  const current = doc.activeElement;
  const active = current instanceof HTMLElement && root.contains(current) ? current : null;
  // If a focused or selected row moves on a live update, keep the inspected
  // field in view. Don't scroll back to a row the user already scrolled past.
  function position() {
    const range = doc.getSelection();
    const anchor = range && !range.isCollapsed ? range.anchorNode : null;
    const target = anchor ? (anchor instanceof Element ? anchor : anchor.parentElement) : doc.activeElement;
    if (target && root.contains(target) && target.closest("summary,tr,.incident-row"))
      return target.getBoundingClientRect();
  }
  const before = position();
  const key = active?.dataset.focus;
  const id = active?.id;
  // A timestamp alone may not identify a probe. Never reopen a different row on refresh.
  const field = (name: string) => lookup(root, "data-focus", name);
  const expanded = Array.from(
    root.querySelectorAll<HTMLElement>(OPEN_ROW + ",td details[open]>summary[data-focus]"),
    (b) => b.dataset.focus!,
  ).filter(field);
  const open = Array.from(root.querySelectorAll("details[open] > summary[id]"), (n) => n.id);
  return (focus?: () => void) => {
    for (const name of open) {
      const details = lookup(root, "id", name)?.closest("details");
      if (details) details.open = true;
    }
    for (const name of expanded) expandRow(field(name));
    if (focus) focus();
    else if (active) {
      const target = active.isConnected ? active : key ? field(key) : id ? lookup(root, "id", id) : null;
      if (target && !target.closest(hidden) && target !== doc.activeElement) target.focus({ preventScroll: true });
      if (!target || target !== doc.activeElement || target.closest(hidden))
        (doc.querySelector<HTMLElement>(fallback) ?? root.closest<HTMLElement>("[tabindex]"))?.focus();
    }
    selection?.();
    if (!before || before.bottom <= 0 || before.top >= window.innerHeight) return;
    // The first live snapshot replaces the server-rendered target.
    const after = position();
    if (after?.height && (after.top < 0 || after.bottom > window.innerHeight))
      window.scrollBy(0, after.top - before.top);
  };
}

// Leave native links, text drags and controls alone. Forward clicks on the rest of a linked row.
export function followRow(e: MouseEvent) {
  if (
    e.defaultPrevented ||
    e.button > 1 ||
    !(e.target instanceof Element) ||
    e.target.closest("a,button,input,select,summary")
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

// Track the outer row even when the selected field has its own evidence key.
// Ignore rows hidden by an explicit Show less.
export function inspectedRows(root: Element, selector = "tr,article,li") {
  const selection = root.firstChild && root.ownerDocument.getSelection();
  const anchor = selection?.isCollapsed ? null : selection?.anchorNode;
  const selected = anchor instanceof Element ? anchor : anchor?.parentElement;
  const active = root.querySelectorAll(":focus, details[open], [aria-expanded=true], [aria-current]");
  const rows = new Set<string>();
  for (const el of [selected, ...active]) {
    const row = el?.closest<HTMLElement>(selector);
    if (row?.dataset.owner && !row.hidden && root.contains(row)) rows.add(row.dataset.owner);
  }
  return rows;
}
