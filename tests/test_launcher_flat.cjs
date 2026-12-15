const {test} = require('node:test');
const assert = require('node:assert/strict');
const {join} = require('node:path');
const {readFileSync} = require('node:fs');
const vm = require('node:vm');
const source = name => readFileSync(join(__dirname,'../mods/agent-launcher-refined',name+'.js'),'utf8')
  .replace(/^import .*?;\n/gm,'').replace(/^export \{.*?\};$/gm,'').replace(/^export (default )?/gm,'');

function fixture(folder, extra = {}, reply, leases = {}, panes = [], observed = {}, focus = null, checkouts = {}) {
  const root={id:'ivm/root',machine:'ivm',folder:'/repo',active:true,tabs:[{id:'ivm/tb',active:true}]};
  const owner={id:'ivm/owner',name:'Review',machine:'ivm',folder:'/repo'};
  const agent={key:'pi',name:'Pi',run:['herdr-agent','pi']};
  const data={'task-spaces.hosts':{ivm:{tasks:{root:{id:'root',name:'Implementation',folder:'/repo'},owner:{id:'owner',name:'Review',folder:'/repo'}},flat_leases:leases,observed,checkouts}}};
  const p={space:root.id,folder,strictSpace:true,fixedSpace:true,agent:'pi',model:'p/m',title:'Helper',overlay:'popup',...extra};
  let pending; const calls=[],runs=[];
  const cx={notify(){},focus_handle(){return {focus(){}};},spawn(fn){pending=fn(cx);}};
  const env={View:class {},InputState:{new:o=>({on(){},focus(){},value:()=>o.value??''})},ScrollHandle:{new(){}},trackInputFocus(){},
    spaces:()=>[root,owner],panes:()=>panes,focused:()=>focus,machines:()=>[{name:'ivm',layout:'ready'}],checking:()=>true,
    shared:k=>data[k],setShared:(k,v)=>data[k]=v,props:()=>p,closeOverlay(){},run:(...args)=>runs.push(args),
    appHome:()=>'/app',readTextFile:async()=>'<validator>',
    exec:async(program,args,opts)=>{calls.push({program,args,opts});if(typeof reply==='function')return reply(program,args);if(reply&&calls.length===1)return reply;return {code:0,stdout:JSON.stringify({flat:true,task:'root',space:'root',tab:'tb',terminal:'t1',folder:folder??'/slot'})};}};
  const view=vm.runInNewContext(source('model')+'\n'+source('selection')+'\n'+source('main')+'\nnew AgentLauncher()',env);
  view.init(p,cx);view.selector.agents=[agent];
  return {view,calls,runs,data,cx,async launch(){view.next(cx);view.start(cx);await pending;}};
}

test('checkout group pins real root and folder through model/title and the guarded remote launch',async()=>{
  const f=fixture('/slot');
  const value=f.view.selector.value();
  assert.equal(value.space.id,'ivm/root');assert.equal(value.folder,'/slot');
  await f.launch();
  assert.equal(f.runs.length,0);assert.equal(f.calls.length,1);
  const {program,args,opts}=f.calls[0];assert.equal(program,'herdr-task');assert.equal(opts.on,'ivm');
  assert.equal(args[0],'worktree-job');const job=JSON.parse(args[args.indexOf('--args')+1]);
  assert.equal(job[0],'open-worktree-tab');assert.equal(job[job.indexOf('--task')+1],'root');
  assert.equal(job[job.indexOf('--folder')+1],'/slot');assert.equal(job[job.indexOf('--title')+1],'Helper');
  assert.deepEqual(JSON.parse(job[job.indexOf('--argv-json')+1]),['herdr-agent','pi','--herdr-title','Helper','--herdr-model','p/m']);
  assert.equal(f.data['task-spaces.open'].tab,'ivm/tb');
});

test('wizard queues exactly the qualified checkout receipt, not a second native tab',async()=>{
  const f=fixture('/slot',{revealSession:true});await f.launch();
  const job=JSON.parse(f.calls[0].args[2]),request=job[job.indexOf('--request-id')+1];
  assert.deepEqual({...f.data['task-spaces.launches'][request]},{space:'ivm/root',tab:'ivm/tb',terminal:'ivm/t1'});
  assert.equal(f.data['task-spaces.open'],undefined);assert.equal(f.runs.length,0);
});

