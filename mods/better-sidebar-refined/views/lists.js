import { resolveSessionTitle } from "./session-title.js";
import { workspaceStyle, sidebarSurface } from "../ui-kit.js";
// Spaces and agents in one block. Combined (the default): tabs for Spaces, with
// each space's tabs and agents under it, and Agents. With `combined: false` in the settings: the
// two lists one above the other, as two blocks of this mod would draw them.
import { v_flex, h_flex } from "gpui-base";
import { theme, setAgentOrder, props, layout, run, shared, setShared, window, settings } from "herdr";
import { Spaces } from "./spaces.js";
import { Agents } from "./agents.js";
import { TEXT, ROW_END, Badge, Rail, Icon, IconButton, REVEAL_CURRENT, onActivateKey, taskSeparation, sidebarIndent, sidebarIcon, highlightSession, spaceChild, hasSpaceMarker } from "./ui.js";

import { SessionDrag } from "./session-drag.js";
import { agentSession } from "./session-order.js";
import { checkoutContexts, flatCheckoutGroups } from "./tree-model.js";

import { SessionHub } from "./session-hub/main.js";
import { ARCHIVE_PREVIEW } from "./session-hub/model.js";

import { HEIGHT, SPACE, TYPE, controlState } from "../ui-kit.js";
import { findNode } from "./find-node.js";
import { sidebarButtonLabel, toggleSidebar } from "./sidebar-visibility.js";

const TABS = ["spaces", "agents", "archive"];
const WIDTH_BREAKS = [160, 214, 240, 300, 330, 400];

export class Lists {
  init(given, cx) {
    this.refinedChrome = (props()?.refinedChrome ?? given?.refinedChrome) === true;
    this.spacesWidth = 268;
    this.minimalChrome = (props()?.minimalChrome ?? given?.minimalChrome) === true;
    this.spaces = new Spaces();
    this.spaces.init(given, cx);
    this.spaces.refinedChrome = this.refinedChrome;
    if (this.refinedChrome) {
      this.spaces.revealScroll = this.spaces.scroll;
      this.lastReveal = shared('better-sidebar.revealed');
    }

    this.agents = new Agents();
    this.agents.init(given, cx);
    this.agents.refinedChrome = this.refinedChrome;
    this.sessionDrag=new SessionDrag();
    this.agents.sessionDrag=this.sessionDrag;this.spaces.sessionDrag=this.sessionDrag;
    this.archive = new SessionHub();
    this.archive.init({ hubView: "archive" }, cx);
    const saved = localStorage.getItem("lists.tab");
    this.tab = TABS.includes(saved) ? saved : "spaces";
  }

  pick(tab, cx) {
    if (this.tab === "spaces" && tab !== "spaces") this.spaces.clearSpaceDrag(cx);
    if (tab !== "archive" && this.tab === "archive" && shared(ARCHIVE_PREVIEW)) setShared(ARCHIVE_PREVIEW, null);
    this.tab = tab;
    localStorage.setItem("lists.tab", tab);
    if (tab === "archive") this.archive.input?.focus();
    cx.notify();
  }

  render() {
    if (!this.refinedChrome || !workspaceStyle().islands) return this.renderList();
    const t=theme();
    const list=this.renderList();
    const width=findNode(layout(),"sidebar")?.size?.px ?? 388;
    if(width<276)return list;
    const icons={spaces:"layers",agents:"terminal",archive:"host-archive"};
    const rail=v_flex().w(46).h_full().pt(57).flex_none().items_center().gap(6).bg(t.canvas)
      .children(TABS.filter(id=>id!=="archive"||this.spaces.settings.archive!==false).map(id=>{
        const label=id[0].toUpperCase()+id.slice(1);
        return controlState(v_flex().id("side-mode-"+id).size(38).rounded(12).items_center()
           .justify_center().text_color(t.muted).cursor_pointer().tooltip(label).aria_selected(this.tab===id)
           .tab_index(0).accessibility_label(label).focus(e=>e.bg(t.selected))
           .child(Icon(icons[id],18)).on_click((_e,cx)=>this.pick(id,cx))
           .on_key_down(onActivateKey((_e,cx)=>this.pick(id,cx))),t,{selected:this.tab===id});
      }));
    return h_flex().size_full().child(rail).child(list.flex_1().min_w(0));
  }

