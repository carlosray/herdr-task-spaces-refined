// Pure session inventory, MRU and retention rules. No transcript or environment data.
const DAY = 86400000;
export const STATE_KEY = "session-hub.state";
export const ARCHIVE_PREVIEW = "session-hub.archive-preview";
export const initialState = () => ({ version: 1, live: {}, archive: [], visits: {}, lastFocus: null, restoring: {}, restoreStarted: {}, restoreRequests: {} });
const within = (cwd, folder) => typeof cwd === 'string' && typeof folder === 'string' && folder.startsWith('/') &&
  !cwd.split('/').some(p=>p==='..'||p==='.') && (cwd === folder || cwd.startsWith(folder.replace(/\/+$/,'')+'/'));

const localID = id => typeof id === 'string' && id.length > 0 && !id.includes('/');
const readyRecord = row => !row?.launch || row.launch.phase == null || row.launch.phase === 'ready';
const validLease = lease => ['id','holder'].every(k=>typeof lease?.[k] === 'string' && lease[k]);
const localSpace = entry => entry.machine ? (entry.space?.startsWith(entry.machine+'/') ? entry.space.slice(entry.machine.length+1) : null) : entry.space;

// Labels corroborate a registered native destination; they cannot assign its owner.
export function spaceOwnership(host, space, label) {
  const owners=new Set();
  let uncertain=false;
  if(!localID(space))return {task:null,conflict:true};
  for(const [id,task] of Object.entries(host?.tasks??{})) {
    if(id!==space&&task.main_space?.space!==space)continue;
    owners.add(id);
    uncertain ||= !readyRecord(task) || (id!==space&&task.main_space.phase!=='ready');
  }
  for(const row of [...Object.values(host?.checkouts??{}),...Object.values(host?.flat_leases??{})]) {
    if(Object.hasOwn(row,'placement_space')||row.space!==space)continue;
    owners.add(row.task);
  }
  const [task]=owners;
  return {task:owners.size===1&&task&&host?.tasks?.[task]?task:null,
    conflict:uncertain||owners.size>1||(owners.size===1&&(!task||!host?.tasks?.[task]))||Boolean(label&&label!==task)};
}

// Resolve each terminal independently of its native root Space. Only host-verified
// checkout roots and lease receipts supply identity; a Space folder is not evidence.
export function checkoutFor(host, cwd) {
  const leases=Object.entries(host?.flat_leases??{});
  const saved=Object.values(host?.checkouts??{});
  const records=[...Object.values(host?.observed??{}),...saved,...leases.map(([,row])=>row)]
    .filter(row=>within(cwd,row.folder)).sort((a,b)=>b.folder.length-a.folder.length);
  const record=records[0];
  if(!record)return null;
  const matching=leases.filter(([,row])=>row.folder===record.folder||(record.gitdir&&record.gitdir===row.gitdir));
  const claims=saved.filter(row=>row.folder===record.folder||(record.gitdir&&record.gitdir===row.gitdir));
  const [key,flat]=matching[0]??[];
  const receipt=flat??claims[0]??record;
  const same=records.filter(row=>row.folder===record.folder);
  const ambiguous=matching.length>1||claims.length>1||(Boolean(flat)&&claims.length>0)||receipt.folder!==record.folder||
    same.some(row=>['repo','gitdir'].some(k=>row[k]!=null&&receipt[k]!=null&&row[k]!==receipt[k]));
  return {folder:record.folder, repo:receipt.repo??record.repo, gitdir:receipt.gitdir??record.gitdir,
    ...(flat||receipt.flat?{flat:true, task:receipt.task, space:receipt.space,
      pool_lease:ambiguous||key!==receipt.pool_lease?.id||!validLease(receipt.pool_lease)||receipt.flat!==true||
        !readyRecord(receipt)||receipt.pool_return_started?null:receipt.pool_lease}:{}),
    ...(receipt.pool_return_started?{pool_return_started:true}:{})};
}