test('wizard native tab has one unique marker and keeps the original chosen name in its receipt',async()=>{
  const f=fixture('/repo',{revealSession:true});await f.launch();
  const [request]=Object.keys(f.data['task-spaces.launches']),job=f.data['task-spaces.launches'][request];
  assert.equal(job.marker,'launch-'+request);assert.equal(job.space,'ivm/root');assert.equal(job.name,'Helper');
  assert.deepEqual(f.runs.map(([k])=>k),['tab.new']);assert.equal(f.runs[0][1].name,job.marker);
});

test('group keeps the original lease identity across the model/title prompt',async()=>{
  const receipt={folder:'/slot',space:'root',task:'root',repo:'/foreign/.git',pool_lease:{id:'old'}};
  const f=fixture('/slot',{},null,{old:receipt});
  f.data['task-spaces.hosts'].ivm.flat_leases={new:{...receipt,pool_lease:{id:'new'}}};
  await f.launch();const args=f.calls[0].args;const job=JSON.parse(args[args.indexOf('--args')+1]);
  assert.ok(job.includes('--if-lease-id'));assert.equal(job[job.indexOf('--if-lease-id')+1],'old');
});

const currentLease={flat:true,folder:'/slot',space:'root',task:'root',pool_lease:{id:'l'}};
const focusPanes=[{tab:'ivm/tb',cwd:'/repo',focused:false},{tab:'ivm/tb',cwd:'/slot/sub',focused:true}];

test('tab-bar plus pins only the focused split checkout in the current Space',async()=>{
  const panes=focusPanes.map(p=>({...p}));const f=fixture(undefined,{},null,{l:currentLease},panes);
  panes[1].cwd='/repo'; // changing focus after opening must not redirect the launch
  assert.equal(f.view.selector.value().folder,'/slot');await f.launch();assert.equal(f.runs.length,0);
  const job=JSON.parse(f.calls[0].args[2]);assert.equal(job[job.indexOf('--if-lease-id')+1],'l');
});

test('the reported focused terminal cwd wins when a pane shows a replacement',()=>{
  const f=fixture(undefined,{},null,{l:currentLease},[{tab:'ivm/tb',pane:'ivm/p',cwd:'/repo'}],{},
    {space:'ivm/root',tab:'ivm/tb',pane:'ivm/p',cwd:'/slot/sub'});
  assert.equal(f.view.selector.value().folder,'/slot');
});

test('explicit Main beats focus; another tab, a prefix collision or a known nested repo cannot claim focus',async()=>{
  const nested={space:'root',folder:'/slot/nested',repo:'/nested/.git'};
  for(const [folder,panes] of [['/repo',focusPanes],[undefined,[{tab:'other',cwd:'/slot',focused:true}]],
      [undefined,[{tab:'ivm/tb',cwd:'/slot-new',focused:true}]],[undefined,[{tab:'ivm/tb',cwd:'/slot/nested/sub',focused:true}]]]) {
    const f=fixture(folder,{},null,{l:currentLease},panes,{nested});await f.launch();
    assert.equal(f.calls.length,0);assert.equal(f.runs[0][1].folder,'/repo');
  }
});

test('main retains native launch in the exact remote Space',async()=>{
  const f=fixture('/repo');await f.launch();assert.equal(f.calls.length,0);
  assert.equal(f.runs[0][0],'tab.new');assert.equal(f.runs[0][1].space,'ivm/root');assert.equal(f.runs[0][1].folder,'/repo');
});

test('uncertain checkout response never falls back or changes argv or request on retry', async()=>{
  const f=fixture('/slot',{title:''},{code:1,stdout:'',stderr:'unavailable'});
  await f.launch();assert.match(f.view.error,/unavailable/);assert.equal(f.runs.length,0);
  await f.launch();assert.equal(f.calls.length,2);assert.deepEqual(f.calls[0],f.calls[1]);
  assert.ok(f.data['task-spaces.open']);
});

