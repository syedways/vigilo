export type Child = Node | string | number | boolean | null | undefined | Child[];

export const Fragment = Symbol("Fragment");

const SVG_NS = "http://www.w3.org/2000/svg";
const SVG_TAGS = new Set([
  "svg",
  "g",
  "path",
  "polyline",
  "line",
  "rect",
  "circle",
  "text",
  "title",
  "desc",
]);

type Props = Record<string, unknown> | null;

function appendChild(parent: Node, child: Child): void {
  if (child == null || typeof child === "boolean") return;
  if (Array.isArray(child)) {
    for (const item of child) appendChild(parent, item);
    return;
  }
  parent.append(typeof child === "object" ? (child as Node) : String(child));
}

export function h(
  tag: string | typeof Fragment | ((props: Record<string, unknown>) => Node),
  props: Props,
  ...children: Child[]
): Node {
  if (typeof tag === "function") {
    return tag({ ...(props ?? {}), children });
  }
  if (tag === Fragment) {
    const frag = document.createDocumentFragment();
    appendChild(frag, children);
    return frag;
  }
  const node = SVG_TAGS.has(tag)
    ? document.createElementNS(SVG_NS, tag)
    : document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (key === "children" || value == null || value === false) continue;
      if (key === "ref" && typeof value === "function") {
        (value as (el: Element) => void)(node);
      } else if (key.startsWith("on") && typeof value === "function") {
        node.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
      } else if (value === true) {
        node.setAttribute(key, key.startsWith("aria-") ? "true" : "");
      } else {
        node.setAttribute(key, String(value));
      }
    }
  }
  appendChild(node, children);
  return node;
}

declare global {
  namespace JSX {
    type Element = HTMLElement | SVGElement;
    interface IntrinsicElements {
      [elemName: string]: Record<string, unknown>;
    }
  }
}