export function verifyArchiveDestination(entry, host) {
  if(!host?.tasks||!host?.checkouts||(host.version!=null&&![1,2,3].includes(host.version)))
    throw Error('The original host registry is unavailable or unsupported');
  const c=entry.checkout, original=localSpace(entry);
  const claims=c?.flat?[]:Object.values(host.checkouts).filter(row=>within(entry.cwd,row.folder));
  const migrated=claims.find(row=>Object.hasOwn(row,'placement_space'));
  let space=original;
  if(migrated&&original===migrated.space) {
    const previous=spaceOwnership(host,original);
    if(previous.task||previous.conflict||!c?.repo||!c?.gitdir||c.folder!==migrated.folder)
      throw Error('Cannot verify the original migrated checkout identity');
    space=migrated.placement_space;
  }
  const owner=spaceOwnership(host,space,entry.task??c?.task);
  if(entry.taskConflict||owner.conflict)
    throw Error('The archived task and native Space do not match a unique registered destination');
  if(c?.flat) {
    const task=host.tasks[c.task];
    const anchor=task?.main===false?task.main_space?.space:c.task;
    const live=checkoutFor(host,entry.cwd);
    if(!task||anchor!==space||space!==c.space||!checkoutMatches(live,c))
      throw Error('The original checkout lease is no longer verified for this exact task, Space and Git checkout');
  } else {
    if(checkoutFor(host,entry.cwd)?.flat || Object.keys(host.flat_adoptions??{}).some(folder=>within(entry.cwd,folder)))
      throw Error('Original checkout lease identity was not captured; coordinate recovery before restoring');
    if(claims.length>1||claims.some(row=>row.task!==owner.task||(row===migrated?row.placement_space:row.space)!==space||
        !readyRecord(row)||row.pool_return_started))
      throw Error('The original working directory is assigned to another or unresolved checkout destination');
    if(migrated) {
      const task=host.tasks[migrated.task];
      const anchor=task?.main===false?task.main_space?.space:migrated.task;
      if(space===migrated.space||space!==anchor||migrated.pool_lease||!migrated.repo||!migrated.gitdir||migrated.repo!==task?.repo||
          (c&&(c.folder!==migrated.folder||(c.gitdir&&c.gitdir!==migrated.gitdir)||(c.repo&&c.repo!==migrated.repo))))
        throw Error('The original migrated checkout identity or native placement changed');
    }
  }
  const linked = claims.length === 1 && !migrated && claims[0].gitdir ? claims[0] : null;
  if (linked && c && ['folder','gitdir','repo'].some(k=>c[k]!=null && c[k]!==linked[k]))
    throw Error('The saved checkout identity no longer matches the archived session');
  const task = host.tasks[owner.task];
  const folder = linked?.folder ?? (task?.main_space?.space === space ? task.main_space.folder : task?.folder);
  return {task:owner.task, folder, localSpace:space, space:entry.machine?`${entry.machine}/${space}`:space, migrated};
}

export function checkoutMatches(row, c) {
  return row?.flat===true&&validLease(row.pool_lease)&&validLease(c.pool_lease)&&!row.pool_return_started&&
    ['task','space','folder','repo','gitdir'].every(k=>row[k]===c[k])&&
    ['id','holder'].every(k=>row.pool_lease[k]===c.pool_lease[k]);
}

// Recover a lost job reply from the owner's durable request, without starting a job.
export function managedRestoreReceipt(entry, launch, host) {
  const c = entry.checkout;
  const saved = host?.flat_requests?.[launch?.request];
  if (!launch?.managed || !c?.pool_lease || saved?.phase !== "ready" || saved.released ||
      saved.lease_id !== c.pool_lease.id || saved.intent?.task !== c.task || saved.intent.folder !== c.folder ||
      saved.intent.cwd !== entry.cwd || !localID(saved.tab) || !/^t[0-9a-z]+$/.test(saved.terminal ?? "") ||
      !checkoutMatches(host.flat_leases?.[saved.lease_id], c)) return null;
  const qualify = id => entry.machine ? `${entry.machine}/${id}` : id;
  return { terminal: qualify(saved.terminal), tab: qualify(saved.tab) };
}

