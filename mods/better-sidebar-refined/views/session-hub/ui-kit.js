import { div } from "gpui-kit";
import { h_flex } from "gpui-base";

import { shared } from "herdr";

// The native layout is the only selection state. Read it when rendering, including overlays.
export const STYLES = [
  { id: "task-spaces-refined", name: "Classic", classic: true, band: 44, tab: 28, header: 32, radius: 6, session: 44 },
  { id: "task-spaces-glass", name: "Glass", glass: true, band: 52, tab: 34, header: 32, radius: 14, session: 50 },
  { id: "task-spaces-islands", name: "Islands", islands: true, band: 54, tab: 40, header: 34, radius: 8, session: 48 },
];
export function workspaceStyle() {
  const name = shared("layout");
  return STYLES.find(style => style.id === name) ?? STYLES[0];
}
export function sidebarSurface(t, style = workspaceStyle()) {
  if (style.glass) return t.chrome.slice(0,7) + "D8";
  return style.islands ? t.canvas : t.chrome;
}

export const TYPE = Object.freeze({ micro: 10, meta: 11, control: 12, body: 13, title: 15 });
export const HEIGHT = Object.freeze({ mini: 20, control: 28, get header() { return workspaceStyle().header; }, row: 32, rowTwo: 44, get band() { return workspaceStyle().band; }, footer: 28 });
export const RADIUS = Object.freeze({ inline: 4, get control() { return workspaceStyle().radius; }, get surface() { return workspaceStyle().glass ? 14 : 8; }, card: 10 });
export const SPACE = Object.freeze({ small: 4, icon: 6, row: 8, card: 12, section: 16 });
export const ICON_SIZE = Object.freeze({ mini: 12, control: 14, program: 16 });

export function controlState(element, t, { selected = false, disabled = false } = {}) {
  if (disabled) return element.opacity(0.45);
  const style = workspaceStyle();
  return element
    .when(selected, el => style.glass ? el.bg(t.foreground.slice(0,7)+"1D").shadow_sm()
      : style.islands ? el.bg(t.accent.slice(0,7)+"24").text_color(t.accent).font_medium() : el.bg(t.selected))
    .when(!selected, el => el.hover(style => style.bg(t.hover)))
    .active(style => style.bg(t.selected));
}

export function cardHeader(t) {
  return h_flex().h(HEIGHT.header).flex_none().px(SPACE.card).gap(SPACE.row)
    .items_center().text_size(TYPE.control).text_color(t.foreground)
    .when(workspaceStyle().classic, el=>el.border_b(1).border_color(t.border));
}

export function iconControl(t, label, icon) {
  return controlState(div().size(HEIGHT.control).flex_none().flex()
    .items_center().justify_center().rounded(RADIUS.control)
    .text_color(t.muted).cursor_pointer().accessibility_label(label).tooltip(label).child(icon), t);
}

export function panelSurface(root,t) {
  const style = workspaceStyle();
  return root.size_full().min_h(0).overflow_hidden()
    .when(style.classic, el=>el.rounded(RADIUS.card).border_1().border_color(t.border))
    .bg(style.glass ? sidebarSurface(t,style) : t.background).text_color(t.foreground).text_size(TYPE.body);
}
