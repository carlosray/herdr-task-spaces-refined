const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');
const root = join(__dirname, '..');
const titleSource = readFileSync(join(root,'design/session-title.js'),'utf8').replace(/^export /gm,'');
const model = titleSource + readFileSync(join(root, 'mods/session-hub-refined/model.js'), 'utf8').replace(/\bexport /g, '');
const main = readFileSync(join(root, 'mods/session-hub-refined/main.js'), 'utf8')
  .replace(/^import[\s\S]*?from ["'][^"']+["'];\n/gm, '').replace(/export default SessionHub;/, '').replace(/\bexport /g, '');
const plain = x => JSON.parse(JSON.stringify(x));
const lease = (folder='/pool/a', id='lease-a') => ({flat:true, task:'task', space:'task', folder,
  repo:'/repo/.git', gitdir:'/repo/.git/worktrees/a', pool_lease:{id, holder:'owner'}});
const hostState = () => ({tasks:{task:{id:'task', name:'Project', folder:'/repo', repo:'/repo/.git', main:true}},
  flat_leases:{'lease-a':lease()}, observed:{a:{space:'task', folder:'/pool/a', repo:'/repo/.git', main:false}}, checkouts:{}});
const entry = () => ({id:'archived', address:'t-old', isAgent:true, machine:null, tool:'pi', nativeId:'native-123',
  space:'task', spaceName:'Project', cwd:'/pool/a/subdir', title:'Work', titleSource:'tab', checkout:lease()});
