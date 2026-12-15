import { resolveSessionTitle } from "./session-title.js";
// Session inventory lives in Herdr shared state, never a background daemon.
import { workspaceStyle, sidebarSurface } from "./ui-kit.js";
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle, VirtualListScrollHandle, v_virtual_list, Scrollbar } from "gpui-base";
import { agents, spaces, panes, terminals, machines, focused, shared, setShared, props, checking,
  exec, hc, run, theme, closeOverlay, openOverlay, notify } from "herdr";
import { STATE_KEY, ARCHIVE_PREVIEW, initialState, reconcile, recordVisit, recentRows, archiveRows, archiveTags, updateArchived, resumeArgs, sessionKey, conversationKey,
  archiveReason, restoreAvailability, usableTitle, archivedTabTitle, needsForegroundVerification, reconcileForeground,
  checkoutFor, checkoutMatches, managedRestoreArgs, managedRestoreReceipt, spaceOwnership, verifyArchiveDestination } from "./model.js";

import { offerWorktreeClose } from "./close-route.js";
import { sessionCaption, sessionContext } from './row.js';

const AUTO_TITLES='session-hub.auto-titles';
const autoTitleToken=argv=>{
 if(!Array.isArray(argv))return null;
 if(argv.length>4&&/(?:^|\/)(?:zsh|bash)$/.test(argv[0])&&argv[1]==='-lic'&&argv[2]==='"$@"; exec "$0" -li'&&argv[3]===argv[0])argv=argv.slice(4);
 if(!/(?:^|\/)env$/.test(argv[0]??''))return null;
 const assignments=[];for(const value of argv.slice(1)){if(!/^[A-Za-z_][A-Za-z0-9_]*=/.test(value))break;assignments.push(value);}
 const matches=assignments.filter(value=>/^HERDR_AUTO_TITLE_TOKEN=[A-Za-z0-9_-]{8,128}$/.test(value));
 return matches.length===1?matches[0].slice('HERDR_AUTO_TITLE_TOKEN='.length):null;
};
const TOOLS = new Set(["codex", "claude", "nclaude", "pi", "opencode"]);
const state = () => ({ ...initialState(), ...(shared(STATE_KEY) ?? {}) });
function revealRestoredSpace(requestId, { space, tab, address }, promote) {
  if (!requestId || !space || !address) return;
  const pending = shared("task-spaces.launches") ?? {};
  setShared("task-spaces.launches", {
    ...pending, [requestId]: { space, ...(tab ? { tab } : {}), terminal: address, promote },
  });
}
const foregroundStamp = entry => JSON.stringify([
  entry.generation, entry.firstSeen, entry.pid, entry.tool, entry.reportedNativeId ?? entry.nativeId,
]);
const glyph = (status, t) => {
  const label = { working: "Working", blocked: "Needs input", done: "Unread" }[status];
  if (!label) return div().size(0);
  return div().size(16).flex().items_center().justify_center().flex_none()
    .accessibility_label(label).tooltip(label)
    .child(status === "working"
      ? svg('mods/better-sidebar-refined/icons/spinner.svg').size(12).text_color(t.working).spin(900)
      : div().size(status === "blocked" ? 8 : 6).rounded(4).bg(t[status]));
};
const toolIcon=(entry,t,icons)=>{
 const key=entry.tool==='nclaude'?'claude':entry.tool;
 const override=icons[entry.tool??entry.program?.key];
 const program=override??entry.program??agents().find(a=>a.program?.key===key)?.program;
 const path=program?.icon??`icons/${TOOLS.has(key)?key:'shell'}.svg`;
 return program?.tint===false?image(path).size(16).flex_none():svg(path).size(16).flex_none().text_color(t.foreground);
};
const shortAge = (at) => {
  if (!Number.isFinite(at) || at <= 0) return "—";
  const d = Math.max(0, Date.now() - at);
  return d < 60000 ? "now" : d < 3600000 ? `${Math.floor(d/60000)}m` : d < 86400000 ? `${Math.floor(d/3600000)}h` : `${Math.floor(d/86400000)}d`;
};
const absoluteDate = at => Number.isFinite(at) && at > 0 ? new Date(at).toLocaleString() : "—";
const toolNames = { codex: "Codex", claude: "Claude Code", nclaude: "nclaude", pi: "Pi", opencode: "OpenCode" };

function activeWorkspace() {
  const space = spaces().find(space => space.active);
  return { space: space?.id ?? null, tab: space?.tabs?.find(tab => tab.active)?.id ?? null };
}