test('a validated foreign base opens in the same Space with the selected cwd',async()=>{
  const f=fixture('/foreign/base',{directoryDestination:true},retainedReply({ok:true,folder:'/foreign/base'}));await f.launch();
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].program,'python3');
  assert.equal(f.runs[0][0],'tab.new');assert.equal(f.runs[0][1].space,'ivm/root');
  assert.equal(f.runs[0][1].folder,'/foreign/base');
});

test('a known lease in a different Space must not launch anything',async()=>{
  const f=fixture('/slot/sub',{directoryDestination:true},null,{l:{...currentLease,space:'other'}});
  await f.launch();assert.match(f.view.error,/another Space/);
  assert.equal(f.calls.length+f.runs.length,0);
});

test('a checkout conflict offers both actions and launches in the exact owner',async()=>{
  const lease={...currentLease,space:'owner',task:'owner',repo:'/repo/.git'};
  const f=fixture('/slot/sub',{directoryDestination:true},{code:0,
    stdout:JSON.stringify({task:'owner',space:'owner',folder:'/slot',tab:'tba',terminal:'t1',pool_lease:{id:'l'}})},{l:lease});
  const conflict=f.view.spaceValue().conflict;
  assert.equal(conflict.owner.name,'Review');
  assert.equal(conflict.task.id,'root');
  f.view.chooseConflict('owner',f.cx);
  f.view.selector.agents=[{key:'pi',name:'Pi',run:['herdr-agent','pi']}];
  await f.launch();
  const job=JSON.parse(f.calls[0].args[2]);
  assert.equal(job[job.indexOf('--task')+1],'owner');
  assert.equal(job[job.indexOf('--if-lease-id')+1],'l');
  assert.equal(job[job.indexOf('--cwd')+1],'/slot/sub');
  assert.equal(f.data['task-spaces.open'].id,'ivm/owner');
  assert.deepEqual(f.runs,[]);
});

test('new worktree in the requested Space allocates and launches the chosen agent in one job',async()=>{
  const lease={...currentLease,space:'owner',task:'owner',repo:'/repo/.git'};
  const f=fixture('/slot/sub',{directoryDestination:true,revealSession:true},(_program,args)=>{
    const payload=args[0]==='resolve-directory'?{main:true,repo:'/repo/.git',folder:'/repo'}:
      {flat:true,task:'root',repo:'/repo/.git',space:'root',folder:'/new',tab:'tbb',terminal:'t2',pool_lease:{id:'next'}};
    return {code:0,stdout:JSON.stringify(payload)};
  },{l:lease});
  assert.deepEqual(Array.from(f.view.conflictActions(f.view.spaceValue()),row=>row.id),['allocate','owner']);
  f.view.chooseConflict('allocate',f.cx);
  await f.launch();
  const job=JSON.parse(f.calls[1].args[2]);
  assert.deepEqual(job.slice(0,6),['new-worktree','--repo','/repo','--stay','--task','root']);
  assert.deepEqual(JSON.parse(job[job.indexOf('--argv-json')+1]),['herdr-agent','pi','--herdr-title','Helper','--herdr-model','p/m']);
  const launched=Object.values(f.data['task-spaces.launches'])[0];
  assert.equal(launched.space,'ivm/root');assert.equal(launched.tab,'ivm/tbb');assert.equal(f.runs.length,0);
});

test('a reservation discovered on the host blocks the native directory fallback',async()=>{
  const f=fixture('/slot',{directoryDestination:true},retainedReply({error:'This directory is reserved by a task.'}));
  await f.launch();
  assert.match(f.view.error,/reserved by a task/);
  assert.equal(f.runs.length,0);
});

test('an explicit managed subdirectory sends the exact root, lease and cwd',async()=>{
  const f=fixture('/slot/sub',{directoryDestination:true},{code:0,stdout:JSON.stringify({task:'root',space:'root',folder:'/slot',tab:'tb',terminal:'t1'})},{l:currentLease});
  await f.launch();assert.ok(!f.view.error);
  const job=JSON.parse(f.calls[0].args[2]);
  for(const [flag,value] of [['--folder','/slot'],['--if-lease-id','l'],['--cwd','/slot/sub']])
    assert.equal(job[job.indexOf(flag)+1],value);
  assert.equal(f.runs.length,0);
});