  renderList() {
    const t = theme();
    const reveal = this.refinedChrome && shared(REVEAL_CURRENT);
    const requestId=reveal?.requestId??reveal?.at;
    if (reveal?.space && requestId!=null && requestId !== this.lastReveal &&
        (!reveal.navigation || (this.tab === "spaces" && !this.spaces.collapsed()))) {
      this.lastReveal = requestId;
      if (shared(ARCHIVE_PREVIEW)) setShared(ARCHIVE_PREVIEW, null);
      if((findNode(layout(),'sidebar')?.size?.px??268)<160)
        run('layout.resize',{id:'sidebar',px:Math.max(200,shared('sidebar.width')??268)});
      this.tab = "spaces";
      this.spaces.revealRequest = {...reveal,requestId};
      this.spaces.revealExpanded = null;
      this.spaces.revealPath = null;
    }
    const collapsed = this.spaces.collapsed();
    const aligned = this.refinedChrome;
    this.spaces.taskSeparation = aligned && !collapsed ? taskSeparation() : 'classic';
    const root = v_flex()
      .id("better-sidebar-lists")
      .size_full()
      .min_h(0)
      .bg(sidebarSurface(t))
      .text_size(TEXT.body)
      .when(workspaceStyle().glass, el=>el.rounded_t(19))
      .when(this.refinedChrome && workspaceStyle().classic, el => el.border_r(1).border_color(t.border))
      .on_size_change((size, cx) => {
        this.spaces.resized(size, cx);
        const width = Math.round(size.width / (settings().zoom || 1));
        const reflow = WIDTH_BREAKS.some(limit => (width < limit) !== (this.spacesWidth < limit));
        this.spacesWidth = width;
        if (reflow) cx.notify();
      })
      .on_mouse_move((event,cx)=>this.sessionDrag.arm(event,cx))
      .on_mouse_down_out((_e,cx)=>this.sessionDrag.cancel(cx))
      .on_mouse_down("left",(_e,cx)=>this.sessionDrag.cancel(cx))
      // A release outside a valid row must not submit a stale highlighted target.
      .on_mouse_up("left",(_e,cx)=>this.sessionDrag.finish(cx,null));
    if(this.spaces.settings.archive===false&&this.tab==="archive") {
      if (shared(ARCHIVE_PREVIEW)) setShared(ARCHIVE_PREVIEW, null);
      this.tab="spaces";
    }
    this.spaces.under = null;
    this.spaces.quiet = null;
    this.spaces.above = null;
    const combined=Boolean(this.spaces.settings.combined||this.spaces.revealRequest)&&!collapsed;
    const view = this.agents.readView(combined&&this.tab==='agents',combined&&this.tab!=='agents');
    this.sessionDrag.frame(view);
    this.spaces.agentStatus=view.native;
    view.width = this.spacesWidth;
    if (this.refinedChrome) root.child(this.refinedHeader(t, view, collapsed));
    if (this.refinedChrome && collapsed)
      return root.child(this.spaces.body(t, true, view)).child(this.agents.expandRow(t));
    // The rail keeps a compact representation of both lists.
    if (!combined)
      return root
        .child(
          v_flex()
            .flex_1()
            .min_h(0)
            .when(!this.refinedChrome, el => el.child(this.spaces.header(t, collapsed)))
            .child(this.spaces.body(t, collapsed)),
        )
        .child(v_flex().flex_1().min_h(0).child(this.agents.render({view})));

    if (!this.refinedChrome) root.child(this.tabBar(t, view));
    if(this.sessionDrag.busy)root.child(h_flex().px(14).py(6).text_size(11).text_color(t.dim).child("Moving session…"));
    if(this.sessionDrag.error)root.child(h_flex().px(14).py(6).gap(7).items_center().child(
      h_flex().flex_1().min_w(0).text_size(11).text_color(t.ansi1).child(this.sessionDrag.error))
      .child(h_flex().id("retry-session-move").cursor_pointer().text_size(11).text_color(t.accent).on_click((_e,cx)=>this.sessionDrag.retry(cx)).child("Retry")));
    if (this.tab === "archive") return root.child(this.archive.render());
    if (this.tab !== "spaces") {
      const mixed = aligned && shared('better-sidebar.host-grouping') !== "grouped";
      const hostView = mixed ? {mixed} : {hosts:this.spaces.machines.map(m=>m.name),
        hostHeader:m=>this.spaces.machineHeader(m,t,false),hostFolded:m=>this.spaces.folded.has(m)};
      return root.child(this.agents.render({view,heading:false,flat:true,...hostView}));
    }

    // Space rows use creation time and manager relationships. Agent navigation
    // follows the displayed order, including any manual placement.
    const nested = { ...view, sort: { id: "grouped" }, byPriority: false, nested: true, aligned };
    const order = [];
    const all=view.native;
    const byTab=new Map();
    for(const agent of view.list){
      if(!byTab.has(agent.tab))byTab.set(agent.tab,[]);
      byTab.get(agent.tab).push(agent);
    }
    const focusedSpaces=new Set(all.filter(a=>a.focused).map(a=>a.space));
    // A space's agents hang from its line; a main space's worktrees come after them,
    // so its line carries on, and a worktree's own agents sit one step further in.
    // Only agent tabs belong in this tree. Resource rows remain even with only shells.
    const shownTab = view.focus?.tab;
    const shownAgents = byTab.get(shownTab) ?? [];
    if (this.refinedChrome)
      nested.activeAgent = (shownAgents.find(agent=>agent.address===view.focus?.terminal) ?? shownAgents.find(agent => agent.focused) ?? (!view.focus?.terminal?shownAgents[0]:null))?.address;
    const visibleAgents = tab => {
      const rows = byTab.get(tab.id) ?? [];
      return tab.settled && rows.every(a => a.status === 'unknown') ? [] : rows;
    };
    this.spaces.under = ({ w, tree, kids, taskParent },paint,target) => {
      const hovered = this.spaces.hoveredIsland?.space === (taskParent ?? w.id) && !this.sessionDrag.tracking;
      const glyph = this.spaces.foldControl === "glyph" && hasSpaceMarker(w.machine);
      const foldParent = taskParent && this.spaces.opening?.id === taskParent ? taskParent : w.id;
      const nest = (lines, row, id, parent = w.id, checkout = false) => aligned
        ? this.spaces.fadeChild(spaceChild(row,sidebarIndent(lines.length, checkout),this.spaces.childInset,t,hovered,glyph),id,
          this.spaces.opening?.id === foldParent ? foldParent : parent)
        : h_flex().children(lines.map(l => Rail(l, 15, t))).child(row.flex_1().min_w(0));
      // Projected legacy roots can overwrite folder; verify against the native Space.
      const native=view.spaceList.find(space=>space.id===w.id);
      // Reservations still feed Manage Worktrees and MR filters. The Spaces
      // tree shows checkouts being used by a native pane, including shells.
      const groups=native?flatCheckoutGroups(native,view.hosts,view.paneList,view.list)
        .filter(group=>group.panes.length):[];
      const repos=groups.length?new Set(groups.map(group=>group.repo)):null;
      if(repos&&native)repos.add(checkoutContexts(native,view.hosts,[]).primary?.repo??null);
      const folders=groups.map(group=>group.folder);
      const assigned=new Set(groups.flatMap(group=>group.agents.map(agent=>agent.address)));
      const available=(w.tabs??[]).flatMap(visibleAgents);
      const shown=new Set(available.map(agent=>agent.address));
      const before = tree ? [tree.startsWith("└") ? "" : "│"] : [];
      const visible = [];
      const drawAgents=(agents,scope,lines,more,parent)=>{
        const items=this.sessionDrag.arrange(scope,agents.map(agent=>agentSession(agent,view)));
        order.push(...items.map(row=>row.agent.address));
        const sessionView={...nested,paint,scope};
        for (const [i,x] of items.entries()) {
          const last=i===items.length-1&&!more;
          const [row,...subs]=this.agents.agentWithSubs(x.agent,i,sessionView,t);
          if(target&&x.agent.tab===target.tab&&(!target.terminal||x.agent.address===target.terminal)&&target.index<0)
            target.index=visible.length+1;
          visible.push(nest([...lines,last?'└':'├'],row,x.agent.address,parent),
            ...subs.map((s,sub)=>nest([...lines,last?'':'│'],s,x.agent.address+'-helper-'+sub,parent)));
        }
      };
      drawAgents(available.filter(agent=>!assigned.has(agent.address)),JSON.stringify(['space',w.id]),before,kids||groups.length);
      // Non-agent terminals and mod-only tabs normally have no session row. For
      // reveal, draw the one requested tab, not a second row for every split pane.
      const matchesPane=p=>p.tab===target?.tab&&(!target.terminal||p.terminal===target.terminal)&&(!target.pane||p.pane===target.pane);
      const groupForTarget=target&&groups.find(g=>g.panes.some(matchesPane));
      if(target&&this.spaces.revealGroup!==groupForTarget?.id){
        this.spaces.revealGroup=groupForTarget?.id;
        this.spaces.revealScrolled=null; // a late checkout receipt moved the exact row
      }
      const fallback=(lines,parent)=>{
        if(!target||target.index>=0)return;
        const tab=(w.tabs??[]).find(tab=>tab.id===target.tab);
        if(!tab||((target.terminal||target.pane)&&!view.paneList.some(matchesPane)))return;
        const active=view.focus?.tab===tab.id;
        const pane=view.paneList.find(matchesPane);
        const title=resolveSessionTitle(tab,view.terminalByAddress.get(pane?.terminal),pane).title;
        target.index=visible.length+1;
        const activate=()=>run('tab.select',{id:tab.id});
        const glyph=Icon('terminal',16).text_color(t.muted);
        visible.push(nest(lines,h_flex().id('reveal-tab-'+tab.id).h(32).px(ROW_END.padding)
          .gap(aligned?ROW_END.gap:6).items_center().rounded(6).min_w(0).cursor_pointer()
          .tab_index(0).aria_selected(active).focus(e=>e.bg(t.selected))
          .when(active,e=>highlightSession(e,t,view.sessionHighlight)).when(!active,e=>e.hover(style=>style.bg(aligned?t.foreground+'14':t.hover)))
          .child(aligned?sidebarIcon(glyph):glyph).child(h_flex().flex_1().min_w(0).truncate().child(title))
          .on_click(activate).on_key_down(onActivateKey(activate)),tab.id,parent));
      };
      if(!groupForTarget)fallback([...before,'└']);
      for(const [i,group] of groups.entries()) {
        const matches=group===groupForTarget;
        if(matches&&this.spaces.revealScrolled!==target.requestId)this.spaces.revealExpanded?.add(group.id);
        const last=i===groups.length-1&&!kids;
        visible.push(nest([...before,last?'└':'├'],this.spaces.checkoutGroupRow(group,paint,t,[...(repos??[])],folders,taskParent??w.id),group.id,w.id,true));
        if(!this.spaces.spaceFolded(group.id)){
          drawAgents(group.agents.filter(agent=>shown.has(agent.address)),JSON.stringify(['checkout',w.id,group.folder]),[...before,last?'':'│'],false,
            this.spaces.opening?.id === w.id ? w.id : group.id);
          if(matches)fallback([...before,last?'':'│','└'],group.id);
        }
      }
      return visible;
    };
    // One row lit: a space whose focused agent or tab shows beneath it leaves it to that row.
    this.spaces.quiet = (w,folded) =>
      !folded && (this.spaces.revealRequest?.space===w.id&&this.spaces.revealRequest?.tab===shownTab || focusedSpaces.has(w.id) || (w.tabs??[])
        .some(tab => tab.id === shownTab && visibleAgents(tab).length > 0));
    const body = this.spaces.body(t, false, view);
    const visible=new Set(order);
    setAgentOrder([...order,...all.filter(a=>!visible.has(a.address)).map(a=>a.address)]);
    return root.child(body);
  }