export function inventorySnapshot() {
  const allSpaces = spaces(), allAgents = agents(), allPanes = panes();
  const agentByAddress = new Map(allAgents.map(a=>[a.address,a]));
  const paneByAddress = new Map(allPanes.filter(p=>p.terminal).map(p=>[p.terminal,p]));
  const spaceByID = new Map(allSpaces.map(s=>[s.id,s]));
  const spaceByTab = new Map(allSpaces.flatMap(s=>(s.tabs??[]).map(t=>[t.id,s])));
  const taskHosts=shared('task-spaces.hosts')??{};
  const entries = [], finished = [];
  for (const terminal of terminals()) {
    const a = agentByAddress.get(terminal.address);
    const pane = paneByAddress.get(terminal.address);
    const machine = terminal.address.includes("/") ? terminal.address.split("/")[0] : null;
    const labels = terminal.labels ?? {};
    const launchTitle = usableTitle(labels["session.title"]);
    const identity = { address: terminal.address, firstSeen: terminal.created_ms,
      generation: labels["agent.launch"] ?? null, nativeId: labels["native.session"] ?? null };
    if (terminal.state !== "live") {
      finished.push({ ...identity, reason: terminal.reason, title: launchTitle });
      continue;
    }
    const qualify = id => id ? (machine ? `${machine}/${id}` : id) : null;
    const localSpace = labels["herdr.space"];
    const sid = a?.space ?? qualify(localSpace);
    const tab = pane?.tab ?? a?.tab ?? qualify(labels["herdr.tab"]);
    const sp = spaceByTab.get(tab) ?? spaceByID.get(sid);
    if (!sp && !a) continue;
    const reported = a?.program?.key ?? terminal.program?.key;
    const label = labels["agent.tool"];
    const argv = terminal.argv ?? [];
    const gateway = argv.some((value,i) => /(?:^|\/)herdr-agent(?:\.sh)?$/.test(value) && argv[i+1] === "nclaude");
    const tool = TOOLS.has(label) ? label : gateway && (reported === "claude" || a?.app === "claude-code") ? "nclaude" : TOOLS.has(reported) ? reported :
      (a?.app === "claude-code" ? "claude" : TOOLS.has(a?.app) ? a.app : null);
    const shell = terminal.program?.shell === true;
    const isAgent = Boolean(a || (!shell && terminal.program?.agent && tool));
    const nativeTab = sp?.tabs?.find(t => t.id === tab);

    const cwd=pane?.cwd??terminal.foreground?.cwd??terminal.cwd;
    const spaceName=sp?.name??a?.space_name??'Space';
    const state=taskHosts[machine??'local'], space=sp?.id??sid;
    const nativeSpace=machine&&space?.startsWith(machine+'/')?space.slice(machine.length+1):space;
    const ownership=spaceOwnership(state,nativeSpace,labels['orchestration.task']);
    const task=state?.tasks?.[ownership.task];
    const checkout=checkoutFor(state,cwd);
    const taskConflict=ownership.conflict||Boolean(localSpace&&qualify(localSpace)!==space)||
      Boolean(checkout?.flat&&(checkout.task!==ownership.task||checkout.space!==nativeSpace));
    const directory=checkout?.repo?.replace(/\/\.git\/?$/,'')||checkout?.folder||cwd;
    const context=sessionContext(directory,task?.name||spaceName,checkout?.folder?.replace(/\/+$/,'').split('/').at(-1));
    entries.push({ ...identity, space, spaceName, taskName:task?.name||spaceName, context, checkout, task:ownership.task, taskConflict,
      tab, ...resolveSessionTitle(nativeTab,terminal,pane,a),
      cwd, directory, checkoutBranch: pane?.branch ?? checkout?.branch ?? (cwd === sp?.folder ? sp?.branch : null),
      machine, tool: isAgent ? tool : null, nativeId: isAgent ? identity.nativeId : null,
      program: a?.program ?? terminal.program, isAgent, status: a?.status ?? (typeof terminal.status === "string" ? terminal.status : terminal.status?.status) ?? "idle",
      pid: terminal.pid });
  }
  return { entries, finished, ready: machines().filter(m => m.layout === "ready").map(m => m.name), focused: focused()?.terminal ?? allAgents.find(a => a.focused)?.address ?? null };
}

// A probe starts a host process which may itself call hc, ps and lsof.
// Bound the burst even on large hosts. Never turn a failed check into "not open".
const VERIFY_PARALLEL = 5;
const toolFamily = tool => tool === "nclaude" ? "claude" : tool;
const restoreCandidates = entry => Object.values(state().live).filter(e =>
  e.isAgent && !e.missingSince && (e.machine ?? null) === (entry.machine ?? null));
const probeStamp = e => JSON.stringify([foregroundStamp(e), e.nativeId, e.cwd]);

function verificationResult(entry, candidate, verified) {
  const relevant = candidate.cwd === entry.cwd || candidate.nativeId === entry.nativeId;
  if (!TOOLS.has(verified?.tool)) {
    const sameFamily = toolFamily(candidate.tool) === toolFamily(entry.tool);
    return relevant || sameFamily ? "unknown" : "clear";
  }
  if (toolFamily(verified.tool) !== toolFamily(entry.tool)) return "clear";
  if (verified.nativeId === entry.nativeId) return "match";
  if (verified.holdsRequestedId === true) return "held";
  if (verified.holdsRequestedId === false)
    return !verified.nativeId && candidate.nativeId === entry.nativeId ? "unknown" : "clear";
  if (verified.tool === "codex" || verified.holdsRequestedId === null) return "unknown";
  return !verified.nativeId && relevant ? "unknown" : "clear";
}

async function checkConversations(entry, candidates, results, deadline) {
  let next = 0;
  async function worker() {
    while (next < candidates.length) {
      const candidate = candidates[next++];
      const stamp = probeStamp(candidate);
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      let verified;
      try {
        const reply = await exec("herdr-session-probe",
          ["--verify", candidate.address.split("/").pop(), "--id", entry.nativeId],
          { on: candidate.machine, timeout: Math.min(10000, remaining) });
        if (reply.code === 0) verified = JSON.parse(reply.stdout);
      } catch { /* Retry only unresolved candidates after the first pass. */ }
      results.set(candidate.address, {stamp, status: verificationResult(entry, candidate, verified)});
    }
  }
  await Promise.all(Array.from({length: Math.min(candidates.length, VERIFY_PARALLEL)}, worker));
}

export class SessionHub extends View {
  init(given, cx) {
    this.view = given?.hubView ?? (props() ?? given ?? {}).view ?? "picker";
    this.filter = ""; this.at = 0; this.busy = new Set(); this.probed = {}; this.signature = null;
    this.handle = cx.focus_handle();
    this.openedFrom = focused()?.terminal ?? agents().find(a => a.focused)?.address ?? state().lastFocus;
    if (checking()) return;
    if (this.view === "archive-details") {
      this.tagInput = InputState.new({ placeholder: "Add tag…" });
      this.tagInput.on("change", () => { this.tagFor ??= this.archiveEntry()?.id; });
      this.tagInput.on("submit", (_event, cx) => this.addTag(cx));
      cx.timer.every(300, cx => {
        if (this.tagFor && this.tagFor !== this.archiveEntry()?.id) {
          this.tagInput.set_value("");
          this.tagFor = null;
          cx.notify();
        }
      });
      return;
    }
    if (this.view !== "service") {
      this.scroll = this.view === "archive" ? ScrollHandle.new() : VirtualListScrollHandle.new();
      this.input = InputState.new({ placeholder: this.view === "archive" ? "Search archived sessions…" : "Search by task, folder, branch or session…" });
      this.input.on("change", (_event, cx) => {
        this.filter = this.input.value();
        this.at = 0;
        this.scroll.scroll_to_item(0);
        const preview = this.view === "archive" && shared(ARCHIVE_PREVIEW);
        if (preview && !this.rows().some(row => row.id === preview.id)) setShared(ARCHIVE_PREVIEW, null);
        cx.notify();
      });
      this.input.on("submit", (_event, cx) => this.activate(this.rows()[this.at], cx));
      if (this.view !== "archive") this.input.focus();
    }
    this.capture(cx);
    if (this.view === "recent") {
      const rows = this.rows();
      this.at = rows.length > 1 && rows[0].address === this.openedFrom ? 1 : 0;
    }
    if (this.view === "service") {
      this.foregroundChecks = new Map();
      this.summaryAttempts = new Map();
      const survey = cx => { this.probeMissing(cx); this.probeDisputed(cx); this.updateAutoTitles(cx); this.collectArchiveSummary(cx); };
      cx.timer.every(4000, cx => { this.capture(cx, true); survey(cx); });
      survey(cx);
    }
  }

