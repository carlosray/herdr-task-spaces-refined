import * as herdr from "herdr";
import { layout, run, shared, setShared, window } from "herdr";
import { findNode } from "./find-node.js";

const WIDE = 160;

export function sidebarButtonLabel(collapsed) {
  if (collapsed) return "Expand sidebar";
  return herdr.layoutOptions?.()?.sidebar_button === "hide" ? "Hide sidebar" : "Collapse to rail";
}

export function showSidebar() {
  const sidebar = findNode(layout(), "sidebar");
  if (!sidebar) return;
  if (sidebar.hidden) run("layout.show", { id: "sidebar" });
  if (sidebar.size?.px < WIDE)
    run("layout.resize", { id: "sidebar", px: Math.max(WIDE, shared("sidebar.width") ?? 268) });
  if (shared("sidebar.collapsed")) setShared("sidebar.collapsed", false);
}

export function toggleSidebar() {
  const sidebar = findNode(layout(), "sidebar");
  if (!sidebar) return;
  if (sidebar.hidden || sidebar.size?.px < WIDE) {
    showSidebar();
    return;
  }
  setShared("sidebar.width", sidebar.size?.px ?? 268);
  if (herdr.layoutOptions?.()?.sidebar_button === "hide") {
    run("layout.hide", { id: "sidebar" });
    return;
  }
  const w = window();
  const traffic = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen;
  setShared("sidebar.collapsed", true);
  run("layout.resize", { id: "sidebar", px: traffic ? 76 : 44 });
}
