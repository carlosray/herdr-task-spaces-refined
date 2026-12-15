const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const source = readFileSync(join(__dirname, '../mods/task-spaces-refined/main.js'), 'utf8')
  .replace(/^import [^\n]*\n/gm, '').replace('export default ', '');

test('the worktree picker resumes only this task’s saved creation and still offers a new worktree', () => {
  const machines = () => [{ name: 'ivm', layout: 'ready' }];
  const view = vm.runInNewContext(source + '\nnew TaskSpaces()', {
    View: class {}, shared: () => ({}), spaces: () => [], machines,
  });
  const row = (name, owner) => ({ folder: '/repo/' + name, branch: name + '-idle',
    owner: { task: owner, space: name, launch: { phase: 'creating-checkout' } } });
  Object.assign(view, { step: 'add', machine: 'ivm', assignable: [],
    unavailable: [row('pending', 'task'), row('other', 'different')],
    wizardTask: () => ({ id: 'task' }),
  });
  const [pending, other, create] = view.navigationRows();
  assert.equal(pending.label, 'Resume setup for pending');
  assert.equal(pending.disabled, false);
  assert.equal(other.disabled, true);
  assert.equal(create.disabled, false);
  let command, focus;
  view.mutate = (args, _, done) => {
    command = Array.from(args);
    done({ space: 'pending' });
  };
  view.focusResult = id => { focus = id; };
  pending.open({});
  assert.deepEqual(command, ['resume-worktree', '--space', 'pending']);
  assert.equal(focus, 'pending');
  command = undefined;
  other.open({});
  assert.equal(command, undefined);
});

test('the worktree picker distinguishes closed reservations from active assignments', () => {
  const view = vm.runInNewContext(source + '\nnew TaskSpaces()', {View: class {}});
  const state = {tasks: {duty: {name: 'VPC API on-call'}}};
  const task = {id: 'target'};
  const owner = {task:'duty',space:'duty'};
  assert.equal(view.unavailableWorktree({owner,protected:true,owner_state:'closed'},state,task),
    'Reserved for VPC API on-call · Space closed');
  assert.equal(view.unavailableWorktree({owner,owner_state:'open'},state,task),
    'Assigned to VPC API on-call');
  assert.equal(view.unavailableWorktree({owner,owner_state:'unverified'},state,task),
    'Could not verify ownership');
  view.task = () => task;
  view.mutate = () => assert.fail('must not transfer the closed reservation');
  view.selected = {owner,protected:true,owner_state:'closed'};
  view.attach({});
});

function treehouseForm(pool, action) {
  const task = { id: 'task', name: 'Task', folder: '/repo', repo: '/repo/.git' };
  const main = { ...task, main: true, spaces: [] };
  const inventory = [main];
  const state = { tasks: { task }, checkouts: {} };
  const fields = new Set(), buttons = new Map(), commands = [], calls = [];
  const values = {}, closed = [];
  const machines = () => [{ layout: 'ready' }, { name:'ivm', layout:'ready' }];
  const element = () => new Proxy({}, { get: (_, key) => key === 'when'
    ? (condition, add) => { const node = element(); if (condition) add(node); return node; }
    : () => element() });
  const view = vm.runInNewContext(source + '\nnew TaskSpaces()', {
    View: class {}, spaces: () => [], machines,
    shared: key => values[key], setShared: (key, value) => { values[key] = value; },
    closeOverlay: id => closed.push(id), loadingSpinner: element,
    checking: () => false, theme: () => ({}), div: element, v_flex: element, h_flex: element,
    dialogHeader: element, controlState: element, TYPE: {}, SPACE: {}, HEIGHT: {}, RADIUS: {},
    control: (id, label, click, options) => { buttons.set(id, { label, click, ...options }); return element(); },
  });
  let pending, focused;
  const cx = { notify() {}, spawn(fn) { pending = fn(cx); } };
  const input = (id, value = '') => ({ value: () => value, set_value: next => { value = next; }, focus: () => { focused = id; } });
  Object.assign(view, {
    p: {overlay:'wizard'}, machine: null, action, step: 'checkout', inventory: [],
    navigation: { checkout: {}, add: {} },
    base: input('base', task.folder), path: input('path'), branch: input('branch'),
    task: () => task, wizardTask: () => task, state: () => state, saveState() {}, scrollSelection() {},
    focusList(step) { this.step = step; },
    field(id) { fields.add(id); return element(); },
    mutate: args => commands.push(Array.from(args)),
    call: async ([operation, ...args]) => {
      calls.push(operation);
      if (operation === 'worktree-job') return view.job(JSON.parse(args[1]));
      return {
        snapshot: state,
        inventory: { pool, checkouts: inventory },
        'suggest-worktree': pool === 'treehouse' ? { pool, folder: '', branch: '' }
          : { folder: '/new-worktree', branch: 'users/me/suggested' },
      }[operation];
    },
  });
  return { view, cx, fields, buttons, commands, calls, values, closed, machines, state, task, inventory,
    settle: async () => { let prior; do { prior = pending; await prior; } while (prior !== pending); }, focused: () => focused };
}

