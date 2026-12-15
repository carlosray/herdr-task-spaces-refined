import { resolveSessionTitle } from "./session-title.js";
import { workspaceStyle, sidebarSurface } from "../ui-kit.js";
// One scrolling row with fixed trailing actions.
import { div, svg, image } from "gpui-kit";
import { h_flex, v_flex, Scrollbar } from "gpui-base";
import { spaces, panes, terminals, run, openOverlay, closeOverlay, focused, props, theme, window, shared, setShared, layout, settings } from "herdr";
import { closeSessionPane, closeWorkspaceTab, keepTaskRoot } from "./close-route.js";
import { find } from "../actions/engine.js";
import { TEXT, Icon, IconButton, DropLine } from "./ui.js";

import { toggleZen, rememberPanel } from "../zen.js";
import { HEIGHT, SPACE, TYPE } from "../ui-kit.js";

const CHAR_WIDTH = 8; // Roughly, to size the drag preview.
const TAB_HEIGHT = 29;
const TAB_GAP = 6; // Wide enough for the drop line to stand clear of both tabs.
const BAR_HEIGHT = 42;
const BAR_PADDING = BAR_HEIGHT - TAB_HEIGHT;
const WORKSPACE_TAB_GAP = 4;

const contains = (bounds, point) =>
  bounds &&
  point.x >= bounds.x &&
  point.x <= bounds.x + bounds.width &&
  point.y >= bounds.y &&
  point.y <= bounds.y + bounds.height;

