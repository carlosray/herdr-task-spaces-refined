const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const hostIcons = readFileSync(join(__dirname, '../mods/task-spaces-refined/host-icons.js'), 'utf8').replace(/^export /gm, '');

const source = readFileSync(join(__dirname, '../mods/task-spaces-refined/main.js'), 'utf8')
  .replace(/^import [^\n]*\n/gm, '').replace('export default ', '');

function fixtures(ui = {}) {
  const local = '/home/me/project';
  const record = {main: true, folder: local};
  const hosts = [{name: null, layout: 'ready'}, {name: 'ivm', layout: 'ready'}];
  const values = {
    'task-spaces.hosts': {
      local: {tasks: {open: record}, observed: {known: record}},
      ivm: {tasks: {remote: record}},
    },
  };
  const persisted = new Map();
  const makeView = () => {
    const view = vm.runInNewContext(hostIcons + '\n' + source + '\nnew TaskSpaces()', {
      View: class {}, spaces: () => [], machines: () => hosts,
      shared: key => values[key], setShared: (key, value) => { values[key] = value; },
      localStorage: {getItem: key => persisted.get(key), setItem: (key, value) => persisted.set(key,value)}, ...ui,
    });
    Object.assign(view, {step: 'destination', p: {}, navigation: {destination: {}}});
    return view;
  };
  return {local, values, makeView, notify() {}};
}

test('hiding a directory is persistent, host-specific, and leaves discovery intact', () => {
  const f = fixtures();
  const view = f.makeView();
  const before = JSON.stringify(f.values['task-spaces.hosts']);
  const rows = view.navigationRows();
  assert.equal(rows.length, 3);
  assert.equal(typeof rows[0].hide, 'function');
  rows[0].hide(f);
  assert.deepEqual(Array.from(f.makeView().navigationRows(), row => row.detail),
    ['IVM · ' + f.local, undefined]);
  assert.equal(JSON.stringify(f.values['task-spaces.hosts']), before);
});

test('manually selecting an alternate spelling restores the resolved directory', async () => {
  const f = fixtures();
  const view = f.makeView();
  view.navigationRows()[0].hide(f);
  view.step = 'directory';
  view.machine = null;
  view.sessionFolder = {value: () => f.local + '/.'};
  view.call = async () => ({folder: f.local});
  let chosen;
  view.beginTask = row => { chosen = row; };
  let completion;
  view.continueDirectory({notify() {}, spawn(fn) { completion = fn(f); }});
  await completion;
  assert.equal(chosen.folder, f.local);
  assert.equal(f.makeView().navigationRows().length, 3);
});

test('Delete hides the selected directory without opening any row', () => {
  const f = fixtures();
  const view = f.makeView();
  view.beginTask = () => assert.fail('hide must not open the task form');
  view.creationKey({keystroke: 'backspace'}, {notify() {}, stop_propagation() {}});
  const rows = view.navigationRows();
  assert.equal(rows.length, 2);
  assert.equal(view.selectedRow(rows).detail, 'IVM · ' + f.local);
});

test('new Space preselects the most recent folder on the active host', () => {
  const f = fixtures({spaces: () => [{id: 'open', machine: null, folder: '/home/me/project'}]});
  const view = f.makeView();
  view.action = 'create';
  view.focusedSpace = 'open';
  view.machine = null;
  const recent = {folder: '/home/me/recent', machine: null};
  const remote = {folder: '/home/me/remote-most-recent', machine: 'ivm'};
  for (const row of [recent, remote])
    view.updatePickerState(JSON.stringify([row.machine, row.folder]), false, row);
  assert.equal(view.selectedRow(view.navigationRows()).tooltip, recent.folder);

  view.p.folder = f.local;
  assert.equal(view.selectedRow(view.navigationRows()).tooltip, f.local);
  view.picker = 'session';
  assert.equal(view.selectedRow(view.navigationRows()).tooltip, f.local);
});