  capture(cx, confirm = false) {
    const snap = inventorySnapshot();
    const signature = JSON.stringify(snap);
    if (!confirm && signature === this.signature) return;
    this.signature = signature;
    const old = state();
    let next = reconcile(old, { ...snap, hosts: shared("task-spaces.hosts") }, Date.now(), revealRestoredSpace);
    next = recordVisit(next, snap.focused, Date.now());
    if (JSON.stringify(next) !== JSON.stringify(old)) setShared(STATE_KEY, next);
  }

  collectArchiveSummary(cx) {
    if (this.summaryBusy) return;
    const archive = state().archive;
    const active = new Set(archive.map(row => row.id));
    for (const id of this.summaryAttempts.keys()) {
      if (!active.has(id)) this.summaryAttempts.delete(id);
    }
    const online = new Set(machines().filter(m => m.layout === "ready").map(m => m.name));
    const now = Date.now();
    const entry = archive.find(row => {
      const attempt = this.summaryAttempts.get(row.id);
      return row.summaryPending && TOOLS.has(row.tool) && row.nativeId && online.has(row.machine ?? null) &&
        now - row.closedAt >= 1000 && (!attempt || attempt.closedAt !== row.closedAt || now - attempt.at >= 60000);
    });
    if (!entry) return;
    this.summaryBusy = true;
    this.summaryAttempts.set(entry.id, { closedAt: entry.closedAt, at: now });
    cx.spawn(async cx => {
      try {
        const result = await exec("herdr-session-probe", ["--summary", entry.tool, "--id", entry.nativeId], { on: entry.machine, timeout: 5000 });
        if (result.code !== 0) return;
        const reply = JSON.parse(result.stdout);
        if (reply.summary !== null && (typeof reply.summary !== "string" || !reply.summary.trim() || Array.from(reply.summary).length > 900)) return;
        // A delayed result must never write to a reopened or newly archived incarnation.
        const latest = state();
        const next = updateArchived(latest, entry, { summary: reply.summary, summaryPending: false });
        if (next !== latest) { setShared(STATE_KEY, next); cx.notify(); }
      } catch { /* The owning host may be updating or disconnected. Retry on the next eligible pass. */ }
      finally { this.summaryBusy = false; }
    });
  }

  probeMissing(cx) {
    const current = state();
    for (const entry of Object.values(current.live)) {
      if (!entry.isAgent || entry.nativeId || entry.missingSince || this.busy.has(entry.address)) continue;
      if (Date.now() - (this.probed[entry.address] ?? 0) < 15000) continue;
      this.probed[entry.address] = Date.now(); this.busy.add(entry.address);
      cx.spawn(async cx => {
        try {
          const id = entry.address.split("/").pop();
          const result = await exec("herdr-session-probe", ["--probe", id], { on: entry.machine });
          const data = result.code === 0 ? JSON.parse(result.stdout) : null;
          const latest = state(); const live = latest.live[entry.address];
          if (data?.nativeId && live?.isAgent && live.firstSeen === entry.firstSeen) {
            const updated = { ...live, nativeId: data.nativeId, tool: data.tool || live.tool };
            setShared(STATE_KEY, { ...latest, live: { ...latest.live, [entry.address]: updated } });
            await hc(["label", entry.address, `native.session=${data.nativeId}`]);
          }
        } catch { /* Missing probes leave a visibly unavailable exact resume, never a guess. */ }
        finally { this.busy.delete(entry.address); cx.notify(); }
      });
    }
  }

  probeDisputed(cx) {
    const current = state();
    for (const address of this.foregroundChecks.keys()) {
      if (!current.live[address]) this.foregroundChecks.delete(address);
    }
    for (const entry of Object.values(current.live)) {
      const { address, machine } = entry;
      const reported = entry.reportedNativeId ?? entry.nativeId;
      if (!reported || entry.missingSince || this.busy.has(address) || !needsForegroundVerification(current,entry)) continue;
      const stamp = foregroundStamp(entry);
      const last = this.foregroundChecks.get(address);
      if (last?.stamp === stamp && Date.now() - last.at < 60000) continue;
      this.foregroundChecks.set(address,{ stamp, at: Date.now() });
      this.busy.add(address);
      cx.spawn(async cx => {
        try {
          const result = await exec("herdr-session-probe", ["--verify", address.split("/").pop()], { on: machine });
          const verified = result.code === 0 ? JSON.parse(result.stdout) : null;
          if (!verified?.nativeId) return;
          const observed = inventorySnapshot().entries.find(e => e.address === address);
          if (!observed || foregroundStamp(observed) !== stamp) return;
          const latest = state();
          const next = reconcileForeground(latest,observed,verified,Date.now(),revealRestoredSpace);
          if (next !== latest) { setShared(STATE_KEY,next); cx.notify(); }
        } catch { /* Retry later if exact foreground evidence is unavailable. */ }
        finally { this.busy.delete(address); }
      });
    }
  }

