import { spaces, agents, terminals, panes, shared, setShared, run } from "herdr";
import { agentSession, arrangeSessions, sessionAgents, sessionManagers, SESSION_ORDER, sessionDropOrder } from "./session-order.js";
import { flatCheckoutGroups } from "./tree-model.js";

const enabled = () => shared("refined.syncSessionTabs") === true && shared("refined.showSessionTabs") !== false;

// Reconstruct the sidebar even when it or an individual checkout is folded.
// Only one-to-one mappings participate. Keep other rows as manual order anchors.
function projection(space) {
  const all = terminals(), ps = panes();
  const terminalByAddress = new Map(all.map(t=>[t.address,t]));
  const list = sessionAgents(agents(), [space], ps, terminalByAddress);
  const {managers} = sessionManagers(list, ps, all, terminalByAddress);
  const tabs = new Map(space.tabs.map(tab=>[tab.id,tab]));
  const local = list.filter(a=>a.space === space.id && tabs.has(a.tab));
  const groups = flatCheckoutGroups(space, shared("task-spaces.hosts") ?? {}, ps, local);
  const scopeByAddress = new Map();
  for (const group of groups) {
    const scope = JSON.stringify(["checkout",space.id,group.folder]);
    for (const a of group.agents) scopeByAddress.set(a.address,scope);
  }
  const main = JSON.stringify(["space",space.id]), rows = new Map(), placement = new Map();
  for (const p of ps) placement.set(p.tab, placement.has(p.tab) ? null : p.terminal);
  for (const a of local) {
    const scope = scopeByAddress.get(a.address) ?? main;
    if (!rows.has(scope)) rows.set(scope, []);
    rows.get(scope).push(agentSession(a, {terminalByAddress, managers}));
  }
  const saved = shared(SESSION_ORDER) ?? {}, byTab = new Map();
  for (const [scope, members] of rows) {
    const ordered = arrangeSessions(members, saved[scope]);
    const queue = [];
    for (const row of ordered) {
      const {tab,address} = row.agent, native = tabs.get(tab);
      if (native.panes !== 1 || native.settled || placement.get(tab) !== address ||
          terminalByAddress.get(address)?.state !== "live") continue;
      byTab.set(tab, {scope, ordered, id:row.id, queue});
      queue.push(tab);
    }
  }
  const order = space.tabs.map(tab=>byTab.get(tab.id)?.queue.shift() ?? tab.id);
  return {order, byTab, saved};
}

// Commit the native drop to the same scoped preference as a sidebar drag.
// A cross-directory drop moves only the tab, never the underlying checkout.
export function syncTabDrop(space, drag) {
  if (!enabled()) return false;
  const {byTab, saved} = projection(space);
  const from = byTab.get(drag.id);
  if (!from) return false;
  const target = byTab.get(drag.target.id);
  const same = target?.scope === from.scope;
  let dest = target, after = drag.target.after;
  if (!same) {
    // When dropped beside a shell or a different checkout, keep native placement
    // and record only the relative order of peers from this session's directory.
    const ids = space.tabs.map(tab=>tab.id);
    const boundary = ids.indexOf(drag.target.id) + Number(after);
    const peers = ids.filter(id=>id !== drag.id && byTab.get(id)?.scope === from.scope);
    if (!peers.length) return false;
    const next = peers.find(id=>ids.indexOf(id) >= boundary);
    dest = byTab.get(next ?? peers.at(-1));
    after = !next;
  }
  const order = sessionDropOrder(from.ordered, from.id, dest.id, after);
  if (order) setShared(SESSION_ORDER, {...saved, [from.scope]:order});
  return same;
}

// Reorder real native tabs so keyboard navigation and the overflow menu agree.
// Do not issue commands from render or keep retrying a rejected snapshot.
export function syncTabOrder(view) {
  const space = enabled() && spaces().find(s=>s.active);
  if (!space || space.tabs.length < 2) { view.lastTabMove = null; return; }
  const {order, byTab} = projection(space);
  const current = space.tabs.map(tab=>tab.id);
  const first = current.findIndex((id,i)=>id !== order[i]);
  if (first < 0) { view.lastTabMove = null; return; }
  const key = JSON.stringify([space.id,current,order]);
  if (view.lastTabMove === key || new Set(order).size !== current.length) return;
  view.lastTabMove = key;
  for (let i = first; i < order.length; i++) {
    if (current[i] === order[i]) continue;
    const j = current.indexOf(order[i],i+1);
    // When spanning another group or a fixed slot, exchange the two
    // endpoints instead of ever issuing a move against the intervening tabs.
    const exchange = current.slice(i+1,j).some(id=>byTab.get(id)?.scope !== byTab.get(order[i]).scope);
    run("tab.move", {id:order[i], index:i+1});
    current.splice(i,0,current.splice(j,1)[0]);
    if (exchange) {
      run("tab.move", {id:current[i+1], index:j+1});
      current.splice(j,0,current.splice(i+1,1)[0]);
    }
  }
}