test('the hover action consumes the click and hides the row without selecting it', () => {
  const element = () => {
    const data = {children: [], handlers: {}};
    const node = new Proxy(data, {get(target, key) {
      if (key in target) return target[key];
      return (...args) => {
        if (key === 'child') data.children.push(args[0]);
        if (key === 'when' && args[0]) args[1](node);
        if (key.startsWith('on_')) data.handlers[key] = args.at(-1);
        return node;
      };
    }});
    return node;
  };
  const f = fixtures({
    theme: () => ({}), div: element, h_flex: element, v_flex: element, svg: element,
    dialogIcon: element, iconControl: element, controlState: row => row,
    TYPE: {}, HEIGHT: {}, RADIUS: {}, SPACE: {}, ICON_SIZE: {},
  });
  const view = f.makeView();
  const row = view.navigationRows()[0];
  const render = () => view.entryRow(row.id, row.label, row.detail,
    () => assert.fail('hide must not open the task form'), row);
  const first = render();
  assert.equal(first.children.at(-1).handlers.on_click, undefined);
  first.handlers.on_hover(true, f);
  const action = render().children.at(-1);
  let stop = 0;
  action.handlers.on_click({}, {...f, stop_propagation() { stop++; }});
  assert.equal(stop, 1);
  assert.equal(view.navigationRows().some(item => item.id === row.id), false);
});

test('explicit paths populate durable recents by host and picker type', async () => {
  const f=fixtures(), view=f.makeView();
  const repo={folder:'/external/main',repo:'/external/git-storage',gitdir:'/external/git-storage',main:true};
  view.picker='repository';view.step='directory';view.machine='ivm';
  view.sessionFolder={value:()=>'/external/main/sub'};
  view.wizardTask=()=>({id:'t',repo:null});
  view.call=async (args,on)=>{
    assert.deepEqual(Array.from(args),['resolve-directory','--folder','/external/main/sub']);assert.equal(on,'ivm');
    return repo;
  };
  let completion, requested;
  view.requestManagedWorktree=(task,cx,main)=>{requested=[task.id,main];};
  view.continueDirectory({notify(){},spawn(fn){completion=fn(f);}});
  await completion;
  assert.deepEqual(requested,['t',repo.folder]);
  const reopened=f.makeView();reopened.picker='repository';reopened.machine='ivm';
  assert.equal(reopened.navigationRows()[0].tooltip,repo.folder);
  reopened.machine=null;
  assert.ok(!reopened.navigationRows().some(r=>r.tooltip===repo.folder));
  reopened.machine='ivm';reopened.picker='session';
  assert.ok(!reopened.navigationRows().some(r=>r.tooltip===repo.folder));
});

test('alternate worktree creation passes canonical main only when another repository was selected', () => {
  const f=fixtures(),view=f.makeView();view.machine=null;
  const task={id:'r',repo:'/default/.git'};
  const jobs=[];view.mutate=args=>jobs.push(Array.from(args));
  view.requestManagedWorktree(task,f);
  view.requestManagedWorktree(task,f,'/another/main');
  view.requestManagedWorktree({...task,repo:null},f,'/another/main');
  assert.deepEqual(jobs,[['new-worktree','--task','r'],
    ['new-worktree','--task','r','--repo','/another/main'],['new-worktree','--task','r','--repo','/another/main']]);
});

test('v3 task roots can show foreign repo flat leases even without a default repo', () => {
  const view=fixtures().makeView();
  const task={id:'t',folder:'/home/me/scratch',repo:null};
  const receipt={task:'t',space:'t',repo:'/another/.git',folder:'/checkout',pool_lease:{id:'lease'}};
  assert.equal(view.flatCheckouts(task,{flat_leases:{lease:receipt}})[0],receipt);
});