function aliasFixture() {
  const host=hostState(), archived=entry();
  host.version=3;
  host.tasks.task={...host.tasks.task,folder:'/legacy',main:false,repo:'/default/.git',
    main_space:{space:'native-alias',folder:'/default',phase:'ready'}};
  archived.checkout={...lease(),space:'native-alias',repo:'/foreign/.git',gitdir:'/foreign/.git/worktrees/slot'};
  host.flat_leases['lease-a']=plain(archived.checkout);
  host.observed.a=plain(archived.checkout);
  return {host,archived:{...archived,task:'task',space:'native-alias'}};
}
const resultFor = (checkout=lease()) => ({code:0,stdout:JSON.stringify({...checkout,tab:'restored',terminal:'t7'})});
function harness(host=hostState()) {
  const values = {'task-spaces.hosts':{local:host}, 'session-hub.state':{live:{}, archive:[], restoring:{}}};
  const calls=[], actions=[];
  let execute = async (cmd,args) => cmd==='test' ? {code:0} : args[0]==='snapshot'?{code:0,stdout:JSON.stringify(host)}:resultFor();
  const context = {View:class {}, shared:key=>values[key], setShared:(key,value)=>values[key]=value,
    spaces:()=>[{id:'task', name:'Project', folder:'/repo', tabs:[{id:'tab-a', named:true, name:'A'}]}],
    agents:()=>[], panes:()=>[{terminal:'t-live', tab:'tab-a', cwd:'/pool/a/subdir'}],
    terminals:()=>[{address:'t-live', state:'live', cwd:'/repo', created_ms:1, program:{agent:true,key:'pi'},
      labels:{'herdr.space':'task','herdr.tab':'tab-a','agent.tool':'pi','native.session':'native-live','agent.launch':'launch'}}],
    focused:()=>null, machines:()=>[{name:null,layout:'ready'}], props:()=>({}),
    exec:async(cmd,args,options)=>{calls.push([cmd,plain(args),plain(options)]);return execute(cmd,args,options);},
    run:(...args)=>actions.push(plain(args)), notify:()=>{}, sessionContext:(...args)=>args.filter(Boolean).join(' > ')};
  const api = vm.runInNewContext(model+'\n'+main+'\n({inventorySnapshot, SessionHub, reconcile, initialState, restoreAvailability, archivedTabTitle})',context);
  const view=new api.SessionHub(); Object.assign(view,{busy:new Set(), dismiss(){}});
  view.verifyLiveConversation=async()=>null;
  const cx={notify(){},timer:{after(_,fn){fn();}}};
  return {api,view,cx,context,values,calls,actions,host,execute:fn=>execute=fn};
}
test('flat inventory uses each terminal checkout rather than root Space folder',()=>{
  const h=harness();const [live]=h.api.inventorySnapshot().entries;
  assert.equal(live.cwd,'/pool/a/subdir'); assert.equal(live.checkout.folder,'/pool/a');
  assert.equal(live.checkout.pool_lease.id,'lease-a'); assert.match(live.context,/a$/);
  const s=h.api.reconcile(h.api.initialState(),{entries:[live]},1);
  const archived=h.api.reconcile(s,{finished:[{...live,reason:'exited'}]},2).archive[0];
  assert.deepEqual(plain(archived.checkout),lease());
});
test('late observations retain cwd context without inventing a checkout',()=>{
  const h=harness({tasks:{},checkouts:{},observed:{}});const [live]=h.api.inventorySnapshot().entries;
  assert.equal(live.cwd,'/pool/a/subdir'); assert.match(live.context,/subdir/); assert.equal(live.checkout,null);
});
test('managed restore uses a durable host job with exact lease, root, cwd and session',async()=>{
  const h=harness();await h.view.restore(entry(),h.cx);
  assert.equal(h.view.error,null); assert.equal(h.actions.some(([op])=>['tab.new','space.new'].includes(op)),false);
  const job=h.calls.find(([cmd,args])=>cmd==='herdr-task'&&args[0]==='worktree-job'); assert.ok(job);
  const args=JSON.parse(job[1][2]);
  assert.deepEqual(args.slice(0,7),['open-worktree-tab','--task','task','--folder','/pool/a','--request-id',args[6]]);
  assert.equal(args[args.indexOf('--cwd')+1],'/pool/a/subdir');
  assert.equal(args[args.indexOf('--if-lease-id')+1],'lease-a');
  assert.ok(args.includes('--reopen-archived-space'));
  assert.equal(args[args.indexOf('--title')+1],'Work');
  assert.deepEqual(JSON.parse(args[args.indexOf('--argv-json')+1]),['herdr-agent','pi','--herdr-title','Work','--session','native-123']);
});
test('v3 captures and restores the actual native alias, logical task and foreign checkout',async()=>{
  const {host,archived}=aliasFixture();const h=harness(host);
  h.context.spaces=()=>[{id:'native-alias',name:'Project',folder:'/default',tabs:[{id:'tab-a'}]}];
  h.context.terminals=()=>[{address:'t-live',state:'live',program:{agent:true,key:'pi'},
    labels:{'herdr.space':'native-alias','herdr.tab':'tab-a','orchestration.task':'task'}}];
  const [live]=h.api.inventorySnapshot().entries;
  assert.equal(live.task,'task');assert.equal(live.space,'native-alias');
  assert.deepEqual(plain(live.checkout),archived.checkout);
  h.execute(async(_cmd,args)=>args[0]==='snapshot'?{code:0,stdout:JSON.stringify(host)}:resultFor(archived.checkout));
  await h.view.restore(archived,h.cx);
  assert.equal(h.view.error,null);
  assert.equal(h.calls[0][1][0],'snapshot');
  const job=JSON.parse(h.calls[1][1][2]);
  assert.equal(job[job.indexOf('--task')+1],'task');assert.equal(job[job.indexOf('--folder')+1],'/pool/a');
  assert.deepEqual(h.actions,[]);
});
test('a registered alias, foreign repo and original lease must match the live host records before dispatch',async()=>{
  for(const mutate of [host=>host.tasks.task.main_space.space='moved',host=>host.tasks.task.main_space.phase='pending',
    host=>host.tasks.other={...host.tasks.task,id:'other'},host=>host.flat_leases['lease-a'].repo='/replaced/.git',
    host=>host.flat_leases['lease-a'].pool_lease={id:'lease-a',holder:'other'},host=>delete host.flat_leases['lease-a']]) {
    const {host,archived}=aliasFixture();mutate(host);const h=harness(host);
    await h.view.restore(archived,h.cx);assert.match(h.view.error,/identity|destination|lease/i);
    assert.deepEqual(h.actions,[]);assert.deepEqual(h.calls.map(([,args])=>args[0]),['snapshot']);
  }
});
test('a receipt returned for a different space is not reported as restored',async()=>{
  const {host,archived}=aliasFixture();const h=harness(host);
  h.execute(async(_cmd,args)=>args[0]==='snapshot'?{code:0,stdout:JSON.stringify(host)}:resultFor({...archived.checkout,space:'other'}));
  await h.view.restore(archived,h.cx);
  assert.match(h.view.error,/exact archived checkout.*inspect request/);assert.deepEqual(h.actions,[]);
});
test('archive reopens its registered Main alias before resuming the exact conversation',async()=>{
  const {host,archived}=aliasFixture();const h=harness(host);
  const ordinary={...archived,cwd:'/ordinary',checkout:null};
  let ready=false;
  h.context.spaces=()=>ready?[{id:'native-alias',machine:null,folder:'/default'}]:[];
  h.execute(async(cmd,args)=>{
    if(cmd==='test')return {code:0};
    if(args[0]==='snapshot')return {code:0,stdout:JSON.stringify(host)};
    assert.deepEqual(plain(args),['ensure-archive-space','--task','task','--space','native-alias','--cwd','/ordinary']);
    ready=true;
    return {code:0,stdout:JSON.stringify({task:'task',space:'native-alias',folder:'/default'})};
  });
  await h.view.restore(ordinary,h.cx);
  assert.equal(h.view.error,null);
  assert.deepEqual(h.actions.map(([op,args])=>[op,args.space,args.folder,args.argv.at(-1)]),
    [['tab.new','native-alias','/ordinary',ordinary.nativeId]]);
});
test('archive reopens the exact registered root on the original remote host',async()=>{
  const h=harness(), archived={...entry(),space:'ivm/task',machine:'ivm',task:'task',cwd:'/elsewhere',checkout:null};
  let visible=[];
  h.context.machines=()=>[{name:'ivm',layout:'ready'}];
  h.context.spaces=()=>visible;
  h.execute(async(cmd,args)=>{
    if(cmd==='test')return {code:0};
    if(args[0]==='snapshot')return {code:0,stdout:JSON.stringify(h.host)};
    assert.deepEqual(plain(args),['ensure-archive-space','--task','task','--space','task','--cwd','/elsewhere']);
    visible=[{id:'task',machine:null,folder:'/repo'},{id:'ivm/task',machine:'ivm',folder:'/repo'}];
    return {code:0,stdout:JSON.stringify({task:'task',space:'task',folder:'/repo'})};
  });
  await h.view.restore(archived,h.cx);
  assert.equal(h.view.error,null);
  assert.deepEqual(h.actions.map(([op,args])=>[op,args.space,args.argv.at(-1)]),[['tab.new','ivm/task',archived.nativeId]]);
  assert.ok(h.calls.every(([, ,options])=>options.on==='ivm'));
});
test('archive keeps its entry if the reopened root has a different native folder',async()=>{
  const h=harness(), archived={...entry(),task:'task',cwd:'/repo',checkout:null};
  h.values['session-hub.state'].archive=[archived];
  h.context.spaces=()=>[];
  h.execute(async(cmd,args)=>cmd==='test'?{code:0}:args[0]==='snapshot'?{code:0,stdout:JSON.stringify(h.host)}:
    {code:0,stdout:JSON.stringify({task:'task',space:'task',folder:'/different'})});
  await h.view.restore(archived,h.cx);
  assert.match(h.view.error,/did not confirm the original Space/);
  assert.deepEqual(h.actions,[]);
  assert.equal(h.values['session-hub.state'].archive.length,1);
});
test('a returned or reused lease never falls back to native structure creation',async()=>{
  const h=harness();h.execute(async(_cmd,args)=>args[0]==='snapshot'?{code:0,stdout:JSON.stringify(h.host)}:
    {code:1,stdout:JSON.stringify({error:'Original checkout lease is no longer owned by this task'})});
  await h.view.restore(entry(),h.cx);assert.match(h.view.error,/lease.*no longer/);
  assert.deepEqual(h.actions,[]); assert.deepEqual(plain(h.values['session-hub.state'].restoring),{});
});
test('old archives on managed paths need original lease evidence',async()=>{
  const h=harness();const old=entry();delete old.checkout;
  await h.view.restore(old,h.cx);assert.match(h.view.error,/lease identity.*not captured/i); assert.deepEqual(h.actions,[]);
});
test('saved managed identity must match archived root Space and cwd',async()=>{
  for (const change of [{space:'other'}, {cwd:'/pool/other'}, {checkout:{...lease(),task:'other'}}]) {
    const h=harness();await h.view.restore({...entry(),...change},h.cx);
    assert.match(h.view.error,/checkout identity|registered destination/i);assert.deepEqual(h.actions,[]);
  }
});
test('ordinary archived directories keep native restore behavior',async()=>{
  const h=harness();await h.view.restore({...entry(),cwd:'/ordinary',checkout:null},h.cx);
  assert.equal(h.view.error,null);assert.equal(h.actions[0][0],'tab.new');assert.equal(h.actions[0][1].folder,'/ordinary');
});
test('remote managed restore stays on its execution host',async()=>{
  const h=harness();h.context.machines=()=>[{name:'ivm',layout:'ready'}];
  await h.view.restore({...entry(),machine:'ivm',space:'ivm/task'},h.cx);
  assert.equal(h.view.error,null);
  assert.ok(h.calls.every(([, ,options])=>options.on==='ivm'));
});
test('old archive checks the live host even before shared observations arrive',async()=>{
  const h=harness();h.values['task-spaces.hosts']={};const old=entry();delete old.checkout;
  await h.view.restore(old,h.cx);assert.match(h.view.error,/lease identity.*not captured/i);assert.deepEqual(h.actions,[]);
});
test('live lease evidence is not replaced by a late observation or a reused pool occupant',()=>{
  const h=harness();const [live]=h.api.inventorySnapshot().entries;
  const s=h.api.reconcile(h.api.initialState(),{entries:[live]},1);
  for(const checkout of [null,{folder:'/pool/a',repo:'/repo/.git'},lease('/pool/a','different')]) {
    const next=h.api.reconcile(s,{entries:[{...live,checkout}]},2);
    assert.equal(next.live[live.address].checkout.pool_lease.id,'lease-a');
  }
  const moved=h.api.reconcile(s,{entries:[{...live,cwd:'/ordinary',checkout:null}]},2);
  assert.equal(moved.live[live.address].checkout,null);
});
test('temporary loss of host ownership metadata cannot downgrade a registered ordinary archive',async()=>{
  const h=harness();const registered={...entry(),cwd:'/ordinary',checkout:null,task:'task',firstSeen:1,generation:'same'};
  const s=h.api.reconcile(h.api.initialState(),{entries:[registered]},1);
  const refreshed=h.api.reconcile(s,{entries:[{...registered,task:null}]},2);
  const saved=h.api.reconcile(refreshed,{finished:[registered]},3).archive[0];
  assert.equal(saved.task,'task');
  h.context.spaces=()=>[];await h.view.restore(saved,h.cx);
  assert.ok(h.calls.some(([,args])=>args[0]==='ensure-archive-space'));assert.deepEqual(h.actions,[]);
});
test('an ordinary archive cannot open a legacy checkout now assigned to another task',async()=>{
  const host=hostState();host.checkouts['/ordinary']={task:'other',space:'child',folder:'/ordinary',repo:'/foreign/.git'};
  const h=harness(host);
  await h.view.restore({...entry(),task:'task',cwd:'/ordinary',checkout:null},h.cx);
  assert.match(h.view.error,/assigned.*checkout/i);assert.deepEqual(h.actions,[]);
});
test('ambiguous and returning receipts remain blocked rather than choosing an acquisition',async()=>{
  for(const change of [host=>host.flat_leases.other=lease('/pool/a','other'),host=>host.flat_leases['lease-a'].pool_return_started=true]) {
    const host=hostState();change(host);const h=harness(host);const [live]=h.api.inventorySnapshot().entries;
    assert.equal(live.checkout.flat,true);assert.equal(live.checkout.pool_lease,null);
    await h.view.restore({...entry(),checkout:live.checkout},h.cx);assert.match(h.view.error,/lease identity/);assert.deepEqual(h.actions,[]);
  }
});
test('mixed worktree tabs, main and unknown cwd keep independent contexts on each host',()=>{
  const host=hostState();host.flat_leases['lease-b']={...lease('/pool/b','lease-b'),gitdir:'/repo/.git/worktrees/b'};host.observed.b={folder:'/pool/b',repo:'/repo/.git',main:false};
  const h=harness(host);h.context.panes=()=>['a','b','main','unknown'].map((id,index)=>({terminal:'t-'+id,tab:'tab-a',cwd:['/pool/a/subdir','/pool/b','/repo','/unknown'][index]}));
  h.context.terminals=()=>['a','b','main','unknown'].map(id=>({address:'t-'+id,state:'live',program:{agent:true,key:'pi'},labels:{'herdr.space':'task','herdr.tab':'tab-a','agent.tool':'pi'}}));
  const rows=h.api.inventorySnapshot().entries;
  assert.deepEqual(plain(rows.map(row=>row.checkout?.folder??null)),['/pool/a','/pool/b',null,null]);
  assert.match(rows[3].context,/unknown/);
});
test('legacy child Spaces retain their original directory and native tab path',async()=>{
  const host=hostState();host.checkouts['/legacy']={space:'child',task:'task',folder:'/legacy',repo:'/repo/.git'};
  const h=harness(host);h.context.spaces=()=>[{id:'child',machine:null}];
  await h.view.restore({...entry(),space:'child',cwd:'/legacy/subdir',checkout:{folder:'/legacy',repo:'/repo/.git'}},h.cx);
  assert.equal(h.view.error,null);assert.equal(h.actions[0][0],'tab.new');assert.equal(h.actions[0][1].space,'child');
});
test('a migrated unmanaged checkout restores only in its retained native placement',async()=>{
  const host=hostState();host.version=3;
  const checkout={folder:'/legacy',repo:'/repo/.git',gitdir:'/repo/.git/worktrees/legacy'};
  host.checkouts['/legacy']={...checkout,space:'old-child',placement_space:'task',task:'task'};
  const h=harness(host);let gitdir=checkout.gitdir;
  h.execute(async(cmd,args)=>cmd==='git'?{code:0,stdout:`/legacy\n${gitdir}\n/repo/.git\n`}:
    cmd==='test'?{code:0}:{code:0,stdout:JSON.stringify(host)});
  const archived={...entry(),task:'task',cwd:'/legacy/subdir',checkout};
  for(const space of ['task','old-child']) {
    h.actions.length=0;await h.view.restore({...archived,space,nativeId:`native-${space}`},h.cx);
    assert.equal(h.view.error,null);assert.equal(h.actions[0][0],'tab.new');assert.equal(h.actions[0][1].space,'task');
  }
  h.actions.length=0;gitdir='/replaced/.git';
  await h.view.restore({...archived,space:'old-child'},h.cx);
  assert.match(h.view.error,/checkout identity/i);assert.deepEqual(h.actions,[]);
  gitdir=checkout.gitdir;h.context.spaces=()=>[];
  await h.view.restore({...archived,space:'old-child'},h.cx);
  assert.ok(h.calls.some(([,args])=>args[0]==='ensure-archive-space'&&args.includes('task')));assert.deepEqual(h.actions,[]);
});
test('managed restore retries transport uncertainty using the same request identity',async()=>{
  const h=harness();let attempt=0;
  h.execute(async(_cmd,args)=>{
    if(args[0]==='snapshot')return {code:0,stdout:JSON.stringify(h.host)};
    if(++attempt===1)throw Error('transport interrupted');
    if(attempt===2)return {code:0,stdout:'{"working":true}'};
    return resultFor();
  });
  await h.view.restore(entry(),h.cx);assert.equal(h.view.error,null);
  const jobs=h.calls.filter(([,args])=>args[0]==='worktree-job');
  assert.equal(jobs.length,3);assert.equal(new Set(jobs.map(([,args])=>args[2])).size,1);
});
test('failed uncertain restores keep their request identity and archive until the exact session is live',async()=>{
  const h=harness();const archived={...entry(),closedAt:Date.now()-1};h.values['session-hub.state'].archive=[archived];
  h.execute(async(_cmd,args)=>{if(args[0]==='snapshot')return {code:0,stdout:JSON.stringify(h.host)};throw Error('lost response');});
  await h.view.restore(archived,h.cx);assert.match(h.view.error,/lost response/);
  const first=JSON.parse(h.calls[1][1][2]);const request=first[first.indexOf('--request-id')+1];
  assert.equal(h.values['session-hub.state'].archive.length,1);
  const restored={...archived,address:'t7',tab:'restored',id:undefined,firstSeen:Date.now()};
  const loading=h.api.reconcile(h.values['session-hub.state'],{entries:[restored]},Date.now()+90000);
  assert.equal(loading.archive.length,1);
  assert.ok(Object.values(loading.restoreStarted).some(row=>row.request===request));
  assert.equal(loading.live.t7.lastRestoredAt,undefined);
  h.values['session-hub.state']=loading;
  h.context.terminals=()=>[{...restored,state:'live'}];
  h.execute(async(_cmd,args)=>args[0]==='snapshot'?{code:0,stdout:JSON.stringify(h.host)}:resultFor());
  await h.view.restore(archived,h.cx);assert.equal(h.view.error,null);
  const second=JSON.parse(h.calls.at(-1)[1][2]);assert.equal(second[second.indexOf('--request-id')+1],request);
  assert.equal(h.values['session-hub.state'].archive.length,1);
  const next=h.api.reconcile(h.values['session-hub.state'],{entries:[restored]},Date.now());
  assert.equal(next.archive.length,0);assert.deepEqual(plain(next.restoreRequests),{});
  assert.ok(next.live.t7.lastRestoredAt);
});
test('a live match after a lost reply uses a saved receipt without issuing another job',async()=>{
  const h=harness(), archived={...entry(),closedAt:Date.now()-1};
  h.values['session-hub.state'].archive=[archived];
  h.execute(async(_cmd,args)=>{if(args[0]==='snapshot')return {code:0,stdout:JSON.stringify(h.host)};throw Error('lost response');});
  await h.view.restore(archived,h.cx);
  const launched=Object.values(h.values['session-hub.state'].restoreStarted)[0];
  h.view.verifyLiveConversation=async()=>({address:'t7',title:'Work'});
  h.calls.length=0;
  await h.view.restore(archived,h.cx);
  assert.match(h.view.error,/saved worktree receipt/);
  assert.deepEqual(h.calls.map(([,args])=>args[0]),['snapshot']);
  h.host.flat_requests={[launched.request]:{phase:'ready',lease_id:'lease-a',tab:'restored',terminal:'t7',
    intent:{task:'task',folder:'/pool/a',cwd:archived.cwd}}};
  h.calls.length=0;
  await h.view.restore(archived,h.cx);
  assert.equal(h.view.error,null);
  assert.deepEqual(h.calls.map(([,args])=>args[0]),['snapshot']);
  const next=h.api.reconcile(h.values['session-hub.state'],{entries:[{...archived,address:'t7',tab:'restored'}]},Date.now());
  assert.equal(next.archive.length,0);
  assert.ok(next.live.t7.lastRestoredAt);
});
test('a different verified Codex conversation only blocks restore when it still holds the requested ID',async()=>{
  const h=harness();
  const archived={...entry(),tool:'codex'};
  const candidate={...archived,address:'t-live',nativeId:'native-active'};
  h.values['session-hub.state'].live={'t-live':candidate};
  const verify=h.api.SessionHub.prototype.verifyLiveConversation.bind(h.view);
  let verified={tool:'codex',nativeId:candidate.nativeId,holdsRequestedId:false};
  h.execute(async()=>({code:0,stdout:JSON.stringify(verified)}));

  assert.equal(await verify(archived),null);
  assert.deepEqual(h.calls.at(-1)[1],['--verify','t-live','--id',archived.nativeId]);
  verified={...verified,holdsRequestedId:null};
  await assert.rejects(verify(archived),/Cannot verify/);
  verified={...verified,holdsRequestedId:true};
  candidate.cwd='/other';
  await assert.rejects(verify(archived),/opening or using the archived conversation/);
  verified={tool:'codex',nativeId:archived.nativeId};
  assert.equal(await verify(archived),candidate);
});
test('an idle Codex in the same directory does not block an exact archive restore',async()=>{
  const h=harness();
  const archived={...entry(),tool:'codex'};
  h.values['session-hub.state'].live={'t-live':{...archived,address:'t-live',nativeId:null}};
  const verify=h.api.SessionHub.prototype.verifyLiveConversation.bind(h.view);
  let verified={tool:'codex',nativeId:null,holdsRequestedId:false};
  h.execute(async()=>({code:0,stdout:JSON.stringify(verified)}));
  assert.equal(await verify(archived),null);
  verified={...verified,holdsRequestedId:null};
  await assert.rejects(verify(archived),/Cannot verify/);
});
test('a confirmed restore promotes the exact new Space, after its native identity appears',async()=>{
  const h=harness({tasks:{},checkouts:{},observed:{}});
  const archived={...entry(),space:'old',spaceName:'Project',checkout:undefined,closedAt:Date.now()-1};
  h.values['session-hub.state'].archive=[archived];
  h.context.spaces=()=>[];
  h.context.panes=()=>[];
  h.context.terminals=()=>[];
  await h.view.restore(archived,h.cx);
  assert.equal(h.actions[0][0],'space.new');
  assert.equal(h.values['task-spaces.launches'],undefined);
  h.context.spaces=()=>[{id:'reopened',name:'Project',tabs:[{id:'tab'}]}];
  h.context.panes=()=>[{terminal:'t7',tab:'tab',cwd:archived.cwd}];
  h.context.terminals=()=>[{address:'t7',state:'live',created_ms:Date.now(),program:{agent:true,key:'pi'},
    labels:{'native.session':archived.nativeId,'herdr.space':'reopened','herdr.tab':'tab'}}];
  h.view.capture(h.cx);
  assert.deepEqual(plain(Object.values(h.values['task-spaces.launches'])),
    [{space:'reopened',tab:'tab',terminal:'t7',promote:true}]);
});
test('restoring an archived tab into an open Space leaves that Space in place',async()=>{
  const h=harness({tasks:{},checkouts:{},observed:{}});
  const archived={...entry(),checkout:undefined,closedAt:Date.now()-1};
  h.values['session-hub.state'].archive=[archived];
  await h.view.restore(archived,h.cx);
  assert.equal(h.actions[0][0],'tab.new');
  h.context.panes=()=>[{terminal:'t7',tab:'tab',cwd:archived.cwd}];
  h.context.terminals=()=>[{address:'t7',state:'live',created_ms:Date.now(),program:{agent:true,key:'pi'},
    labels:{'native.session':archived.nativeId,'herdr.space':'task','herdr.tab':'tab'}}];
  h.view.capture(h.cx);
  assert.deepEqual(plain(Object.values(h.values['task-spaces.launches'])),
    [{space:'task',tab:'tab',terminal:'t7',promote:false}]);
});
test('a changed archive payload cannot mint a second request after an uncertain outcome',async()=>{
  const h=harness();const archived=entry();
  h.execute(async(_cmd,args)=>{if(args[0]==='snapshot')return {code:0,stdout:JSON.stringify(h.host)};throw Error('lost response');});
  await h.view.restore(archived,h.cx);
  const requests=plain(h.values['session-hub.state'].restoreRequests);
  h.calls.length=0;
  await h.view.restore({...archived,title:'Changed'},h.cx);
  assert.match(h.view.error,/changed.*inspect request/i);
  assert.deepEqual(h.calls,[]);
  assert.deepEqual(plain(h.values['session-hub.state'].restoreRequests),requests);
});
test('host identity guards run even when the native root is absent, without creating another Space',async()=>{
  const h=harness();h.context.spaces=()=>[];
  h.execute(async(_cmd,args)=>args[0]==='snapshot'?{code:0,stdout:JSON.stringify(h.host)}:
    {code:1,stdout:'{"error":"The original task root is unavailable"}'});
  await h.view.restore(entry(),h.cx);assert.match(h.view.error,/original task root/);assert.deepEqual(h.actions,[]);
});
for(const [file,spinner] of [['mods/better-sidebar-refined/views/session-hub/main.js','mods/better-sidebar-refined/icons/spinner.svg'],['mods/session-recent-refined/hub.js','mods/session-recent-refined/spinner.svg']]) {
  test(`${file} keeps the same archive/restore implementation`,()=>{
    const original=readFileSync(join(root,'mods/session-hub-refined/main.js'),'utf8');
    assert.equal(readFileSync(join(root,file),'utf8'),original.replace('mods/session-hub-refined/spinner.svg',spinner));
    assert.equal(readFileSync(join(root,file.replace(/(?:main|hub)\.js$/,'model.js')),'utf8'),readFileSync(join(root,'mods/session-hub-refined/model.js'),'utf8'));
  });
}