export function managedRestoreArgs(entry, argv, requestID) {
  const c=entry.checkout;
  if(!c?.flat)return null;
  if(!validLease(c.pool_lease))throw Error('Original checkout lease identity was not captured or is ambiguous; coordinate recovery before restoring');
  if(entry.taskConflict||c.pool_return_started||!localID(c.task)||!localID(c.space)||localSpace(entry)!==c.space||
      (entry.task&&entry.task!==c.task)||!within(entry.cwd,c.folder)||!c.repo||!c.gitdir)
    throw Error('Archived checkout identity does not match the original task destination and working directory');
  const args=['open-worktree-tab','--task',c.task,'--folder',c.folder,'--request-id',requestID,
    '--title',archivedTabTitle(entry)??entry.tool,'--argv-json',JSON.stringify(argv),'--if-lease-id',c.pool_lease.id,'--reopen-archived-space'];
  if(entry.cwd!==c.folder)args.push('--cwd',entry.cwd);
  return args;
}
const claudeAlias = (a,b) => ["claude","nclaude"].includes(a) && ["claude","nclaude"].includes(b);
export const sessionKey = (e) => JSON.stringify([e.machine ?? null, e.tool, e.nativeId || ["terminal",e.address,e.generation ?? e.firstSeen ?? "unresolved"]]);
export const conversationKey = e => e.tool && e.nativeId
  ? sessionKey({ ...e, tool: e.tool === "nclaude" ? "claude" : e.tool }) : null;
function liveConversations(state) {
  return new Map(Object.values(state.live).filter(e => e.isAgent && !e.missingSince && conversationKey(e))
    .map(e => [conversationKey(e), e.address]));
}
const differs = (a,b) => a != null && b != null && a !== b;
const launchChanged = (a,b) => differs(a.generation,b.generation) || differs(a.firstSeen,b.firstSeen);
const conversationChanged = (a,b) => Boolean(a.nativeId && b.nativeId && a.nativeId !== b.nativeId);
const withTitle = (entry,saved) => ({ ...entry, title: saved.title, titleSource: saved.titleSource });
const sameTool = (a,b) => a === b || claudeAlias(a,b);
const sameAgentLaunch = (a,b) => a.isAgent && b.isAgent && a.address === b.address &&
  (a.machine ?? null) === (b.machine ?? null) && sameTool(a.tool,b.tool) &&
  !launchChanged(a,b) && !differs(a.pid,b.pid) &&
  ((a.generation && a.generation === b.generation) || (a.firstSeen != null && a.firstSeen === b.firstSeen));
const switchedFrom = (entry,archived) => archived.reason === "session-switched" &&
  sameAgentLaunch(entry,archived) && conversationChanged(entry,archived);

function preserveTitle(entry, saved) {
  // Old records have no source. Keep their titles when fresh metadata supplies only a fallback.
  if (saved?.title && saved.titleSource !== "fallback" && entry.titleSource === "fallback") return withTitle(entry,saved);
  return entry;
}

export function archiveTags(value) {
  const tags = new Map();
  for (const raw of (Array.isArray(value) ? value : String(value ?? "").split(","))) {
    const tag = Array.from(String(raw).replace(/[\x00-\x1f\x7f]/g, " ").trim()).slice(0, 32).join("");
    if (tag && !tags.has(tag.toLowerCase())) tags.set(tag.toLowerCase(), tag);
    if (tags.size === 8) break;
  }
  return [...tags.values()];
}

