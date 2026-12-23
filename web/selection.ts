// Retain a selection only while its original evidence can be identified.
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
  // Match the entire local passage, even when history prepends a newer row.
  // Never highlight a different row just because a diagnostic is repeated.
  function endpoint(node: Node, offset: number) {
    const parent = node instanceof Element ? node : node.parentElement;
    const scope = parent?.closest("tr,li,article,.diag-callout,dd,p,h2,strong,summary") ?? parent;
    if (!scope || !root.contains(scope)) return;
    const text = scope.textContent;
    const tag = scope.tagName;
    const prefix = root.ownerDocument.createRange();
    prefix.selectNodeContents(scope);
    prefix.setEnd(node, offset);
    const index = prefix.toString().length;
    return () => {
      const matches = Array.from(root.querySelectorAll(tag)).filter(
        (el) => el.textContent === text && !el.closest("[hidden]"),
      );
      const target = matches.length === 1 ? matches[0] : undefined;
      if (!target) return;
      let remaining = index;
      const walker = root.ownerDocument.createTreeWalker(target, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const length = walker.currentNode.textContent?.length ?? 0;
        if (remaining <= length) return { node: walker.currentNode, offset: remaining };
        remaining -= length;
      }
      return;
    };
  }
  const start = endpoint(range.startContainer, range.startOffset);
  const end = endpoint(range.endContainer, range.endOffset);
  return () => {
    const a = start?.(),
      b = end?.();
    if (!a || !b) return;
    const next = root.ownerDocument.createRange();
    next.setStart(a.node, a.offset);
    next.setEnd(b.node, b.offset);
    if (next.toString() !== selected) return;
    selection.removeAllRanges();
    selection.addRange(next);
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
  const link = row.querySelector<HTMLAnchorElement>(
    ":scope > th > a:first-child, :scope > a, :scope > .history-header > a",
  );
  if (!link || row.ownerDocument.getSelection()?.toString()) return;
  if (e.button === 1 || e.ctrlKey || e.metaKey || e.shiftKey) {
    e.preventDefault();
    row.ownerDocument.defaultView?.open(link.href, "_blank", "noopener");
  } else if (!e.altKey) link.click();
}
