const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const code = readFileSync(join(__dirname, '../mods/better-sidebar-refined/views/tree-model.js'), 'utf8').replace(/^export /gm, '');
const api = vm.runInNewContext(code + '\n({ taskRows, flatCheckoutGroups: typeof flatCheckoutGroups === "function" ? flatCheckoutGroups : null })');
const plain = value => JSON.parse(JSON.stringify(value));
const task = {id:'task', folder:'/main', repo:'/main/.git', main:true};
const space = {id:'task', machine:null, tabs:[{id:'split'}, {id:'shell'}]};
const hosts = {local:{tasks:{task}, observed:{
  root:{space:'task',folder:'/main',repo:'/main/.git',main:true},
  a:{space:'task',folder:'/pool/a',repo:'/main/.git',main:false},
}, flat_leases:{lease:{task:'task',space:'task',folder:'/pool/b',repo:'/main/.git',flat:true}}}};
const panes = [
  {tab:'split',pane:'pa',terminal:'a',cwd:'/pool/a/src',branch:'feature'},
  {tab:'split',pane:'pb',terminal:'b',cwd:'/pool/b/sub'},
  {tab:'shell',pane:'ps',terminal:'s',cwd:'/pool/a'},
];
const agents = [{address:'a',tab:'split',pane:'pa',space:'task'},{address:'b',tab:'split',pane:'pb',space:'task'}];

test('groups split agents by exact pane checkout and keeps a lease without an agent', () => {
  assert.equal(typeof api.flatCheckoutGroups, 'function', 'checkout grouping must exist');
  const groups = plain(api.flatCheckoutGroups(space, hosts, panes, agents));
  assert.deepEqual(groups.map(g => [g.folder,g.agents.map(a=>a.address)]), [
    ['/pool/a',['a']], ['/pool/b',['b']],
  ]);
});

test('keeps unresolved agents visible until same-host canonical observations arrive', () => {
  assert.equal(typeof api.flatCheckoutGroups, 'function', 'checkout grouping must exist');
  const early = {local:{tasks:{task},observed:{}}};
  const result = plain(api.flatCheckoutGroups(space,early,panes,agents));
  assert.deepEqual(result.map(g=>g.folder), ['/pool/a/src','/pool/b/sub','/pool/a']);
  assert.ok(result.every(g=>!g.known && !g.repo));
  assert.deepEqual(result.flatMap(g=>g.agents.map(a=>a.address)), ['a','b']);
  const late = plain(api.flatCheckoutGroups(space,hosts,panes,agents));
  assert.deepEqual(late.flatMap(g=>g.agents.map(a=>a.address)), ['a','b']);
});

test('uses only records for the current host and real task, and keeps shell-only groups', () => {
  assert.equal(typeof api.flatCheckoutGroups, 'function', 'checkout grouping must exist');
  const remote = {id:'ivm/task',machine:'ivm',tabs:[{id:'shell'}]};
  const states={...hosts,ivm:{tasks:{task},observed:{remote:{space:'task',folder:'/pool/a',repo:'/main/.git',main:false}}}};
  const result=plain(api.flatCheckoutGroups(remote,states,[{tab:'shell',pane:'p',terminal:'ivm/s',cwd:'/pool/a/x'}],[]));
  assert.deepEqual(result.map(g=>[g.folder,g.agents.length]),[['/pool/a',0]]);
});

test('does not group legacy child Spaces', () => {
  assert.equal(typeof api.flatCheckoutGroups, 'function', 'checkout grouping must exist');
  const state={local:{...hosts.local,checkouts:{child:{space:'child',task:'task',folder:'/pool/a'}}}};
  assert.deepEqual(plain(api.flatCheckoutGroups({id:'child',machine:null,tabs:space.tabs},state,panes,agents)),[]);
});

test('groups the verified Main alias using its owner and never duplicates the old linked root', () => {
  const root={id:'legacy',main:false,folder:'/old',repo:'/main/.git',main_space:{space:'alias',folder:'/main',phase:'ready'}};
  const state={ivm:{tasks:{legacy:root},observed:{
    main:{space:'alias',folder:'/main',repo:root.repo},
    old:{space:'alias',folder:'/old',repo:root.repo},
    fresh:{space:'alias',folder:'/new',repo:root.repo},
  },flat_leases:{x:{task:'legacy',space:'alias',folder:'/lease',repo:root.repo,flat:true}}}};
  const alias={id:'ivm/alias',machine:'ivm',folder:'/main',tabs:[{id:'split'}]};
  const ps=[{tab:'split',pane:'one',terminal:'ivm/a',cwd:'/new/src'},
    {tab:'split',pane:'two',terminal:'ivm/b',cwd:'/lease'}];
  const as=[{address:'ivm/a',space:'ivm/alias',pane:'one',tab:'split'},
    {address:'ivm/b',space:'ivm/alias',pane:'two',tab:'split'}];
  const groups=plain(api.flatCheckoutGroups(alias,state,ps,as));
  assert.deepEqual(groups.map(g=>[g.folder,g.space,g.agents.map(a=>a.address)]),[
    ['/new','ivm/alias',['ivm/a']], ['/lease','ivm/alias',['ivm/b']]]);
  const old={id:'ivm/legacy',machine:'ivm',folder:'/old',name:'Task',tabs:[]};
  assert.deepEqual(plain(api.flatCheckoutGroups(old,state,ps,as)),[]);
  const rows=plain(api.taskRows([{w:alias,i:0},{w:old,i:1}],state,new Set()));
  assert.deepEqual(rows.map(r=>r.w.id),['ivm/alias','ivm/legacy']);
  assert.equal(rows[0].w.folder,'/main');
  assert.equal(rows[1].w.folder,'/old');
});

test('does not trust a pending, mismatched or ambiguous alias', () => {
  const root={id:'legacy',main:false,folder:'/old',repo:'/main/.git',main_space:{space:'alias',folder:'/main',phase:'ready'}};
  const alias={id:'alias',machine:null,folder:'/main',tabs:[]};
  const record={space:'alias',folder:'/new',repo:root.repo};
  const make=tasks=>({local:{tasks,observed:{record}}});
  assert.deepEqual(plain(api.flatCheckoutGroups(alias,make({legacy:{...root,main_space:{...root.main_space,phase:'pending'}}}),[],[])),[]);
  assert.deepEqual(plain(api.flatCheckoutGroups({...alias,folder:'/wrong'},make({legacy:root}),[],[])),[]);
  assert.deepEqual(plain(api.flatCheckoutGroups(alias,make({legacy:root,other:{...root,id:'other'}}),[],[])),[]);
});
