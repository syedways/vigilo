import { evidenceKeys } from "./dom";

// Preserve only exact text inside the same evidence item. A repeated reason alone
// does not identify an incident, and a history row may move on every refresh.
export function rememberSelection(root: Element) {
  const selection = root.ownerDocument.getSelection();
  if (
    !selection ||
    selection.isCollapsed ||
    !root.contains(selection.anchorNode) ||
    !root.contains(selection.focusNode)
  )
    return;
  const range = selection.getRangeAt(0);
  const selected = range.toString();
  if (!selected) return;
  function endpoint(node: Node, offset: number) {
    const parent = node instanceof Element ? node : node.parentElement;
    const owner = parent?.closest<HTMLElement>("[data-owner]");
    if (!owner || !parent || !root.contains(owner)) return;
    const key = owner.dataset.owner!;
    const sample = evidenceKeys.get(owner);
    const text = parent.textContent;
    const tag = parent.tagName;
    const column = parent.closest("td")?.cellIndex;
    function field(item: Element) {
      const matches = [item, ...item.querySelectorAll(tag)].filter(
        (el) =>
          el.tagName === tag &&
          el.closest("td")?.cellIndex === column &&
          el.textContent === text &&
          el.closest("[data-owner]") === item &&
          !el.closest("[hidden], details:not([open]) > :not(summary)"),
      );
      return matches.length === 1 ? matches[0] : undefined;
    }
    if (field(owner) !== parent) return;
    const prefix = root.ownerDocument.createRange();
    prefix.selectNodeContents(parent);
    prefix.setEnd(node, offset);
    const index = prefix.toString().length;
    return () => {
      const items = Array.from(root.querySelectorAll('[data-owner="' + CSS.escape(key) + '"]')).filter(
        (el) => !el.closest("[hidden]") && evidenceKeys.get(el) === sample,
      );
      if (items.length !== 1) return;
      const target = field(items[0]!);
      if (!target) return;
      let remaining = index;
      const walker = root.ownerDocument.createTreeWalker(target, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const length = walker.currentNode.textContent?.length ?? 0;
        if (remaining <= length) return { node: walker.currentNode, offset: remaining };
        remaining -= length;
      }
    };
  }
  const start = endpoint(range.startContainer, range.startOffset);
  const end = endpoint(range.endContainer, range.endOffset);
  if (!start || !end) return;
  return () => {
    const a = start(),
      b = end();
    if (!a || !b) {
      selection.removeAllRanges();
      return;
    }
    const next = root.ownerDocument.createRange();
    next.setStart(a.node, a.offset);
    next.setEnd(b.node, b.offset);
    if (
      range.startContainer === a.node &&
      range.startOffset === a.offset &&
      range.endContainer === b.node &&
      range.endOffset === b.offset &&
      range.toString() === selected
    )
      return;
    selection.removeAllRanges();
    if (next.toString() === selected) selection.addRange(next);
  };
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
  const link = row.querySelector<HTMLAnchorElement>(
    ":scope > th > a:first-child, :scope > a, :scope > .history-header > a",
  );
  if (!link || row.ownerDocument.getSelection()?.toString()) return;
  if (e.button === 1 || e.ctrlKey || e.metaKey || e.shiftKey) {
    e.preventDefault();
    row.ownerDocument.defaultView?.open(link.href, "_blank", "noopener");
  } else if (!e.altKey) link.click();
}
