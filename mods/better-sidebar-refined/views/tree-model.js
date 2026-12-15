// Pure tree rules: a visual repository group never creates a core space or terminal.
// Task ownership is explicit and host-local; Git identity never reparents a row.
export function taskRows(rows, hosts, folded) {
  const qualify=(machine,id)=>machine?`${machine}/${id}`:id;
  const byID=new Map(rows.map(r=>[r.w.id,r]));
  const assignments=new Map(), mainSpaces=new Map(), mainAliases=new Set(), tasks=new Map();
  for(const [host,state] of Object.entries(hosts??{})) {
    const machine=host==='local'?null:host;
    for(const [id,task] of Object.entries(state.tasks??{})){
      tasks.set(qualify(machine,id),task);
      if(task.main!==false||!task.main_space?.space)continue;
      const alias=qualify(machine,task.main_space.space);
      mainSpaces.set(qualify(machine,id),alias);
      if(byID.has(qualify(machine,id)))mainAliases.add(alias);
    }
    for(const r of Object.values(state.checkouts??{})) {
      if(!r.placement_space&&r.space!==r.task)assignments.set(qualify(machine,r.space),{parent:qualify(machine,r.task),folder:r.folder});
    }
  }
  const out=[];
  const children=new Map();
  for(const row of rows){
    const parent=assignments.get(row.w.id)?.parent;
    if(!parent)continue;
    if(!children.has(parent))children.set(parent,[]);
    children.get(parent).push(row);
  }
  const missing=new Set(), projected=new Map();
  for(const [id,kids] of children) {
    const task=tasks.get(id);
    if(byID.has(id)||!task)continue;
    const alias=byID.get(mainSpaces.get(id));
    if(alias)mainAliases.add(alias.w.id);
    const first=kids[0],anchor=alias??first,rootID=alias?.w.id??'task-view:'+id;
    const folder=task.main===false?(task.main_space?.folder||task.repo?.replace(/\/\.git\/?$/,'')||task.folder):task.folder;
    const root={i:alias?.i??first.i,g:alias?.g??null,w:{id:rootID,contextSpace:id,name:task.name,folder,
      machine:first.w.machine,tabs:alias?.w.tabs??[],active:alias?.w.active??false},tree:null,
      virtual:!alias,presentationRoot:true,orderSpace:anchor.w.id,reorderable:Boolean(alias)||kids.length===1,
      kids:kids.length,members:[...(alias?[rootID]:[]),...kids.map(r=>r.w.id)]};
    const entries=[root];
    if(!folded.has(rootID))kids.forEach((r,i)=>entries.push({...r,
      w:{...r.w,name:assignments.get(r.w.id)?.folder?.replace(/\/+$/,'').split('/').pop()||r.w.name},
      tree:i===kids.length-1?'└─':'├─',taskParent:rootID,kids:0,members:[r.w.id]}));
    missing.add(id);
    projected.set(anchor.w.id,entries);
  }
  for(const row of rows) {
    const parent=assignments.get(row.w.id)?.parent;
    const group=projected.get(row.w.id);
    if(group){out.push(...group);continue;}
    if(missing.has(parent))continue;
    if(parent&&byID.has(parent)||mainAliases.has(row.w.id))continue;
    const kids=children.get(row.w.id)??[];
    const hostState=hosts?.[row.w.machine||'local'];
    const nativeID=row.w.machine?row.w.id.slice(row.w.machine.length+1):row.w.id;
    const record=hostState?.tasks?.[nativeID];
    let main=record?.main_space?.folder||record?.repo?.replace(/\/\.git\/?$/,'');
    if(!main&&row.g?.repo)try{main=JSON.parse(row.g.repo)[1].replace(/\/\.git\/?$/,'');}catch{}
    const legacy=main&&record?.main===false;
    if(legacy){
      const alias=byID.get(mainSpaces.get(row.w.id));
      const rootID=alias?.w.id??'task-view:'+row.w.id;
      const root=alias??row;
      out.push({...root,w:{...root.w,id:rootID,name:row.w.name,contextSpace:row.w.id,folder:main,tabs:alias?.w.tabs??[],active:alias?.w.active??false},g:alias?.g??{...row.g,linked:false,branch:null},tree:null,virtual:!alias,presentationRoot:true,orderSpace:row.w.id,kids:1+kids.length,members:[...(alias?[rootID]:[]),row.w.id,...kids.map(r=>r.w.id)]});
      if(!folded.has(rootID))out.push({...row,w:{...row.w,name:record.folder?.replace(/\/+$/,'').split('/').pop()||row.w.name,folder:record.folder||row.w.folder},tree:kids.length?'├─':'└─',taskParent:rootID,kids:0,members:[row.w.id]});
      if(!folded.has(rootID))kids.forEach((r,i)=>out.push({...r,w:{...r.w,name:assignments.get(r.w.id)?.folder?.replace(/\/+$/,'').split('/').pop()||r.w.name},tree:i===kids.length-1?'└─':'├─',taskParent:rootID,kids:0,members:[r.w.id]}));
      continue;
    }
    out.push({...row,tree:null,kids:kids.length,members:[row.w.id,...kids.map(r=>r.w.id)]});
    if(!folded.has(row.w.id))kids.forEach((r,i)=>{
      const name=assignments.get(r.w.id)?.folder?.replace(/\/+$/,'').split('/').pop()||r.w.name;
      out.push({...r,w:{...r.w,name},tree:i===kids.length-1?'└─':'├─',taskParent:row.w.id,kids:0,members:[r.w.id]});
    });
  }
  return out;
}
// Resolve the real task Space, or the verified Main alias of a legacy linked root.
export function flatTaskContext(space, hosts) {
  const machine=space.machine??null, state=hosts?.[machine||'local'];
  const id=machine&&space.id.startsWith(machine+'/')?space.id.slice(machine.length+1):space.id;
  const direct=state?.tasks?.[id];
  if(direct) return direct.main!==false?{state,task:direct,owner:id,native:id,main:direct.folder}:null;
  const matches=Object.entries(state?.tasks??{}).filter(([,task])=>task.main===false&&task.repo&&
    task.main_space?.phase==='ready'&&task.main_space.space===id&&task.main_space.folder===space.folder);
  if(matches.length!==1)return null;
  const [owner,task]=matches[0];
  return {state,task,owner,native:id,main:task.main_space.folder};
}