export const tabBarMethods = {
  // A small button that ignores the click a drag's release can leave behind.
  simple(id, content, label, action) {
    return IconButton({
      id,
      content,
      label,
      onClick: (event, cx) => {
        if (!(Date.now() < this.ignoreClickUntil)) action(event, cx);
      },
    });
  },

  tabIcon(tab, ps, t, terminalByAddress, icons) {
    const mine = ps.filter((p) => p.tab === tab.id);
    const lead = mine.find((p) => p.program?.agent) ?? mine[0];
    const tool = lead?.program?.shell ? null : terminalByAddress?.get(lead?.terminal)?.labels?.['agent.tool'];
    const program = icons?.[tool??lead?.program?.key]??lead?.program;
    if (program?.icon) {
      return program.tint
        ? svg(program.icon).size(14).text_color(t.muted)
        : image(program.icon).size(14);
    }
    // Mod panes carry no program, but a mod may publish an icon for itself.
    const modIcon = shared("mod-icons")?.[mine.find((p) => p.mod)?.mod];
    return modIcon ? svg(modIcon).size(14).text_color(t.muted) : null;
  },

  tabLabel(tab, ps, terminalByAddress) {
    const mine = ps.filter(p=>p.tab===tab.id && p.terminal);
    const lead = mine.find(p=>p.program?.agent) ?? mine.find(p=>p.focused) ?? mine[0];
    if (!lead) return tab.name;
    return resolveSessionTitle(tab,terminalByAddress.get(lead.terminal),lead).title;
  },

  closeTab(id=focused()?.tab) {
    closeWorkspaceTab(id);
  },

  closeFocusedPane() {
    closeSessionPane(focused());
  },

  renderProtectedTabMenu() {
    const {overlay,tab,space}=props(),t=theme();
    const entries=[['Rename','tab.rename',{id:tab}],['New tab','tab.new',{space}],['Close tab','tab.close',{id:tab}]];
    const select=([,command,args])=>{
      closeOverlay(overlay);
      if(command==='tab.close')this.closeTab(tab);
      else run(command,args);
    };
    return v_flex().p(5).bg(t.popover).text_color(t.foreground).text_size(TEXT.menu)
      .track_focus(this.menuFocus).on_key_down((event,cx)=>{
        if(event.key==='escape')closeOverlay(overlay);
        else if(event.key==='enter')select(entries[this.menuIndex]);
        else if(event.key==='up'||event.key==='down') {
          this.menuIndex=(this.menuIndex+(event.key==='up'?entries.length-1:1))%entries.length;
          cx.notify();
        } else return;
        cx.stop_propagation();
      })
      .children(entries.map((entry,index)=>div().id(entry[1]).h(31).px(10).flex().items_center().rounded(5)
        .when(index===this.menuIndex,e=>e.bg(t.selected)).when(index!==this.menuIndex,e=>e.hover(s=>s.bg(t.hover)))
        .on_click(()=>select(entry)).child(entry[0])));
  },

  renderWorkspaceTabMenu(t) {
    const { overlay, space, height } = props();
    const ps = panes(), byAddress = new Map(terminals().map(t => [t.address,t]));
    const tabs = (spaces().find(item => item.id === space)?.tabs ?? [])
      .map(tab => ({...tab, name:this.tabLabel(tab,ps,byAddress)}));
    const choose = tab => {
      closeOverlay(overlay);
      if (tab) this.selectWorkspaceTab(tab.id);
    };
    return v_flex().h(height).p(4).bg(t.popover).text_color(t.foreground)
      .track_focus(this.menuFocus).on_key_down((event, cx) => {
        if (event.key === "escape") closeOverlay(overlay);
        else if (event.key === "enter" && !event.is_held) choose(tabs[this.menuIndex]);
        else if ((event.key === "up" || event.key === "down") && tabs.length) {
          this.menuIndex = (this.menuIndex + (event.key === "up" ? -1 : 1) + tabs.length) % tabs.length;
          this.menuScroll.scroll_to_item(this.menuIndex);
          cx.notify();
        } else return;
        cx.stop_propagation();
      })
      .child(v_flex().id("workspace-tab-menu-rows").min_h(0).flex_1().track_scroll(this.menuScroll)
        .overflow_y_scroll().children(tabs.map((tab, index) => h_flex().id(`workspace-menu-${tab.id}`)
          .h(HEIGHT.control).flex_none().px(8).gap(6).items_center().rounded(6).cursor_pointer()
          .text_size(TYPE.control).aria_selected(index === this.menuIndex)
          .when(index === this.menuIndex, el => el.bg(t.selected))
          .when(index !== this.menuIndex, el => el.hover(s => s.bg(t.hover)))
          .on_click(() => choose(tab))
          .child(div().flex_1().min_w(0).truncate().tooltip(tab.name).child(tab.name)))));
  },

  tabItem(tab, space, ps, t, terminalByAddress, icons, workspace = false) {
    const name = this.tabLabel(tab,ps,terminalByAddress);
    const icon = this.tabIcon(tab, ps, t, terminalByAddress, icons);
    const drag = this.tabDrag;
    const refined = workspace && this.config().refinedChrome;
    return h_flex()
      .id(`tab-${tab.id}`)
      .aria_selected(tab.active === true)
      .relative()
      .h(workspace ? workspaceStyle().tab : TAB_HEIGHT)
      .px(refined ? (workspaceStyle().classic ? 6 : 9) : 10)
      .gap(refined ? (workspaceStyle().classic ? 4 : 6) : 7)
      .rounded(workspaceStyle().glass ? 17 : workspaceStyle().islands ? 9 : workspace ? 6 : 7)
      .items_center()
      .flex_none()
      .text_size(workspace ? TYPE.control : TEXT.tab)
      .when(!workspace, el => el.border(1).border_color(tab.active ? t.border : t.chrome))
      .when(workspaceStyle().classic, el=>el.bg(tab.active ? (workspace ? t.selected : t.raised) : t.chrome))
      .when(workspaceStyle().glass, el=>el.border_1().border_color(tab.active ? t.foreground.slice(0,7)+"12" : "#00000000")
        .when(tab.active, row=>row.bg(t.foreground.slice(0,7)+"16").shadow_sm().font_medium()))
      .when(workspaceStyle().islands, el=>el.bg(tab.active ? t.background : t.chrome)
        .when(tab.active,row=>row.font_medium().child(div().absolute().left(8).right(8).bottom(0).h(2).bg(t.accent))))
      .when(workspace, el => el.on_size_change((size, cx) => {
        if (this.tabWidths.get(tab.id) === size.width) return;
        this.tabWidths.set(tab.id, size.width);
        cx.notify();
      }))
      .text_color(tab.active ? t.foreground : t.muted)
      .when(!tab.active, el => el.hover(s => s.bg(t.hover)))
      .active(s => s.bg(t.selected))
      .when(drag?.active && drag.id === tab.id, (el) => el.opacity(0.35))
      .on_mouse_down("left", (event, cx) => this.beginTabDrag({...tab,name}, event, cx))
      .on_mouse_move((event, cx) => this.hoverTab(tab, event, cx))
      .on_mouse_up("left", (event, cx) => this.finishTabDrag(tab, event, cx))
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        this.cancelDrags(cx);
        if(keepTaskRoot(space,spaces())) {
          openOverlay({mod:'better-tabs-refined',kind:'popup',width:200,height:105,props:{mode:'protected-tab-menu',tab:tab.id,space:space.id}});
          return;
        }
        openOverlay({
          mod: "menu",
          kind: "popup",
          width: 200,
          props: { tab: "tab", target: { id: tab.id, space: space.id } },
        });
      })
      .when(Boolean(icon), (el) => el.child(icon))
      .child(
        !workspaceStyle().islands ? div().max_w(this.settings.tabs.max_width).truncate().tooltip(name).child(tab.zoomed ? name+" Z" : name)
          : v_flex().max_w(this.settings.tabs.max_width).gap(1)
          .child(div().truncate().tooltip(name).child(tab.zoomed ? name+" Z" : name))
          .child(div().truncate().text_size(10).text_color(t.muted).child(
              (ps.find(row=>row.tab===tab.id)?.cwd||space?.folder||"").split("/").filter(Boolean).pop() || "/"))
      )
      .when(tab.status === "working", (el) =>
        el.child(Icon("spinner", 12).text_color(t.working).spin(900)),
      )
      .when(["blocked", "done"].includes(tab.status), (el) =>
        el.child(div().size(6).rounded(3).bg(t[tab.status])),
      )
      .when(workspace, el => el.child(div().w(refined ? 16 : 26).flex_none()
        .when(tab.active, slot => slot.child(this.closeTabButton(tab).size(refined ? 16 : 26)))))
      .when(!workspace && tab.active, el => el.child(this.closeTabButton(tab)))
      .when(drag?.active && drag.target?.id === tab.id, (el) =>
        el.child(DropLine(drag.target.after)),
      );
  },

  closeTabButton(tab) {
    return this.simple(`close-${tab.id}`, Icon("close", 12), "Close tab", (_e, cx) => {
      this.cancelDrags(cx);
      this.closeTab(tab.id);
    }).on_mouse_up("left", (_e, cx) => cx.stop_propagation());
  },

  dragPreview(t) {
    const drag = this.tabDrag?.active ? this.tabDrag : this.actionDrag();
    if (!drag?.active) return null;
    const width = Math.min(
      200,
      Math.max(90, String(drag.label).length * CHAR_WIDTH + (drag.icon ? 52 : 32)),
    );
    const x = drag.point.x - (this.barBounds?.x ?? 0);
    // Offset the preview from the pointer so it cannot cover the drop hitbox.
    const left = x + width + 12 < (this.width ?? 1200) ? x + 12 : Math.max(0, x - width - 12);
    return h_flex()
      .id("drag-preview")
      .absolute()
      .left(left)
      .top(4)
      .h(29)
      .w(width)
      .px(9)
      .gap(5)
      .items_center()
      .rounded(7)
      .border(1)
      .border_color(t.accent)
      .bg(t.raised)
      .text_color(t.foreground)
      .opacity(0.95)
      .when(Boolean(drag.icon), (el) => el.child(Icon(drag.icon)))
      .child(div().min_w(0).truncate().child(drag.label));
  },

  // Tabs wrap, and only the layout can make the bar taller. Sizes reach us scaled by
  // zoom, while layout sizes are written as at zoom 1.
  fitHeight(size) {
    const rows = Math.round(size.height / (settings().zoom || 1));
    const height = Math.max(BAR_HEIGHT, rows + BAR_PADDING);
    if (height === this.barHeight) return;
    this.barHeight = height;
    run("layout.resize", { id: find(layout(), "tabs-row") ? "tabs-row" : "tabs", px: height });
  },

  // Room for the macOS traffic lights when the sidebar doesn't already clear them.
  leftPadding() {
    const root = layout();
    const w = window();
    if (w?.platform !== "macos" || w.titlebar !== "none" || w.fullscreen || !root?.traffic_lights)
      return 10;
    const sidebar = find(root, "sidebar");
    const lights = (root.traffic_lights[0] + 64) / (settings().zoom || 1);
    return Math.max(10, lights - (sidebar?.hidden ? 0 : (sidebar?.size?.px ?? 0)));
  },

  syncEmptyWorkspace() {
    const stack = find(layout(), "workspace-content");
    if (!stack) return;
    const space = spaces().find(item => item.active);
    const tabs = space?.tabs ?? [];
    const active = tabs.find(tab => tab.active) ?? tabs[0];
    const hasSplits = active?.panes > 1 && !active.zoomed;
    const preview = shared("session-hub.archive-preview");
    const archiveVisible = preview && stack.children?.some(node => node.id === "archive-details") &&
      (space?.id ?? null) === preview.space && (active?.active ? active.id : null) === preview.tab &&
      shared("session-hub.state")?.archive?.some(entry => entry.id === preview.id && entry.closedAt === preview.closedAt);
    if (preview && !archiveVisible) setShared("session-hub.archive-preview", null);
    const child = archiveVisible ? "archive-details" : space && !tabs.some(tab => tab.panes !== 0) ? "workspace-empty"
      : hasSplits && stack.children?.some(node => node.id === "workspace-split") ? "workspace-split" : "main";
    if (stack.active !== child) run("layout.select", {stack: stack.id, child});
  },

  selectWorkspaceTab(id) {
    if (shared("session-hub.archive-preview")) setShared("session-hub.archive-preview", null);
    run("tab.select", { id });
  },

  renderEmptyWorkspace(t) {
    const space = spaces().find(item => item.active);
    const create = () => openOverlay({mod: "agent-launcher-refined", kind: "popup", width: 480, height: 0.85,
      props: {space: space.id, fixedSpace: true}});
    return v_flex().size_full().items_center().justify_center().gap(12)
      .when(Boolean(space), el => el
        .child(div().text_size(13).text_color(t.muted).child("No sessions in this workspace"))
        .child(h_flex().id("empty-create-session").h(32).px(12).gap(6).rounded(6)
          .items_center().border_1().border_color(t.border).bg(t.raised).text_color(t.foreground)
          .text_size(TEXT.button).cursor_pointer().hover(button => button.bg(t.hover))
          .on_click(create).child(Icon("plus", 12)).child("Create session")));
  },

  render() {
    const mode = this.config().mode;
    if (mode === "protected-tab-menu") return this.renderProtectedTabMenu();
    if (mode === "overflow") return this.renderOverflow();
    const t = theme();
    if (mode === "workspace-tab-menu") return this.renderWorkspaceTabMenu(t);
    if (mode === "panel-toolbar") return this.renderPanelHeader(t);
    if (mode === "panel-footer") return div().size_full().bg(workspaceStyle().islands ? t.background : sidebarSurface(t))
      .when(workspaceStyle().glass, el=>el.rounded_b(19));
    if (mode === "panel-gutter") return div().size_full().bg(workspaceStyle().classic?t.canvas:workspaceStyle().glass?sidebarSurface(t):t.background);
    if (mode === "empty-workspace") return this.renderEmptyWorkspace(t);
    const workspace = mode === "workspace-tabs";
    const refined = workspace && this.config().refinedChrome;
    const panel = workspace && find(layout(), this.config().rememberPanels?.container ?? "panel");
    if (workspace && shared("refined.zen")) {
      const current = spaces().find(s=>s.active);
      const active = current?.tabs?.find(tab=>tab.active);
      const name = active && this.tabLabel(active,panes(),new Map(terminals().map(t => [t.address,t])));
      const title = [current?.name,name].filter(Boolean).join("  /  ");
      return h_flex().size_full().pl(this.leftPadding()).pr(12).items_center().bg(t.background)
        .text_size(TYPE.control).text_color(t.muted)
        .child(div().flex_1().min_w(0).truncate().text_center().child(title))
        .child(div().id("exit-zen").px(8).py(4).rounded(6).cursor_pointer().tooltip("Restore workspace  ⌥⌘Z")
          .hover(s=>s.bg(t.hover).text_color(t.foreground)).on_click(()=>toggleZen()).child("Restore workspace"));
    }
    const sidebarHidden = refined && find(layout(), "sidebar")?.hidden;
    const bar = h_flex()
      .id("better-tabs-root")
      .relative()
      .text_size(TEXT.tab)
      .size_full()
      .min_w(0)
      .px(10)
      .pl(this.leftPadding())
      .pt(workspace ? 0 : BAR_PADDING / 2)
      .pb(refined ? 0 : workspace ? 4 : 0)
      .gap(workspace ? WORKSPACE_TAB_GAP : TAB_GAP)
      .items_start()
      .bg(workspaceStyle().glass ? t.background : t.chrome)
      .when(!workspace, el => el.border_b(1).border_color(t.border))
      .on_size_change((size, cx) => {
        if (this.width !== size.width) {
          this.width = size.width;
          cx.notify();
        }
      })
      .on_mouse_move((event, cx) => this.movePointer(event, cx))
      .on_mouse_up("left", (_event, cx) => {
        this.commitTabDrag(cx);
        this.finishActionDrag(cx);
      })
      .on_mouse_down_out((_event, cx) => this.cancelDrags(cx))
      .on_hover((hovered, cx) => {
        if (!hovered) this.cancelDrags(cx);
      })
      .when(sidebarHidden, el => el.child(this.simple("show-sidebar",
        svg("mods/better-sidebar-refined/icons/panel-left.svg").size(15), "Show sidebar",
        () => run("layout.show", { id: "sidebar" })).mt(10)))
      .child(this.renderTabList(t, workspace))
      .when(!workspace, el => el.child(this.renderToolbar(t)))
      .when(workspace && !workspaceStyle().classic, el=>el.child(this.simple("expand-session",svg("mods/better-sidebar-refined/icons/zen.svg").size(14),
        "Expand session  ⌥⌘Z",()=>toggleZen()).mt((HEIGHT.band-26)/2)))
      .when(panel?.hidden, el => el.child(this.panelToggle(panel).mt((HEIGHT.band-26)/2)));
    if (window()?.buttons) bar.children(this.windowButtons());
    const preview = this.dragPreview(t);
    if (preview) bar.child(preview);
    return bar;
  },

  renderTabList(t, workspace = false) {
    const space = spaces().find((s) => s.active);
    if (workspace && shared("refined.showSessionTabs") === false) return this.compactTabs(space, t);
    const ps = panes();
    const muted = shared('task-spaces.muted-sessions') ?? {};
    const rank = {blocked: 4, done: 3, working: 2, idle: 1};
    const statusByTab = new Map(), mutedTabs = new Set();
    for (const pane of ps) {
      if (muted[pane.terminal] && ['blocked', 'done'].includes(pane.status)) {
        mutedTabs.add(pane.tab);
      } else if (rank[pane.status] > (rank[statusByTab.get(pane.tab)] ?? 0)) {
        statusByTab.set(pane.tab, pane.status);
      }
    }
    const tabs = (space?.tabs ?? []).map(tab =>
      mutedTabs.has(tab.id) ? {...tab, status: statusByTab.get(tab.id) ?? 'idle'} : tab);
    const terminalByAddress = new Map(terminals().map(t=>[t.address,t]));
    const icons = shared('agent-settings.icons')??{};
    const item = tab => this.tabItem(tab, space, ps, t, terminalByAddress, icons, workspace);
    if (workspace) return this.workspaceTabStrip(tabs, item, space?.id, t);
    return h_flex()
      .id("tab-scroll")
      .flex_1()
      .min_w(0)
      .flex_wrap()
      .items_center()
      .gap(TAB_GAP)
      .on_size_change((size) => this.fitHeight(size))
      .children(tabs.map(item))
      .child(this.newTabButton(tabs));
  },

  openTabList(tabs, space) {
    if (!tabs.length) return;
    const height = Math.min(360, tabs.length * HEIGHT.control + 8);
    openOverlay({ mod: "better-tabs-refined", kind: "popup", width: 280, height,
      props: { mode: "workspace-tab-menu", space, height, index: Math.max(0, tabs.findIndex(tab=>tab.active)) } });
  },

  compactTabs(space, t) {
    const tabs = space?.tabs ?? [], active = tabs.find(tab=>tab.active) ?? tabs[0];
    const label = active && this.tabLabel(active, panes(), new Map(terminals().map(t=>[t.address,t])));
    const show = () => this.openTabList(tabs, space.id);
    this.scrolledTab = null;
    return h_flex().flex_1().min_w(0).h_full().items_center().gap(SPACE.row)
      .child(h_flex().flex_1().min_w(0).items_center().justify_center()
        .when(Boolean(active), el=>el.child(h_flex().id("session-switcher").min_w(0).max_w(340)
          .px(8).h(26).gap(6).items_center().rounded(7).cursor_pointer().tab_index(0)
          .text_color(t.muted).text_size(TYPE.control).tooltip("Switch tabs")
          .accessibility_label("Switch tabs, " + label).hover(s=>s.bg(t.hover).text_color(t.foreground))
          .focus(s=>s.bg(t.selected)).on_click(show).on_key_down((e,cx)=>{
            if (!e.is_held && ["enter","space","down"].includes(e.key)) { cx.stop_propagation(); show(); }
          })
          .child(div().min_w(0).truncate().child(label))
          .child(Icon("mods/better-sidebar-refined/icons/chevron-down.svg", 12).flex_none()))))
      .child(this.newTabButton([]));
  },

  workspaceTabStrip(tabs, item, space, t) {
    const active = tabs.find(tab => tab.active);
    const index = tabs.indexOf(active);
    const widths = tabs.map(tab => this.tabWidths.get(tab.id) ?? 0);
    const used = widths.reduce((a,b)=>a+b,0) + Math.max(0,tabs.length-1)*WORKSPACE_TAB_GAP*(settings().zoom || 1);
    const more = used > (this.stripWidth ?? Infinity);
    // Reveal only on a real geometry/selection change. Manual scrolling stays put.
    const narrow = !find(layout(), this.config().rememberPanels?.container ?? "panel")?.hidden;
    const stripId = narrow ? "tab-scroll-panel" : "tab-scroll";
    const scroll = narrow ? this.panelTabScroll : this.tabScroll;
    const position = JSON.stringify([space,active?.id,index,stripId,this.stripWidth,widths]);
    if (index >= 0 && position !== this.scrolledTab) {
      this.scrolledTab = position;
      scroll.scroll_to_item(index);
    }
    const strip = h_flex().id(stripId).w_full().min_w(0).h(workspaceStyle().tab + SPACE.row).pb(SPACE.row)
      .gap(WORKSPACE_TAB_GAP).items_center().track_scroll(scroll).overflow_x_scroll()
      .on_size_change((size,cx)=>{
        if (this.stripWidth !== size.width) {
          this.stripWidth = size.width;
          cx.notify();
        }
        this.fitWorkspaceBand();
      }).children(tabs.map(item));
    const label = `All ${tabs.length} tabs`;
    const edge = (side) => h_flex().absolute()[side](0).top(0).bottom(SPACE.row)
      .children(Array.from({length:10},(_,i)=>div().w(1.6).h_full().bg(workspaceStyle().glass ? t.background : t.chrome)
        .opacity(Math.pow((side==="left"?10-i:i+1)/10,1.3))));
    const overflow = h_flex().w(26).h(workspaceStyle().tab).flex_none().items_center().justify_center()
      .when(more, el => el.child(this.simple("workspace-tab-overflow",
        Icon("mods/better-sidebar-refined/icons/chevron-down.svg", 15).text_color(t.foreground), label,
        () => this.openTabList(tabs, space))));
    return h_flex().min_w(0).flex_1().h_full().items_end().gap(WORKSPACE_TAB_GAP)
      .child(v_flex().flex_1().min_w(0).h(workspaceStyle().tab+SPACE.row).relative()
        .child(strip).when(more,el=>el.child(edge("left")).child(edge("right"))).child(Scrollbar.horizontal(stripId).absolute().inset_0().mode("scrolling").opacity(.32))).child(overflow.mb(SPACE.row).when(more,el=>el.rounded(10).bg(t.foreground.slice(0,7)+"0D"))).child(this.newTabButton(tabs).h(workspaceStyle().tab).mb(SPACE.row));
  },

  fitWorkspaceBand() {
    const px = HEIGHT.band;
    const band = find(layout(), "tabs-row");
    if (band && band.size?.px !== px) run("layout.resize", { id: band.id, px });
  },

  // Dropping a tab on the + puts it last.
  newTabButton(tabs) {
    const asLast = (event) => ({ ...event, local_position: { x: Infinity } });
    return this.simple("tab-new", Icon("plus", 14), "New tab", () =>
      openOverlay({ mod: "agent-launcher-refined", kind: "popup", width: 480, height: 0.85, props: { space: spaces().find((s) => s.active)?.id, fixedSpace: true } }),
    )
      .on_mouse_move((event, cx) => {
        if (tabs.length) this.hoverTab(tabs.at(-1), asLast(event), cx);
      })
      .on_mouse_up("left", (event, cx) => {
        if (this.tabDrag && tabs.length) this.finishTabDrag(tabs.at(-1), asLast(event), cx);
      });
  },

  panelToggle(panel) {
    return this.simple("panel-toggle", Icon("mods/better-sidebar-refined/icons/panel-right.svg", 15),
      panel.hidden ? "Show right sidebar" : "Hide right sidebar", () => { rememberPanel(panel.hidden ? true : null); run("layout.toggle", { id: panel.id }); });
  },

  renderPanelHeader(t) {
    const panel = find(layout(), this.config().panel ?? "panel");
    if (this.config().refinedChrome) {
      return h_flex().id("right-sidebar-header").size_full().min_w(0).px(SPACE.row)
        .gap(SPACE.small).items_center().bg(workspaceStyle().islands?t.chrome:sidebarSurface(t)).when(workspaceStyle().glass,el=>el.rounded_t(19))
        .on_size_change((size, cx) => {
          const width = size.width / (settings().zoom || 1);
          if (this.width !== width) { this.width = width; cx.notify(); }
        })
        .on_mouse_up("left", (_event, cx) => this.finishActionDrag(cx))
        .on_mouse_down_out((_event, cx) => this.cancelDrags(cx))
        .child(this.renderToolbar(t, true))
        .child(div().flex_1().min_w(0))
        .when(Boolean(panel), el => el.child(this.panelToggle(panel)));
    }
    return v_flex().id("right-sidebar-header").size_full().min_w(0).bg(workspaceStyle().classic?t.chrome:t.background)
      .on_size_change((size, cx) => {
        if (this.width !== size.width) { this.width = size.width; cx.notify(); }
      })
      .on_mouse_up("left", (_event, cx) => this.finishActionDrag(cx))
      .on_mouse_down_out((_event, cx) => this.cancelDrags(cx))
      .child(h_flex().h(46).px(10).items_center().justify_end().flex_none()
        .when(Boolean(panel), el => el.child(this.panelToggle(panel))))
      .child(h_flex().h(36).px(8).items_center().min_w(0).flex_none()
        .child(this.renderToolbar(t, true)));
  },

  renderToolbar(t, panel = false) {
    const { visible, overflow } = this.toolbar();
    const toolbar = h_flex()
      .id("action-toolbar")
      .h(TAB_HEIGHT)
      .gap(this.config().refinedChrome ? SPACE.small : TAB_GAP)
      .items_center()
      .flex_none()
      .on_mouse_move((event, cx) => {
        const drag = this.actionDrag();
        if (!drag || contains(drag.target?.bounds, event.position ?? drag.point)) return;
        this.moveActionDrag(event, cx, {
          kind: "toolbar",
          id: visible.at(-1)?.id ?? null,
          after: true,
          bounds: event.bounds,
        });
      })
      .on_hover((hovered, cx) => {
        if (!hovered && this.actionDrag()?.target) this.moveActionDrag({}, cx, null);
      });
    let group;
    for (const entry of visible) {
      if (group !== undefined && entry.group !== group)
        toolbar.child(div().w(1).h(16).mx(4).bg(t.border));
      group = entry.group;
      toolbar.child(this.actionButton(entry));
    }
    return toolbar
      .when(!panel || overflow.length > 0 || Boolean(this.actionDrag()?.active), el => el.child(this.moreButton(overflow, t)));
  },

  // The ⋮: lists hidden actions, and takes a dragged action to hide it.
  moreButton(overflow, t) {
    const drag = this.actionDrag();
    return this.simple(
      "actions-more",
      Icon("more-vertical", 16),
      "More actions · drop a toolbar action here to hide it",
      () => this.openActions(overflow),
    )
      .when(drag?.active && drag.target?.kind === "overflow", (el) =>
        el.bg(t.selected).border(1).border_color(t.accent),
      )
      .on_mouse_down("left", (event, cx) => {
        cx.stop_propagation();
        this.moreBounds = event.bounds ?? this.moreBounds;
      })
      .on_mouse_move((event, cx) => {
        this.moreBounds = event.bounds ?? this.moreBounds;
        this.moveActionDrag(event, cx, { kind: "overflow", bounds: event.bounds });
      })
      .on_mouse_up("left", (_event, cx) => {
        cx.stop_propagation();
        this.finishActionDrag(cx);
      });
  },

  // Windows and Linux draw their own window controls.
  windowButtons() {
    const w = window();
    const windows = w.platform === "windows";
    return [
      this.simple("minimize", windows ? Icon("win-min", 16) : "−", "Minimize", () =>
        run("window.minimize"),
      ),
      this.simple(
        "maximize",
        windows ? Icon(w.maximized ? "win-restore" : "win-max", 16) : "□",
        "Maximize",
        () => run("window.maximize"),
      ),
      this.simple("close-window", Icon("close", 13), "Close window", () => run("window.close")),
    ];
  },
};