  updateAutoTitles(cx) {
    const intents=shared(AUTO_TITLES)??{};this.titleBusy??=new Set();this.titleChecked??={};
    const forget=token=>{const next={...(shared(AUTO_TITLES)??{})};if(next[token]){delete next[token];setShared(AUTO_TITLES,next);}};
    const locate=token=>{
      const matches=terminals().filter(t=>t.state==='live'&&autoTitleToken(t.argv)===token);if(matches.length!==1)return null;const terminal=matches[0];
      const pane=panes().find(p=>p.terminal===terminal.address),agent=agents().find(a=>a.address===terminal.address);
      const space=spaces().find(sp=>sp.tabs?.some(tab=>tab.id===(pane?.tab??agent?.tab)));
      const tab=space?.tabs?.find(tab=>tab.id===(pane?.tab??agent?.tab));
      return {terminal,space,tab,paneName:pane?.name?.trim()||agent?.pane_name?.trim(),entry:state().live[terminal.address]};
    };
    for(const [token,originalIntent] of Object.entries(intents)) {
      let intent=originalIntent;
      if(intent.manual||Date.now()-(intent.createdAt??0)>86400000){forget(token);continue;}
      const current=locate(token);if(!current)continue;
      const {terminal,space,tab,entry}=current;
      // The terminal can precede its pane/tab in the native model. Keep intent.
      if(!tab||!space)continue;
      if(intent.newSpace&&!intent.space) {
        const machine=space.machine??null,trim=p=>(p??'').replace(/\/+$/,'');
        if(machine!==(intent.machine??null)||trim(space.folder)!==trim(intent.folder)){forget(token);continue;}
        intent={...intent,space:space.id};
        setShared(AUTO_TITLES,{...(shared(AUTO_TITLES)??{}),[token]:intent});
      }
      if(space.id!==intent.space||tab.named||current.paneName){forget(token);continue;}
      const generation=terminal.labels?.['agent.launch'],nativeId=terminal.labels?.['native.session'];
      if(intent.address&&(intent.address!==terminal.address||intent.generation!==generation||(nativeId&&intent.nativeId!==nativeId))){forget(token);continue;}
      if(!nativeId||!generation||!entry?.isAgent||entry.tool!==intent.tool)continue;
      if(!intent.address){setShared(AUTO_TITLES,{...(shared(AUTO_TITLES)??{}),[token]:{...intent,address:terminal.address,generation,nativeId}});}
      if(this.titleBusy.has(token)||Date.now()-(this.titleChecked[token]??0)<8000)continue;
      this.titleChecked[token]=Date.now();this.titleBusy.add(token);
      cx.spawn(async cx=>{
        try {
          const result=await exec('herdr-session-probe',['--title',entry.tool,'--id',nativeId],{on:entry.machine});
          const data=result.code===0?JSON.parse(result.stdout):null;
          const latest=locate(token),pending=(shared(AUTO_TITLES)??{})[token];
          if(!pending||!latest)return;
          if(latest.tab?.named||latest.paneName||latest.space?.id!==intent.space||latest.terminal.address!==terminal.address||latest.terminal.labels?.['agent.launch']!==generation||latest.terminal.labels?.['native.session']!==nativeId){forget(token);return;}
          if(typeof data?.title==='string'&&data.title.trim()&&data.title.length<=80&&!/[\x00-\x1f\x7f]/.test(data.title)){
            run('tab.rename',{id:latest.tab.id,name:data.title});
            // A tab can close before the next render sees its new name.
            const saved=state(),live=saved.live[terminal.address];
            if(live?.isAgent&&live.tool===entry.tool&&live.generation===generation&&live.nativeId===nativeId){
              setShared(STATE_KEY,{...saved,live:{...saved.live,[terminal.address]:{...live,title:data.title,titleSource:"tab"}}});
            }
            forget(token);
          }
        } catch { /* Missing native data leaves the tab unnamed; never choose a sibling. */ }
        finally {this.titleBusy.delete(token);cx.notify();}
      });
    }
  }

  rows() {
    const s = state();
    if (this.view === "archive") return archiveRows(s, this.filter);
    const rows = recentRows(s, this.filter);
    if (this.view !== "picker") return rows;
    const active = spaces().find(space=>space.active)?.id;
    return rows.sort((a,b)=>Number(b.space===active)-Number(a.space===active) ||
      (a.spaceName??"").localeCompare(b.spaceName??"") || (a.context??"").localeCompare(b.context??""));
  }

  async verifyLiveConversation(entry, cx) {
    const results = new Map();
    const deadline = Date.now() + 20000;
    const status = candidate => {
      const checked = results.get(candidate.address);
      return checked?.stamp === probeStamp(candidate) ? checked.status : "unknown";
    };
    let current = restoreCandidates(entry);
    for (let attempt = 0; attempt < 2; attempt++) {
      const pending = current.filter(candidate => status(candidate) === "unknown");
      if (!pending.length || Date.now() >= deadline) break;
      if (attempt && cx?.timer) await new Promise(resolve => cx.timer.after(200, () => resolve()));
      await checkConversations(entry, pending, results, deadline);
      // A replacement process or a new conversation must earn its own result.
      current = restoreCandidates(entry);
      const match = current.find(candidate => status(candidate) === "match");
      if (match) return match;
      const holder = current.find(candidate => status(candidate) === "held");
      if (holder) {
        throw Object.assign(Error("Codex is opening or using the archived conversation."), {blockers: [holder]});
      }
    }
    const unresolved = current.filter(candidate => status(candidate) === "unknown");
    if (unresolved.length) {
      const target = unresolved.length === 1 ? unresolved[0].address : unresolved.length + " terminals";
      throw Error("Cannot verify " + target + ". Try restoring again.");
    }
    return null;
  }

  async taskCall(args, machine) {
    let result;
    try { result=await exec('herdr-task',args,{on:machine,timeout:10000}); }
    catch(error) { throw Object.assign(new Error(String(error.message??error)),{transport:true}); }
    let data;
    try { data=JSON.parse(result.stdout); }
    catch { throw Object.assign(new Error(result.stderr?.trim()||'herdr-task returned no valid response'),
      {transport:!result.stderr?.includes('invalid choice')}); }
    if(result.code!==0||data.error)throw Error(data.error||'Task operation failed');
    return data;
  }

  async restoreWorktree(args, machine, cx) {
    const request=['worktree-job','--args',JSON.stringify(args)];
    let start=true, interrupted=0;
    for(;;) {
      try {
        const result=await this.taskCall(start?[...request,'--retry']:request,machine);
        if(!result.working)return result;
        start=false;interrupted=0;
      } catch(error) {
        if(!error.transport||++interrupted>=12)throw error;
      }
      await new Promise(resolve=>cx.timer.after(1000,()=>resolve()));
    }
  }