const hostLocalID = (id, machine) => machine && id.startsWith(machine+'/') ? id.slice(machine.length+1) : id;
const normalizedFolder = path => path ? path.replace(/\/+$/,'') || '/' : '';
const contains = (folder,cwd) => Boolean(folder && cwd && (cwd===folder || cwd.startsWith(folder==='/'?'/':folder+'/')));
const basename = path => normalizedFolder(path).split('/').pop() || path;
const repoPath = repo => normalizedFolder(repo).replace(/\/\.git$/, '') || '/';

// Use canonical roots from the host, but associate live tabs only via their pane cwd.
// A moved legacy receipt names its current placement separately from the old Space.
export function checkoutContexts(space, hosts, panes, agents = [], includeUnknown = false) {
  const machine=space.machine??null, state=hosts?.[machine||'local'];
  const native=hostLocalID(space.id,machine), context=flatTaskContext(space,hosts);
  const claims=Object.values(state?.checkouts??{});
  const claim=claims.find(r=>r.space===native&&!r.placement_space);
  const task=state?.tasks?.[native], owner=context?.owner??claim?.task??native;
  const record=claim??task??context?.task;
  const cwd=normalizedFolder(context?.main||record?.folder||space.folder);
  const observations=Object.values(state?.observed??{}).filter(r=>r.space===native&&r.folder);
  const defaultObservation=observations.filter(r=>contains(normalizedFolder(r.folder),cwd))
    .sort((a,b)=>b.folder.length-a.folder.length)[0];
  const primaryFolder=normalizedFolder(defaultObservation?.folder)||cwd;
  const groups=new Map();
  const add=row=>{
    const folder=normalizedFolder(row?.folder);
    if(!folder)return;
    if(!groups.has(folder))groups.set(folder,{id:JSON.stringify(['checkout',machine,space.id,folder]),
      folder,space:space.id,machine,repo:normalizedFolder(row.repo)||null,main:row.main??(row.repo?repoPath(row.repo)===folder:null),
      known:'repo' in row,panes:[],agents:[]});
  };
  add({...record,...defaultObservation,folder:primaryFolder});
  const legacy=new Set(claims.filter(r=>r.task===owner&&!r.placement_space&&r.space!==native).map(r=>normalizedFolder(r.folder)));
  if(context?.task.main===false)legacy.add(normalizedFolder(context.task.folder));
  // Unmoved legacy child/linked-root Spaces retain their original presentation.
  if((!claim&&task?.main!==false)||includeUnknown) {
    for(const row of observations)if(includeUnknown||!legacy.has(normalizedFolder(row.folder)))add(row);
    for(const row of Object.values(state?.flat_leases??{}))
      if(row.flat&&row.task===owner&&row.space===native)add(row);
    for(const row of claims)if(row.placement_space===native&&row.task===owner)add(row);
  }
  const tabs=new Set((space.tabs??[]).map(t=>t.id));
  const roots=[...groups.keys()].sort((a,b)=>b.length-a.length);
  const byPane=new Map(),byTerminal=new Map();
  for(const pane of panes){
    if(!tabs.has(pane.tab))continue;
    const actual=normalizedFolder(pane.cwd);
    const folder=roots.find(root=>contains(root,actual))||(!includeUnknown||!pane.branch?actual:'');
    if(!folder||includeUnknown&&pane.branch&&!groups.get(folder)?.repo)continue;
    if(!groups.has(folder))add({folder});
    const group=groups.get(folder);
    group.panes.push(pane);
    if(pane.pane)byPane.set(pane.pane,pane.terminal?{terminal:pane.terminal,group}:null);
    if(pane.terminal)byTerminal.set(pane.terminal,group);
  }
  for(const agent of agents)if(agent.space===space.id){
    const exact=byPane.get(agent.pane);
    const group=(exact?.terminal===agent.address?exact?.group:null)??byTerminal.get(agent.address);
    group?.agents.push(agent);
  }
  return {groups:[...groups.values()],primary:groups.get(primaryFolder),cwd,owner,
    name:state?.tasks?.[owner]?.name||space.name};
}