test('snapshot accepts old and multi-repository registry versions',async()=>{
  let version=1;
  const view=fixtures({exec:async()=>({code:0,stdout:JSON.stringify({version})})}).makeView();
  for(version of [1,2,3])assert.equal((await view.call(['snapshot'])).version,version);
  version=4;
  await assert.rejects(view.call(['snapshot']),/unsupported registry version/);
});

test('a repo recent that changed Git identity is rejected without allocating',async()=>{
  const view=fixtures().makeView();view.picker='repository';view.machine=null;
  view.call=async()=>({folder:'/other/main',repo:'/moved/.git',main:true});
  view.requestManagedWorktree=()=>assert.fail('must not allocate a changed remote recent');
  let completion;
  view.chooseDirectory({folder:'/old/main',machine:null,repo:'/old/.git'},
    {notify(){},spawn(fn){completion=fn(this);}});
  await completion;assert.match(view.error,/main checkout/);
});

test('Change directory resolves on the selected Space host and retains an exact foreign cwd',async()=>{
  const f=fixtures(),view=f.makeView();view.picker='session';view.machine='ivm';view.space='ivm/task';
  view.call=async(args,machine)=>{
    assert.equal(machine,'ivm');assert.deepEqual(Array.from(args),['resolve-directory','--folder','~/another/sub']);
    return {main:true,folder:'/another',repo:'/another/.git',cwd:'/another/sub'};
  };
  const openings=[];view.openExisting=(id,p)=>openings.push([id,p.folder,p.directoryDestination]);
  let completion;
  view.resolveChoice('~/another/sub','ivm',{notify(){},spawn(fn){completion=fn(this);}},'directory');
  await completion;assert.deepEqual(openings,[['ivm/task','/another/sub',true]]);
});

test('the contextual row is selected and scrolled before Enter; arrows change that row',()=>{
  const f=fixtures({spaces:()=>[{id:'ivm/open',machine:'ivm',folder:'/home/me/project'}]});
  const view=f.makeView();view.focusedSpace='ivm/open';
  const scrolled=[],opened=[];
  view.navigation.destination.scroll={scroll_to_item:i=>scrolled.push(i)};
  view.beginTask=target=>opened.push(target.machine);
  const cx={notify(){},stop_propagation(){}};
  view.scrollSelection();assert.equal(view.selectedRow(view.navigationRows()).detail,'IVM · '+f.local);
  view.creationKey({keystroke:'up'},cx);view.creationKey({keystroke:'enter'},cx);
  assert.deepEqual(scrolled,[1,0]);assert.deepEqual(opened,[null]);
});

test('the checkout list shows a migrated unmanaged claim in its current native Space',()=>{
  const f=fixtures();const view=f.makeView();view.machine=null;view.taskSpace='root';
  const task={id:'root',folder:'/main',repo:'/main/.git',main:true};
  f.values['task-spaces.hosts'].local={tasks:{root:task},checkouts:{claim:{task:'root',space:'old',placement_space:'root',folder:'/legacy'}}};
  const native={id:'root',folder:'/main'};
  const row=view.checkouts([native]).find(row=>row.folder==='/legacy');
  assert.equal(row.id,'root');assert.equal(row.native,native);
});

test('directory icons follow each host preference and default to local or remote device', () => {
  const f = fixtures();
  const view = f.makeView();
  const iconFor = host => view.navigationRows().find(row => row.detail?.startsWith(host)).icon?.split('/').at(-1);
  assert.equal(iconFor('Local'), 'monitor.svg');
  assert.equal(iconFor('IVM'), 'server.svg');
  f.values['better-sidebar.host-marks'] = {ivm: 'satellite', local: 'none'};
  assert.equal(iconFor('IVM'), 'host-satellite.svg');
  assert.equal(iconFor('Local'),undefined);
  for(const [mark,file] of [['mono','host-dot.svg'],['ring','host-ring.svg']]){
    f.values['better-sidebar.host-marks']={local:mark};
    assert.equal(iconFor('Local'),file);
  }

});
