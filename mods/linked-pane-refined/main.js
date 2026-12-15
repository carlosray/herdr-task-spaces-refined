import { resolveSessionTitle } from "./session-title.js";
import { workspaceStyle } from "./ui-kit.js";
// A pane's header, for layouts that frame their panes:
//   { "tab": "active", "pane": { "header": { "content": { "mod": "pane" } } } }
// Shows the program's icon (the app's program table), the agent's name or
// the terminal's title, the folder, and the agent's status; buttons split, zoom and close
// this pane. Props from the app: { pane, terminal }. Click: focus the pane.

import * as herdr from "herdr";
import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, panes, props, run, theme, home, layout, keys, shared, openOverlay } from "herdr";
import { closeSessionPane } from "./close-route.js";
import { TYPE, HEIGHT, RADIUS, SPACE, ICON_SIZE, cardHeader, iconControl } from "./ui-kit.js";

// Match the first visible tab frame, including the active child of a stack.
function paneFrame(node) {
  if (!node || node.hidden) return null;
  if (node.content?.tab && node.content.pane) return node.content.pane;
  let children = node.children ?? [];
  if (node.type === "stack") {
    const visible = children.filter(child => !child.hidden);
    children = [visible.find(child => child.id === node.active) ?? visible[0]];
  }
  for (const child of children) {
    const frame = paneFrame(child);
    if (frame) return frame;
  }
  return null;
}

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

// Keep header controls legible on either a light or a dark terminal background.
function programInk(theme, background) {
  const rgb = [1, 3, 5].map(i => parseInt(background.slice(i, i + 2), 16));
  const linear = channel => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  const light = 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
  const black = (light + 0.05) / 0.05;
  const white = 1.05 / (light + 0.05);
  const ink = black >= white ? 0 : 255;
  const mix = weight => "#" + rgb.map(channel =>
    Math.round(channel + (ink - channel) * weight).toString(16).padStart(2, "0")
  ).join("");
  const foreground = mix(1);
  return {
    ...theme, foreground, muted: mix(0.78), hover: mix(0.12), border: mix(0.16),
    accent: foreground, working: foreground, blocked: foreground, done: foreground,
  };
}

export default class Pane extends View {
  init() { this.hovered = false; }

  me() {
    return panes().find((p) => p.pane === props()?.pane);
  }

