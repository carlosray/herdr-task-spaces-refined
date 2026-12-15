import { workspaceStyle, sidebarSurface } from "../ui-kit.js";
import { toggleZen } from "../zen.js";
import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { theme, run, updates, layout, props, focused, shared, setShared } from "herdr";
import { Icon, SIZE, REVEAL_CURRENT } from "./ui.js";
import { findNode } from "./find-node.js";

export class Footer {
  init(given, cx) {
    this.refinedChrome = (props()?.refinedChrome ?? given?.refinedChrome) === true;
  }

  button(id, label, action, t, icons) {
    return h_flex()
      .id(id)
      .h(this.refinedChrome ? 24 : SIZE.icon)
      .px(6)
      .gap(3)
      .flex_none()
      .items_center()
      .rounded(6)
      .text_color(t.muted)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .accessibility_label(label)
      .tooltip(label)
      .on_click(action)
      .children(icons);
  }

  revealCurrent() {
    const target=focused();
    if(!target?.space)return;
    const requestId=`current-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    setShared(REVEAL_CURRENT,{requestId,space:target.space,tab:target.tab,pane:target.pane,terminal:target.terminal});
  }

  render() {
    const t = theme();
    const rail = this.refinedChrome && (findNode(layout(), "sidebar")?.size?.px ?? 268) < 160;
    const canReveal = this.refinedChrome && Boolean(focused()?.space);
    const updateDot = updates().app.ready ? [div().size(6).rounded_full().bg(t.accent)] : [];
    return h_flex()
      .id("sidebar-footer")
      .size_full()
      .px(8)
      .gap(2)
      .when(rail && canReveal, el => el.px(2))
      .when(rail, el => el.justify_center())
      .when(workspaceStyle().glass, el=>el.rounded_b(19))
      .when(this.refinedChrome && workspaceStyle().classic, el => el.border_r(1))
      .items_center()
      .bg(sidebarSurface(t))
      .border_t(workspaceStyle().classic?1:0)
      .border_color(t.border)
      .child(
        this.button("settings", "Settings", () => run("mod.open", {name:"better-config-refined"}), t, [
          Icon("settings"),
          ...updateDot,
        ]).when(rail && canReveal, el => el.px(3)),
      )
      .when(!rail && workspaceStyle().classic, el => el.child(this.button("zen", "Expand session  ⌥⌘Z", toggleZen, t, [Icon("zen",14)])))
      .when(!rail, el => el.child(
        this.button("machine", "Add machine", () => run("mod.open", { name: "machine-add" }), t, [
          Icon("plus", 12),
          Icon("server"),
        ]),
      ))
      .when(canReveal, el => el.child(div().flex_1()).child(
        this.button("reveal-current", "Show current session in Spaces", () => this.revealCurrent(), t, [Icon("locate", 14)]).when(rail, button => button.px(3)),
      ));
  }
}
