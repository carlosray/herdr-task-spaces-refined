import { workspaceStyle, sidebarSurface } from "../ui-kit.js";
import { rememberPanel } from "../zen.js";
// The spaces list: nested worktrees, branch captions and request status.
// Repository facts follow each space's first terminal.
import { div } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import {
  spaces,
  focused,
  agents,
  terminals,
  machines,
  panes,
  run,
  openOverlay,
  hc,
  theme,
  shared,
  setShared,
  watchFolder,
  window,
  layout,
  settings,
} from "herdr";
import { PRStatusObserver, prPlaceKey, prAppearance } from "../git/pr-status.js";
import { REQUESTS, REQUEST_FILTER, requestURL } from "../git/requests-index.js";
import { spaceFolder, checkoutKey, readCheckout } from "../git/checkouts.js";
import { loadSettings, duration } from "../settings.js";
import { findNode } from "./find-node.js";
import { TEXT, ROW_END, Icon, IconButton, SpaceAvatar, Badge, Rail, SidebarScroll, attentionRows, onActivateKey,
  SIDEBAR_TITLE_INSET, sidebarIcon, sidebarIndent, hasSpaceMarker, spaceTitleInset, spaceChild, rowControlHover } from "./ui.js";
import { hostLabel } from "../host-icons.js";

import { HEIGHT, SPACE, RADIUS } from "../ui-kit.js";
import { taskRows, agentCounts, checkoutContexts, checkoutRowLabels, spaceContext, spaceHostGroups, flatCheckoutGroups,
  mixedSpaceRows, saveMixedOrder, spaceOrderKey } from "./tree-model.js";
import { SpaceDrag } from "./space-drag.js";
const TREE_STATE = "better-sidebar.tree";
const MIXED_GROUP = Symbol("mixed-spaces");
const MIXED_ORDER = "better-sidebar.mixed-order";
const USUAL_BRANCHES = new Set(["main", "master"]);
const rowHeight = () => 48;

// Watches and terminal events handle most changes. Poll visible repositories
// occasionally to catch edits and commits made outside Herdr.
const GIT_FALLBACK_MS = 15000;
// Preferences a person may change in the installed mod.json under `settings`.
// `combined` is read by the lists view: tabs, or spaces above agents.
const DEFAULT_SETTINGS = { git: { retry_after: "15s" }, pull_request_status: true, combined: true, archive: true };

// A space speaks up only when something in it needs you.
function glyph(status) {
  return status === "blocked" || status === "done" ? "●" : "·";
}

function tone(t, status) {
  return t[status] ?? t.unknown;
}

export class Spaces {
  // ── Lifecycle and refresh scheduling ──────────────────────────────────────