export function flatCheckoutGroups(space, hosts, panes, agents) {
  const {groups,primary}=checkoutContexts(space,hosts,panes,agents);
  const context=flatTaskContext(space,hosts);
  const native=hostLocalID(space.id,space.machine);
  const state=hosts?.[space.machine||'local'];
  if(!context&&(state?.tasks?.[native]?.main===false||Object.values(state?.checkouts??{}).some(row=>row.space===native&&!row.placement_space)))return [];
  return groups.filter(group=>group!==primary&&(context||group.panes.length));
}

export function spaceHostGroups(rows, machines = []) {
  const byHost=new Map([null,...machines].map(machine=>[machine,{machine,rows:[]}]));
  for(const row of rows){
    const machine=row.w.machine??null;
    if(!byHost.has(machine))byHost.set(machine,{machine,rows:[]});
    byHost.get(machine).rows.push(row);
  }
  return [...byHost.values()];
}

export const spaceOrderKey = row => row.w.contextSpace ?? row.w.id;

export function mixedSpaceRows(groups, saved = []) {
  const byHost = groups.map(group => {
    const blocks = [];
    for (const row of group.rows) {
      if (!row.tree || !blocks.length) blocks.push([]);
      blocks.at(-1).push(row);
    }
    return blocks;
  });
  const interleaved = [];
  for (let i = 0; i < Math.max(0, ...byHost.map(blocks => blocks.length)); i++) {
    for (const blocks of byHost) if (blocks[i]) interleaved.push(blocks[i]);
  }
  const rank = new Map(saved.map((id,i)=>[id,i]));
  return interleaved.sort((a,b) => (rank.get(spaceOrderKey(a[0])) ?? Infinity) -
    (rank.get(spaceOrderKey(b[0])) ?? Infinity)).flat();
}

export function saveMixedOrder(saved, visible) {
  const present = new Set(visible);
  let next = 0;
  // Keep the positions of Spaces on a host that is temporarily unavailable.
  return [...saved.map(id => present.has(id) ? visible[next++] : id), ...visible.slice(next)];
}