test('archive reopens its exact retained legacy Space before launching the original conversation', async () => {
  const host=hostState();
  const checkout={folder:'/duty',repo:'/repo/.git',gitdir:'/repo/.git/worktrees/duty'};
  host.checkouts['/duty']={...checkout,space:'closed-duty',task:'task',
    pool_lease:{id:'duty-lease',holder:'reserved:external:duty'}};
  const h=harness(host);
  let ready=false;
  h.context.spaces=()=>ready?[{id:'closed-duty',machine:null,folder:'/duty'}]:[];
  h.execute(async (cmd,args) => {
    if(cmd==='test')return {code:0};
    if(args[0]==='snapshot')return {code:0,stdout:JSON.stringify(host)};
    assert.deepEqual(plain(args),['ensure-archive-space','--task','task','--space','closed-duty','--cwd','/duty']);
    ready=true;
    return {code:0,stdout:JSON.stringify({task:'task',space:'closed-duty',folder:'/duty'})};
  });
  const archived={...entry(),space:'closed-duty',cwd:'/duty',checkout:undefined};
  await h.view.restore(archived,h.cx);
  assert.equal(h.view.error,null);
  assert.equal(h.actions.length,1);
  assert.equal(h.actions[0][0],'tab.new');
  assert.equal(h.actions[0][1].space,'closed-duty');
  assert.equal(h.actions[0][1].folder,'/duty');
  assert.equal(h.actions[0][1].argv.at(-1),archived.nativeId);
});

