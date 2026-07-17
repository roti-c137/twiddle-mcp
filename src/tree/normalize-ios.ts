import { makeNode, type NodeState, type UINode } from "./model.js";

/** Shape of a node in WebDriverAgent's GET /source?format=json response. */
export interface WdaNode {
  type: string; // "XCUIElementTypeButton"
  label?: string | null;
  name?: string | null; // accessibilityIdentifier
  value?: string | null;
  rect: { x: number; y: number; width: number; height: number };
  isEnabled?: string | boolean;
  isVisible?: string | boolean;
  isSelected?: string | boolean;
  hasFocus?: string | boolean;
  children?: WdaNode[];
}

const ROLE_MAP: Record<string, string> = {
  Button: "button",
  StaticText: "text",
  TextField: "textfield",
  SecureTextField: "textfield",
  TextView: "textfield",
  SearchField: "textfield",
  Image: "image",
  Icon: "image",
  Switch: "switch",
  Toggle: "switch",
  Slider: "slider",
  Link: "link",
  Cell: "cell",
  Table: "list",
  CollectionView: "list",
  ScrollView: "scroll",
  NavigationBar: "navbar",
  TabBar: "tabbar",
  TabGroup: "tabbar",
  Picker: "picker",
  PickerWheel: "picker",
  PageIndicator: "other",
  ActivityIndicator: "spinner",
  ProgressIndicator: "spinner",
  Alert: "alert",
  Sheet: "alert",
  Keyboard: "keyboard",
};

function truthy(v: string | boolean | undefined): boolean {
  return v === true || v === "1" || v === "true";
}

function roleOf(type: string): string {
  const short = type.replace(/^XCUIElementType/, "");
  return ROLE_MAP[short] ?? (short === "Application" || short === "Window" || short === "Other" ? "group" : "other");
}

/**
 * Normalize a WDA source tree. Invisible elements are dropped entirely
 * (WDA reports the full element tree including off-screen views).
 * Structural "group" nodes with a single child are collapsed to keep the
 * rendered tree shallow — labels/identifiers on the group are preserved by
 * NOT collapsing groups that carry their own semantics.
 */
export function normalizeIos(raw: WdaNode): UINode | null {
  // isVisible is absent on the root Application node in some WDA versions.
  if (raw.isVisible !== undefined && !truthy(raw.isVisible)) return null;

  const children = (raw.children ?? [])
    .map(normalizeIos)
    .filter((c): c is UINode => c !== null);

  const role = roleOf(raw.type);
  const label = raw.label || undefined;
  const identifier = raw.name && raw.name !== raw.label ? raw.name : undefined;
  const text = raw.value != null && raw.value !== "" ? String(raw.value) : role === "text" ? label : undefined;

  // Collapse anonymous single-child wrappers.
  if (role === "group" && !label && !identifier && children.length === 1) {
    return children[0]!;
  }

  const states: NodeState[] = [];
  if (raw.isEnabled !== undefined && !truthy(raw.isEnabled)) states.push("disabled");
  if (truthy(raw.isSelected)) states.push("selected");
  if (truthy(raw.hasFocus)) states.push("focused");

  return makeNode({
    role,
    label: role === "text" && label === text ? undefined : label,
    text,
    identifier,
    frame: { x: raw.rect.x, y: raw.rect.y, w: raw.rect.width, h: raw.rect.height },
    states: states.length ? states : undefined,
    children: children.length ? children : undefined,
  });
}
