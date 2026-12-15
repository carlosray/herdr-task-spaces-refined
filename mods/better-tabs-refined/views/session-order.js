export const SESSION_ORDER = 'better-sidebar.session-order';

function creationTime(value) {
  return Number.isFinite(value) && value > 0 ? value : Infinity;
}

function consoleStart(terminal) {
  const ms = Number(terminal?.labels?.['cli.started']);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : 0;
}

export function arrangeSessions(rows, manual) {
  const chronological = [...rows].sort((a, b) =>
    (b.consoleStart || 0) - (a.consoleStart || 0) || creationTime(a.created) - creationTime(b.created));
  const byId = new Map(rows.map(row => [row.id, row]));
  const children = new Map();
  const roots = [];
  for (const row of chronological) {
    if (row.parent === row.id || !byId.has(row.parent)) roots.push(row);
    else {
      if (!children.has(row.parent)) children.set(row.parent, []);
      children.get(row.parent).push(row);
    }
  }
  const visited = new Set(), natural = [];
  const visit = row => {
    if (visited.has(row.id)) return;
    visited.add(row.id);
    natural.push(row);
    for (const child of children.get(row.id) ?? []) visit(child);
  };
  for (const row of roots) visit(row);
  // A stale cycle or missing manager must never hide a session.
  for (const row of chronological) visit(row);

  const anchors = new Set(Array.isArray(manual) ? manual.filter(id => byId.has(id)) : []);
  if (!anchors.size) return natural;
  const following = new Map([[null, []]]);
  let anchor = null;
  for (const row of natural) {
    if (anchors.has(row.id)) {
      anchor = row.id;
      following.set(anchor, []);
    } else following.get(anchor).push(row);
  }
  return [...following.get(null), ...[...anchors].flatMap(id => [byId.get(id), ...following.get(id)])];
}

export function sessionDropOrder(rows, source, target, after) {
  if (source === target) return null;
  const ids = rows.map(row => row.id);
  const from = ids.indexOf(source), to = ids.indexOf(target);
  if (from < 0 || to < 0) return null;
  const boundary = to + Number(after);
  const destination = boundary - Number(from < boundary);
  if (from === destination) return null;
  ids.splice(from, 1);
  ids.splice(destination, 0, source);
  return ids;
}

export function agentRowId(terminal, address) {
  const id = `${address}@${terminal?.created_ms ?? ''}`;
  // A new conversation can reuse an existing shell with a saved drag position.
  return consoleStart(terminal) ? id + ':' + consoleStart(terminal) : id;
}

export function agentSession(agent, view) {
  const terminal = view.terminalByAddress.get(agent.address);
  const manager = view.managers.get(agent.address);
  return {
    id: agentRowId(terminal, agent.address), created: terminal?.created_ms, consoleStart: consoleStart(terminal),
    parent: manager ? agentRowId(view.terminalByAddress.get(manager), manager) : null,
    agent,
  };
}

export const knownAgentProgram = p => Boolean(p?.agent || ['codex','claude','nclaude','pi','opencode'].includes(p?.key) || /^(?:codex(?: cli)?|claude(?: code)?|nclaude|pi|open\s?code)$/i.test(p?.name??''));
// A native UUID is authoritative when route aliases differ between hosts.
export function managerAddress(terminal, all, canonical, nativeManagers) {
  const labels=terminal?.labels??{},native=labels['orchestration.parent-session'];
  if(native) {
    if(nativeManagers)return nativeManagers.get(native)??null;
    const matches=all.filter(t=>canonical.has(t.address)&&(!t.state||t.state==='live')&&t.labels?.['native.session']===native);
    return matches.length===1?matches[0].address:null;
  }
  const resolve=value=>{
    if(!value)return null;
    const machine=terminal?.address?.includes('/')?terminal.address.split('/')[0]:null;
    const addr=machine&&!value.includes('/')?machine+'/'+value:value;
    return canonical.has(addr)?addr:null;
  };
  return resolve(labels['orchestration.parent']||labels['orchestration.parent-terminal'])||resolve(terminal?.parent);
}

// Keep classification and manager resolution identical for Spaces and the tab bar.
export function sessionAgents(native, spaceList, paneList, terminalByAddress) {
  const spaceByTab = new Map();
  for(const space of spaceList)for(const tab of space.tabs??[])spaceByTab.set(tab.id,space);
  const unordered=[...native], known=new Set(native.map(a=>a.address));
  for(const [i,p] of paneList.entries()) {
    const t=terminalByAddress.get(p.terminal),tool=t?.labels?.['agent.tool'];
    if(!t||t.state!=='live'||known.has(p.terminal)||
      !(knownAgentProgram(p.program)||['codex','claude','nclaude','pi','opencode'].includes(tool)))continue;
    const sp=spaceByTab.get(p.tab);if(!sp)continue;
    known.add(p.terminal);
    const program=knownAgentProgram(p.program)?p.program:{key:tool,name:tool,agent:true,icon:`icons/${tool==='nclaude'?'claude':tool}.svg`,tint:true};
    unordered.push({address:p.terminal,pane:p.pane,space:sp.id,space_name:sp.name,tab:p.tab,
      tab_name:sp.tabs.find(tab=>tab.id===p.tab)?.name,program,status:'unknown',focused:Boolean(p.focused),seq:1000000+i});
  }
  return unordered;
}

export function sessionManagers(unordered, paneList, all, terminalByAddress) {
  const canonical = new Set([...unordered.map(a=>a.address),...paneList.map(p=>p.terminal).filter(Boolean)]);
  const nativeManagers = new Map();
  for (const terminal of all) {
    const native = terminal.labels?.["native.session"];
    if (native && canonical.has(terminal.address) && (!terminal.state || terminal.state === "live"))
      nativeManagers.set(native, nativeManagers.has(native) ? null : terminal.address);
  }
  const managers = new Map(unordered.map(a=>[a.address,
    managerAddress(terminalByAddress.get(a.address), all, canonical, nativeManagers)]));
  return {canonical, managers};
}