test('Add requests a managed worktree directly, retries the same job, and queues the exact remote tab', async () => {
  const h = treehouseForm('treehouse', 'create');
  const { view, cx } = h;
  view.machine = 'ivm';
  view.mutate = Object.getPrototypeOf(view).mutate;
  view.job = async args => { h.commands.push(args); throw new Error('Pool unavailable'); };
  view.loadAssignable(cx);
  await h.settle();
  assert.deepEqual(h.calls, ['suggest-worktree', 'worktree-job']);
  assert.equal(view.step, 'checkout');
  assert.equal(view.error, 'Pool unavailable');
  assert.deepEqual(h.closed, []);
  const [request] = h.commands;
  assert.deepEqual(request.slice(0, -1), ['new-worktree', '--task', 'task', '--request-id']);
  view.job = async args => {
    assert.deepEqual(args, request);
    assert.equal(view.busy, true);
    return {flat:true, task:'task', space:'task', tab:'leased-tab', terminal:'t37', folder:'/checkout'};
  };
  view.loadAssignable(cx);
  await h.settle();
  assert.deepEqual(h.calls, ['suggest-worktree', 'worktree-job', 'worktree-job', 'snapshot']);
  assert.deepEqual({...h.values['task-spaces.launches'][request.at(-1)]},{space:'ivm/task',tab:'ivm/leased-tab',terminal:'ivm/t37'});
  assert.deepEqual(h.closed, ['wizard']);
  assert.deepEqual({...h.values['task-spaces.requests']}, {});
});

test('a managed job focuses the freshly published remote Main alias and lists its checkout in that Space', async () => {
  const h=treehouseForm('treehouse','create');
  const {view,cx,task,state}=h;
  Object.assign(task,{main:false,folder:'/linked-legacy'});
  view.machine='ivm';
  view.mutate=Object.getPrototypeOf(view).mutate;
  view.job=async ()=>{
    state.tasks.task={...task,main_space:{phase:'ready',space:'main-alias',folder:'/repo'}};
    state.flat_leases={lease:{task:'task',space:'main-alias',folder:'/new-checkout',repo:task.repo}};
    return {flat:true,task:'task',space:'main-alias',tab:'leased-tab',terminal:'t38',folder:'/new-checkout'};
  };
  view.loadAssignable(cx);
  await h.settle();
  assert.equal(view.error,null);
  assert.deepEqual({...Object.values(h.values['task-spaces.launches'])[0]},{space:'ivm/main-alias',tab:'ivm/leased-tab',terminal:'ivm/t38'});
  assert.deepEqual(h.calls,['suggest-worktree','worktree-job','snapshot']);
  view.wizardTask=()=>state.tasks.task;
  const alias={id:'ivm/main-alias',machine:'ivm',folder:'/repo'};
  const row=view.checkouts([alias]).find(row=>row.folder==='/new-checkout');
  assert.equal(row.id,alias.id);
  assert.equal(row.native,alias);
});

test('Manage requests a managed worktree without an extra picker or branch form', async () => {
  const h = treehouseForm('treehouse', 'manage');
  const { view, cx, buttons, fields } = h;
  view.load(cx);
  await h.settle();
  h.calls.length = 0;
  view.render();
  buttons.get('task-new-toggle').click(cx);
  await h.settle();
  view.render();
  assert.deepEqual(h.calls, []);
  assert.equal(fields.has('task-new-path'), false);
  assert.equal(fields.has('task-new-branch'), false);
  assert.deepEqual(h.commands, [['new-worktree', '--task', 'task']]);
});

test('Manage hides unowned Treehouse candidates but preserves a saved legacy setup', async () => {
  const h = treehouseForm('treehouse','manage');
  const {view, cx, buttons, task, inventory, commands} = h;
  const free = {folder:'/free', repo:task.repo, available:true, spaces:[{space:'unowned'}]};
  const pending = {folder:'/pending', repo:task.repo, spaces:[],
    owner:{task:task.id, space:'pending', launch:{phase:'creating-checkout'}}};
  inventory.push(free,pending);
  view.p.sourceSpace='unowned';
  view.load(cx);
  await h.settle();
  assert.deepEqual(Array.from(view.inventory,row=>row.folder), ['/repo','/pending']);
  assert.notEqual(view.selected,free);
  view.render();
  assert.equal(buttons.has('task-attach'),false);
  view.selected=free;
  view.attach(cx);
  assert.deepEqual(commands,[]);
  view.selected=pending;
  view.render();
  assert.equal(buttons.get('task-attach').label,'Resume worktree setup');
  buttons.get('task-attach').click(cx);
  assert.deepEqual(commands,[['resume-worktree','--space','pending']]);
});