function crowdedHost(count=43) {
  const h=harness();
  const archived={...entry(),tool:'codex',nativeId:'11111111-1111-4111-8111-111111111111',
    checkout:null, cwd:'/repo', closedAt:Date.now()-1};
  const state=h.values['session-hub.state'];
  state.archive=[archived];
  for(let i=1;i<=count;i++) state.live['t'+i]={...archived,address:'t'+i,nativeId:'active-'+i,generation:'g'+i};
  delete h.view.verifyLiveConversation;
  return {...h,archived,state};
}
const response=value=>({code:0,stdout:JSON.stringify(value)});
const unrelated=()=>response({tool:'codex',nativeId:'other',holdsRequestedId:false});

test('restore limits host processes, retries only eight unavailable checks and launches one exact tab',async()=>{
  const h=crowdedHost(), seen=new Map();
  let active=0, peak=0;
  h.execute(async(cmd,args)=>{
    if(cmd==='herdr-task')return response(h.host);
    if(cmd==='test')return {code:0};
    const address=args[1];
    seen.set(address,(seen.get(address)||0)+1);
    peak=Math.max(peak,++active);
    await new Promise(resolve=>setImmediate(resolve));
    active--;
    const n=Number(address.slice(1));
    if(n>=35 && n<=42 && seen.get(address)===1){
      if(n===35)throw Error('process limit');
      if(n===36)return {code:1};
      if(n===37)return {code:0,stdout:'invalid json'};
      if(n===38)return response({tool:'codex',nativeId:'another',holdsRequestedId:null});
      return response({tool:null,nativeId:null,source:'unavailable'});
    }
    return unrelated();
  });
  await Promise.all([h.view.restore(h.archived,h.cx),h.view.restore(h.archived,h.cx)]);
  assert.equal(h.view.error,null);
  assert.ok(peak>1 && peak<=5);
  assert.equal(seen.size,43);
  for(let i=1;i<=43;i++)assert.equal(seen.get('t'+i),i>=35 && i<=42?2:1);
  assert.equal(h.actions.length,1);
  assert.equal(h.actions[0][0],'tab.new');
  assert.equal(h.actions[0][1].space,'task');
  assert.ok(h.actions[0][1].argv.includes(h.archived.nativeId));
});