  init(_props, cx) {
    this.prObserver = new PRStatusObserver();
    this.requestsPanel = Boolean(findNode(layout(), "merge-requests"));
    this.settings = DEFAULT_SETTINGS;
    this.taskSeparation = 'classic';
    this.applySettings(cx);
    // Repository caches are keyed by [machine, folder], so equal paths on
    // different machines cannot share Git or PR state. null means not a repo.
    this.git = Object.create(null);
    this.checked = {}; // Checkout key -> last Git read time.
    this.unsure = new Set(); // Transient failures, eligible for retry.
    this.pending = new Set(); // Deduplicated queue for the single Git reader.

    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.ready = {}; // machine -> its layout was readable at the last look
    this.at = {}; // Space ID -> checkout key at the previous refresh.
    this.watching = new Set(); // local repos' git folders
    // Spaces made while this runs wait (at most a moment) for their git, so a
    // worktree appears under its repo instead of jumping there.
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.spaceDrag = new SpaceDrag();
    this.scroll = ScrollHandle.new();
    this.machines = [];
    this.folded = new Set();
    try {
      this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]"));
    } catch {
      /* Ignore invalid saved UI state. */
    }
    this.refreshMachines(cx);
    cx.timer.every(15000, (cx) => this.refreshMachines(cx));
    // Git metadata is read only when a checkout's answer could have changed.
    cx.timer.every(1000, (cx) => this.checkNew(cx));
  }

  // Read the installed mod.json once; Herdr restarts the mod when it changes.
  applySettings(cx) {
    cx.spawn(async (cx) => {
      const { settings, problems } = await loadSettings("better-sidebar-refined", DEFAULT_SETTINGS);
      this.settings = settings;
      for (const problem of problems) console.warn(`better-sidebar mod.json settings: ${problem}`);
      cx.notify();
    });
  }

  checkNew(cx) {
    const now = Date.now();
    const sp = spaces();

    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const ps = panes();
    this.publishParents(sp, ps);
    const hosts=shared('task-spaces.hosts')??{};
    const places = sp.map(s=>{
      const {folder,branch}=this.displayCheckout(s,ps,hosts);
      return {folder,machine:s.machine,branch:branch??this.git[prPlaceKey(s.machine,folder)]?.branch};
    });
    const groups=sp.flatMap(space=>flatCheckoutGroups(space,hosts,ps,[]));
    const due = this.due(now, sp, ps);
    for(const place of places) {
      const key=prPlaceKey(place.machine,place.folder);
      if(place.folder&&!(key in this.git))due.add(key);
    }
    const flatBusy={};
    for(const group of groups) {
      const key=prPlaceKey(group.machine,group.folder), cached=this.git[key];
      const reported=group.panes.find(p=>p.branch&&p.branch!=='(detached)')?.branch;
      const branch=reported||cached?.branch;
      if(!group.known||group.repo)places.push({machine:group.machine,folder:group.folder,branch});
      const busy=group.panes.some(p=>p.status==='working'||!(p.program?.shell||p.program?.agent));
      flatBusy[key]=busy;
      const changed=branch&&cached?.branch!==branch&&!this.unsure.has(key);
      const finished=this.flatBusy?.[key]&&!busy;
      if(!(key in this.git)||finished||(changed&&now-(this.checked[key]??0)>1000)||
        (window().active&&now-(this.checked[key]??0)>duration(this.settings.git.retry_after,GIT_FALLBACK_MS)))due.add(key);
    }
    this.flatBusy=flatBusy;
    this.requestsPanel = Boolean(findNode(layout(), "merge-requests"));
    if (this.settings.pull_request_status) this.prObserver.refresh(this.requestsPanel?places.slice(sp.length):places, cx);
    if (due.size) this.refreshGit(due, cx);
    if (sp.some((s) => !this.shown.has(s.id))) cx.notify();
  }

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, spaceList, paneList) {
    const places = Object.create(null);
    for (const space of spaceList) places[space.id] = checkoutKey(space, paneList);
    const used = new Set(Object.values(places).filter((key) => JSON.parse(key)[1]));
    const due = new Set([...used].filter((key) => !(key in this.git)));

    this.addChangedBranches(due, now, spaceList, paneList, places);
    this.addRevisited(due, places, used);
    this.addFinishedWork(due, spaceList, paneList, places, used);
    this.addReconnected(due, used);
    this.addFallbacks(due, now, used);
    return due;
  }

  // Branch names arrive live from Herdr. Refresh richer Git metadata promptly
  // after a checkout, without waiting for the slower fallback poll.
  addChangedBranches(due, now, spaceList, paneList, places) {
    for (const space of spaceList) {
      const key = places[space.id];
      const folder = spaceFolder(space, paneList);
      const tabIDs = new Set((space.tabs ?? []).map((tab) => tab.id));
      const branch = paneList.find((pane) => tabIDs.has(pane.tab) && pane.cwd === folder)?.branch;
      const stale = branch && !this.unsure.has(key) && this.git[key]?.branch !== branch;
      if (stale && now - (this.checked[key] ?? 0) > 1000) due.add(key);
    }
  }

  // Returning to a previously visited folder still requires a fresh read.
  addRevisited(due, places, used) {
    for (const [id, key] of Object.entries(places)) {
      if (this.at[id] && this.at[id] !== key && used.has(key)) due.add(key);
    }
    this.at = places;
  }

  // A completed command may have changed sibling worktrees' ahead/behind too.
  addFinishedWork(due, spaceList, paneList, places, used) {
    const spaceByTab = {};
    for (const space of spaceList) {
      for (const tab of space.tabs ?? []) spaceByTab[tab.id] = space;
    }
    const busy = {};
    for (const pane of paneList) {
      if (!pane.terminal || !spaceByTab[pane.tab]) continue;
      busy[pane.pane] = pane.status === "working" || !(pane.program?.shell || pane.program?.agent);
      if (this.busy[pane.pane] && !busy[pane.pane]) {
        const key = places[spaceByTab[pane.tab].id];
        this.sameRepo(key, used).forEach((k) => due.add(k));
      }
    }
    this.busy = busy;
  }

  addReconnected(due, used) {
    for (const machine of machines()) {
      const ready = machine.layout === "ready";
      if (ready && this.ready[machine.name] === false) {
        for (const key of used) if (JSON.parse(key)[0] === machine.name) due.add(key);
      }
      this.ready[machine.name] = ready;
    }
  }

  addFallbacks(due, now, used) {
    if (!window().active) return;
    const every = duration(this.settings.git.retry_after, GIT_FALLBACK_MS);
    for (const key of used) {
      const watched = this.git[key] || this.unsure.has(key);
      const shown = !this.folded.has(JSON.parse(key)[0]);
      if (watched && shown && now - (this.checked[key] ?? 0) > every) due.add(key);
    }
  }

  // `key` and the other places in its repo (a commit there moves their ahead/behind).
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  refreshMachines(cx) {
    cx.spawn(async (cx) => {
      try {
        const r = await hc(["machine", "ls", "--json"]);
        if (r.code !== 0) return;
        const next = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary);
        const signature = JSON.stringify(next.map(m => [m.name,m.state]));
        if(signature===this.machineSignature)return;
        this.machineSignature=signature;
        this.machines=next;
        cx.notify();
      } catch {
        // Keep the last machine list if core is temporarily unavailable.
      }
    });
  }

  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      let changed = false;
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        for (const key of keys) {
          const before = JSON.stringify(this.git[key]);
          await this.check(key, cx);
          changed ||= before !== JSON.stringify(this.git[key]);
        }
      }
      const used = new Set(
        Object.values(this.git)
          .filter(Boolean)
          .map((g) => JSON.parse(g.repo))
          .filter(([on]) => !on)
          .map(([, repo]) => repo),
      );
      for (const repo of this.watching) if (!used.has(repo)) this.watching.delete(repo);
      this.refreshing = false;
      if(changed)cx.notify();
    });
  }

  // ── Read-only Git metadata and local watches ──────────────────────────────

  // One place's git. A failure to ask (the machine is away) keeps what it showed.
  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      const info = await readCheckout(cwd, on);
      this.git[key] = info;
      if (info && !on) this.watch(JSON.parse(info.repo)[1], cx);
    } catch {
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    this.watching.add(repo);
    cx.spawn(async (cx) => {
      try {
        while (this.watching.has(repo)) {
          await watchFolder(repo);
          const mine = JSON.stringify([null, repo]);
          if (this.watching.has(repo))
            this.refreshGit(
              Object.keys(this.git).filter((k) => this.git[k]?.repo === mine),
              cx,
            );
        }
      } catch {
        this.watching.delete(repo);
      }
    });
  }

  // ── Space navigation and worktree/machine grouping ────────────────────────

  // Tells the agents block, a separate copy, which main space each space belongs
  // to: the repository's open main checkout, else the repository's folder name.
  publishParents(sp, ps) {
    const known = sp.map((w) => ({ w, g: this.git[checkoutKey(w, ps)] })).filter((r) => r.g);
    const parents = {};
    for (const { w, g } of known) {
      const main = known.find((r) => r.g.repo === g.repo && !r.g.linked);
      const folder = JSON.parse(g.repo)[1]
        .replace(/\/\.git\/?$/, "")
        .split("/")
        .pop();
      parents[w.id] = { key: g.repo, label: main?.w.name || folder };
    }
    const text = JSON.stringify(parents);
    if (text === this.parentsText) return;
    this.parentsText = text;
    setShared("better-sidebar.space-parents", parents);
  }

  menu(w) {
    const row = this.ordered().find(r => r.w.id === w.id);
    const children=new Set((row?.members??[]).filter(id=>id!==w.id));
    openOverlay({mod:"better-sidebar-refined",kind:"popup",width:230,height:178,
      props:{view:"space-menu",folder:w.folder,machine:w.machine,space:w.id,taskSpace:w.contextSpace,repo:row?.repo ?? row?.g?.repo,virtual:Boolean(row?.virtual),
        hasChildren:spaces().some(s=>children.has(s.id)&&s.tabs?.length)}});
  }

  spaceFolded(id) { return !this.revealExpanded?.has(id) && Boolean((shared(TREE_STATE) ?? {}).folded?.[id]); }
  toggleSpace(id, cx) {
    const folded = this.spaceFolded(id);
    this.revealExpanded?.delete(id);
    const state=shared(TREE_STATE)??{};
    if (folded && cx?.timer && shared('better-sidebar.fold-motion') !== "off") {
      const opening = {id};
      this.opening = opening;
      cx.timer.after(24, next => {
        if (this.opening !== opening) return;
        this.opening = null;
        next.notify();
      });
    } else if (this.opening?.id === id) this.opening = null;
    setShared(TREE_STATE,{...state,folded:{...state.folded,[id]:!folded}});
  }

  fadeChild(row, id, parent) {
    if (!this.refinedChrome || shared('better-sidebar.fold-motion') === "off") return row;
    return row.id('space-child-' + id)
      .opacity(this.opening?.id === parent ? .68 : 1)
      .transition('opacity',{duration:110,easing:'ease-out'});
  }
  statusCounts(ids, t) {
    return this.renderStatusCounts(agentCounts(this.agentStatus??attentionRows(agents(),focused()?.terminal,terminals()),ids),t);
  }
  statusCountsForAgents(list, t) {
    const seen=new Set(),counts={working:0,blocked:0,done:0};
    for(const agent of list)if(!seen.has(agent.address)){
      seen.add(agent.address);if(agent.status in counts)counts[agent.status]++;
    }
    return this.renderStatusCounts(counts,t);
  }
  renderStatusCounts(counts, t) {
    return h_flex().flex_none().gap(5).items_center().children(
      Object.entries(counts).filter(([,n])=>n).map(([state,n])=>h_flex().gap(3).items_center().text_size(11)
        .text_color(t[state]).tooltip({working:"Running",blocked:"Needs input",done:"Unread result"}[state])
        .child(String(n)).child(state==="working"?Icon("spinner",12).spin(900):div().text_size(11).child(state==="blocked"?"◌":"●"))));
  }

  // This row is presentation only: actions use the real task Space and pane.
  checkoutGroupRow(group, paint, t, repositories = [], folders = [], parent = group.space) {
    const folded=this.spaceFolded(group.id);
    const folder=group.folder, name=folder.replace(/\/+$/,'').split('/').pop()||folder;
    const git=this.git?.[prPlaceKey(group.machine,folder)];
    const branch=git?.rebasing?git.branch:group.panes.find(p=>p.branch&&p.branch!=='(detached)')?.branch||git?.branch;
    const label=git?.detached?`Detached at ${git.detached}`:branch;
    const {title,caption:location}=checkoutRowLabels(group,label,repositories,folders);
    const caption=[location?.replace(/(?:\/[^/ ·]+){3,}\//g,"…/"),git?.rebasing?'Rebasing':''].filter(Boolean).join(' · ');
    const status=this.prObserver?.entries.get(prPlaceKey(group.machine,folder));
    const request=group.known&&!group.repo?null:this.requestsPanel?this.requestBadge({id:group.id,name,checkout:true},shared(REQUESTS)?.badges?.[group.id],t):
      status?.branch===branch?this.prBadge({id:group.id,machine:group.machine,folder},t,false,status):null;
    const selected=group.panes.find(p=>p.focused||p.pane===focused()?.pane)||group.panes[0];
    const activate=()=>{if(selected?.pane)run('pane.focus',{pane:selected.pane});else if(selected?.tab)run('tab.select',{id:selected.tab});};
    const lit=group.panes.some(p=>p.focused||p.pane===focused()?.pane)&&
      (folded||!group.agents.some(agent=>agent.focused));
    const symbol = this.symbolFold();
    const glyph = this.refinedChrome ? sidebarIcon(Icon(group.main===false?'branch':'folder',13).text_color(t.dim)) :
      Icon(group.main===false?'branch':'folder',13).text_color(t.dim);
    const row=v_flex().id('checkout-'+group.id).px(ROW_END.padding)
      .h(this.refinedChrome?(caption?HEIGHT.rowTwo:HEIGHT.row):rowHeight()).flex_none().justify_center().rounded(8)
      .when(lit,e=>e.bg(paint?.selected||t.selected))
      .when(!lit,e=>e.hover(s=>s.bg(paint?.hover || (this.refinedChrome ? t.foreground+'14' : t.hover)))).cursor_pointer()
      .on_mouse_down("right",(_e,cx)=>{
        cx.stop_propagation();
        openOverlay({mod:"better-sidebar-refined",kind:"popup",width:240,height:116,
          props:{view:"directory-menu",name,folder,machine:group.machine,repo:group.repo,
            newTaskFolder:group.repo?.replace(/\/\.git\/?$/,"") || folder,hideTint:true}});
      })
      .tab_index(0).focus(s=>s.bg(t.selected)).on_click(activate).on_key_down(onActivateKey(activate))
      .child(h_flex().gap(5).items_center()
        .child(this.disclosure(group.id, name, group.machine, folded, t, symbol ? glyph : null, false, 'fold-checkout-'))
        .when(!symbol, el=>el.child(glyph))
        .child(div().flex_1().min_w(0).truncate().tooltip(`${folder}${branch?'\n'+branch:''}`).text_color(t.foreground)
          .when(this.strongHeader(), el=>el.font_medium()).child(title))
        .when(folded,e=>e.child(this.statusCountsForAgents(group.agents,t)))
        .when(Boolean(request),e=>e.child(request))
        .child(this.newSessionControl(parent,{t,id:'new-checkout-session-'+group.id,icon:'plus',iconSize:11,muted:true,
          label:'New session in '+name,onClick:()=>openOverlay({mod:'task-spaces-refined',kind:'popup',width:540,height:0.85,
            props:{action:'create',entry:'worktree',space:group.space,machine:group.machine,folder}})})))
      .when(Boolean(caption),el=>el.child(div().pl(this.refinedChrome ? symbol ? 32 : SIDEBAR_TITLE_INSET : 22).min_w(0).truncate().text_size(TEXT.caption).text_color(t.dim)
        .tooltip(folder).child(caption)));
    return row;
  }

  displayCheckout(space, paneList, hosts) {
    const {primary}=checkoutContexts(space,hosts,paneList);
    if(primary?.known)return {folder:primary.folder,branch:primary.panes.find(p=>p.branch)?.branch};
    const folder=spaceFolder(space,paneList);
    const tabs=new Set((space.tabs??[]).map(tab=>tab.id));
    return {folder,branch:paneList.find(p=>tabs.has(p.tab)&&p.cwd===folder&&p.branch)?.branch};
  }

  // Spaces in order, each worktree space moved under its main checkout's.
  ordered(sp = spaces(), ps = panes(), hosts = shared("task-spaces.hosts")??{}, folds = shared(TREE_STATE)?.folded??{}) {
    const ready = (w) =>
      this.shown.has(w.id) ||
      w.id === this.revealRequest?.space ||
      checkoutKey(w, ps) in this.git ||
      Date.now() - (this.born[w.id] ??= Date.now()) > 1500;
    for (const w of sp) if (!this.shown.has(w.id) && ready(w)) this.shown.add(w.id);
    const list = sp
      .map((w, i) => {
        const {folder,branch}=this.displayCheckout(w,ps,hosts);
        const cached=this.git[prPlaceKey(w.machine,folder)]??null;
        return {w,i,g:branch&&!cached?.rebasing?{...cached,branch}:cached};
      })
      .filter((r) => this.shown.has(r.w.id));
    const folded=new Set(Object.keys(folds).filter(k=>folds[k]));
    return taskRows(list,hosts,this.collapsed()?new Set():folded)
      .filter(row=>!row.tree||row.w.tabs?.length!==0);
  }

  // The rows, under a header per machine once one isn't this computer.
  grouped(t, collapsed, snapshot, aboveCount = 0) {
    const style = workspaceStyle();
    this.taskHeader = style.classic ? shared('better-sidebar.task-header') : 'title';
    this.childInset = shared('better-sidebar.child-inset') ?? 'indent';
    this.foldControl = shared('better-sidebar.fold-control') ?? 'symbol';
    this.plusMode = shared('better-sidebar.row-actions') ?? 'hover';
    this.headerStyle = shared('better-sidebar.space-header') ?? "plain";
    this.mixed = this.refinedChrome && shared('better-sidebar.host-grouping') !== "grouped";
    const paneList=snapshot?.paneList??panes();
    const hosts=snapshot?.hosts??shared('task-spaces.hosts')??{};
    const spaceList = snapshot?.spaceList ?? spaces();
    const reveal = this.revealRequest;
    const folds={...(shared(TREE_STATE)?.folded??{})};
    for (const id of this.revealExpanded ?? []) delete folds[id];
    let rows=this.ordered(spaceList,paneList,hosts,folds);
    if(reveal&&!collapsed){
      // Root membership is available even when folded; the published owner
      // can change as a remote registry or Main alias arrives after its tab.
      const project=rows.find(row=>!row.tree&&row.members?.includes(reveal.space));
      if(project&&project.w.id!==this.revealPath?.project){
        this.revealPath={machine:project.w.machine??null,project:project.w.id};
        this.revealExpanded=new Set([project.w.id,reveal.space]);
        this.revealScrolled=null;
        delete folds[project.w.id];delete folds[reveal.space];
        rows=this.ordered(spaceList,paneList,hosts,folds);
      }
    }
    const avatars=shared('space.colors')??{};
    const requests=this.requestsPanel ? shared(REQUESTS) : null;
    const activeSpace=(snapshot?snapshot.focus:focused())?.space;
    const draw = (r,target) => {
      const mrCount=requests?.badges?.[r.w.id] ?? requests?.open?.[r.w.id];
      if (collapsed) {
        if (this.refinedChrome ? r.tree : r.presentationRoot) return [];
        return [this.compact(r, t, mrCount)];
      }
      const folded=Boolean(folds[r.w.id]);
      return [this.row({...r,mrCount},t,paneList,hosts,folded,avatars),
        ...(r.virtual||folded?[]:this.under?.(r,null,target)??[])];
    };
    const separation = this.taskSeparation;
    const islands = separation === 'islands';
    const taskGap = style.glass ? 14 : style.islands ? 10 : !this.refinedChrome ? 8 : separation === 'spaced' ? 18 : 10;
    const drag = this.spaceDrag;
    drag?.groups.clear();
    if (drag) drag.orderPublished = false;
    let revealAnchor;
    const projects = (list, locate = false, machine = null) => {
      if(collapsed)return list.flatMap(r=>draw(r));
      const blocks=[];
      for(const r of list) {
        if(!r.tree||!blocks.length)blocks.push({root:r,rows:[]});
        blocks.at(-1).rows.push(r);
      }
      const slots = blocks.map(({root})=>({id:root.w.id,native:root.orderSpace??root.w.id,orderKey:spaceOrderKey(root),
        reorderable:this.mixed || root.reorderable,gap:taskGap,parts:[]}));
      drag?.observe(machine, slots);
      return blocks.flatMap(({root,rows},blockIndex)=>{
        const divider = separation === 'dividers' && blockIndex < blocks.length - 1;
        const active=(root.members??[root.w.id]).includes(activeSpace)||rows.some(r=>r.w.active);
        const hovered = this.hoveredIsland?.space === root.w.id;
        const card = (content, id, first = true, last = true) => {
          slots[blockIndex].parts.push(id);
          return v_flex().id(id)
          .min_w(0).px(ROW_END.cardInset).pt(first ? 4 : 0).pb(last ? 4 : 0).mb(last ? taskGap : 0)
          .rounded(style.glass ? 14 : style.islands ? 13 : 9).relative().top(drag?.shift(root.w.id) ?? 0)
          .when(!drag?.orderPublished, el=>el.transition('top', 150))
          .when(Boolean(drag), el=>el.on_size_change(size=>drag.measure(id,size)))
          .when(drag?.lift(root.w.id), el=>el.opacity(0))
          .when(!first, el => el.rounded_t(0))
          .when(!last, el => el.rounded_b(0))
          .when(style.glass && active, el=>el.bg(t.foreground.slice(0,7)+"0C"))
          .when(style.islands, el=>el.bg(active ? t.background : t.chrome)
            .when(first, row=>row.child(div().absolute().top(0).left(13).w(42).h(3).rounded(1)
              .bg(active?t.accent:t.foreground.slice(0,7)+"12"))))
          .when(style.classic && islands, el => el.bg(t.foreground + (hovered && !this.sessionDrag?.tracking ? '12' : '0d')))
          .when(!this.refinedChrome, el => el.bg(t.foreground+'04'))
          .when(style.classic && last && divider, el => el.child(div().absolute().left(12).right(8).bottom(-5).h(1).bg(t.border)))
          .when(style.classic && (active || separation === 'guides'), el => el.child(div()
            .id((active ? 'active-' : 'guide-') + id).absolute().left(0)
            .top(first ? 8 : 0).bottom(last ? 8 : 0).w(active ? 2 : 1).rounded(1)
            .bg(active ? t.accent : t.dim)
            .when(!first, rail=>rail.rounded_t(0)).when(!last, rail=>rail.rounded_b(0))
            .opacity(active && this.refinedChrome ? .85 : .4)))
          .when(this.sessionDrag?.current?.target===root.w.id,e=>e.border(1).border_color(t.accent))
          .when(this.sessionDrag?.tracking&&!root.presentationRoot,e=>e
            .on_mouse_move((event,cx)=>this.sessionDrag.over(root.w.id,event,cx))
            .on_mouse_up("left",(event,cx)=>this.sessionDrag.drop(root.w.id,event,cx)))
          .when(islands || this.foldControl === "hover" || this.childInset === "line" || this.plusMode === "hover" || this.sessionDrag?.tracking, el => el.on_hover((inside,cx)=>{
            if (this.sessionDrag?.tracking) {
              const target = this.sessionDrag.current?.target;
              if (!inside && target && (root.members??[root.w.id]).includes(target)) this.sessionDrag.leave(target,cx);
              return;
            }
            if (inside && this.hoveredIsland?.id !== id) this.hoveredIsland = {space:root.w.id, id};
            else if (!inside && this.hoveredIsland?.id === id) this.hoveredIsland = null;
            else return;
            cx.notify();
          }))
          .children(content);
        };
        const id = 'project-'+root.w.id;
        if (!locate || root.w.id !== this.revealPath?.project) return [card(rows.flatMap(r=>draw(r)),id)];
        // A native scroll handle can reveal a direct child. Divide just this
        // card at the target row so the precise session can be scrolled into view.
        const content = [];
        let index = -1;
        for (const row of rows) {
          const target = row.w.id === reveal.space ? { ...reveal, index:reveal.tab?-1:0 } : null;
          const nodes = draw(row,target);
          if (target && target.index>=0) index = content.length + target.index;
          content.push(...nodes);
        }
        if (index < 0) return [card(content,id)];
        const before = content.slice(0,index), after = content.slice(index+1);
        revealAnchor = card([content[index]],id+'-current-'+reveal.requestId,!before.length,!after.length)
          .opacity(this.revealScrolled===reveal.requestId?1:.82).transition('opacity',150);
        return [
          ...(before.length ? [card(before,id,true,false)] : []), revealAnchor,
          ...(after.length ? [card(after,id+'-rest',false,true)] : []),
        ];
      });
    };
    const groups=spaceHostGroups(rows,this.machines.map(m=>m.name));
    let mixedOrder = shared(MIXED_ORDER) ?? [];
    const promotions = shared("better-sidebar.promote-spaces") ?? [];
    if (promotions.length) {
      const keys = new Map(rows.filter(row => !row.tree)
        .flatMap(row => (row.members ?? [row.w.id]).map(id => [id, spaceOrderKey(row)])));
      const promoted = new Set(promotions.map(id => keys.get(id)).filter(Boolean));
      if (promoted.size) {
        mixedOrder = [...promoted, ...mixedOrder.filter(id => !promoted.has(id))];
        setShared(MIXED_ORDER, mixedOrder);
      }
      const waiting = promotions.filter(id => !keys.has(id) && spaceList.some(sp => sp.id === id));
      if (waiting.length !== promotions.length) setShared("better-sidebar.promote-spaces", waiting);
    }
    const mixed = this.mixed ? mixedSpaceRows(groups, mixedOrder) : null;
    if(collapsed)return rows.length?(mixed ? projects(mixed) : groups.flatMap(group=>projects(group.rows))):
      [this.machineLoading(null)?this.loadingRow(null,t,true):div().text_color(t.dim).child('–')];
    const output=mixed ? projects(mixed, Boolean(reveal && !drag?.current?.active && !this.sessionDrag?.tracking), MIXED_GROUP) : groups.flatMap(group=>{
      const {machine}=group;
      const revealing=this.revealPath?.machine===machine;
      const locate=revealing&&!drag?.current?.active&&!this.sessionDrag?.tracking;
      const foldID=this.hostFoldID('spaces',machine);
      const expanded=!this.spaceFolded(foldID)||revealing;
      const content=!expanded?[]:group.rows.length?projects(group.rows,locate,machine):[this.machineLoading(machine)?this.loadingRow(machine,t,false):
        div().px(8).py(10).text_color(t.dim).child('No Spaces yet.')];
      return [this.machineHeader(machine,t,false,foldID,revealing),...content];
    });
    if (revealAnchor && this.revealScroll && this.revealScrolled !== reveal.requestId) {
      this.revealScroll.scroll_to_item(aboveCount + output.indexOf(revealAnchor));
      this.revealScrolled = reveal.requestId;
      setShared('better-sidebar.revealed',reveal.requestId);
    }
    return output;
  }

  machineLoading(m) {
    const layout = machines().find((k) => k.name === m)?.layout;
    return (
      layout === "loading" ||
      (!layout && this.machines.some((k) => k.name === m && k.state === "connected")) ||
      spaces().some((s) => (s.machine ?? null) === m && !this.shown.has(s.id))
    );
  }

  loadingRow(m, t, collapsed) {
    return div()
      .id(`machine-loading-${m ?? "local"}`)
      .h(28)
      .flex_none()
      .px(8)
      .text_size(TEXT.small)
      .text_color(t.dim)
      .child(collapsed ? "…" : "Loading Spaces…");
  }

  newSpaceRow(m, t, collapsed) {
    return h_flex()
      .id(`machine-new-${m ?? "local"}`)
      .h(28)
      .flex_none()
      .px(8)
      .gap(7)
      .items_center()
      .rounded(7)
      .text_size(TEXT.small)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click(() => openOverlay({mod:'task-spaces-refined',kind:'popup',width:540,height:0.85,props:{action:'create',entry:'host',mode:'session',machine:m}}))
      .child(Icon("plus", 12))
      .when(!collapsed, (el) => el.child("New task"));
  }

  hostFoldID(view,machine) { return `${view}-host:${machine??'local'}`; }

  machineHeader(m, t, collapsed, foldID = null, revealing = false) {
    const machine = this.machines.find((k) => k.name === m);
    const connected = !m || machine?.state === "connected";
    const disconnected = Boolean(m && machine?.state && !connected && machine.state !== "connecting");
    const layout = machines().find((k) => k.name === m)?.layout;
    const ready = connected && layout === "ready";
    const name = m === "ivm" ? "IVM" : m ?? "Local";
    const connection = (machine?.state ?? "asleep").replace(/_/g, " ");
    const status = !connected ? `Not connected: ${connection}` : ready ? "Connected, layout ready" :
      layout === "loading" ? "Connected, layout loading" : "Connected, layout not ready";
    const folded = !revealing && (foldID ? this.spaceFolded(foldID) : this.folded.has(m));
    const toggle=(_e,cx)=>{
      if(revealing){this.revealPath=null;this.revealRequest=null;this.revealExpanded=null;}
      if(foldID){
        const state=shared(TREE_STATE)??{};
        setShared(TREE_STATE,{...state,folded:{...state.folded,[foldID]:!folded}});
      } else {
        if(folded)this.folded.delete(m);else this.folded.add(m);
        localStorage.setItem('machines.folded',JSON.stringify([...this.folded]));
      }
      cx.notify();
    };
    const head = h_flex()
      .id(`machine-${m ?? "local"}`)
      .h(28)
      .flex_none()
      .px(collapsed ? 2 : 8)
      .gap(7)
      .items_center()
      .text_size(TEXT.label)
      .font_medium().rounded(6)
      .text_color(t.dim)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .tab_index(0).focus(s=>s.bg(t.selected)).on_click(toggle).on_key_down(onActivateKey(toggle))
      .accessibility_label(`${name} · ${status} · ${folded ? "Collapsed" : "Expanded"}`)
      .child(Icon(folded?"chevron-right":"chevron-down",11).id(`disclosure-machine-${m??"local"}`))
      .child(Icon(m ? "server" : "monitor", 13));
    if (collapsed) return head;
    return head
      .child(
        div()
          .flex_1()
          .truncate()
          .child(name),
      )
      .when(!connected, (el) =>
        el.child(
          div()
            .flex_none()
            .child(connection),
        ),
      )
      .when(connected && Boolean(m), (el) => el.child(div().id("setup-host-" + m).px(5)
        .tooltip("Set up Task Spaces on " + m).accessibility_label("Set up host")
        .cursor_pointer().hover((style) => style.bg(t.hover)).child("Setup").on_click((_event, cx) => {
          cx.stop_propagation();
          openOverlay({ mod: "worktree-close-refined", kind: "popup", width: 500, height: 260,
            props: { mode: "host", machine: m } });
        })))
      .when(connected && !foldID, (el) => el.child(this.machineAddButton(m, t)))
      .when(disconnected, el => el.child(
        Icon("server-off", 13)
          .id(`machine-status-${m}`)
          .text_color(t.ansi3)
          .tooltip(`${name} · ${status}`),
      ));
  }

  machineAddButton(m, t) {
    return div()
      .id(`machine-add-${m ?? "local"}`)
      .flex_none()
      .px(4)
      .rounded(4)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        openOverlay({mod:'task-spaces-refined',kind:'popup',width:540,height:0.85,props:{action:'create',entry:'host',mode:'session',machine:m}});
      })
      .child("+");
  }

  // ── Branch and PR descriptions ───────────────────────────────────────────

  // The right end of a name row: the branch unless it's the usual one or repeats the
  // name, and on the selected space how far it is from its remote.
  // The branch, quietly beside the name. main, master and the space's own name go without saying.
  branchName(g, name, t) {
    const branch = g?.detached ? `Detached at ${g.detached}` : g?.branch;
    const shown = branch && !USUAL_BRANCHES.has(branch) && branch !== name;
    return div()
      .flex_1()
      .min_w(0)
      .truncate()
      .text_size(TEXT.caption)
      .text_color(t.dim)
      .when(shown, (el) => el.tooltip(branch).child(branch));
  }

  // Only the pull request belongs here; commit-distance counters add sidebar noise.
  requestBadge(space, count, t) {
    if (!count) return null;
    const counts = typeof count === "number" ? {open:count,merged:0,closed:0} : count;
    const summary = Object.entries(counts).filter(([, total]) => total > 0)
      .map(([state,total]) => `${total} ${state}`).join(", ");
    if (!summary) return null;
    const label = `Merge requests · ${summary} · ${space.name}`;
    const color = counts.open || counts.closed ? t.accent : t.ansi5;
    const shortcut = window().platform === "macos" ? "Cmd" : "Ctrl";
    return IconButton({
      id: `space-mrs-${space.id}`, icon: "pull-request", iconSize: 11, label, t,
      onClick: (cx, event) => {
        if (this.isPRLinkClick(event)) {
          const requests = shared(REQUESTS)?.requests ?? [];
          const urls = new Set(requests.filter(pr => (space.checkout?pr.places:pr.spaces)?.some(row => row.id === space.id)).map(requestURL));
          for (const url of urls) if (url) cx.open_url(url);
          return;
        }
        setShared(REQUEST_FILTER, space.id);
        rememberPanel("merge-requests");
        run("layout.select", { stack: "panel-body", child: "merge-requests" });
        run("layout.show", { id: "panel" });
      },
    }).size(ROW_END.status).text_color(color).hover(el => rowControlHover(el, t))
      .tooltip(`${label}\n${shortcut}-click to open all in browser`);
  }

  // The branch and PR must describe the same checkout: the space's first
  // terminal, matching Herdr's space naming and worktree grouping semantics.
  checkoutStatus(w, ps = panes()) {
    const {folder,branch:liveBranch}=this.displayCheckout(w,ps,shared('task-spaces.hosts')??{});
    const branch = liveBranch ?? this.git[prPlaceKey(w.machine, folder)]?.branch;
    const status = this.prObserver.entries.get(prPlaceKey(w.machine, folder));
    return status?.branch === branch ? status : null;
  }

  checkoutPRs(w) {
    return this.checkoutStatus(w)?.prs ?? [];
  }

  // Keep ordinary clicks available to the enclosing space row. Modified link
  // presses must stop the row's click and must not start a Space drag.
  isPRLinkClick(event) {
    return window().platform === "macos"
      ? Boolean(event.modifiers?.platform)
      : Boolean(event.modifiers?.control || event.modifiers?.platform);
  }

  prNumber(w, pr, status) {
    const url = pr.url || `https://github.com/${pr.repository}/pull/${pr.number}`;
    const shortcut = window().platform === "macos" ? "Cmd" : "Ctrl";
    return div()
      .id(`space-pr-link-${w.id}-${pr.repository}-${pr.number}`)
      .text_size(TEXT.caption)
      .cursor_pointer()
      .tooltip(
        `${pr.repository}#${pr.number} · ${status.label}\n${pr.title}\n${url}\n${shortcut}-click to open`,
      )
      .on_mouse_down("left", (event, cx) => {
        if (!this.isPRLinkClick(event)) return;
        cx.stop_propagation();
        this.clearSpaceDrag(cx);
      })
      .on_mouse_up("left", (event, cx) => {
        if (this.isPRLinkClick(event)) cx.stop_propagation();
      })
      .on_click((event, cx) => {
        if (!this.isPRLinkClick(event)) return;
        cx.stop_propagation();
        cx.open_url(url);
      })
      .child(status.ready ? `#${pr.number} ✓` : `#${pr.number}`);
  }

  prBadge(w, t, compact = false, status) {
    const prs = status===undefined?this.checkoutPRs(w):status?.prs??[];
    if (!prs.length) return null;
    const badge = h_flex().gap(5).flex_none().items_center();
    // Keep the sidebar width bounded when a branch targets several base repos.
    for (const pr of prs.slice(0, 1)) {
      const status = prAppearance(pr, t);
      badge.child(
        h_flex()
          .id(`space-pr-${w.id}-${pr.repository}-${pr.number}`)
          .gap(3)
          .items_center()
          .text_color(status.color)
          .tooltip(`${pr.repository}#${pr.number} · ${status.label}\n${pr.title}`)
          .child(Icon(`${status.icon}`).size(13).flex_none())
          .when(!compact, (el) => el.child(this.prNumber(w, pr, status))),
      );
    }
    if (!compact && prs.length > 1)
      badge.child(
        div()
          .text_size(TEXT.caption)
          .text_color(t.dim)
          .tooltip(
            prs
              .slice(1)
              .map((pr) => `${pr.repository}#${pr.number} · ${pr.title}`)
              .join("\n"),
          )
          .child(`+${prs.length - 1}`),
      );
    return badge;
  }

  // Under the row only when the PR lookup failed; the PR itself sits at the row's right.
  prLine(w, t, tree, status = this.checkoutStatus(w)) {
    return h_flex()
      .id(`space-pr-line-${w.id}`)
      .h(20)
      .pl(tree ? 44 : 27)
      .items_center()
      .tooltip(`PR refresh failed: ${status.error}`)
      .child(
        div()
          .text_size(TEXT.caption)
          .text_color(t.dim)
          .child(status.prs.length ? "PR may be stale" : "PR unavailable"),
      );
  }
  // ── Expanded/compact rows and sidebar rendering ──────────────────────────

  strongHeader() {
    return this.refinedChrome && (this.taskHeader === "strong" || this.taskHeader === "title");
  }

  glyphFold(machine) {
    return this.refinedChrome && this.foldControl === "glyph" && hasSpaceMarker(machine);
  }

  symbolFold() {
    return this.refinedChrome && (!this.foldControl || this.foldControl === "symbol");
  }

  disclosure(id, name, machine, folded, t, symbol, hidden, prefix = 'fold-space-', swap = null) {
    const label = `${folded ? "Expand" : "Collapse"} ${name}`;
    const indicator = symbol && div().relative().w(8).h(12).flex_none()
      .children([false,true].map(closed => div().id(`fold-state-${id}-${closed}`).absolute().inset_0()
        .opacity(folded === closed ? (closed ? 1 : .65) : 0)
        .when(shared('better-sidebar.fold-motion') !== "off", el=>el.transition('opacity',100))
        .child(Icon(closed ? "chevron-right" : "chevron-down",8))));
    const button = h_flex().id(prefix + id).w(symbol ? 27 : swap ? 18 : 12).gap(1).flex_none().items_center().rounded(RADIUS.control)
      .text_color(t.dim).cursor_pointer().tooltip(`${hostLabel(machine)} · ${label}`).accessibility_label(label)
      .on_mouse_down("left",(_e,cx)=>cx.stop_propagation())
      .on_mouse_up("left",(_e,cx)=>cx.stop_propagation())
      .on_click((_e,cx)=>{cx.stop_propagation();this.toggleSpace(id,cx);})
      .tab_index(0).focus(s=>s.opacity(1).bg(t.selected))
      .on_key_down(onActivateKey((_e,cx)=>this.toggleSpace(id,cx)))
      .opacity(hidden ? 0 : folded || symbol || swap ? 1 : .7).hover(e=>rowControlHover(e, t).opacity(1))
      .when(Boolean(swap),el=>el.justify_center().on_hover((inside,cx)=>{
        this.hoveredDisclosure = inside ? id : this.hoveredDisclosure === id ? null : this.hoveredDisclosure;
        cx.notify();
      }));
    return symbol ? button.child(symbol).child(indicator) :
      button.child(swap && !folded && this.hoveredDisclosure !== id ? swap :
        this.refinedChrome ? Icon(folded ? "chevron-right" : "chevron-down",12) : folded ? "▸" : "▾");
  }

  newSessionControl(parent, props) {
    if (this.refinedChrome && this.plusMode === "hidden") return div().w(ROW_END.status).flex_none();
    const visible = !this.refinedChrome || this.plusMode !== "hover" || this.hoveredIsland?.space === parent;
    return IconButton(props).size(ROW_END.status).opacity(visible ? .68 : 0)
      .when(this.plusMode === "hover", el=>el.transition('opacity',100))
      .tab_index(0).focus(e=>e.opacity(1).bg(props.t.selected))
      .on_key_down(onActivateKey((_e,cx)=>props.onClick(cx)))
      .hover(e=>rowControlHover(e, props.t).opacity(1));
  }

  row({ w, g, tree, taskParent, virtual, presentationRoot, members, paint, mrCount }, t, paneList, hosts=shared("task-spaces.hosts")??{}, folded=this.spaceFolded(w.id), avatars) {
    const status = virtual || this.requestsPanel ? null : this.checkoutStatus(w,paneList);
    const hasPRLine = Boolean(status?.error);
    // One row is lit: under the lists view, the focused agent beneath takes it.
    const lit = w.active && !this.quiet?.(w,folded);
    const context = spaceContext(w,g,hosts);
    const branch = g?.detached?`Detached at ${g.detached}`:g?.branch?.replace(/^users\/[^/]+\//, "");
    const location = tree ? (branch ? (w.name===branch?'':w.name) : context.location) : [context.location,branch].filter(Boolean).join(' · ');
    const caption = [location?.replace(/^(?:\/[^/]+){3,}\/([^/]+\/[^/]+)$/,"…/$1"),g?.rebasing?'Rebasing':''].filter(Boolean).join(' · ');
    const showCaption = (!virtual || presentationRoot) && Boolean(caption);
    const mark = hasSpaceMarker(w.machine);
    const titleInset = tree || mark ? this.symbolFold() ? 32 :
      !tree && this.glyphFold(w.machine) ? 23 : SIDEBAR_TITLE_INSET : spaceTitleInset(w.machine);
    const header = this.refinedChrome && !tree;
    const row = v_flex()
      .relative()
      .id(`space-${w.id}`)
      .accessibility_label(w.name)
      .px(ROW_END.padding)
      .h((this.refinedChrome ? showCaption ? HEIGHT.rowTwo : HEIGHT.row : rowHeight({ tree })) + (hasPRLine ? 22 : 0))
      .flex_none()
      .justify_center()
      .rounded(8)
      .when(header && !lit && this.headerStyle === "wash", el=>el.bg(t.foreground+'10'))
      .when(header && this.headerStyle === "line", el=>el.child(div().absolute()
        .left(8).right(8).bottom(0).h(1).bg(t.foreground+'24')))
      .when(lit, (el) => el.bg(paint?.selected||t.selected))
      .when(this.sessionDrag?.current?.target===w.id,e=>e.border(1).border_color(t.accent))
      .when(!lit, (el) => el.hover((s) => s.bg(paint?.hover || (this.refinedChrome ? t.foreground+'14' : t.hover))))
      .on_mouse_down("right", (_e,cx) => {cx.stop_propagation();this.menu(w);})
      .child(this.rowTitle(tree&&branch?{...w,name:branch}:w,tree,t,virtual,members,status,context.folder,folded,avatars,mrCount,taskParent))
      .when(showCaption, el=>el.child(
        div().id(`space-context-${w.id}`).pl(this.refinedChrome ? titleInset : 22).min_w(0).truncate()
          .text_size(TEXT.caption).text_color(t.muted)
          .tooltip(`${context.location}${g?.branch ? "\n"+g.branch : ""}`)
          .child(caption)
      ))
      .when(hasPRLine, (el) => el.child(this.prLine(w, t, Boolean(tree), status)));
    const activate = () => this.openSpace(w, members);
    row.tab_index(0).focus(s=>s.bg(t.selected)).on_key_down(onActivateKey(activate));
    const dragged = this.withDragging(row, w, !tree, activate);
    // Nested under the lists view, a worktree hangs from its main space's line.
    if (!(tree && this.under)) return dragged;
    if (this.refinedChrome) return this.fadeChild(spaceChild(dragged,sidebarIndent(1,true),this.childInset,t,
      this.hoveredIsland?.space === taskParent && !this.sessionDrag?.tracking,this.glyphFold(w.machine)),w.id,taskParent);
    return h_flex().child(Rail(tree.startsWith("└") ? "└" : "├", 14,t)).child(dragged.flex_1().min_w(0));
  }

  openSpace(w, members = [w.id]) {
    if (members.length === 1 && members[0] === w.id) {
      run("space.select", {id: w.id});
      return;
    }
    // Projected task roots may not exist natively. Members include checkouts
    // hidden by disclosure, so navigation never depends on the drawn rows.
    const native = new Map(spaces().map(space => [space.id, space]));
    const candidates = [...new Set([w.id, ...members])].map(id => native.get(id)).filter(Boolean);
    const agentTabs = new Set(agents().map(agent => agent.tab));
    const pick = (space, accepts) => {
      const tabs = (space.tabs ?? []).filter(tab => tab.panes !== 0 && accepts(tab));
      return tabs.find(tab => tab.active) ?? tabs[0];
    };
    const current = candidates.find(space => space.active);
    const ordered = current ? [current, ...candidates.filter(space => space !== current)] : candidates;
    const isAgent = tab => tab.status != null || agentTabs.has(tab.id);
    const tab = ordered.map(space => pick(space, isAgent)).find(Boolean) ??
      ordered.map(space => pick(space, () => true)).find(Boolean);
    if (tab) run("tab.select", {id: tab.id});
    else if (candidates.length) run("space.select", {id: candidates[0].id});
  }

  clearSpaceDrag(cx) {
    if (this.spaceDrag?.clear()) cx.notify();
  }

  spaceDragUpdate(event, cx) {
    if (!this.spaceDrag.current) return;
    if (event.pressed_button !== 'left') this.clearSpaceDrag(cx);
    else if (this.spaceDrag.update(event, this.scroll.offset().y)) cx.notify();
  }

  spaceDragRelease(event, cx) {
    if (!this.spaceDrag.current) return;
    const move = this.spaceDrag.drop(event, this.scroll.offset().y, spaces());
    if (move) {
      const pending = this.spaceDrag.pending;
      cx.timer.after(1200, cx => {
        if (this.spaceDrag.pending !== pending) return;
        this.spaceDrag.pending = null;
        cx.notify();
      });
      if (move.order) setShared(MIXED_ORDER,saveMixedOrder(shared(MIXED_ORDER) ?? [],move.order));
      else run('space.move', move);
    }
    if (this.spaceDrag.suppressClick) cx.notify();
  }

  withDragging(row, w, root, activate) {
    return row.cursor_pointer()
      .on_mouse_down('left', event => {
        if (root) this.spaceDrag.begin(w, event, this.scroll.offset().y, settings()?.zoom || 1,
          this.mixed ? MIXED_GROUP : w.machine ?? null);
        else this.spaceDrag.suppressClick = false;
      })
      .when(this.sessionDrag?.tracking, el=>el.on_mouse_move((event,cx)=>{
        cx.stop_propagation();this.sessionDrag.over(w.id,event,cx);
      }))
      .on_mouse_up('left',(event,cx)=>this.sessionDrag?.drop(w.id,event,cx))
      .on_click(() => {
        if (!this.spaceDrag.suppressClick && !this.spaceDrag.current?.active && !this.sessionDrag?.suppressClick()) activate();
      });
  }

  rowTitle(w, tree, t, virtual = false, members = [], status, folder, folded=this.spaceFolded(w.id), avatars, mrCount, taskParent) {
    const request = virtual ? null : this.requestsPanel
      ? this.requestBadge(w, mrCount, t) : this.prBadge(w, t, false, status);
    const glyph = !tree && this.glyphFold(w.machine);
    const hidden = this.refinedChrome && !tree && this.foldControl === "hover" && !folded && this.hoveredIsland?.space !== w.id;
    const marker = tree ? (this.refinedChrome ? sidebarIcon(Icon("branch",13).text_color(t.dim)) :
      Icon("branch",13).text_color(t.dim)) : hasSpaceMarker(w.machine) ? this.avatar(w,t,avatars) : null;
    const symbol = this.symbolFold() ? marker : null;
    return h_flex()
      .gap(5)
      .items_center()
      .when(Boolean(tree) && !this.under, el=>el.pl(22))
      .child(this.disclosure(w.id,w.name,w.machine,folded,t,symbol,hidden,'fold-space-',glyph ? marker : null))
      .when(Boolean(marker) && !symbol && !glyph, el=>el.child(marker))
      .child(
        div().id(`space-name-${w.id}`).flex_1().min_w(0).truncate().tooltip(folder? w.name+"\n"+folder : w.name).text_color(!workspaceStyle().classic && w.active && !tree?t.accent:t.foreground)
          .when(this.strongHeader(), el=>tree ? el.font_medium() : el.font_semibold())
          .when(this.refinedChrome && !tree && this.taskHeader === "title", el=>el.text_size(workspaceStyle().classic?14:15)).child(w.name),
      )
      .when(folded,el=>el.child(this.statusCounts(members?.length?members:[w.id],t)))
      .child(h_flex().gap(ROW_END.gap).flex_none().items_center()
        .when(Boolean(request),el=>el.child(h_flex().min_w(ROW_END.time).justify_end().child(request)))
        .child(this.newSessionControl(taskParent??w.id,{t,id:'new-session-'+w.id,icon:'plus',iconSize:11,muted:true,label:'New session in '+w.name,onClick:()=>openOverlay({mod:'task-spaces-refined',kind:'popup',width:540,height:0.85,props:{action:'create',entry:!tree&&(shared('task-spaces.hosts')??{})[w.machine||'local']?.tasks?.[(w.contextSpace||w.id).replace(w.machine?w.machine+'/':'','')]?'task':'worktree',space:w.contextSpace||w.id,machine:w.machine??null}})})));
  }

  avatar(w, t, avatars=shared("space.colors")??{}, rail = false) {
    return SpaceAvatar(w, t, avatars, rail);
  }

  compact({ w, i, members }, t, mrCount) {
    if (this.refinedChrome) {
      const counts = agentCounts(this.agentStatus ?? [], members ?? [w.id]);
      const status = counts.blocked ? "blocked" : counts.done ? "done" : counts.working ? "working" : null;
      const label = { blocked: "Needs input", done: "Unread", working: "Working" }[status];
      const active = w.active || members?.includes(focused()?.space);
      return h_flex().id(`space-${w.id}`).h(HEIGHT.row).gap(4)
      .flex_none().items_center().justify_center().rounded(RADIUS.control).cursor_pointer().tooltip(`${w.name} · ${hostLabel(w.machine)}`)
      .accessibility_label(label ? `${w.name} · ${label}` : w.name)
      .when(active === true, el => el.bg(t.selected))
      .when(active !== true, el => el.hover(s => s.bg(t.hover)))
      .on_click(() => this.openSpace(w, members))
      .tab_index(0).focus(s=>s.bg(t.selected)).on_key_down(onActivateKey(()=>this.openSpace(w,members)))
      .child(h_flex().relative().gap(4).items_center()
        .when((this.width??0)>=68 && hasSpaceMarker(w.machine),el=>el.child(this.avatar(w,t,undefined,true)))
        .child(div().text_size(TEXT.small).font_medium().text_color(active?t.foreground:t.muted)
          .child(w.name.trim().split(/\s+/).slice(0,2).map(word=>[...word][0]).join("").toUpperCase() || String(i+1)))
        .when(Boolean(status), el => el.child(
          div().size(6).absolute().top(0).right(0).rounded(4).bg(t[status]))));
    }
    const badge = this.requestsPanel ? this.requestBadge(w, mrCount, t) : this.prBadge(w, t, true);
    return h_flex()
      .id(`space-${w.id}`)
      .h(26)
      .flex_none()
      .justify_center()
      .gap(4)
      .when(w.active, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      .on_click(() => run("space.select", { id: w.id }))
      .child(
        div()
          .text_color(w.active ? t.foreground : t.muted)
          .child(String(i + 1)),
      )
      .when(Boolean(badge), (el) => el.child(badge))
      .when(!badge, (el) => el.child(div().text_color(tone(t, w.status)).child(glyph(w.status))));
  }

  collapsed() {
    return (this.width ?? findNode(layout(), "sidebar")?.size?.px ?? Infinity) < 160;
  }

  render() {
    const t = theme();
    const collapsed = this.collapsed();
    return v_flex()
      .id("better-sidebar-root")
      .size_full()
      .min_h(0)
      .bg(sidebarSurface(t))
      .text_size(TEXT.body)
      .on_size_change((size, cx) => this.resized(size, cx))
      .child(this.header(t, collapsed))
      .child(this.body(t, collapsed));
  }

  resized(size, cx) {
    const wasCollapsed = (this.width ?? Infinity) < 160;
    this.width = size.width;
    if (wasCollapsed !== this.width < 160) cx.notify();
  }

  newSpaceButton() {
    return IconButton({
      id: "space-new",
      icon: "plus",
      label: "New task",
      iconSize: 14,
      muted: true,
      onClick: () => openOverlay({mod:'task-spaces-refined',kind:'popup',width:540,height:0.85,props:{action:'create'}}),
    });
  }

  header(t, collapsed) {
    return h_flex()
      .h(31)
      .pl(16)
      .pr(10)
      .items_center()
      .justify_between()
      .text_size(TEXT.label)
      .text_color(t.dim)
      .when(!collapsed, (el) => el.child("Spaces"))
      .child(this.newSpaceButton());
  }

  body(t, collapsed, snapshot) {
    const above = this.above?.() ?? [];
    const scroll = SidebarScroll("spaces-list",v_flex()
      .px(workspaceStyle().classic?10:collapsed?8:workspaceStyle().glass?14:4)
      .pt(workspaceStyle().islands?0:4)
      .pb(14)
      .on_mouse_down_out((_e,cx)=>this.clearSpaceDrag(cx))
      .when(Boolean(this.scroll),el=>el.track_scroll(this.scroll))
      .children(above)
      .children(this.grouped(t, collapsed, snapshot, above.length)));
    if (collapsed || !this.spaceDrag) return scroll;
    const drag = this.spaceDrag.preview;
    return v_flex().id("space-drag-surface").relative().flex_1().min_h(0)
      .on_window_mouse_move((event,cx)=>this.spaceDragUpdate(event,cx))
      .on_window_mouse_up('left',(event,cx)=>this.spaceDragRelease(event,cx))
      .child(scroll)
      .when(drag?.target != null, el=>el.child(
        h_flex().id("space-drag-preview").absolute().left(10).right(10).top(drag.previewTop)
          .h(34).px(9).gap(7).items_center().rounded(8).border(1).border_color(t.accent).bg(t.raised)
          .when(hasSpaceMarker(drag.space.machine), preview=>preview.child(this.avatar(drag.space,t)))
          .child(div().min_w(0).truncate().text_color(t.foreground).child(drag.space.name))));
  }
}