test('Manage still submits the legacy worktree form', async () => {
  const h = treehouseForm(undefined, 'manage');
  const { view, cx, buttons, fields } = h;
  view.load(cx);
  await h.settle();
  view.render();
  buttons.get('task-new-toggle').click(cx);
  await h.settle();
  view.render();
  assert.equal(fields.has('task-new-path'), true);
  assert.equal(buttons.get('task-new-create').disabled, false);
  buttons.get('task-new-create').click(cx);
  assert.deepEqual(h.commands, [['new-worktree', '--task', 'task', '--folder', '/new-worktree', '--branch', 'users/me/suggested']]);
});

test('the manage dialog preserves transfer and detach for a Treehouse lease', () => {
  const h = treehouseForm('treehouse', 'manage');
  const { view, state, task, buttons, commands, cx } = h;
  const claim = { space: 'child', task: 'other', pool_lease: { id: 'lease', holder: 'holder' } };
  state.checkouts['/checkout'] = claim;
  state.tasks.other = { ...task, id: 'other', name: 'Other task' };
  view.space = task.id;
  view.inventoryTreehouse = true;
  view.selected = { folder: '/checkout', owner: claim, owner_state: 'open', spaces: [] };
  view.render();
  assert.equal(buttons.get('task-attach').disabled, false);
  buttons.get('task-attach').click(cx);
  assert.deepEqual(commands, [['transfer', '--space', 'child', '--to', task.id]]);

  view.space = claim.space;
  view.task = () => state.tasks.other;
  view.render();
  assert.equal(buttons.get('task-detach').disabled, false);
  buttons.get('task-detach').click(cx);
  assert.deepEqual(commands[1], ['detach', '--space', 'child']);
});

test('Manage must not transfer a flat checkout by its task root Space', () => {
  const {view, task, buttons, commands, cx} = treehouseForm('treehouse', 'manage');
  view.space = task.id;
  view.selected = {folder:'/checkout', owner:{task:'other', space:'other', flat:true}, owner_state:'open', spaces:[]};
  view.render();
  assert.equal(buttons.get('task-attach').disabled, true);
  view.attach(cx);
  assert.deepEqual(commands, []);
});

test('flat groups share a native Space but keep their explicit folder and wizard origin', () => {
  const root = {id:'task', folder:'/repo', repo:'/repo/.git'};
  const native = [{id:'ivm/task', machine:'ivm', folder:'/repo'}];
  const state = {tasks:{task:root}, flat_leases:{
    a:{task:'task', space:'task', folder:'/a', repo:root.repo},
    b:{task:'task', space:'task', folder:'/b', repo:root.repo},
    other:{task:'other', space:'other', folder:'/other', repo:root.repo},
  }};
  const input = {on() {}};
  const overlays = [];
  const view = vm.runInNewContext(source + '\nnew TaskSpaces()', {
    View:class {}, props:()=>null, checking:()=>false, spaces:()=>native, focused:()=>({space:'ivm/task'}),
    InputState:{new:()=>input}, ScrollHandle:{new:()=>({})}, trackInputFocus(){},
    machines:()=>[{name:'ivm', layout:'ready'}], shared:()=>({ivm:state}),
    openOverlay:overlay=>overlays.push(overlay), closeOverlay(){},
  });
  const cx = {focus_handle:()=>({focus(){}}), notify(){}};
  view.init({entry:'worktree', space:'ivm/task', folder:'/b'},cx);
  const opened = overlays.at(-1).props;
  assert.deepEqual([opened.space, opened.folder, opened.strictSpace, opened.fixedSpace], ['ivm/task','/b',true,true]);
  assert.deepEqual([opened.returnContext.step, opened.returnContext.taskSpace, opened.returnContext.folder],
    ['checkout','ivm/task','/b']);
  Object.assign(view,{step:'checkout', taskSpace:'ivm/task', p:opened.returnContext, launcherOpening:false});
  const rows = view.navigationRows();
  assert.deepEqual(Array.from(rows.slice(0, 3), row => row.tooltip), ['/repo','/a','/b']);
  assert.equal(new Set(rows.map(row=>row.id)).size, rows.length);
  assert.equal(view.selectedRow(rows).tooltip, '/b');
  rows.find(row=>row.tooltip==='/a').open(cx);
  assert.deepEqual([overlays.at(-1).props.space, overlays.at(-1).props.folder], ['ivm/task','/a']);
});