  refinedHeader(t, view, collapsed) {
    const w = window();
    const traffic = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen;
    const style = workspaceStyle();
    const dock = style.islands && (findNode(layout(),"sidebar")?.size?.px ?? 388) >= 276;
    const twoRows = !collapsed && !dock && (!style.classic || this.spacesWidth < (traffic ? 372 : 296));
    const tools = h_flex().gap(2).items_center().flex_none()
      .when(!collapsed, el => el.child(IconButton({ id: "sidebar-search", icon: "search",
        label: "Search sessions", t, onClick: () => run("mod.open", { name: "session-hub-refined" }) }).size(24)))
      .when(!collapsed || !traffic, el => el.child(IconButton({ id: "sidebar-width", icon: "panel-left",
        label: sidebarButtonLabel(collapsed), t, onClick: toggleSidebar }).size(24)));
    const visibleTabs=TABS.filter(id=>id!=='archive'||this.spaces.settings.archive!==false);
    const tabs = (ids) => h_flex().flex_1().min_w(0).gap(2).items_center()
      .when(style.glass, el=>el.rounded(16).p(3).bg(t.foreground.slice(0,7)+"0C")).children(
      ids.map(id => {
        const label = id[0].toUpperCase() + id.slice(1);
        return controlState(h_flex().id(`lists-tab-${id}`).h(HEIGHT.control).px(6).gap(4)
          .when(twoRows && !style.classic, e=>e.flex_1().justify_center())
          .items_center().rounded(style.radius).text_size(TYPE.control).cursor_pointer()
          .text_color(this.tab === id ? t.foreground : t.muted).aria_selected(this.tab === id)
          .accessibility_label(id === "agents" ? `Agents (${view.count})` : label)
          .tab_index(0).focus(s=>s.bg(t.selected))
          .on_click((_event, cx) => this.pick(id, cx)).on_key_down(onActivateKey((_e,cx)=>this.pick(id,cx))).child(label)
          .when(id === "agents" && this.spacesWidth >= 300, el => el.child(
            h_flex().text_size(TYPE.micro).text_color(t.muted).child(String(view.count)))),
          t, { selected: this.tab === id });
      })
    );
    if (!collapsed && this.tab === "spaces" && this.spacesWidth >= 214)
      tools.child(this.spaces.newSpaceButton().size(24));
    const primary = h_flex().h(HEIGHT.band).px(SPACE.row).flex_none().items_center()
      .when(traffic, el => el.pl(dock ? 34 : style.classic ? 76 : 80))
      .child(!dock && !twoRows && !collapsed ? tabs(visibleTabs) : h_flex().flex_1().min_w(0)
        .when(!collapsed && (dock || (style.glass && this.spacesWidth>270)), e=>e.child(
          h_flex().truncate().font_semibold().text_size(dock?16:15).text_color(t.foreground)
            .child(!dock ? "Herdr" : this.tab==="agents" ? "Agents  "+view.count : this.tab[0].toUpperCase()+this.tab.slice(1)))))
      .child(tools);
    const root=v_flex().flex_none().child(primary);
    if(twoRows){
      const bands=this.spacesWidth<214?[visibleTabs.slice(0,2),visibleTabs.slice(2)]:[visibleTabs];
      for(const ids of bands)root.child((style.classic ? h_flex().h(28).px(SPACE.row) : h_flex().h(36).mx(style.glass?14:10).mb(8)).items_center().child(tabs(ids)));
    }
    return root;
  }