  async restore(entry, cx) {
    if (this.busy.has(entry.id)) return;
    const restoreKey = sessionKey(entry);
    if (Date.now() - (state().restoring?.[restoreKey] ?? 0) < 60000) {
      this.errorFor = entry.id; this.errorAt = entry.closedAt; this.restoreBlockers = [];
      this.error = "A restore is already starting. Wait for the agent to appear."; cx.notify(); return;
    }
    this.busy.add(entry.id); this.error = null; this.errorFor = entry.id; this.errorAt = entry.closedAt; this.restoreBlockers = []; cx.notify();
    let queued = false;
    const attemptedAt = Date.now(), key = conversationKey(entry);
    try {
      const argv = resumeArgs(entry);
      const ready = machines().some(m => m.name === (entry.machine ?? null) && m.layout === "ready");
      if (!ready) throw Error(`${entry.machine ?? "Local host"} is not connected`);
      setShared(STATE_KEY, { ...state(), restoring: { ...(state().restoring ?? {}), [restoreKey]: attemptedAt } });
      const same = await this.verifyLiveConversation(entry, cx);
      const pending = state().restoreStarted[key];
      if (same && !pending?.managed) {
        const current = state();
        const live = current.live[same.address];
        const matches = live?.isAgent && !live.missingSince && probeStamp(live) === probeStamp(same);
        if (!matches) throw Error("The active session changed. Try restoring again.");
        setShared(STATE_KEY, { ...current, archive:current.archive.filter(row => conversationKey(row) !== conversationKey(entry)),
          live: { ...current.live, [same.address]: { ...live, tags: live.tags ?? entry.tags,
            lastRestoredAt: live.lastRestoredAt ?? entry.lastRestoredAt } } });
        run("agent.focus", { terminal: same.address });
        this.dismiss();
        return;
      }
      if (state().restoring[restoreKey] !== attemptedAt)
        throw Error("The session changed during verification. Check Recent sessions.");
      const stamp=JSON.stringify([entry.space,entry.cwd,entry.checkout,argv]);
      const saved=state().restoreRequests?.[restoreKey];
      if(saved&&saved.stamp!==stamp)
        throw Error(`Archived restore payload changed; inspect request ${saved.id} before retrying`);
      const request=saved??{stamp,id:`archive-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`};
      const args=managedRestoreArgs(entry,argv,request.id);
      const snapshot=await this.taskCall(['snapshot'],entry.machine);
      const destination=verifyArchiveDestination(entry,snapshot);
      const onHost = sp => (sp.machine ?? null) === (entry.machine ?? null);
      const promote = !spaces().some(sp => onHost(sp) && (sp.id === destination.space ||
        (destination.task && spaceOwnership(snapshot, sp.id.split("/").pop()).task === destination.task)));
      const markStarted = (space, managed = false) => {
        const current = state();
        const existing = managed ? [] : terminals().filter(terminal => terminal.state === "live").map(terminal => terminal.address);
        const launch = current.restoreStarted[key]?.request === request.id && managed ? current.restoreStarted[key]
          : { at: Date.now(), request: request.id, existing, managed, space, cwd: entry.cwd, promote };
        setShared(STATE_KEY, { ...current, restoreStarted: { ...current.restoreStarted, [key]: launch } });
        return launch;
      };
      if(args) {
        setShared(STATE_KEY,{...state(),restoreRequests:{...(state().restoreRequests??{}),[restoreKey]:request}});
        const launch = markStarted(destination.space, true);
        let receipt;
        if (same) {
          receipt = managedRestoreReceipt(entry, launch, snapshot);
          if (receipt?.terminal !== same.address)
            throw Object.assign(Error(`A matching conversation is live. Waiting for the exact saved worktree receipt for ${request.id}.`), { blockers: [same] });
        } else {
          const result = await this.restoreWorktree(args,entry.machine,cx);
          if (!checkoutMatches(result,entry.checkout)||typeof result.tab!=='string'||!result.tab||result.tab.includes('/')||
              !/^t[0-9a-z]+$/.test(result.terminal??''))
            throw Error(`Backend did not confirm the exact archived checkout and native placement; inspect request ${request.id}`);
          const qualify = id => entry.machine ? `${entry.machine}/${id}` : id;
          receipt = { terminal: qualify(result.terminal), tab: qualify(result.tab) };
        }
        const latest = state();
        if (latest.restoreStarted[key]?.request === request.id)
          setShared(STATE_KEY, { ...latest, restoreStarted: { ...latest.restoreStarted, [key]: { ...launch, ...receipt } } });
      } else {
        // Verify original cwd before a structure command that could fall back home.
        if(typeof entry.cwd!=='string'||!entry.cwd.startsWith('/')||entry.cwd.split('/').some(p=>p==='.'||p==='..'))
          throw Error('The original working directory is unavailable');
        if(destination.migrated) {
          const row=destination.migrated;
          const git=await exec('git',['--no-optional-locks','-C',entry.cwd,'-c','core.fsmonitor=false','rev-parse',
            '--path-format=absolute','--show-toplevel','--absolute-git-dir','--git-common-dir'],{on:entry.machine});
          if(git.code!==0||git.stdout?.replace(/\n$/,'')!==[row.folder,row.gitdir,row.repo].join('\n'))
            throw Error('The original migrated checkout identity no longer matches the working directory');
        } else {
          const directory = await exec("test", ["-d", entry.cwd], { on: entry.machine });
          if (directory.code !== 0) throw Error("The original working directory is unavailable");
        }
        const originalSpace = () => spaces().find(s => s.id === destination.space && onHost(s));
        let sp = originalSpace();
        if (!sp && destination.task) {
          const result = await this.taskCall(['ensure-archive-space', '--task', destination.task,
            '--space', destination.localSpace, '--cwd', entry.cwd], entry.machine);
          if (result.task !== destination.task || result.space !== destination.localSpace || result.folder !== destination.folder)
            throw Error('Herdr did not confirm the original Space');
          for (let attempt = 0; attempt < 50 && !sp; attempt++) {
            sp = originalSpace();
            if (!sp) await new Promise(resolve=>cx.timer.after(100,()=>resolve()));
          }
          if (!sp) throw Error('The original Space has not appeared yet. Try restoring the session again.');
          if (sp.folder !== destination.folder) throw Error('The original Space opened with a different directory');
        }
        const title = archivedTabTitle(entry);
        markStarted(sp?.id);
        if (sp) run("tab.new", { space: sp.id, folder: entry.cwd, ...(title ? { name: title } : {}), argv });
        else run("space.new", { machine: entry.machine ?? "", folder: entry.cwd, name: entry.spaceName, ...(title ? { tab: title } : {}), argv });
      }
      queued = true;
      // Keep the archive entry until an exact matching live conversation appears.
      notify({ title: "Restoring agent session", body: `${entry.tool} · ${entry.spaceName}` });
      this.dismiss();
    } catch (e) {
      this.errorFor = entry.id;
      this.errorAt = entry.closedAt;
      this.error = String(e.message ?? e);
      this.restoreBlockers = e.blockers ?? [];
    }
    finally {
      if (!queued) {
        const latest = state();
        if (latest.restoring[restoreKey] === attemptedAt) {
          const restoring = { ...latest.restoring };
          delete restoring[restoreKey];
          setShared(STATE_KEY, { ...latest, restoring });
        }
      }
      this.busy.delete(entry.id); cx.notify();
    }
  }