export function updateArchived(state, entry, update) {
  const index = state.archive.findIndex(row => row.id === entry.id && row.closedAt === entry.closedAt);
  if (index < 0) return state;
  const archive = [...state.archive];
  archive[index] = { ...archive[index], ...update };
  return { ...state, archive };
}

export function retainArchive(entries, now) {
  return entries.filter(e => now - e.closedAt <= 30 * DAY)
    .sort((a, b) => b.closedAt - a.closedAt).slice(0, 100)
    .map(({pinned,...entry})=>entry);
}
export function reconcile(previous, snapshot, now, onRestore) {
  const s = { ...initialState(), ...previous, live: { ...previous.live }, archive: [...(previous.archive ?? [])],
    restoreStarted: { ...previous.restoreStarted } };
  const ready = new Set(snapshot.ready ?? []);
  const entries = new Map((snapshot.entries ?? []).map(e => [e.address, e]));
  const finished = new Map((snapshot.finished ?? []).map(e => [e.address, e]));
  const archive = (e, reason) => {
    if (!e.isAgent) return;
    const key = sessionKey(e);
    const previous = s.archive.find(a => a.id === key);
    e = preserveTitle(e, previous);
    s.archive = s.archive.filter(a => a.id !== key);
    s.archive.unshift({ ...e, id: key, reason, closedAt: now, missingSince: undefined, reportedNativeId: undefined,
      tags: e.tags ?? previous?.tags, summary: undefined, summaryPending: Boolean(e.tool && e.nativeId) });
  };
  for (const [address, old] of Object.entries(s.live)) {
    let current = entries.get(address);
    if (current) {
      const corrected = old.reportedNativeId && sameAgentLaunch(old,current) &&
        (!current.nativeId || current.nativeId === old.reportedNativeId);
      if (corrected) current = { ...current, nativeId: old.nativeId };
      // Once captured, the acquisition belongs to this launch, not today's pool
      // occupant. Late/removed observations must not erase or replace its guard.
      if(sameAgentLaunch(old,current)&&old.space===current.space) {
        if(old.checkout?.flat&&within(current.cwd,old.checkout.folder))current={...current,checkout:old.checkout};
        if(old.task&&old.task!==current.task)
          current={...current,task:old.task,taskConflict:current.taskConflict||Boolean(current.task)};
      }
      const replaced = launchChanged(old,current);
      const clarified = !replaced && claudeAlias(old.tool,current.tool) && old.nativeId && old.nativeId === current.nativeId;
      const switched = replaced || (current.tool !== old.tool && !clarified) || conversationChanged(old,current);
      if (old.isAgent && !current.isAgent) archive(old, "recovered-shell");
      else if (old.isAgent && switched) archive(old, "session-switched");
      else if (!switched) {
        // The original launch label can outlive a manual rename or the tab projection.
        if (old.titleSource === "tab" && current.titleSource === "label") current = withTitle(current,old);
        else current = preserveTitle(current,old);
      }
      s.live[address] = { ...(switched || old.isAgent !== current.isAgent ? {} : old), ...current,
        lastUsedAt: address === snapshot.focused && (switched || old.isAgent !== current.isAgent) ? now :
          switched || old.isAgent !== current.isAgent ? undefined : old.lastUsedAt,
        nativeId: current.isAgent ? (current.nativeId || (old.isAgent && !replaced && old.tool === current.tool ? old.nativeId : null)) : null,
        missingSince: undefined, reportedNativeId: corrected ? old.reportedNativeId : undefined };
      entries.delete(address);
    } else if (finished.has(address)) {
      const ended = finished.get(address);
      const sameGeneration = old.generation && old.generation === ended.generation;
      const sameConversation = old.nativeId && old.nativeId === ended.nativeId &&
        ended.firstSeen != null && ended.firstSeen === old.firstSeen;
      const matches = (sameGeneration || sameConversation) &&
        !launchChanged(old,ended) && !conversationChanged(old,ended);
      const saved = matches && ended.title && !["tab","pane"].includes(old.titleSource) ?
        { ...old, title: ended.title, titleSource: "label" } : old;
      archive(saved, ended.reason || "exited");
      delete s.live[address];
    } else if (ready.has(old.machine ?? null)) {
      if (old.missingSince && now - old.missingSince >= 2000) { archive(old, "closed"); delete s.live[address]; }
      else s.live[address] = { ...old, missingSince: old.missingSince || now };
    }
  }
  for (const [address, e] of entries) s.live[address] = { ...e, firstSeen: e.firstSeen ?? now };
  const live = liveConversations(s);
  const confirmed = new Set();
  s.archive = s.archive.filter(entry => {
    const key = conversationKey(entry);
    let started = s.restoreStarted[key];
    const receipt = started?.managed && !started.terminal && live.has(key)
      ? managedRestoreReceipt(entry, started, snapshot.hosts?.[entry.machine ?? "local"]) : null;
    if (receipt) started = s.restoreStarted[key] = { ...started, ...receipt };
    const pending = started && (started.managed || now - started.at < 60000);
    const address = pending && started.terminal ? started.terminal : live.get(key);
    if (!address) return true;
    const row = s.live[address];
    if (!row?.isAgent || row.missingSince || conversationKey(row) !== key) return true;
    const restored = pending && row.space && (started.managed ? started.terminal : !started.existing.includes(address)) &&
      row.cwd === started.cwd && (started.space ? row.space === started.space : row.spaceName === entry.spaceName) &&
      (!started.managed || (row.tab === started.tab && checkoutMatches(row.checkout, entry.checkout)));
    if (pending && !restored) return true;
    if (restored) {
      confirmed.add(key);
      onRestore?.(started.request, row, started.promote === true);
    }
    s.live[address] = { ...preserveTitle(row, entry), tags: entry.tags,
      lastUsedAt: restored ? now : row.lastUsedAt ?? entry.lastUsedAt,
      lastRestoredAt: restored ? now : entry.lastRestoredAt };
    return false;
  });
  s.archive = retainArchive(s.archive, now);
  const archivedConversations = new Set(s.archive.map(conversationKey));
  s.restoreStarted = Object.fromEntries(Object.entries(s.restoreStarted).filter(([key, launch]) =>
    !confirmed.has(key) && archivedConversations.has(key) && (launch.managed || now-launch.at < 60000)));
  const archivedKeys=new Set(s.archive.map(sessionKey));
  s.restoring = Object.fromEntries(Object.entries(s.restoring ?? {}).filter(([key, at]) => now-at < 60000 && archivedKeys.has(key)));
  s.restoreRequests=Object.fromEntries(Object.entries(s.restoreRequests??{}).filter(([key])=>archivedKeys.has(key)));
  // Old visit metadata may outlive closures but is bounded independently of the archive.
  const visits = Object.entries(s.visits ?? {}).sort((a,b) => b[1]-a[1]).slice(0, 1000);
  s.visits = Object.fromEntries(visits);
  return s;
}