test('selecting a retained checkout restores only its real root and keeps the checkout as cwd', () => {
  const root = {id:'task', folder:'/repo', repo:'/repo/.git', main:true};
  const native = [];
  const state = {tasks:{task:root}, flat_leases:{retained:{task:'task', space:'task', folder:'/retained', repo:root.repo}}};
  const calls = [], overlays = [];
  const view = vm.runInNewContext(source + '\nnew TaskSpaces()', {
    View:class {}, spaces:()=>native, machines:()=>[{layout:'ready'}], shared:()=>({local:state}),
    openOverlay:overlay=>overlays.push(overlay), closeOverlay(){},
  });
  Object.assign(view,{machine:null, p:{}, focusList(step) { this.step=step; }, mutate(args,cx,done) {
    calls.push(Array.from(args));
    native.push({id:'task', folder:'/repo'});
    done({task:'task',space:'task',folder:'/repo'},cx);
  }});
  const cx={notify(){}};
  view.chooseTask('task',null,cx);
  assert.deepEqual(calls, []);
  const rows=view.navigationRows();
  assert.equal(rows.find(row=>row.tooltip==='/repo').disabled,false);
  const retained=rows.find(row=>row.tooltip==='/retained');
  assert.equal(retained.disabled,false);
  retained.open(cx);
  assert.deepEqual(calls,[['ensure-root','--task','task']]);
  assert.deepEqual([overlays[0].props.space,overlays[0].props.folder],['task','/retained']);
});

test('snapshot and observe accept registry versions 1, 2 and 3 but reject an unknown version', async () => {
  let version;
  const view = vm.runInNewContext(source + '\nnew TaskSpaces()', {
    View:class {}, exec:async ()=>({code:0, stdout:JSON.stringify({version})}),
  });
  for(const args of [['snapshot'], ['observe','--complete','--json','[]']]) {
    for(version of [1,2,3])assert.equal((await view.call(args)).version,version);
    version=4;
    await assert.rejects(view.call(args),/unsupported registry version/);
  }
});

test('sync observes split pane cwds and periodically resends complete observations for flat leases', async () => {
  const state = {local:{flat_leases:{leased:{}}}, ivm:{flat_leases:{remote:{}}}, offline:{flat_leases:{c:{}}}};
  const native = [{id:'task', folder:'/repo', named:true, tabs:[{id:'tab'}]},
    {id:'ivm/task', machine:'ivm', folder:'/repo', named:true, tabs:[{id:'ivm/tab'}]}];
  const paneList = [{tab:'tab',cwd:'/a/src'}, {tab:'tab',cwd:'/b'}, {tab:'ivm/tab',cwd:'/remote'}];
  const focus = [], values = {'task-spaces.hosts':state, 'task-spaces.open':{id:'ivm/task',tab:'ivm/new-tab'}};
  const view = vm.runInNewContext(source + '\nnew TaskSpaces()', {
    View:class {}, spaces:()=>native, panes:()=>paneList,
    shared:key=>values[key], setShared:(key,value)=>{values[key]=value;},
    run:(operation,{id})=>focus.push([operation,id]),
    machines:()=>[{layout:'ready'}, {name:'ivm',layout:'ready'}, {name:'offline',layout:'offline'}],
  });
  const calls = [];
  Object.assign(view, {observed:{}, closeRetryAfter:{}, knownHosts:new Set(['ivm']), restoreMissingRoots(){},
    call:async (args,machine)=>{ calls.push([machine, ...args]); return state[machine??'local']; }});
  const cx = {spawn:fn=>{cx.pending=fn(cx);}};
  view.sync(cx);
  await cx.pending;
  assert.deepEqual(calls.map(call=>call.slice(0,4)), [[null,'observe','--complete','--json'], ['ivm','observe','--complete','--json']]);
  assert.deepEqual(JSON.parse(calls[0][4]).map(row=>row.folder), ['/repo','/a/src','/b']);
  assert.deepEqual(JSON.parse(calls[1][4]).map(row=>row.folder), ['/repo','/remote']);
  calls.length=0;
  view.sync(cx);
  await cx.pending;
  assert.deepEqual(calls, [[null,'snapshot'],['ivm','snapshot']]);
  assert.deepEqual(focus, []);
  native[1].tabs.push({id:'ivm/new-tab'});
  view.closeRetryAfter.local=0;
  calls.length=0;
  view.sync(cx);
  await cx.pending;
  assert.deepEqual(calls.map(call=>call.slice(0,2)), [[null,'observe'],['ivm','snapshot']]);
  assert.deepEqual(focus, [['space.select','ivm/task'],['tab.select','ivm/new-tab']]);
  assert.equal(values['task-spaces.open'], null);
});