  activate(entry, cx) {
    if (!entry) return;
    if (this.view === "archive") {
      this.previewArchive(entry, cx);
      return;
    }
    run(entry.isAgent ? "agent.focus" : "pane.focus", { terminal: entry.address }); this.dismiss();
  }
  dismiss() { if (props()?.overlay) closeOverlay(props().overlay); }

  previewArchive(entry, cx) {
    setShared(ARCHIVE_PREVIEW, { id: entry.id, closedAt: entry.closedAt, ...activeWorkspace() });
    // Older archives can be enriched on first inspection without scanning the archive.
    if (entry.summary === undefined && !entry.summaryPending && TOOLS.has(entry.tool) && entry.nativeId) {
      const current = state();
      const next = updateArchived(current, entry, { summaryPending: true });
      if (next !== current) setShared(STATE_KEY, next);
    }
    cx.notify();
  }

  archiveEntry() {
    const preview = shared(ARCHIVE_PREVIEW);
    return preview && state().archive.find(row => row.id === preview.id && row.closedAt === preview.closedAt);
  }

  addTag(cx) {
    const entry = this.archiveEntry();
    if (!entry || this.tagFor !== entry.id) return;
    this.changeTags(entry, [...archiveTags(entry.tags), this.tagInput.value()], cx);
    this.tagInput.set_value("");
    this.tagFor = null;
  }

  changeTags(entry, tags, cx) {
    const current = state();
    const next = updateArchived(current, entry, { tags: archiveTags(tags) });
    if (next !== current) { setShared(STATE_KEY, next); cx.notify(); }
  }

  archiveDetail(cx) {
    const t = theme(), entry = this.archiveEntry();
    const close = cx => {
      this.tagInput.set_value("");
      this.tagFor = null;
      setShared(ARCHIVE_PREVIEW, null);
      cx.notify();
    };
    if (!entry) return div().size_full().bg(t.background);
    const ready = machines().some(m => m.name === (entry.machine ?? null) && m.layout === "ready");
    const availability = restoreAvailability(entry, ready);
    const pending = state().restoring[sessionKey(entry)];
    const busy = this.busy.has(entry.id) || (pending && Date.now() - pending < 60000);
    const tags = archiveTags(entry.tags);
    const metadata = (label, value, copy = false) => h_flex().gap(12).items_center().min_w(0).py(7)
      .child(div().w(136).flex_none().text_color(t.muted).child(label))
      .child(div().flex_1().min_w(0).truncate().tooltip(value).child(value))
      .when(copy && value !== "—", row => row.child(this.button(`copy-${label}`, "Copy", cx => cx.write_to_clipboard(value))
        .accessibility_label(`Copy ${label}`)));
    const summary = entry.summary || (entry.summaryPending ? (ready ? "Preparing summary…" : "Summary pending · host offline") : "No summary available.");
    const restoreButton = availability.available && !busy
      ? this.button("archive-inspector-restore", "Restore session", cx => cx.spawn(cx => this.restore(entry,cx))).tooltip(availability.hint)
      : div().text_color(t.muted).child(busy ? "Restoring session…" : availability.label);
    return v_flex().id("archive-inspector").size_full().min_h(0).rounded(10).border_1().border_color(t.border).bg(t.background)
      .text_color(t.foreground).text_size(13)
      .on_key_down((e,cx) => { if (e.key === "escape") { cx.stop_propagation(); close(cx); } })
      .child(h_flex().px(20).py(12).gap(8).items_center().justify_between().border_b(1).border_color(t.border)
        .child(h_flex().flex_wrap().gap(8).items_center()
          .child(this.button("archive-inspector-close", "Back to workspace", close))
          .child(div().text_size(12).text_color(t.muted).child("Archived session")))
        .child(restoreButton))
      .child(v_flex().id("archive-inspector-scroll").min_h(0).flex_1().w_full().max_w(760).overflow_y_scroll().px(20).py(18).gap(18)
        .child(v_flex().gap(6)
          .child(h_flex().gap(8).items_center().child(toolIcon(entry,t,shared("agent-settings.icons")??{}))
            .child(div().min_w(0).text_size(20).font_semibold().child(entry.title || "Session")))
          .child(div().text_color(t.muted).child([entry.spaceName, entry.machine ?? "Local", archiveReason(entry.reason)].filter(Boolean).join(" · "))))
        .child(v_flex().gap(6).min_w(0)
          .child(div().font_semibold().child("Summary"))
          .children(summary.split("\n").filter(Boolean).map(line => div().min_w(0).whitespace_normal().child(line))))
        .child(v_flex().min_w(0)
          .child(metadata("Tool", toolNames[entry.tool] ?? entry.tool ?? "—"))
          .child(metadata("Resume ID", entry.nativeId ?? "—", true))
          .child(metadata("Working directory", entry.cwd ?? "—", true))
          .child(metadata("Worktree", entry.checkout?.main === false || entry.checkout?.gitdir && entry.checkout?.gitdir !== entry.checkout?.repo
            ? entry.checkout?.folder ?? "—" : "—", true))
          .child(metadata("Branch", entry.checkoutBranch ?? "—"))
          .child(metadata("Closed", absoluteDate(entry.closedAt)))
          .child(metadata("Last used", absoluteDate(entry.lastUsedAt)))
          .child(metadata("Last restored", absoluteDate(entry.lastRestoredAt))))
        .child(v_flex().gap(7)
          .child(div().font_semibold().child("Tags"))
          .when(tags.length > 0, el => el.child(h_flex().flex_wrap().gap(5).children(tags.map(tag =>
            this.button(`remove-archive-tag-${tag}`, `${tag} ×`, cx => this.changeTags(entry, tags.filter(item => item !== tag), cx))
              .accessibility_label(`Remove tag ${tag}`)))))
          .child(h_flex().gap(8).items_center()
            .child(Input.new(this.tagInput).w(180).h(30).px(8).border_1().border_color(t.input).rounded(5)
              .focus(el => el.border_color(t.accent)))
            .child(this.button("add-archive-tag", "Add", cx => this.addTag(cx)))))
        .when(Boolean(this.error && this.errorFor === entry.id && this.errorAt === entry.closedAt), el => el.child(div().text_color(t.ansi1).child(this.error)))
        .when(Boolean(this.restoreBlockers?.length && this.errorFor === entry.id && this.errorAt === entry.closedAt), el => el.children(this.restoreBlockers.map(blocker =>
          this.button(`hub-detail-blocker-${blocker.address}`, `Focus ${blocker.address} · ${blocker.title || "Agent"}`,
            cx => { close(cx); run("agent.focus", { terminal: blocker.address }); })))));
  }