test('persistent inspection errors leave the archive retryable without unrelated focus buttons',async()=>{
  const h=crowdedHost(8);
  h.execute(async()=>{throw Error('limit');});
  await h.view.restore(h.archived,h.cx);
  assert.match(h.view.error,/Cannot verify 8 terminals/);
  assert.equal(h.view.restoreBlockers.length,0);
  assert.equal(h.calls.length,16);
  assert.equal(h.actions.length,0);
  assert.equal(h.values['session-hub.state'].archive.length,1);
  assert.deepEqual(plain(h.values['session-hub.state'].restoring),{});
});

test('a late exact writer beats transient failures and is the only focus target',async()=>{
  const h=crowdedHost();
  h.execute(async(_,args)=>args[1]==='t43'?response({tool:'codex',nativeId:'other',holdsRequestedId:true}):{code:1});
  await h.view.restore(h.archived,h.cx);
  assert.deepEqual(plain(h.view.restoreBlockers.map(e=>e.address)),['t43']);
  assert.equal(h.actions.length,0);
  h.execute(async(_,args)=>args[1]==='t43'?response({tool:'codex',nativeId:h.archived.nativeId}):unrelated());
  await h.view.restore(h.archived,h.cx);
  assert.deepEqual(h.actions,[['agent.focus',{terminal:'t43'}]]);
});