export function checkoutRowLabels(group, branch, repositories, folders = []) {
  const repo=group.repo?repoPath(group.repo):null;
  const branchLabel=branch?.replace(/^users\/[^/]+\//,'')||'';
  const repos=repositories.filter(Boolean).map(repoPath);
  // An ordinary Git root is already its repository label; keep linked roots distinct.
  if(repo===group.folder&&group.main!==false)return {title:repoLabel(group.folder,[...folders,...repos]),caption:branchLabel};
  const mixed=Boolean(repo&&repositories.length>1);
  const name=repoLabel(group.folder,mixed?[...folders,repo]:folders);
  const repoName=mixed?repoLabel(repo,[...repos,group.folder]):'';
  const pathLabel=repoName?`${repoName} · ${name}`:name;
  return {title:branchLabel||name,caption:branch?pathLabel:repoName};
}

function repoLabel(folder, folders) {
  const name=basename(folder);
  return folders.some(other=>other!==folder&&basename(other)===name)?folder:name;
}

// Workdirs is a read-only projection: only native, checkout-scoped targets can make a row.
export function workdirTree(spaces, hosts, panes, agents = [], focus) {
  const byHost=new Map();
  for(const space of spaces){
    const {groups,owner,name}=checkoutContexts(space,hosts,panes,agents,true);
    for(const group of groups){
      const live=group.panes.filter(p=>p.tab&&(space.tabs??[]).some(t=>t.id===p.tab&&t.panes!==0));
      if(!live.length)continue;
      const machine=group.machine;
      if(!byHost.has(machine))byHost.set(machine,{machine,repos:new Map()});
      const repos=byHost.get(machine).repos;
      const folder=group.repo&&group.main!==true?repoPath(group.repo):group.folder;
      const key=JSON.stringify([machine,group.repo?'repo':'folder',group.repo||folder]);
      if(!repos.has(key))repos.set(key,{id:'workdirs-repo:'+key,folder,repo:group.repo,checkouts:new Map()});
      const repo=repos.get(key);
      if(group.main===true)repo.folder=group.folder;
      const checkouts=repo.checkouts;
      if(!checkouts.has(group.folder))checkouts.set(group.folder,{id:'workdirs-checkout:'+JSON.stringify([key,group.folder]),
        folder:group.folder,main:group.main,branch:null,tasks:new Map()});
      const checkout=checkouts.get(group.folder);
      const selected=live.find(p=>p.pane&&p.pane===focus?.pane)??live.find(p=>p.focused)??
        live.find(p=>p.tab===focus?.tab)??live.find(p=>(space.tabs??[]).some(t=>t.id===p.tab&&t.active))??live[0];
      const active=Boolean(selected.focused||selected.pane&&selected.pane===focus?.pane||!focus?.pane&&selected.tab===focus?.tab);
      checkout.branch??=selected.branch||live.find(p=>p.branch)?.branch;
      const previous=checkout.tasks.get(owner);
      const row={id:JSON.stringify([checkout.id,owner]),owner,name,space,active,target:selected,agents:group.agents};
      if(previous)row.agents=[...previous.agents,...row.agents];
      checkout.tasks.set(owner,!previous||active?row:{...previous,agents:row.agents});
    }
  }
  return [...byHost.values()].sort((a,b)=>Number(Boolean(a.machine))-Number(Boolean(b.machine))).map(({machine,repos})=>{
    const folders=[...repos.values()].map(repo=>repo.folder);
    return {machine,repos:[...repos.values()].map(repo=>({...repo,label:repoLabel(repo.folder,folders),
      checkouts:[...repo.checkouts.values()].sort((a,b)=>Number(b.main===true)-Number(a.main===true)).map(checkout=>{
        const tasks=[...checkout.tasks.values()];
        return {...checkout,tasks:tasks.map(row=>({...row,label:tasks.some(other=>other!==row&&other.name===row.name)?
          `${row.name} · ${row.space.folder||row.owner}${tasks.some(other=>other!==row&&other.name===row.name&&other.space.folder===row.space.folder)?' · '+row.owner:''}`:row.name}))};
      })}))};
  });
}

export function requestSpaceTree(spaces, hosts, checkoutGroups = []) {
  return taskRows(spaces.map((w, i) => ({ w, i })), hosts, new Set())
    .flatMap(({ w, tree, members }) => [{
      id: w.id, name: w.name, machine: w.machine,
      worktree: Boolean(tree), spaceIds: members ?? [w.id],
    },...checkoutGroups.filter(group=>group.space===w.id).map(group=>({...group,checkout:true,spaceIds:[w.id]}))]);
}

export function agentCounts(all, ids) {
  const spaces = new Set(ids), seen = new Set(), counts = {working:0, blocked:0, done:0};
  for (const a of all) {
    if (!spaces.has(a.space) || seen.has(a.address)) continue;
    seen.add(a.address);
    if (a.status in counts) counts[a.status]++;
  }
  return counts;
}
export function visibleTabs(space, all, showSingleShell = false) {
  const tabs = space.tabs ?? [];
  if (!showSingleShell && tabs.length === 1 && !all.some(a => a.tab === tabs[0].id)) return [];
  return tabs;
}
export function repositoryRows(rows, grouped, folded) {
  const emitted = new Set(), out = [];
  for (const row of rows) {
    const repo = row.g?.repo;
    if (!repo || !grouped.has(repo)) {out.push(row);continue;}
    if (emitted.has(repo)) continue;
    emitted.add(repo);
    const members = rows.filter(r => r.g?.repo === repo);
    const main = members.find(r => !r.g?.linked) ?? members[0];
    const id = `repo-group:${repo}`;
    let name=main.w.name;
    try { name=JSON.parse(repo)[1].replace(/\/\.git\/?$/, "").split("/").pop() || name; } catch {}
    const w = {...main.w, id, active:members.some(r => r.w.active), tabs:[], name, status:null};
    out.push({w, i:-1, g:null, tree:null, virtual:true, repo, members:members.map(r => r.w.id), kids:members.length});
    if (!folded.has(id)) members.forEach((r,i) => out.push({...r,tree:i===members.length-1?'└─':'├─',kids:0,repoGroup:id}));
  }
  return out;
}

// Presentation only. An idle branch never establishes checkout availability.
export function spaceContext(w, g, hosts) {
  const machine=w.machine||'local',state=hosts?.[machine];
  const realID=w.contextSpace||w.id;
  const id=w.machine&&realID.startsWith(w.machine+'/')?realID.slice(w.machine.length+1):realID;
  const claim=Object.values(state?.checkouts??{}).find(c=>c.space===id&&!c.placement_space);
  const task=state?.tasks?.[id];
  const alias=claim||task?undefined:mainBinding(state,id);
  const folder=w.contextSpace?w.folder:claim?.folder||task?.folder||alias?.folder||w.folder||'';
  const main=w.contextSpace||alias?true:claim?.main??task?.main??(typeof g?.linked === "boolean" ? !g.linked : null);
  const kind=main===true?'main':main===false?'linked':'folder';
  const short=folder.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/,'~');
  const observed=Object.values(state?.observed??{}).some(c=>c.folder===folder);
  return {folder,location:short, machine, kind,
    availability:main===true?null:claim?'Assigned':observed?'In use':'Unknown'};
}

function mainBinding(state, id) {
  return Object.values(state?.tasks??{}).find(task=>task.main_space?.space===id)?.main_space;
}

export function directoryForSpace(w,hosts,paneList=[],parents={}) {
  const machine=w?.machine||null,realID=w?.contextSpace||w?.id;
  const id=machine&&realID?.startsWith(machine+'/')?realID.slice(machine.length+1):realID;
  const state=hosts?.[machine||'local'];
  const claim=Object.values(state?.checkouts??{}).find(c=>c.space===id&&!c.placement_space);
  const task=state?.tasks?.[claim?.task??id];
  const tabs=new Set((w?.tabs??[]).map(t=>t.id));
  let gitFolder;try{const [on,path]=JSON.parse(parents[realID]?.key);if((on||null)===machine)gitFolder=path?.replace(/\/\.git\/?$/,'');}catch{}
  return (task?.repo||claim?.repo)?.replace(/\/\.git\/?$/,'')||task?.folder||mainBinding(state,id)?.folder||gitFolder||paneList.find(p=>tabs.has(p.tab)&&p.cwd)?.cwd||w?.folder||'';
}