  button(id, label, action) {
    const t = theme();
    return div().id(id).px(8).py(4).rounded(5).bg(t.raised).cursor_pointer()
      .tab_index(0).hover(s => s.bg(t.hover)).focus(s => s.bg(t.selected))
      .on_click((_e,cx) => { cx.stop_propagation(); action(cx); })
      .on_key_down((e,cx) => {
        if ((e.key === "enter" || e.key === "space") && !e.is_held) { cx.stop_propagation(); action(cx); }
      }).child(label);
  }
  restoreGlyph(id, label, hint, action) {
    const t = theme();
    const activate = (_event, cx) => { cx.stop_propagation(); action(cx); };
    return div().id(id).size(20).h(20).flex_none().flex().items_center().justify_center().rounded(4)
      .text_size(12).text_color(action ? t.muted : t.dim).tooltip(hint).accessibility_label(hint)
      .when(Boolean(action), el => el.tab_index(0).cursor_pointer()
        .hover(s => s.bg(t.hover).text_color(t.foreground))
        .focus(s => s.bg(t.selected).text_color(t.foreground))
        .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
        .on_mouse_up("left", (_event, cx) => cx.stop_propagation())
        .on_click(activate).on_key_down((event, cx) => {
          if ((event.key === "enter" || event.key === "space") && !event.is_held) activate(event,cx);
        }))
      .child(label);
  }
  row(entry, index, online = new Set(machines().filter(m=>m.layout==="ready").map(m=>m.name)), visits = state().visits, icons=shared('agent-settings.icons')??{}, restoring={}, muted={}) {
    const t = theme(), archive = this.view === "archive";
    const ready = online.has(entry.machine ?? null);
    const pending = archive && restoring[sessionKey(entry)];
    const availability = restoreAvailability(entry, ready);
    const busy = this.busy.has(entry.id) || (pending && Date.now() - pending < 60000);
    const restoreClick = archive && availability.available && !busy ? cx => cx.spawn(cx => this.restore(entry,cx)) : null;
    const reason = archive ? archiveReason(entry.reason) : null;
    const hint = [entry.title, [entry.spaceName,entry.machine ?? "local",entry.tool || "terminal"].join(" · "),
      entry.cwd, archive && reason, archive && (busy ? "Restoring session…" : `${availability.label}. ${availability.hint}`),
      archive && `Native session: ${entry.nativeId || "not captured"}`].filter(Boolean).join("\n");
    const preview = archive && shared(ARCHIVE_PREVIEW)?.id;
    const selected = preview ? preview === entry.id : index === this.at;
    const current = entry.address === this.openedFrom;
    const status = muted[entry.address] && ['done', 'blocked', 'error'].includes(entry.status) ? 'idle' : entry.status;
    const foreground = !archive && !selected && !current && status === 'idle' ? t.muted : t.foreground;
    return h_flex().id(`hub-${archive ? entry.id : entry.address}`).h(archive ? 42 : workspaceStyle().session)
      .px(workspaceStyle().classic ? 8 : 12).gap(workspaceStyle().classic ? 6 : 9).rounded(workspaceStyle().radius).items_center().flex_none().text_size(13)
      .when(selected, el => workspaceStyle().glass ? el.bg(t.accent.slice(0,7)+"27") : el.bg(t.selected))
      .when(!selected, el => el.hover(s => s.bg(t.hover)))
      .aria_selected(selected).tooltip(hint)
      .cursor_pointer()
      .when(archive, el => el.tab_index(0).focus(s => s.bg(t.selected)).accessibility_label(entry.title)
        .on_click((_event,cx) => { this.at = index; this.previewArchive(entry,cx); })
        .on_key_down((e,cx) => {
          if ((e.key === "enter" || e.key === "space") && !e.is_held) {
            cx.stop_propagation();
            this.at = index;
            this.previewArchive(entry,cx);
          }
        }))
      .child(toolIcon(entry,t,icons))
      .child(sessionCaption(entry.title, [
        sessionContext(entry.directory || entry.cwd,entry.taskName || entry.spaceName,entry.checkout?.folder || entry.cwd),
        shared("refined.branchHints") && entry.checkoutBranch,
        archive && archiveTags(entry.tags)[0],
      ].filter(Boolean).join("  ·  "),t,foreground))
      .when(archive && Boolean(entry.machine),el=>el.child(div().text_size(10).text_color(t.muted).child(entry.machine==='ivm'?'IVM':entry.machine)))
      .when(!archive,el=>el.child(h_flex().gap(6).mb(workspaceStyle().classic ? 0 : 15).items_center().flex_none()
         .when(current,group=>group.child(div().text_size(10).font_medium().text_color(t.accent).child('Current')))
        .when(!!entry.machine,group=>group.child(div().max_w(70).truncate().text_right().text_size(10).text_color(t.muted)
          .child(entry.machine==='ivm'?'IVM':entry.machine??'')))
        .child(div().w(26).text_right().text_size(11).text_color(t.muted)
          .child(shortAge(visits[entry.address]??entry.firstSeen??Date.now())))
        .child(h_flex().w(20).items_center().justify_center().child(glyph(status,t)))))
      .when(archive, el => el
        .child(div().w(25).flex_none().text_right().text_size(10).text_color(t.muted)
          .tooltip(`Closed: ${absoluteDate(entry.closedAt)}\nLast used: ${absoluteDate(entry.lastUsedAt)}\nLast restored: ${absoluteDate(entry.lastRestoredAt)}`)
          .child(shortAge(entry.closedAt)))
        .child(this.restoreGlyph(`hub-restore-${entry.id}`, busy ? "…" : availability.available ? "↩" : "⊘",
          busy ? "Restoring session…" : `${availability.label}. ${availability.hint}`, restoreClick)));
  }