export function needsForegroundVerification(state, entry) {
  return Boolean(entry.reportedNativeId) || state.archive.some(archived => switchedFrom(entry,archived));
}

export function reconcileForeground(state, observed, verified, now, onRestore) {
  const current = state.live[observed.address];
  if (!current || current.missingSince || !sameAgentLaunch(current,observed) ||
      !verified?.nativeId || !sameTool(verified.tool,current.tool) ||
      (current.reportedNativeId ?? current.nativeId) !== observed.nativeId ||
      current.nativeId === verified.nativeId) return state;

  let updated;
  if (verified.nativeId === observed.nativeId && current.reportedNativeId) {
    // The agent has now switched to the conversation previously reported by the stale label.
    updated = { ...current, reportedNativeId: undefined };
  } else {
    if (!state.archive.some(entry => switchedFrom(current,entry) && entry.nativeId === verified.nativeId)) return state;
    // Discard the false transition without archiving its unverified destination.
    updated = { ...current, nativeId: verified.nativeId, reportedNativeId: observed.nativeId };
  }
  return reconcile({ ...state, live: { ...state.live, [current.address]: updated } }, { entries: [observed] }, now, onRestore);
}
export function recordVisit(previous, address, now) {
  if (previous.lastFocus === address) return previous;
  const row = previous.live[address];
  return { ...previous, lastFocus: address, visits: address ? { ...previous.visits, [address]: now } : previous.visits,
    live: row?.isAgent ? { ...previous.live, [address]: { ...row, lastUsedAt: now } } : previous.live };
}
export function recentRows(state, filter = "") {
  const words = filter.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return Object.values(state.live ?? {}).filter(e => !e.missingSince && words.every(word =>
    [e.title, e.tool, e.spaceName, e.context, e.taskName, e.directory, e.checkout?.folder, e.checkoutBranch, e.machine ?? "local", e.cwd].join(" ").toLowerCase().includes(word)))
    .sort((a,b) => (state.visits?.[b.address] ?? 0) - (state.visits?.[a.address] ?? 0) || (b.firstSeen ?? 0) - (a.firstSeen ?? 0));
}
export function archiveRows(state, filter = "") {
  const live = liveConversations(state);
  const words = filter.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return state.archive.filter(e => (!live.has(conversationKey(e)) || state.restoreStarted?.[conversationKey(e)]?.managed) && words.every(word =>
    [e.title, e.spaceName, e.taskName, e.directory, e.context, e.tool, e.machine ?? "local", e.nativeId, e.cwd, e.checkout?.folder, e.checkoutBranch,
      ...archiveTags(e.tags)].join(" ").toLowerCase().includes(word)))
    .sort((a,b) => (b.closedAt ?? 0) - (a.closedAt ?? 0));
}
export const usableTitle = value => typeof value === "string" && value.trim() ? value : null;
export const archivedTabTitle = entry => entry.titleSource === "fallback" ? null : usableTitle(entry.title);