test('changed terminal generations and arrivals during the scan require fresh verification',async()=>{
  const h=crowdedHost(1);
  const seen=[];
  h.execute(async(_,args)=>{
    seen.push(args[1]);
    if(seen.length===1){
      h.state.live.t1={...h.state.live.t1,generation:'new'};
      h.state.live.t2={...h.state.live.t1,address:'t2'};
    }
    return args[1]==='t2'?response({tool:'codex',nativeId:h.archived.nativeId}):unrelated();
  });
  const match=await h.view.verifyLiveConversation(h.archived,h.cx);
  assert.equal(match.address,'t2');
  assert.deepEqual(seen,['t1','t1','t2']);
});

test('verification routes only the archived host and keeps Claude aliases equivalent',async()=>{
  const h=crowdedHost(2);
  h.state.live['ivm/t2']={...h.state.live.t2,machine:'ivm',address:'ivm/t2',tool:'nclaude'};
  h.execute(async()=>response({tool:'nclaude',nativeId:h.archived.nativeId}));
  const match=await h.view.verifyLiveConversation({...h.archived,tool:'claude',machine:'ivm'},h.cx);
  assert.equal(match.address,'ivm/t2');
  assert.equal(h.calls.length,1);
  assert.equal(h.calls[0][1][1],'t2');
  assert.equal(h.calls[0][2].on,'ivm');
});

