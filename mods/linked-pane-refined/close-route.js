import { spaces, shared, openOverlay, run } from "herdr";

export function offerWorktreeClose(id) {
  const space = spaces().find((row) => row.id === id);
  if (!space) return false;
  const { machine } = space;
  const native = machine ? id.slice(machine.length + 1) : id;
  const registry = shared("task-spaces.hosts")?.[machine || "local"];
  const claim = Object.values(registry?.checkouts ?? {}).find((row) => row.space === native);
  if (!claim || claim.main !== false) return false;
  const policy = shared("task-spaces.close-policies")?.[JSON.stringify([machine, claim.repo])];
  if (!policy?.enabled) return false;
  openOverlay({ mod: "worktree-close-refined", kind: "popup", width: 530, height: 340,
    props: { space: id, machine, folder: claim.folder, repo: claim.repo } });
  return true;
}

export function keepTaskRoot(space, all) {
  if(space.tabs?.length!==1)return false;
  const prefix=space.machine?`${space.machine}/`:'';
  const id=space.id.slice(prefix.length);
  const state=shared('task-spaces.hosts')?.[space.machine||'local'];
  const task=state?.tasks?.[id]??Object.values(state?.tasks??{}).find(row=>row.main_space?.space===id);
  if(!task)return false;
  const children=new Set(Object.values(state.checkouts??{}).filter(row=>row.task===task.id&&row.space!==id).map(row=>prefix+row.space));
  return all.some(row=>children.has(row.id)&&row.tabs?.length);
}

export function closeWorkspaceTab(id) {
  if (!id) return;
  const all = spaces(), space = all.find(s => s.tabs?.some(tab => tab.id === id));
  if (!space) return;
  const keep = keepTaskRoot(space, all);
  if (!keep && space.tabs.length === 1 && offerWorktreeClose(space.id)) return;
  run('tab.close', {id, ...(keep ? {confirmed:true} : {})});
}

export function closeSessionPane(target) {
  if (!target?.pane || !target.tab) return;
  const space = spaces().find(s => s.id === target.space);
  const tab = space?.tabs.find(t => t.id === target.tab);
  if (!tab) return;
  if (tab.panes === 1) return closeWorkspaceTab(tab.id);
  if (tab.panes > 1) run('pane.close', {pane:target.pane});
}
