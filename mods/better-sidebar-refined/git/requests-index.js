import { prPlaceKey } from "./pr-status.js";
import { checkoutContexts, flatCheckoutGroups } from "../views/tree-model.js";

export const REQUESTS = "better-sidebar.merge-requests";
export const REQUEST_FILTER = "better-sidebar.merge-request-space";
export const REQUEST_REFRESH = "better-sidebar.merge-request-refresh";

export function requestPlaces(spaces, panes, machines, hosts = {}) {
  const byTab = new Map(), occupied = new Set(), byPlace = new Map(), paneGroup = new Map();
  const contexts=new Map(), groups=[];
  for(const space of spaces){
    contexts.set(space.id,checkoutContexts(space,hosts,panes));
    groups.push(...flatCheckoutGroups(space,hosts,panes,[]));
  }
  for(const context of contexts.values())for(const checkout of context.groups)
    for(const pane of checkout.panes)paneGroup.set(pane,checkout);
  const visibleGroups=new Map(groups.map(group=>[group.id,group]));
  const gitPlace=group=>!group?.known||Boolean(group.repo);
  const ready = new Map(machines.map(machine => [machine.name ?? null, machine.layout]));
  const add = (space, folder, branch, group) => {
    if (!folder) return;
    const machine = space.machine ?? null, key = prPlaceKey(machine, folder);
    const state = ready.get(machine) ?? (machine ? "unavailable" : "ready");
    const place = byPlace.get(key) ?? { machine, folder, branch, ready: state === "ready", loading: state === "loading", spaces: new Map(), groups: new Map() };
    if (!place.branch && branch) place.branch = branch;
    place.spaces.set(space.id, { id: space.id, name: space.name, machine });
    if(group)place.groups.set(group.id,{id:group.id,space:group.space,machine,folder:group.folder,
      name:group.folder.replace(/\/+$/,'').split('/').pop()||group.folder,worktree:true});
    byPlace.set(key, place);
  };
  for (const space of spaces) for (const tab of space.tabs ?? []) byTab.set(tab.id, space);
  for (const pane of panes) {
    const space = byTab.get(pane.tab);
    if (!space || !pane.cwd) continue;
    occupied.add(space.id);
    const checkout=paneGroup.get(pane);
    if(!gitPlace(checkout))continue;
    const group=visibleGroups.get(checkout?.id);
    const canonical=checkout?.known||group;
    add(space, canonical?checkout.folder:pane.cwd, pane.branch || undefined, group);
  }
  for(const group of groups) {
    const space=spaces.find(s=>s.id===group.space);
    if(space&&gitPlace(group))add(space,group.folder,group.panes.find(p=>p.branch)?.branch,group);
  }
  for (const space of spaces) {
    const primary=contexts.get(space.id)?.primary;
    if(primary?.known&&primary.repo)add(space,primary.folder,undefined);
    else if(!primary?.known&&!occupied.has(space.id))add(space,space.folder,space.branch||undefined);
  }
  return [...byPlace.values()];
}

export function requestURL(pr) {
  const github = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/;
  const gitlab = /^https:\/\/gitlab\.[a-z0-9.-]+\/(?:[\w.-]+\/)+-\/merge_requests\/[1-9]\d*$/;
  return (pr.provider === "gitlab" ? gitlab : github).test(pr.url ?? "") ? pr.url : null;
}

export function requestSnapshot(places, entries, spaceList) {
  const byURL = new Map(), loading = [], unavailable = [];
  for (const place of places) {
    const entry = entries.get(prPlaceKey(place.machine, place.folder));
    const spaces = [...place.spaces.values()];
    const ids=[...spaces.map(s=>s.id),...[...(place.groups?.values()??[])].map(g=>g.id)];
    if (place.loading) loading.push(...ids);
    else if (!place.ready || (entry?.branch === place.branch && entry?.error)) unavailable.push(...ids);
    else if (!entry || entry.branch !== place.branch) loading.push(...ids);
    if (entry?.branch !== place.branch) continue;
    for (const pr of entry?.prs ?? []) {
      const url = requestURL(pr);
      if (!url || !["OPEN", "CLOSED", "MERGED"].includes(pr.state)) continue;
      const previous = byURL.get(url);
      const item = !previous || (pr.updatedAt ?? "") > (previous.updatedAt ?? "")
        ? {
          url, number: pr.number, id: pr.id, provider: pr.provider, repository: pr.repository, title: pr.title,
          state: pr.state, isDraft: pr.isDraft, updatedAt: pr.updatedAt, headRefName: pr.headRefName,
          baseRefName: pr.baseRefName, reviewDecision: pr.reviewDecision, mergeStateStatus: pr.mergeStateStatus,
          sourceProjectId: pr.sourceProjectId, targetProjectId: pr.targetProjectId,
          statusCheckRollup: pr.statusCheckRollup?.map(({ conclusion, state, status }) => ({ conclusion, state, status })),
          spaces: previous?.spaces ?? new Map(), places: previous?.places ?? new Map(),
        } : previous;
      for (const space of spaces) item.spaces.set(space.id, space);
      for (const group of place.groups?.values() ?? []) item.places.set(group.id,group);
      byURL.set(url, item);
    }
  }
  const requests = [...byURL.values()].map(pr => ({ ...pr, spaces: [...pr.spaces.values()], places: [...pr.places.values()] }));
  requests.sort((a, b) => Number(b.state === "OPEN") - Number(a.state === "OPEN") ||
    (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.url.localeCompare(b.url));
  const open = {}, badges = {};
  for (const pr of requests) {
    const state = pr.state.toLowerCase();
    for (const place of [...pr.spaces,...pr.places]) {
      const counts = badges[place.id] ??= { open: 0, merged: 0, closed: 0 };
      counts[state]++;
      if (state === "open") open[place.id] = counts.open;
    }
  }
  return { requests, open, badges, loading: [...new Set(loading)], unavailable: [...new Set(unavailable)],
    spaces: spaceList.map(({ id, name, machine }) => ({ id, name, machine: machine ?? null })),
    checkoutGroups:[...new Map(places.flatMap(place=>[...(place.groups?.values()??[])].map(group=>[group.id,group]))).values()] };
}

export function requestMatchesFilter(pr, choice) {
  if(!choice)return true;
  if(choice.checkout)return (pr.places??[]).some(place=>place.id===choice.id);
  const ids=new Set(choice.spaceIds??[choice.id]);
  return pr.spaces.some(space=>ids.has(space.id));
}

export function checkStatus(pr) {
  const checks = (pr.statusCheckRollup ?? []).map(check => String(check.conclusion || check.state || check.status || "").toUpperCase());
  if (checks.some(state => ["FAILURE", "FAILED", "ERROR", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(state))) return "Checks failed";
  if (checks.some(state => ["PENDING", "QUEUED", "IN_PROGRESS", "RUNNING", "CREATED", "WAITING_FOR_RESOURCE"].includes(state))) return "Checks running";
  if (checks.some(state => ["CANCELED", "CANCELLED"].includes(state))) return "Checks cancelled";
  if (checks.some(state => ["SUCCESS", "PASSED"].includes(state)) &&
      checks.every(state => ["SUCCESS", "PASSED", "SKIPPED", "NEUTRAL"].includes(state))) return "Checks passed";
  return "";
}
