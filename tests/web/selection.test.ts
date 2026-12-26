// @vitest-environment happy-dom
import { describe, expect, it } from "bun:test";
import { rememberSelection } from "../../web/selection";
import { createDomHarness } from "./fixtures";

describe("Text selection", () => {
  it("keeps selected text with its visible evidence owner through replacement", () => {
    using ui = createDomHarness("incidents");
    const selection = document.getSelection()!;
    const row = (id: number, hidden = false) =>
      `<article data-owner="incident:${id}" ${hidden ? "hidden" : ""}><p>Repeated message</p></article>`;
    for (const next of [row(2) + row(1), row(2), row(1, true) + row(2)]) {
      ui.main.innerHTML = row(1) + row(2);
      const range = document.createRange();
      const text = ui.get("p").firstChild!;
      range.setStart(text, 9);
      range.setEnd(text, 16);
      selection.removeAllRanges();
      selection.addRange(range);
      const restore = rememberSelection(ui.main);
      selection.removeAllRanges();
      ui.main.innerHTML = next;
      restore?.();
      if (next.endsWith(row(1))) {
        expect(selection.toString()).toBe("message");
        expect(selection.anchorNode?.parentElement?.closest("article")?.dataset.owner).toBe("incident:1");
      } else expect(selection.isCollapsed).toBe(true);
    }
  });

  it("requires a unique visible owner and the original field on both sides of a selection", () => {
    using ui = createDomHarness("checks");
    const selection = document.getSelection()!;
    const row = '<article data-owner="check:a"><a>Open target</a><a data-field="target">Open target</a></article>';
    for (const mode of ["same", "changed", "duplicate", "hidden", "reused"]) {
      ui.main.innerHTML = mode === "duplicate" ? row + row : row;
      const link = ui.get("a");
      selection.selectAllChildren(link);
      const restore = rememberSelection(ui.main);
      if (mode === "reused") link.closest("article")!.dataset.owner = "check:b";
      else {
        ui.main.innerHTML = row;
        const current = ui.get("a");
        if (mode === "changed") current.textContent = "New name";
        if (mode === "hidden") current.className = "sr-only";
      }
      restore?.();
      if (mode === "same") {
        expect(selection.toString()).toBe("Open target");
        expect(ui.get("a").contains(selection.anchorNode)).toBe(true);
      } else expect(selection.isCollapsed).toBe(true);
    }
  });

  it("keeps a nested field but does not rebind a range across different observations", () => {
    using ui = createDomHarness("checks");
    const selection = document.getSelection()!;
    const rows = '<article data-owner="check:a"><span data-field="name"><a>API</a></span></article>' +
      '<article data-owner="check:b" data-version="1">failure</article><article data-owner="check:c">last</article>';
    for (const across of [false, true]) {
      ui.main.innerHTML = rows;
      const range = document.createRange();
      range.selectNodeContents(ui.get("a"));
      if (across) range.setEnd(ui.main.lastElementChild!.firstChild!, 4);
      selection.removeAllRanges();
      selection.addRange(range);
      const restore = rememberSelection(ui.main);
      ui.main.innerHTML = rows.replace('version="1"', 'version="2"');
      restore?.();
      expect(selection.toString()).toBe(across ? "" : "API");
    }
  });
});