test('a different foreground Codex ID with missing writer evidence is not a negative result',async()=>{
  const h=crowdedHost(1);
  h.execute(async()=>response({tool:'codex',nativeId:'other'}));
  await h.view.restore(h.archived,h.cx);
  assert.match(h.view.error,/Cannot verify/);
  assert.deepEqual(h.actions,[]);
  assert.equal(h.calls.length,2);
});

test('a vanished restore reservation cannot launch a duplicate after a slow probe',async()=>{
  const h=crowdedHost(1);
  h.execute(async()=>{
    h.values['session-hub.state'].restoring={};
    return unrelated();
  });
  await h.view.restore(h.archived,h.cx);
  assert.deepEqual(h.actions,[]);
  assert.match(h.view.error,/session changed/);
});

test('live program title follows the terminal without making a positional name durable',()=>{
  const h=harness();
  const tab={id:'tab-a',name:'2',named:false};
  const terminal=h.context.terminals()[0];
  const pane=h.context.panes()[0];
  h.context.spaces=()=>[{id:'task',name:'Project',tabs:[tab]}];
  h.context.terminals=()=>[terminal];h.context.panes=()=>[pane];
  const check=(title,source)=>{
    const [item]=h.api.inventorySnapshot().entries;
    assert.equal(item.title,title);
    assert.equal(item.titleSource,source);
    assert.equal(h.api.archivedTabTitle(item),source==='fallback'?null:title);
  };
  terminal.title='OC | User name question';check(terminal.title,'fallback');
  terminal.labels['session.title']='Named launch';check('Named launch','label');
  pane.name='Manual pane';check('Manual pane','pane');
  tab.named=true;check('2','tab');
  tab.name='Review';check('Review','tab');
  assert.deepEqual(h.actions,[]);
});

