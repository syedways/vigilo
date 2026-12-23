// Scope browser selections to a sample without copying its evidence into attributes.
export const evidenceKeys = new WeakMap<Element, string>();
export type Child = Node | string | number | boolean | null | undefined | Child[];

export function Fragment({ children }: { children?: Child[] }) {
  const frag = document.createDocumentFragment();
  appendChild(frag, children);
  return frag;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const SVG_TAGS = new Set(["svg", "g", "path", "polyline", "line", "rect", "circle", "text", "title", "desc"]);

type Attribute = string | number | boolean | null | undefined;
type Props = Record<string, Attribute | EventListener> | null;

function appendChild(parent: ParentNode, child: Child): void {
  if (child == null || typeof child === "boolean") return;
  if (Array.isArray(child)) {
    for (const item of child) appendChild(parent, item);
    return;
  }
  parent.append(typeof child === "object" ? child : String(child));
}

export function h(
  tag: string | typeof Fragment | ((props: Record<string, unknown> & { children: Child[] }) => Node),
  props: Props,
  ...children: Child[]
): Node {
  if (typeof tag === "function") {
    return tag({ ...(props ?? {}), children });
  }
  const node = SVG_TAGS.has(tag) ? document.createElementNS(SVG_NS, tag) : document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (key === "children" || value == null || value === false) continue;
      if (key === "evidenceKey" && typeof value === "string") {
        evidenceKeys.set(node, value);
        node.setAttribute("data-owner", "sample");
      } else if (key.startsWith("on") && typeof value === "function") {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (value === true) {
        node.setAttribute(key, key.startsWith("aria-") ? "true" : "");
      } else if (typeof value !== "function") {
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
    type IntrinsicElements = {
      [K in keyof HTMLElementTagNameMap | keyof SVGElementTagNameMap]: {
        onClick?: (event: MouseEvent & { currentTarget: Element }) => void;
        onInput?: (
          event: Event & {
            currentTarget: K extends keyof HTMLElementTagNameMap ? HTMLElementTagNameMap[K] : SVGElement;
          },
        ) => void;
        [attribute: string]: Attribute | ((value: never) => void);
      };
    };
  }
}