  button(t, id, icon, label, command, args, bindings) {
    const action = command === "pane.split" ? `${command}:${args.direction}` : command;
    const shortcut = bindings.find(b => b.section === "global" && b.action === action)?.keys;
    return iconControl(t, label, svg(`mods/linked-pane-refined/${icon}.svg`).size(ICON_SIZE.control)).id(id)
      .when(Boolean(shortcut), el => el.tooltip(`${label} (${shortcut})`))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        if (command === "pane.close") {
          const pane = panes().find((row) => row.pane === args.pane);
          const space = spaces().find((row) => row.tabs.some((tab) => tab.id === pane?.tab));
          return closeSessionPane({pane:args.pane, tab:pane?.tab, space:space?.id});
        }
        run(command, args);
      });
  }

  render() {
    const p = this.me();
    if (!p) return div();
    const base = theme();
    if (shared("refined.zen") && panes().filter(row=>row.tab===p.tab).length===1) {
      if (!workspaceStyle().classic) return div().size_full().bg(base.background);
      return h_flex().size_full().bg(base.background).px(14).items_center().text_color(base.muted)
        .child(div().truncate().text_size(TYPE.meta).tooltip(p.cwd || "").child(folder(p.cwd).split("/").pop() || ""));
    }
    const background = herdr.layoutOptions?.()?.pane_header_color === "program" &&
      /^#[0-9a-f]{6}$/i.test(p.program_background) ? p.program_background : null;
    const t = background ? programInk(base, background) : base;
    const fileTitle = ["linked-files","linked-changes"].includes(p.mod) ? spaces().flatMap(s=>s.tabs??[]).find(tab=>tab.id===p.tab)?.name : null;
    const tab = spaces().flatMap(s=>s.tabs??[]).find(t=>t.id===p.tab);
    const terminal = p.terminal && herdr.terminals().find(t=>t.address===p.terminal);
    const name = fileTitle || resolveSessionTitle(tab,terminal,p).title;
    const pic = icon(p.program, ICON_SIZE.program, t.muted);
    const muted = (shared('task-spaces.muted-sessions') ?? {})[p.terminal];
    const st = muted && ['done', 'blocked'].includes(p.status) ? 'idle' : p.status;
    const pane = p.pane;
    const bottom = paneFrame(layout())?.header?.position === "bottom";
    const bindings = this.hovered ? keys() : [];
    const location = folder(p.cwd);
    const parts = location.split("/");
    const path = [parts.length > 3 ? parts.slice(-2).join("/") : location, p.branch].filter(Boolean).join(" · ");
    return cardHeader(t)
      .id(`pane-head-${pane}`)
      .w_full()
      .gap(SPACE.icon)
      .when(!background, el => el.bg(t.background)).when(Boolean(!workspaceStyle().classic && p.focused && panes().filter(row=>row.tab===p.tab).length>1), el=>el.child(div().size(5).rounded(3).bg(t.accent)))
      .when(bottom, el => el.border_b(0).border_t(workspaceStyle().classic?1:0))
      .on_hover((hovered, cx) => { this.hovered = hovered; cx.notify(); })
      .on_click(() => run("pane.focus", { pane }))
      .when(Boolean(p.terminal && p.status), el => el.on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        const space = spaces().find(s => s.tabs.some(tab => tab.id === p.tab));
        openOverlay({mod: 'better-sidebar-refined', kind: 'popup', width: 230,
          props: {view: 'session-menu', terminal: p.terminal, space: space?.id, generation:terminal?.created_ms, native:terminal?.labels?.['native.session']}});
      }))
      .when(Boolean(pic), (el) => el.child(pic))
      .child(div().min_w(0).max_w(260).truncate().when(!workspaceStyle().classic,el=>el.px(7).py(3).rounded(workspaceStyle().radius).bg(t.foreground.slice(0,7)+"0C")).font_medium().tooltip(name).child(name))
      .when(p.zoomed, el => el.child(h_flex().id(`ph-zoomed-${pane}`).h(20).px(6).gap(4).flex_none()
        .items_center().rounded(RADIUS.inline).bg(t.accent + "24")
        .text_size(TYPE.meta).text_color(t.accent).tooltip("Show all panes").accessibility_label("Show all panes")
        .cursor_pointer().hover(s => s.bg(t.accent + "38"))
        .on_click((_e, cx) => { cx.stop_propagation(); run("pane.zoom", { pane }); })
        .child(svg("mods/linked-pane-refined/unzoom.svg").size(12))
        .child(`Zoomed · ${panes().filter(other => other.tab === p.tab).length} panes`)))
      .child(div().flex_1().min_w(0).truncate().text_ellipsis_start().text_size(TYPE.meta).text_color(t.muted)
        .when(Boolean(path), el => el.tooltip([p.cwd, p.branch].filter(Boolean).join(" · "))).child(path))
      .when(st === "working", el => el.child(div().size(ICON_SIZE.mini).flex_none()
        .text_color(t.working).accessibility_label("Working").tooltip("Working")
        .child(svg("mods/workspace-chrome/spinner.svg").size(ICON_SIZE.mini).spin(900))))
      .when(st === "blocked", el => el.child(div().flex_none().px(SPACE.icon).h(HEIGHT.mini).flex().items_center()
        .rounded(RADIUS.inline).bg(t.blocked + "26").text_size(TYPE.micro).font_medium().text_color(t.blocked).child("Needs input")))
      .when(st === "done", el => el.child(div().size(SPACE.icon).flex_none().rounded(RADIUS.inline).bg(t.done)
        .accessibility_label("Finished unread").tooltip("Finished unread")))
      .when(this.hovered, el => el.child(h_flex().flex_none().items_center()
        .child(this.button(t, `ph-r-${pane}`, "split-right", "Split right", "pane.split", { direction: "right", pane }, bindings))
        .child(this.button(t, `ph-d-${pane}`, "split-down", "Split down", "pane.split", { direction: "down", pane }, bindings))
        .when(!p.zoomed, row => row.child(this.button(t, `ph-z-${pane}`, "zoom", "Zoom pane", "pane.zoom", { pane }, bindings)))
        .child(this.button(t, `ph-x-${pane}`, "close", "Close pane", "pane.close", { pane }, bindings))));
  }
}