test('a late automatic title never overwrites a manual tab or pane name',async()=>{
  for(const manual of ['tab','pane','none']){
    const h=harness(),token='ui-tab-witness';
    const terminal=h.context.terminals()[0],pane=h.context.panes()[0],space=h.context.spaces()[0];
    const tab=space.tabs[0];Object.assign(tab,{named:false,name:'2'});
    terminal.argv=['env','HERDR_AUTO_TITLE_TOKEN='+token,'herdr-agent','pi'];
    h.context.terminals=()=>[terminal];h.context.panes=()=>[pane];h.context.spaces=()=>[space];
    h.values['session-hub.auto-titles']={[token]:{space:'task',createdAt:Date.now(),tool:'pi'}};
    h.values['session-hub.state'].live[terminal.address]=h.api.inventorySnapshot().entries[0];
    h.execute(async()=>{
      if(manual==='tab')Object.assign(tab,{named:true,name:'2'});
      if(manual==='pane')pane.name='Review';
      return {code:0,stdout:JSON.stringify({title:'Suggested'})};
    });
    let job;
    h.view.updateAutoTitles({spawn(fn){job=fn(h.cx);}});
    await job;
    assert.equal(h.calls.length,1);
    assert.deepEqual(h.actions,manual==='none'?[['tab.rename',{id:tab.id,name:'Suggested'}]]:[]);
  }
});