export function resumeArgs(entry) {
  const { tool, nativeId: id } = entry;
  // All supported native IDs are scalar identifiers, never commands or cwd-based latest selectors.
  if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{5,160}$/.test(id)) throw Error("Exact native session ID is unavailable");
  const argv = ["herdr-agent", tool];
  const title = archivedTabTitle(entry);
  if (title && !/[\x00-\x1f\x7f-\x9f]/.test(title) && [...title].length <= 160) argv.push("--herdr-title", title);
  if (tool === "codex") return [...argv, "resume", id];
  if (tool === "claude" || tool === "nclaude") return [...argv, "--resume", id];
  if (tool === "pi" || tool === "opencode") return [...argv, "--session", id];
  throw Error("This agent has no supported native session restore adapter");
}

export function archiveReason(reason) {
  if (reason === "session-switched") return "Switched conversation";
  const interruption = {
    "recovered-shell": "Terminal recovered",
    server_stop: "Herdr stopped",
    host_shutdown: "Host shut down",
    holder_lost: "Terminal disconnected",
    stopped_by_restart: "Stopped during restart",
  };
  if (Object.hasOwn(interruption, reason)) return interruption[reason];
  if (["exited","signaled"].includes(reason)) return "Exited";
  return "Closed";
}
export function restoreAvailability(entry, ready = true) {
  try { resumeArgs(entry); }
  catch (e) { return { available: false, label: entry.nativeId && !["codex","claude","nclaude","pi","opencode"].includes(entry.tool) ? "This agent does not support session restore" : "Session ID unavailable", hint: e.message }; }
  if (!ready) return { available: false, label: "Host offline", hint: `${entry.machine ?? "Local host"} is not connected` };
  return { available: true, label: "Restore session", hint: `Resume exact native session ${entry.nativeId}` };
}