  // Tabs side by side from the left, the picked one filled.
  tabBar(t, view) {
    const tab = (id, label, count) =>
      h_flex()
        .id(`lists-tab-${id}`)
        .px(5)
        .h(this.minimalChrome ? 28 : 24)
        .gap(5)
        .justify_center()
        .items_center()
        .rounded(6)
        .cursor_pointer()
        .text_size(TEXT.label)
        .font_medium()
        .text_color(this.tab === id ? t.foreground : t.dim)
        .when(this.tab === id, (el) => el.bg(t.selected))
        .when(this.tab !== id, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .tab_index(0).focus(s=>s.bg(t.selected))
        .on_click((_e, cx) => this.pick(id, cx)).on_key_down(onActivateKey((_e,cx)=>this.pick(id,cx)))
        .child(label)
        // The count badge the group headers use.
        .when(count !== null, (el) => el.child(Badge(count,t)));
    const first=[tab('spaces','Spaces',null)];
    const second=[tab('agents','Agents',view.count)];
    if(this.spaces.settings.archive!==false)second.push(tab('archive','Archive',null));
    const narrow=this.spacesWidth<240;
    const band=(children)=>h_flex().h(narrow?28:36).px(8).gap(6).items_center()
      .child(h_flex().flex_1().gap(2).children(children));
    return v_flex().mb(4).flex_none()
      .when(!this.minimalChrome,el=>el.border_b(1).border_color(t.border))
      .child(band(narrow?first:[...first,...second]).when(this.tab==='spaces',el=>el.child(this.spaces.newSpaceButton())))
      .when(narrow,el=>el.child(band(second)));
  }
}
