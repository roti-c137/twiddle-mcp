import { XMLParser } from "fast-xml-parser";
import { makeNode, type NodeState, type UINode } from "./model.js";

const ROLE_MAP: Record<string, string> = {
  Button: "button",
  ImageButton: "button",
  MaterialButton: "button",
  TextView: "text",
  EditText: "textfield",
  AutoCompleteTextView: "textfield",
  ImageView: "image",
  Switch: "switch",
  SwitchCompat: "switch",
  ToggleButton: "switch",
  CheckBox: "checkbox",
  RadioButton: "checkbox",
  SeekBar: "slider",
  ProgressBar: "spinner",
  RecyclerView: "list",
  ListView: "list",
  GridView: "list",
  ScrollView: "scroll",
  NestedScrollView: "scroll",
  HorizontalScrollView: "scroll",
  ViewPager: "scroll",
  Spinner: "picker",
  TabLayout: "tabbar",
  Toolbar: "navbar",
  ActionBar: "navbar",
  WebView: "webview",
};

interface Uia2Attrs {
  class?: string;
  text?: string;
  "content-desc"?: string;
  "resource-id"?: string;
  bounds?: string;
  enabled?: string;
  focused?: string;
  selected?: string;
  checked?: string;
  clickable?: string;
  displayed?: string;
}

function roleOf(className: string, clickable: boolean): string {
  const short = className.split(".").pop() ?? className;
  const mapped = ROLE_MAP[short];
  if (mapped) return mapped;
  // Compose apps report android.view.View for everything; use clickability as the hint.
  if (clickable) return "button";
  if (/Layout|ViewGroup|View$/.test(short)) return "group";
  return "other";
}

function parseBounds(bounds: string | undefined): { x: number; y: number; w: number; h: number } {
  const m = bounds?.match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
  if (!m) return { x: 0, y: 0, w: 0, h: 0 };
  const [l, t, r, b] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  return { x: l, y: t, w: r - l, h: b - t };
}

function toNode(tag: string, attrs: Uia2Attrs, children: UINode[]): UINode | null {
  if (attrs.displayed === "false") return null;

  const className = attrs.class ?? tag;
  const clickable = attrs.clickable === "true";
  const role = roleOf(className, clickable);
  const label = attrs["content-desc"] || undefined;
  const text = attrs.text || undefined;
  // Strip the package prefix from resource-id ("com.app:id/login" → "login").
  const identifier = attrs["resource-id"] ? attrs["resource-id"].split("/").pop() : undefined;

  if (role === "group" && !label && !identifier && children.length === 1) {
    return children[0]!;
  }

  const states: NodeState[] = [];
  if (attrs.enabled === "false") states.push("disabled");
  if (attrs.focused === "true") states.push("focused");
  if (attrs.selected === "true") states.push("selected");
  if (attrs.checked === "true") states.push("checked");

  return makeNode({
    role,
    label,
    text,
    identifier,
    frame: parseBounds(attrs.bounds),
    states: states.length ? states : undefined,
    children: children.length ? children : undefined,
  });
}

/** Normalize a uiautomator2-server /source (or `uiautomator dump`) XML hierarchy. */
export function normalizeAndroid(xml: string): UINode | null {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "",
    preserveOrder: true,
  });
  const parsed = parser.parse(xml) as OrderedElement[];

  const convert = (el: OrderedElement): UINode | null => {
    const tag = Object.keys(el).find((k) => k !== ":@");
    if (!tag || tag === "#text" || tag.startsWith("?")) return null;
    const raw = el[tag];
    const childElements = Array.isArray(raw) ? (raw as OrderedElement[]) : [];
    const children = childElements.map(convert).filter((c): c is UINode => c !== null);
    const attrs = (el[":@"] ?? {}) as Uia2Attrs;
    if (tag === "hierarchy") {
      // Unwrap the synthetic <hierarchy> root.
      if (children.length === 1) return children[0]!;
      return makeNode({ role: "group", frame: { x: 0, y: 0, w: 0, h: 0 }, children });
    }
    return toNode(tag, attrs, children);
  };

  const root = parsed.map(convert).find((n) => n !== null);
  return root ?? null;
}

type OrderedElement = Record<string, unknown> & { ":@"?: Record<string, string> };
