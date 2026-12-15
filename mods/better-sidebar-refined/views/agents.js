import { resolveSessionTitle } from "./session-title.js";
import { workspaceStyle, sidebarSurface } from "../ui-kit.js";
// Adapted from Herdr's shipped agents mod, with chronological, grouped and priority views.
// In the priority view, parents take their most urgent sub-agent's place.
// A viewed done agent stays in Done until left.

import * as herdr from "herdr";
import { div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  agents,
  terminals,
  panes,
  focused,
  spaces,
  run,
  theme,
  shared,
  setShared,
  setAgentOrder,
  layout,
  openOverlay,
} from "herdr";
import { findNode } from "./find-node.js";
import { showSidebar } from "./sidebar-visibility.js";
import { TEXT, ROW_END, Icon, IconButton, GroupHeader, Menu, MenuLabel, MenuOption, SidebarScroll, attentionRows, openSessionRead, sidebarIcon, sessionHighlight, highlightSession, rowControlHover } from "./ui.js";
import { hostLabel } from "../host-icons.js";

import { sessionCaption, sessionContext } from "./session-hub/row.js";
import { checkoutFor } from "./session-hub/model.js";
import { ATTENTION_PREFS, displayStatus } from "./attention-policy.js";
import { agentRowId, agentSession, arrangeSessions, knownAgentProgram, sessionAgents, sessionManagers } from "./session-order.js";

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (findNode(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

const HELPER_FOLDS = "helpers.folded";
function helperChoices() {
  try {
    const saved = JSON.parse(localStorage.getItem(HELPER_FOLDS) ?? "{}");
    return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  } catch {
    return {};
  }
}

const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
const kidStatus = (k, listed, preference) => {
  const s = displayStatus(listed.get(k.address) ?? k.status, k, preference);
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
const SORTS = [
  { id: "created", label: "Creation time", icon: "clock" },
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
  { id: "parent", label: "Grouped by main space", icon: "git-branch" },
  { id: "prefix", label: "Grouped by prefix", icon: "tag" },
];
const sortOf = () => SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[0];
const SECTION = { 0: "Status unavailable", 4: "Needs input", 3: "Done", 2: "Working", 1: "Idle" };
const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working" };

// PR-12, INS-4 and PLAT-work, also after a folder such as feature/INS-4: capitals
// need nothing more, while lower case needs a number so herdr-mods is no prefix.
const PREFIX = /(?:^|\/)(?:([A-Z][A-Z0-9]*)-\S|([A-Za-z][A-Za-z0-9]*)-\d)/;
export function namePrefix(...names) {
  for (const name of names) {
    const match = PREFIX.exec(name ?? "");
    if (match) return (match[1] ?? match[2]).toUpperCase();
  }
  return null;
}

// How `sort` gathers agents: a group's key and heading. Null keeps priority's sections.
function grouping(sort, tabName) {
  if (sort === "grouped") return (a) => ({ id: `sp-${a.space}`, label: a.space_name || "" });
  if (sort === "parent") {
    const parents = shared("better-sidebar.space-parents") ?? {};
    return (a) => {
      const parent = parents[a.space];
      return parent
        ? { id: `repo-${parent.key}`, label: parent.label }
        : { id: `sp-${a.space}`, label: a.space_name || "" };
    };
  }
  if (sort === "prefix")
    return (a) => {
      const prefix = namePrefix(a.space_name, tabName(a));
      return prefix
        ? { id: `prefix-${prefix}`, label: `${prefix}-` }
        : { id: "prefix-none", label: "No prefix" };
    };
  return null;
}

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
function icon(p, size, color) {
  if (!p?.icon) return null;
  // The original Codex logo has an opaque tile. Its silhouette would be a
  // square in the monochrome SVG renderer.
  if (p.tint && p.icon === "icons/codex.svg") return Icon("openai", size).text_color(color);
  return p.tint
    ? svg(p.icon).size(size).flex_none().text_color(color)
    : image(p.icon).w(size).h(size).flex_none();
}

// What a row calls an agent: its tab's title, or failing that its own.
function agentLabel(spaceList, paneList, terminalByAddress) {
  const tabs = new Map(spaceList.flatMap(space => (space.tabs ?? []).map(tab => [tab.id,tab])));
  const byTerminal = new Map(paneList.filter(p => p.terminal).map(p => [p.terminal,p]));
  return agent => resolveSessionTitle(tabs.get(agent.tab), terminalByAddress.get(agent.address),
    byTerminal.get(agent.address), agent).title;
}

// Same group next to each other, so the list reads, and next-agent keys move, in order.
function gatherGroups(list, groupOf, sortId) {
  const gathered = new Map();
  for (const a of list) {
    const { id } = groupOf(a);
    gathered.set(id, [...(gathered.get(id) ?? []), a]);
  }
  const ids = [...gathered.keys()];
  if (sortId === "prefix")
    ids.sort((x, y) => (x === "prefix-none") - (y === "prefix-none") || x.localeCompare(y));
  return ids.flatMap((id) => gathered.get(id));
}

export class Agents {
  init(_props, cx) {
    this.sortOpen = false;
    this.sortFocus = cx.focus_handle();
    this.folded = new Set();
    // Each agent's last state and when it changed (ms), kept across restarts.
    this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}");
    cx.timer.every(30000, (cx) => cx.notify());
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed))
      if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  // Looking at a done agent makes it idle; it stays with Done until you leave
  // it rather than drop away under you. Any other change moves it at once.
  hold(list) {
    const cur = list.find((a) => a.focused);
    const same = cur && cur.address === this.held?.address;
    // Arriving, or any change but done turning idle, sets what it was.
    if (!same || cur.status !== "idle")
      this.held = cur ? { address: cur.address, rank: RANK[cur.status] ?? 0 } : null;
  }

  rank(a) {
    const sawDone =
      a.address === this.held?.address && this.held.rank === RANK.done && a.status === "idle";
    return sawDone ? RANK.done : (RANK[a.status] ?? 0);
  }

  // Sort menu for the lists view's tab bar.
  sortMenu() {
    return this.renderSortMenu(sortOf());
  }

  sortOptions() {
    const on = sortOf().id;
    return SORTS.map((s) =>
      MenuOption({
        id: `sort-${s.id}`,
        icon: s.icon,
        label: s.label,
        selected: s.id === on,
        onClick: (cx) => {
          setShared("agents.sort", s.id);
          this.sortOpen = false;
          cx.notify();
        },
      }),
    );
  }

  renderSortMenu(sort) {
    return Menu({
      id: "ag-sort-menu",
      open: this.sortOpen,
      focus: this.sortFocus,
      onOpenChange: (open, cx) => {
        this.sortOpen = open;
        cx.notify();
      },
      trigger: IconButton({
        id: "ag-sort",
        icon: sort.icon,
        label: `Sort agents: ${sort.label}`,
        iconSize: 14,
        muted: true,
      }),
      children: [MenuLabel("Sort agents"), ...this.sortOptions()],
    });
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it.
  tree(childrenByParent, addr, lead = [], canonical = new Set(), onlyAgents = false) {
    // A pane-owned descendant starts its own canonical subtree. Shell launchers
    // without a pane are transparent, so real headless agents remain reachable.
    const children = parent => (childrenByParent.get(parent)??[]).filter(k=>!canonical.has(k.address))
      .flatMap(k=>onlyAgents && !knownAgentProgram(k.program) &&
        !["claude","nclaude","codex","pi","opencode"].includes(k.labels?.["agent.tool"]) ? children(k.address) : [k]);
    const kids = children(addr);
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(childrenByParent, k.address, [...lead, last ? "" : "│"], canonical, onlyAgents),
      ];
    });
  }

  subRow(t, s, shown, compact) {
    const k = s.t;
    const st = kidStatus(k, this.listed, this.attentionPreference);
    const pic = icon(k.program, 14, t.foreground);
    const on = k.address === shown;
    return h_flex()
      .id(`sub-${k.address}`)
      .pl(39)
      .pr(8)
      .rounded(8)
      .h(26)
      .flex_none()
      .gap(0)
      .items_center()
      .text_size(12.5)
      .when(on, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      .on_click(() => this.peek(k.address))
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        this.sessionMenu(k.address, null, k, k.parent);
      })
      .children(
        s.lines.map((l) =>
          div()
            .self_start()
            .mt(-4)
            .w(9)
            .h(17)
            .mr(4)
            .flex_none()
            .when(Boolean(l), (el) => el.border_l(1.5).border_color(t.input))
            .when(l === "└" || l === "├", (el) => el.border_b(1.5).rounded_bl(6)),
        ),
      )
      .when(Boolean(pic), (el) => el.child(div().mr(8).child(pic)))
      .child(
        div()
          .flex_1()
          .truncate()
          .text_color(on ? t.foreground : t.muted)
          .child(resolveSessionTitle(null,k).title),
      )
      .child(this.status(t, { status: st }, compact));
  }

  // compact: a ! for blocked where a header already says "Needs input".
  status(t, a, compact = false) {
    if (this.refinedChrome) {
      const label = { working: "Working", blocked: "Needs input", done: "Unread" }[a.status];
      if (!label) return div().size(0);
      const mark = a.status === "working"
        ? Icon("spinner", 12).text_color(t.working).spin(900)
        : div().size(a.status === "blocked" ? 8 : 6).rounded(4).bg(t[a.status]);
      return div().id(`status-${a.address ?? a.status}`).size(16).flex_none().flex()
        .items_center().justify_center().accessibility_label(label).tooltip(label).child(mark);
    }
    const color = t[a.status] ?? t.dim;
    if (a.status === "working")
      return Icon("spinner").size(12).mx(1).flex_none().text_color(t.working).spin(900);
    if (a.status === "blocked" && compact)
      return div()
        .size(14)
        .flex_none()
        .rounded(4)
        .bg(t.blocked + "26")
        .text_size(TEXT.avatar)
        .font_bold()
        .text_color(t.blocked)
        .flex()
        .items_center()
        .justify_center()
        .child("!");
    if (a.status === "blocked")
      return div()
        .flex_none()
        .px(6)
        .h(18)
        .rounded(5)
        .bg(t.blocked + "26")
        .text_size(TEXT.avatar)
        .font_semibold()
        .text_color(t.blocked)
        .flex()
        .items_center()
        .child("Needs input");
    // Idle: a ring; done: a dot.
    if (a.status === "idle")
      return div()
        .size(7)
        .mx(3)
        .flex_none()
        .rounded(4)
        .border(1.5)
        .border_color(t.idle ?? t.dim);
    return div()
      .size(7)
      .mx(3)
      .flex_none()
      .rounded(4)
      .bg(a.status === "done" ? color : t.dim + "00");
  }

  // opts, from the lists view: `view` already read, `heading: false` under its tabs.
  render(opts = {}) {
    const t = theme();
    const view = opts.view ?? this.readView();
    let rows;
    if(opts.flat&&opts.hostHeader) {
      const machine=a=>a.address.includes('/')?a.address.split('/')[0]:null;
      const byHost=new Map([null,...(opts.hosts??[])].map(host=>[host,[]]));
      for(const agent of view.list){
        const host=machine(agent);
        if(!byHost.has(host))byHost.set(host,[]);
        byHost.get(host).push(agent);
      }
      const hosts=[...byHost.keys()].sort((a,b)=>a===null?-1:b===null?1:a.localeCompare(b));
      const order = [];
      rows=hosts.map(m=>{
        const scope=JSON.stringify(['host',m]);
        const entries=byHost.get(m).map(a=>agentSession(a,view));
        const ordered=this.sessionDrag?.arrange(scope,entries)??arrangeSessions(entries);
        order.push(...ordered.map(row=>row.agent.address));
        const hostView={...view,scope};
        return v_flex().id('agent-host-'+(m||'local')).min_w(0).p(4).mb(10).rounded(9)
          .child(opts.hostHeader(m))
          .children(opts.hostFolded(m)?[]:ordered.flatMap((row,i)=>this.agentWithSubs(row.agent,i,hostView,t)));
      });
      setAgentOrder(order);
    } else if (opts.mixed) {
      const scope = JSON.stringify(['mixed-agents']);
      const entries = view.list.map(agent=>agentSession(agent,view));
      const ordered = this.sessionDrag?.arrange(scope,entries) ?? arrangeSessions(entries);
      setAgentOrder(ordered.map(row=>row.agent.address));
      rows = ordered.flatMap((row,i)=>this.agentWithSubs(row.agent,i,{...view,scope,mixed:true},t));
    } else {
      setAgentOrder(view.list.map(a=>a.address));
      rows=opts.flat ? view.list.map((a,i)=>view.collapsed?this.railRow(a,i,t):this.agentRow(a,[],view,t))
        : view.collapsed || view.sort.id === 'created' ? view.list.flatMap((a,i)=>this.agentWithSubs(a,i,view,t))
        : view.groups.flatMap((group,index)=>this.groupRows(group,index,view,t));
    }

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(sidebarSurface(t))
      // Under the lists view's tabs, the tab bar's space divides it instead.
      .when(workspaceStyle().classic && opts.heading !== false, (el) => el.border_t(1).border_color(t.border))
      .text_size(TEXT.body)
      .when(!view.collapsed && opts.heading !== false, (el) => el.child(this.heading(view.sort, t)))
      .when(view.list.length === 0 && !view.collapsed, (el) => el.child(this.emptyMessage(t)))
      .child(SidebarScroll("ag-list",v_flex().px(view.collapsed ? 0 : 8).children(rows)))
      .when(view.collapsed, (el) => el.child(this.expandRow(t)));
  }

  // ── What to show ──────────────────────────────────────────────────────────

  // Everything one render needs: the agents in order, in their groups.
  readView(flat = false, nested = false) {
    const sort = flat ? SORTS[0] : sortOf();
    const all = terminals(), now = Date.now(), focus = focused();
    const terminalByAddress = new Map(all.map(t=>[t.address,t]));
    const childrenByParent = new Map();
    for(const terminal of all){
      if(!terminal.parent||terminal.state!=="live")continue;
      if(!childrenByParent.has(terminal.parent))childrenByParent.set(terminal.parent,[]);
      childrenByParent.get(terminal.parent).push(terminal);
    }
    for (const children of childrenByParent.values())
      children.sort((a,b)=>(a.created_ms??Infinity)-(b.created_ms??Infinity));
    const spaceList=spaces(),paneList=panes(),states=shared('task-spaces.hosts')??{};
    const spaceByID=new Map(spaceList.map(s=>[s.id,s]));
    const paneByTab=new Map();
    for(const pane of paneList)if(pane.cwd&&!paneByTab.has(pane.tab))paneByTab.set(pane.tab,pane);
    const reported=agents();
    const native=attentionRows(reported,focus?.terminal||reported.find(a=>a.focused)?.address,all);
    const unordered = sessionAgents(native, spaceList, paneList, terminalByAddress);
    this.attentionPreference = shared(ATTENTION_PREFS) ?? {};
    this.listed = new Map(unordered.map((a) => [a.address, a.status]));
    this.track(unordered, now);
    this.hold(unordered);
    const byPriority = !nested && sort.id === "priority";
    const urgency = byPriority ? this.urgencies(unordered, childrenByParent) : null;
    const context=new Map(), assignmentBySpace=new Map(), mainOwners=new Map();
    const parents=nested?{}:shared('better-sidebar.space-parents')??{};

    const t=nested?null:theme();
    for(const [host,state] of Object.entries(states)){
      for(const [id,task] of Object.entries(state.tasks??{}))if(task.main_space?.space)
        mainOwners.set(host==='local'?task.main_space.space:host+'/'+task.main_space.space,id);
      for(const row of Object.values(state.checkouts??{}))if(row.space!==row.task)
        assignmentBySpace.set(host==='local'?row.space:host+'/'+row.space,row);
    }
    const at=s=>{
      for(const tab of s?.tabs??[]){const pane=paneByTab.get(tab.id);if(pane)return pane.cwd;}
      return s?.folder||'';
    };
    if(!nested)for(const s of spaceList) {
      const machine=s.machine,id=machine&&s.id.startsWith(machine+'/')?s.id.slice(machine.length+1):s.id;
      const state=states[machine||'local'];
      const assignment=assignmentBySpace.get(s.id);
      const taskID=assignment?.task??mainOwners.get(s.id)??id,parentID=machine?machine+'/'+taskID:taskID;
      const taskSpace=spaceByID.get(parentID)??s,task=state?.tasks?.[taskID];
      const path=task?.main_space?.folder||task?.repo?.replace(/\/\.git\/?$/,'')||task?.folder||at(taskSpace);
      const name=taskSpace?.name||task?.name||s.name;
      const child=(assignment?.folder||(task?.main===false&&!mainOwners.has(s.id)?task.folder:null))?.replace(/\/+$/,'').split('/').pop();
      context.set(s.id,sessionContext(path,name,child));
    }
    if (!nested) {
      // A Space can have multiple checkouts, and a tab can have split panes.
      const byTerminal = new Map(paneList.map(p=>[p.terminal,p]));
      for (const agent of unordered) {
        const pane = byTerminal.get(agent.address);
        const machine = agent.address.includes("/") ? agent.address.split("/")[0] : "local";
        const host = states[machine];
        const cwd = pane?.cwd ?? terminalByAddress.get(agent.address)?.cwd;
        const checkout = checkoutFor(host,cwd);
        const repo = checkout?.repo?.replace(/\/\.git\/?$/,"");
        const task = spaceByID.get(agent.space)?.name || host?.tasks?.[checkout?.task]?.name || agent.space_name;
        if (cwd) context.set(agent.address,sessionContext(repo || cwd,task,checkout?.folder || cwd));
      }
    }
    const {canonical, managers} = sessionManagers(unordered, paneList, all, terminalByAddress);
    const ordered = byPriority ? this.byUrgency(unordered, urgency) : nested || flat ? unordered
      : arrangeSessions(unordered.map(a=>agentSession(a,{terminalByAddress,managers}))).map(row=>row.agent);
    const label = agentLabel(spaceList,paneList,terminalByAddress);
    const groupOf = nested?null:grouping(sort.id, label);
    const list = groupOf ? gatherGroups(ordered, groupOf, sort.id) : ordered;
    return {
      sort,
      helpersFolded: herdr.layoutOptions?.()?.helpers === "folded",
      helperChoices: helperChoices(),
      count: unordered.length,
      now,
      sessionHighlight: this.refinedChrome ? sessionHighlight() : undefined,
      byPriority,
      collapsed: narrow(),
      shown: focus?.agent,
      list,
      label,
      context, native, childrenByParent,
      paneList, spaceList, terminalByAddress, canonical, managers, icons:shared('agent-settings.icons')??{},
      agentByAddress:new Map(unordered.map(agent=>[agent.address,agent])), hosts:states, focus,
      groups: nested||(!groupOf&&!byPriority)?[]:this.makeGroups(list, groupOf, byPriority, urgency),
    };
  }

  // An agent's urgency is its own or its most urgent sub-agent's.
  urgencies(list, childrenByParent) {
    const kids = (a) =>
      this.tree(childrenByParent, a.address).map((s) => RANK[kidStatus(s.t, this.listed, this.attentionPreference)] ?? 0);
    return new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...kids(a))]));
  }

  byUrgency(list, urgency) {
    const rankOf = (a) => urgency.get(a.address);
    return [...list].sort(
      (x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq,
    );
  }

  // Groups in list order: spaces (grouped) or priority sections. Agents of a
  // space are next to each other in agents(), so neighbours make a group.
  makeGroups(rest, groupOf, byPriority, urgency) {
    const groups = [];
    for (const a of rest) {
      const rank = urgency?.get(a.address) ?? 0;
      const group = groupOf ? groupOf(a) : { id: `sec-${rank}`, label: SECTION[rank] };
      if (groups.at(-1)?.id === group.id) groups.at(-1).members.push(a);
      else
        groups.push({ ...group, status: byPriority ? SECTION_STATUS[rank] : null, members: [a] });
    }
    return groups;
  }

  toggleFold(id, cx) {
    if (!this.folded.delete(id)) this.folded.add(id);
    cx.notify();
  }

  // ── Drawing ───────────────────────────────────────────────────────────────

  heading(sort, t) {
    return h_flex()
      .px(16)
      .h(41)
      .pt(14)
      .pb(5)
      .flex_none()
      .items_center()
      .justify_between()
      .child(div().text_size(TEXT.label).font_medium().text_color(t.dim).child("Agents"))
      .child(this.renderSortMenu(sort));
  }

  emptyMessage(t) {
    return div()
      .px(12)
      .text_size(TEXT.small)
      .text_color(t.dim)
      .child(
        "No agent status yet. Agents show up here when they report their status. Older versions and agents inside tmux may not.",
      );
  }

  // Under the compact rail, the way back to the full sidebar.
  expandRow(t) {
    if (this.refinedChrome) return h_flex().h(28).flex_none().justify_center().items_center()
      .child(IconButton({ id: "expand-sidebar", icon: "panel-left", label: "Expand sidebar", t,
        onClick: showSidebar }).size(24).text_color(t.muted));
    return h_flex()
      .h(28)
      .items_center()
      .justify_center()
      .child(
        div()
          .id("collapse")
          .text_size(TEXT.body)
          .text_color(t.dim)
          .hover((s) => s.text_color(t.foreground))
          .on_click(showSidebar)
          .child("»"),
      );
  }

  groupRows(group, index, view, t) {
    const members = this.folded.has(group.id)
      ? []
      : group.members.flatMap((a, i) => this.agentWithSubs(a, i, view, t));
    return [this.groupHeader(group, index, view, t), ...members];
  }

  // Folded, a group's header also says its most urgent state.
  groupHeader(group, index, view, t) {
    const folded = this.folded.has(group.id);
    const top = group.members.reduce(
      (most, a) => ((RANK[a.status] ?? 0) > (RANK[most] ?? 0) ? a.status : most),
      null,
    );
    const showTop = folded && !view.byPriority && top && top !== "idle";
    return GroupHeader({
      id: group.id,
      label: group.label,
      count: group.members.length,
      labelColor: t[group.status],
      folded,
      divided: index > 0,
      action: showTop ? this.status(t, { status: top }, true) : null,
      onClick: (cx) => this.toggleFold(group.id, cx),
    });
  }

  helperState(a, subs, view) {
    const key = JSON.stringify([a.address, view.terminalByAddress.get(a.address)?.created_ms ?? null]);
    const statuses = subs.map(s => kidStatus(s.t, this.listed, this.attentionPreference));
    const forced = statuses.includes("blocked");
    const folded = (view.helperChoices?.[key] ?? view.helpersFolded) === true;
    return { key, statuses, forced, folded: folded && !forced };
  }

  toggleHelpers(state, cx) {
    if (state.forced) return;
    localStorage.setItem(HELPER_FOLDS, JSON.stringify({ ...helperChoices(), [state.key]: !state.folded }));
    cx.notify();
  }

  agentWithSubs(a, i, view, t) {
    if (view.collapsed) return [this.railRow(a, i, t)];
    const subs = this.tree(view.childrenByParent, a.address, [], view.canonical, true);
    const state = subs.length ? this.helperState(a, subs, view) : null;
    const row = this.agentRow(a, subs, view, t, state);
    if (state?.folded) return [row];
    return [row, ...subs.map((s) => this.subRow(t, s, view.shown, view.byPriority))];
  }

  railRow(a, i, t) {
    return h_flex()
      .id(`ag-${a.address}`)
      .h(26)
      .px(8)
      .flex_none()
      .items_center()
      .gap(4)
      .hover((s) => s.bg(t.hover))
      .on_click(() => {openSessionRead(a.address);run("pane.focus", { pane: a.pane });})
      .child(
        div()
          .flex_1()
          .min_w(0)
          .whitespace_nowrap()
          .text_right()
          .text_color(t.muted)
          .child(String(i + 1)),
      )
      .child(
        h_flex()
          .w(14)
          .flex_none()
          .items_center()
          .justify_center()
          .child(this.status(t, a, true)),
      );
  }

  agentRow(a, subs, view, t, helperState) {
    const lit = a.focused || view.activeAgent === a.address;
    const terminal=view.terminalByAddress.get(a.address);
    const tool = terminal?.labels?.["agent.tool"];
    const program = view.icons?.[tool ?? a.program?.key] ?? a.program;
    const pic = this.refinedChrome && (!program?.icon || program.shell || program.key === "shell")
      ? Icon("terminal", 16).text_color(t.muted) : icon(program, 16, t.foreground);
    const parent = view.managers.get(a.address);
    const parentAgent = view.agentByAddress?.get(parent);
    const parentName = parentAgent ? view.label(parentAgent) : view.terminalByAddress.has(parent) ? resolveSessionTitle(null,view.terminalByAddress.get(parent)).title : parent;
    const managerBadge = parent ? IconButton({ id: `managed-by-${a.address}`, icon: "manager", iconSize: 12,
      label: `Managed by ${parentName}`, muted: true, t,
      onClick: () => run("pane.focus", { terminal: parent }),
    }).size(this.refinedChrome ? 18 : 20)
      .when(this.refinedChrome, button => button.text_color(t.muted))
      .hover(button => rowControlHover(button, t)) : null;
    const paint=view.nested ? view.paint : null;
    const showTime = !this.refinedChrome || (view.width >= 300 && !view.nested);
    const when = showTime ? this.since(a) : null;
    // An agent on another machine (`vps/t7`) says which.
    return h_flex()
      .id(`ag-${a.address}`)
      .px(ROW_END.padding)
      .h(view.nested ? 32 : workspaceStyle().session)
      .flex_none()
      .rounded(this.refinedChrome ? workspaceStyle().radius : 8)
      .items_center()
      .gap(view.aligned ? ROW_END.gap : this.refinedChrome ? 6 : 9)

      .when(lit, el=>highlightSession(el,t,view.sessionHighlight,paint?.selected||t.selected))
      .cursor_pointer()
      .when(!lit, row => row.hover(el=>el.bg(paint?.hover || (view.aligned ? t.foreground+'14' : t.hover))))
      .on_click(() => {if(!this.sessionDrag?.suppressClick()){openSessionRead(a.address);run("pane.focus", { pane: a.pane });}})
      .on_mouse_down("right",(_e,cx)=>{cx.stop_propagation();this.sessionMenu(a.address,a.space,terminal,this.refinedChrome ? parent : null,parentName);})
      .when(this.sessionDrag,el=>this.sessionDrag.bind(el,view.scope,agentRowId(terminal,a.address),a.address,a.tab,a.space,t))
      .when(Boolean(pic), (el) => el.child(this.agentIcon(a, view.aligned ? sidebarIcon(pic) : pic, helperState, t)
        .when(view.mixed, icon=>icon.tooltip(hostLabel(a.address.includes('/') ? a.address.split('/')[0] : null)))))
      .child(this.agentName(a, view, t, lit, this.refinedChrome ? managerBadge : null))
      .when(!this.refinedChrome && Boolean(managerBadge), el => el.child(managerBadge))
      .when(Boolean(helperState), (el) => el.child(this.foldButton(a, subs, t, helperState)))
      .child(h_flex().flex_none().gap(ROW_END.gap).items_center()
        .when(showTime, el => el.child(h_flex().w(ROW_END.time).flex_none().justify_end()
          .text_size(TEXT.caption).text_color(this.refinedChrome ? t.muted : t.dim).child(when && (workspaceStyle().classic || view.now - when >= 60000) ? duration(view.now - when) : "")))
        .child(h_flex().min_w(ROW_END.status).flex_none().justify_center().items_center()
          .child(this.status(t, a, view.byPriority))));
  }

  sessionMenu(address, space, terminal, manager, managerName) {
    const nativeAgent=agents().find(a=>a.address===address);
    openOverlay({mod:'better-sidebar-refined',kind:'popup',width:230,height:(terminal?.labels?.['native.session']?110:78)+(nativeAgent?.status==='idle'?32:0)+(manager?32:0)+(terminal?32:0)+(space&&terminal?32:0),
      props:{view:'session-menu',terminal:address,space,manager,managerName,native:terminal?.labels?.['native.session'],status:nativeAgent?.status,active:Boolean(nativeAgent?.focused||focused()?.terminal===address||(nativeAgent?.pane&&focused()?.pane===nativeAgent.pane)),generation:terminal?.created_ms}});
  }

  // With sub-agents, clicking the icon folds them.
  agentIcon(a, pic, state, t) {
    return div()
      .id(`agent-fold-${a.address}`)
      .when(Boolean(state && !state.forced), (el) =>
        el.rounded(4).cursor_pointer().hover(s=>rowControlHover(s, t)).on_click((_e, cx) => {
          cx.stop_propagation();
          this.toggleHelpers(state, cx);
        }),
      )
      .child(pic);
  }

  // The tab's title, then quietly its space; nested under its space's row, its program.
  agentName(a, view, t, lit = a.focused, titleAction = null) {
    const context=view.context?.get(a.address)??view.context?.get(a.space)??a.space_name;
    const foreground=a.status==="idle"&&!lit?t.muted:t.foreground;
    const subtitle = view.nested ? null : [context, a.address.includes("/") ? hostLabel(a.address.split("/")[0]) : null].filter(Boolean).join(" · ");
    return sessionCaption(view.label(a), subtitle, t, foreground, false,
      this.refinedChrome && view.width < 300 ? 74 : 120, titleAction);
  }

  // The fold chevron; folded, the count too, colored by the most urgent one.
  foldButton(a, subs, t, state) {
    const top = state.statuses.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
    const open = !state.folded;
    return div()
      .id(`fold-${a.address}`)
      .h(18)
      .px(3)
      .gap(3)
      .flex()
      .items_center()
      .rounded(4)
      .text_size(TEXT.caption)
      .text_color(state.forced ? t.blocked : open ? t.dim : (t[top] ?? t.dim))
      .when(state.forced, el => el.tooltip("Helper needs input"))
      .when(!state.forced, el => el.cursor_pointer()
        .hover(s => rowControlHover(s, t))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.toggleHelpers(state, cx);
        }))
      .child(Icon(`chevron-${open ? "down" : "right"}`, 11))
      .when(!open, (el) => el.child(String(subs.length)));
  }

}
