// The button that hides and shows the right panel, in its own small block beside
// the tab bar, and the key command that does the same.
import { toggleZen, rememberPanel } from "../zen.js";
import { h_flex } from "gpui-base";
import { theme, run, props, layout, nextCommand } from "herdr";
import { findNode } from "./find-node.js";
import { IconButton } from "./ui.js";
import { SpaceNavigation } from "./navigation.js";

export class PanelToggle {
  init(_props, cx) {
    const navigation = new SpaceNavigation();
    cx.spawn(async () => {
      for (;;) {
        const command = await nextCommand();
        if (command === "zen") toggleZen();
        else if (command === "toggle-panel") this.toggle();
        else if (command === "space-prev") navigation.move(-1);
        else if (command === "space-next") navigation.move(1);
      }
    });
  }

  panel() {
    return findNode(layout(), props()?.target ?? "panel");
  }

  // Hide the container, not its active child, so reopening keeps the selection.
  toggle() {
    const panel = this.panel();
    if (panel) rememberPanel(panel.hidden ? true : null);
    if (panel) run("layout.toggle", { id: panel.id });
  }

  render() {
    if (props()?.keyOnly) return h_flex();
    const t = theme();
    const panel = this.panel();
    const bar = h_flex()
      .id("panel-toggle-bar")
      .size_full()
      .pr(10)
      .items_center()
      .justify_end()
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border);
    if (!panel) return bar;
    return bar.child(
      IconButton({
        id: "panel-toggle",
        icon: "panel-right",
        label: panel.hidden ? "Show sidebar" : "Hide sidebar",
        iconSize: 16,
        muted: panel.hidden,
        onClick: () => this.toggle(),
      }),
    );
  }
}