test('legacy assigned native Space retains its exact registered checkout',async()=>{
  const f=fixture('/legacy');f.data['task-spaces.hosts'].ivm.checkouts={legacy:{space:'root',folder:'/legacy'}};
  await f.launch();assert.equal(f.calls.length,0);assert.equal(f.runs[0][1].folder,'/legacy');
});

test('invalid pinned folder never falls back to the root',async()=>{
  const f=fixture('relative');await f.launch();assert.ok(f.view.error);assert.equal(f.calls.length+f.runs.length,0);
});

test('an implicit destination that is known to be another task’s flat checkout does not run natively',async()=>{
  const f=fixture(undefined,{},null,{l:{...currentLease,folder:'/repo',space:'another'}});
  await f.launch();assert.match(f.view.error,/another Space/);
  assert.equal(f.calls.length+f.runs.length,0);
});

const retained={task:'root',space:'old-child',placement_space:'root',folder:'/legacy',repo:'/repo/.git',gitdir:'/repo/.git/worktrees/legacy'};
const retainedIdentity={folder:retained.folder,repo:retained.repo,gitdir:retained.gitdir};
const retainedReply=body=>({code:0,stdout:JSON.stringify(body)});
const retainedFixture=reply=>fixture('/legacy',{},reply,{},[],{},null,{legacy:retained});

test('retained launch verifies exact saved Git identity on its host, then uses its placement Space',async()=>{
  const f=retainedFixture(retainedReply({ok:true,...retainedIdentity,cwd:'/legacy'}));
  await f.launch();assert.equal(f.calls.length,1);assert.equal(f.calls[0].program,'python3');assert.equal(f.calls[0].opts.on,'ivm');
  assert.deepEqual(Array.from(f.calls[0].args),['-c','<validator>','--retained','/legacy','/repo/.git',retained.gitdir,'/legacy']);
  assert.equal(f.runs[0][0],'tab.new');assert.equal(f.runs[0][1].space,'ivm/root');assert.equal(f.runs[0][1].folder,'/legacy');
});

test('retained launch rejects replaced checkout identity and transport failure without a native tab',async()=>{
  for(const reply of [retainedReply({ok:true,...retainedIdentity,gitdir:'/replacement/gitdir',cwd:'/legacy'}),
    {code:1,stdout:''}]) {
    const f=retainedFixture(reply);await f.launch();assert.equal(f.calls.length,1);
    assert.match(f.view.error,/retained checkout/i);assert.equal(f.runs.length,0);
  }
});

test('retained launch does not adopt a replacement registry receipt after opening',async()=>{
  const f=retainedFixture(retainedReply({ok:true,...retainedIdentity,cwd:'/legacy'}));
  f.data['task-spaces.hosts'].ivm.checkouts={legacy:{...retained,gitdir:'/replacement/gitdir'}};
  await f.launch();
  assert.equal(f.calls[0]?.args[5],retained.gitdir);
});

test('a misplaced or leased historical claim does not create an ordinary tab',async()=>{
  for(const extra of [{placement_space:'elsewhere'},{placement_space:'root',pool_lease:{id:'l'}}]) {
    const f=fixture('/legacy');f.data['task-spaces.hosts'].ivm.checkouts={legacy:{task:'root',space:'old-child',folder:'/legacy',...extra}};
    await f.launch();assert.equal(f.runs.length,0);
  }
});

test('a foreign main observed in the selected Space keeps its native launch from checkout plus',async()=>{
  const f=fixture('/foreign',{},null,{},[],{foreign:{space:'root',folder:'/foreign',main:true,repo:'/foreign/.git'}});
  await f.launch();assert.deepEqual(f.calls,[]);assert.equal(f.runs[0][0],'tab.new');
  assert.equal(f.runs[0][1].space,'ivm/root');assert.equal(f.runs[0][1].folder,'/foreign');
});

test('plus respects an observed second repository in the same Space',async()=>{
  const panes=[{tab:'ivm/tb',cwd:'/foreign/src',focused:true}];
  const observed={foreign:{space:'root',folder:'/foreign',main:true,repo:'/foreign/.git'}};
  const f=fixture(undefined,{},null,{},panes,observed);
  assert.equal(f.view.selector.value().folder,'/foreign');
  await f.launch();
  assert.equal(f.runs[0][1].space,'ivm/root');
  assert.equal(f.runs[0][1].folder,'/foreign');
});