  render(cx) {
    if (checking()) return div();
    if (this.view === "service") { this.capture(cx); return div().size(1); }
    if (this.view === "archive-details") return this.archiveDetail(cx);
    const t = theme(), rows = this.rows();
    const online=new Set(machines().filter(m=>m.layout==="ready").map(m=>m.name)), { visits, restoring }=state();
    const icons=shared('agent-settings.icons')??{};
    const muted = shared('task-spaces.muted-sessions') ?? {};
    const showError = Boolean(this.error && rows.some(e => e.id === this.errorFor && e.closedAt === this.errorAt));
    const rowKey=entry=>entry.id??entry.address;
    const byKey=new Map(rows.map(entry=>[rowKey(entry),entry]));
    this.at = Math.max(0, Math.min(this.at, rows.length - 1));
    return v_flex().id("session-hub").size_full().min_h(0).bg(this.view==="archive"?sidebarSurface(t):t.popover).text_size(13).text_color(t.foreground)
      .track_focus(this.handle).on_key_down((e,cx) => {
        if (this.view==="picker" && e.key==="d" && e.modifiers?.control && !e.is_held) {
          const selected=rows[this.at];
          if (selected?.tab && panes().some(p=>p.tab===selected.tab && p.terminal===selected.address)) {
            cx.stop_propagation();
            this.dismiss();
            if (spaces().find(s=>s.id===selected.space)?.tabs.length!==1 || !offerWorktreeClose(selected.space)) run("tab.close",{id:selected.tab});
          }
        } else if (e.key === "escape" && this.view !== "archive") {
          cx.stop_propagation(); this.dismiss();
        } else if (e.key === "down" || e.key === "up") {
          cx.stop_propagation();
          this.at = Math.max(0, Math.min(rows.length - 1, this.at + (e.key === "down" ? 1 : -1)));
          this.scroll.scroll_to_item(this.at);
          if (this.view === "archive" && shared(ARCHIVE_PREVIEW)?.id && rows[this.at]) this.previewArchive(rows[this.at],cx);
          else cx.notify();
        } else if (e.key === "enter") { cx.stop_propagation(); this.activate(rows[this.at],cx); }
        else if (e.key === "escape" && this.view === "archive" && shared(ARCHIVE_PREVIEW)?.id) {
          cx.stop_propagation(); setShared(ARCHIVE_PREVIEW, null); cx.notify();
        }
      })
      .when(this.view!=="archive", el=>el.child(div().px(workspaceStyle().classic ? 12 : 16).py(workspaceStyle().classic ? 10 : 12).text_size(workspaceStyle().classic ? 13 : 14).font_semibold().child(this.view === "picker" ? "Find session" : "Recent sessions")))
      .child(h_flex().px(8).mb(8).child(Input.new(this.input).flex_1().min_w(0).h(workspaceStyle().classic ? 32 : 36)
        .px(workspaceStyle().classic ? 8 : 12).rounded(workspaceStyle().glass ? 18 : workspaceStyle().radius).border_1().border_color(t.input).bg(t.background).text_size(workspaceStyle().classic ? 13 : 14)
        .focus(el => el.border_color(t.accent))))
      .when(showError,el => el.child(div().px(12).py(6).text_color(t.ansi1).child(this.error)))
      .when(showError && Boolean(this.restoreBlockers?.length), el => el.child(v_flex().px(10).pb(8).gap(4).children(this.restoreBlockers.map(blocker =>
        this.button(`hub-focus-blocker-${blocker.address}`, `Focus ${blocker.address} · ${blocker.title || blocker.tool || "Agent"}`, () => { run("agent.focus", { terminal: blocker.address }); this.dismiss(); })
          .accessibility_label(`Focus blocking terminal ${blocker.address}`).tooltip("Inspect this live conversation before restoring another session")))))
      .child(v_flex().id("hub-rows").relative().flex_1().min_h(0).px(4)
        .when(rows.length>0,el=>el
          .child(this.view === "archive"
            ? v_flex().id("session-hub-rows").flex_1().min_h(0).overflow_y_scroll().track_scroll(this.scroll)
              .children(rows.map((entry,i) => this.row(entry,i,online,visits,icons,restoring)))
            : v_virtual_list("session-hub-rows",rows.length,workspaceStyle().session,index=>rowKey(rows[index]),
              range=>rows.slice(range.start,range.end).map((entry,i)=>this.row(entry,range.start+i,online,visits,icons,restoring,muted)))
              .flex_1().min_h(0).track_scroll(this.scroll).on_item_click((key,cx)=>this.activate(byKey.get(key),cx))
              .on_item_secondary_click((key,_event,cx)=>{
                const entry=byKey.get(key);
                if (!entry?.isAgent) return;
                cx.stop_propagation();
                openOverlay({mod:'better-sidebar-refined',kind:'popup',width:230,
                  props:{view:'session-menu',terminal:entry.address,space:entry.space,native:entry.nativeId}});
              }))
          .child(Scrollbar.vertical("session-hub-rows").absolute().inset_0()
            .when(this.view==="archive",el=>el.mode("scrolling"))))
        .when(!rows.length,el=>el.child(div().p(14).text_size(12).text_color(t.muted)
          .child(this.filter.trim() ? "No matching sessions. Clear the search." : this.view === "archive" ? "No archived agent sessions yet." : "No recent sessions yet."))))
      .when(this.view === "picker", el=>el.child(h_flex().flex_none().items_center().p(10).gap(8)
        .child(this.button("picker-new-session","New session",()=>{this.dismiss();run("mod.open",{name:"agent-launcher-refined"});}))
        .child(this.button("picker-new-space","New task",()=>{this.dismiss();run("mod.open",{name:"task-spaces-refined"});}))
        .child(div().flex_1()).child(div().text_size(11).text_color(t.muted).child("↑ ↓  Select     ↵  Open     Esc  Close"))))
      .when(this.view === "archive",el => el.child(div().px(10).py(8).text_size(10).text_color(t.muted).child("30 days · up to 100 sessions")));
  }
}
export default SessionHub;
