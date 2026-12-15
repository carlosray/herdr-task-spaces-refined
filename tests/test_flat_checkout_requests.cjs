const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const vm=require('node:vm');
const base=join(__dirname,'../mods/better-sidebar-refined');
const src=['views/tree-model.js','git/requests-index.js'].map(p=>readFileSync(join(base,p),'utf8').replace(/^import .*\n/gm,'').replace(/^export /gm,'')).join('\n');
const api=vm.runInNewContext(src+'\n({flatCheckoutGroups,requestPlaces,requestSnapshot,requestSpaceTree,requestMatchesFilter: typeof requestMatchesFilter === "function" ? requestMatchesFilter : null})',
  {prPlaceKey:(m,p)=>JSON.stringify([m,p])});
const plain=x=>JSON.parse(JSON.stringify(x));
const space={id:'task',name:'Task',machine:null,folder:'/main',tabs:[{id:'a'},{id:'b'}]};
const hosts={local:{tasks:{task:{id:'task',folder:'/main',repo:'/main/.git',main:true}},observed:{
  a:{space:'task',folder:'/one',repo:'/main/.git'},b:{space:'task',folder:'/two',repo:'/main/.git'}}}};
const panes=[{tab:'a',pane:'a',terminal:'a',cwd:'/one/sub',branch:'a'}, {tab:'b',pane:'b',terminal:'b',cwd:'/two',branch:'b'}];
const machines=[{name:null,layout:'ready'}];

test('indexes request places and filters each checkout independently inside a single native Space',()=>{
  const places=api.requestPlaces([space],panes,machines,hosts);
  assert.deepEqual(plain(places.map(p=>p.folder).sort()),['/main','/one','/two']);
  const entries=new Map(places.map((p,i)=>[JSON.stringify([null,p.folder]),{branch:p.branch,prs:[{provider:'github',url:'https://github.com/example/repo/pull/'+(i+1),number:i+1,state:'OPEN'}]}]));
  const index=api.requestSnapshot(places,entries,[space]);
  const groups=api.requestSpaceTree(index.spaces,hosts,index.checkoutGroups).filter(x=>x.worktree);
  assert.equal(groups.length,2);
  assert.notEqual(groups[0].id,'task');
  assert.equal(index.requests.filter(pr=>pr.places?.some(p=>p.id===groups[0].id)).length,1);
  assert.equal(index.requests.filter(pr=>pr.places?.some(p=>p.id===groups[1].id)).length,1);
  assert.equal(index.requests.filter(pr=>pr.spaces.some(s=>s.id==='task')).length,3);
  assert.equal(typeof api.requestMatchesFilter,'function','filter must distinguish checkout from Space');
  assert.equal(index.requests.filter(pr=>api.requestMatchesFilter(pr,groups[0])).length,1);
  assert.equal(index.requests.filter(pr=>api.requestMatchesFilter(pr,{spaceIds:['task']})).length,3);
});

test('a verified Main alias indexes the alias main folder and a leased checkout under the real alias Space',()=>{
  const task={id:'legacy',main:false,folder:'/old',repo:'/main/.git',main_space:{space:'alias',folder:'/main',phase:'ready'}};
  const alias={id:'alias',name:'Task',machine:null,folder:'/main',tabs:[{id:'t'}]};
  const state={local:{tasks:{legacy:task},flat_leases:{l:{task:'legacy',space:'alias',folder:'/tree',repo:task.repo,flat:true}}}};
  const places=plain(api.requestPlaces([alias],[{tab:'t',pane:'p',terminal:'a',cwd:'/tree/sub',branch:'work'}],machines,state));
  assert.deepEqual(places.map(p=>p.folder).sort(),['/main','/tree']);
});
