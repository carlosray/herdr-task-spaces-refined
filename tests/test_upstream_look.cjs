const { test } = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const titleSource = readFileSync(join(__dirname,'../design/session-title.js'),'utf8').replace(/^export /gm,'');
const hostIcons = readFileSync(join(__dirname, '../mods/better-sidebar-refined/host-icons.js'), 'utf8').replace(/^export /gm, '');

function read(file, expression, env = {}) {
  const path = join(__dirname, '..', file);
  assert.ok(existsSync(path), `Missing ${file}`);
  const source = readFileSync(path, 'utf8').replace(/^import [\s\S]*?;\n/gm, '').replace(/^export (?:default )?/gm, '');
  return vm.runInNewContext(titleSource + (file.endsWith('/host-icons.js') ? '' : hostIcons) + '\n' + source + '\n' + expression, env);
}

const plain = value => JSON.parse(JSON.stringify(value));

test('only independent native options remain and both pane frames use the same gap',()=>{
  const layout=JSON.parse(readFileSync(join(__dirname,'../layouts/task-spaces-refined.json'),'utf8'));
  const opts=layout.options;
  assert.deepEqual(Object.keys(opts),['pane_gaps','sidebar_button']);
  assert.deepEqual(opts.sidebar_button.choices.map(c=>c.value),['rail','hide']);
  assert.equal(opts.pane_gaps.default,'8');
  const stack=layout.children[1].children.find(node=>node.id==='work-body').children[0];
  for(const frame of ['main','workspace-split']){
    assert.equal(stack.children.find(node=>node.id===frame).content.pane.gap,8);
    for(const [choice,gap] of [['off',0],['4',4],['12',12]])
      assert.equal(opts.pane_gaps.set[choice][frame].content.pane.gap,gap);
  }
});

test('one host mark controls picker and sidebar regardless of stale color preferences',()=>{
  let marks;
  const ui=read('mods/better-sidebar-refined/views/ui.js','({spaceMark,hasSpaceMarker,spaceTitleInset,hostMarkIcon})',{
    shared:()=>marks,herdr:{layoutOptions:()=>({space_marks:'color'})},
  });
  assert.equal(ui.spaceMark(null),'host');
  assert.equal(ui.spaceMark('remote'),'server');
  for(const mark of ['glyph','mono','ring','monitor','satellite','none']){
    marks={local:mark};
    assert.equal(ui.spaceMark(null),mark);
    assert.equal(ui.hasSpaceMarker(null),mark!=='none');
    assert.equal(ui.spaceTitleInset(null),mark==='none'?17:40);
    assert.equal(Boolean(ui.hostMarkIcon(mark,null)),mark!=='none');
  }
});

test('a keyboard-focused Space row keeps its name when no marker is drawn', () => {
  function element() {
    const props = {};
    const el = new Proxy(props, { get(_, key) {
      if (key === 'props') return props;
      if (key === 'when') return (condition, apply) => condition ? (apply(el) ?? el) : el;
      return value => { props[key] = value; return el; };
    }});
    return el;
  }
  const Spaces = read('mods/better-sidebar-refined/views/spaces.js', 'Spaces', {
    div: element,
    v_flex: element,
    h_flex: element,
    hasSpaceMarker:()=>false,spaceTitleInset:()=>17,
    spaceContext: () => ({ location: '' }),
    onActivateKey: action => action,
    ROW_END: { padding: 8 },
    HEIGHT: { row: 36, rowTwo: 52 },
  });
  const view = Object.assign(new Spaces(), { refinedChrome: true, rowTitle: () => element() });
  const space = { id: 'task', name: 'Feature', active: false };
  const row = Spaces.prototype.row.call(view, {
    w: space, i: 0, g: null, tree: null, virtual: true, members: ['task'], paint: null,
  }, {}, [], {}, false, {});
  assert.equal(row.props.accessibility_label, 'Feature');
});

test('hide and rail can be reversed and restore the sidebar width', () => {
  const sidebar = {id:'sidebar',size:{px:326}};
  const root = {children:[sidebar]};
  const actions = [], store = {};
  let mode = 'hide';
  const { toggleSidebar, showSidebar } = read('mods/better-sidebar-refined/views/sidebar-visibility.js',
    '({toggleSidebar, showSidebar})', {
      layout: () => root, findNode: () => sidebar, window: () => ({platform:'macos',titlebar:'none'}),
      herdr:{layoutOptions: () => ({sidebar_button:mode})}, shared:k=>store[k], setShared:(k,v)=>store[k]=v,
      run:(command,args)=>actions.push([command,args]),
    });
  toggleSidebar();
  assert.deepEqual(plain(actions), [['layout.hide',{id:'sidebar'}]]);
  assert.equal(store['sidebar.width'],326);
  actions.length=0; sidebar.hidden=true; showSidebar();
  assert.deepEqual(plain(actions), [['layout.show',{id:'sidebar'}]]);
  actions.length=0; sidebar.hidden=false; mode='rail'; toggleSidebar();
  assert.deepEqual(plain(actions), [['layout.resize',{id:'sidebar',px:76}]]);
  actions.length=0; sidebar.size.px=76; toggleSidebar();
  assert.deepEqual(plain(actions), [['layout.resize',{id:'sidebar',px:326}]]);
});

test('helper folds survive view reloads and yield to needs-input status', () => {
  const values = new Map();
  const { Agents, helperChoices } = read('mods/better-sidebar-refined/views/agents.js',
    '({Agents, helperChoices})', {
      localStorage: {getItem: key => values.get(key), setItem:(key, value) => values.set(key, value)},
      displayStatus: status => status,
    });
  const a = {address:'ivm/t1'};
  const view = {helpersFolded:true, terminalByAddress:new Map([[a.address, {created_ms:123}]])};
  const subs = [{t:{address:'ivm/t2', status:'working'}}];
  const agents = new Agents();
  agents.listed = new Map();
  assert.equal(agents.helperState(a, subs, view).folded, true);
  agents.toggleHelpers(agents.helperState(a, subs, view), {notify(){}});
  view.helperChoices = helperChoices();
  const reloaded = new Agents();
  reloaded.listed = new Map();
  assert.equal(reloaded.helperState(a, subs, view).folded, false);
  agents.toggleHelpers(agents.helperState(a, subs, view), {notify(){}});
  view.helperChoices = helperChoices();
  subs[0].t.status = 'blocked';
  const state = agents.helperState(a, subs, view);
  assert.equal(state.forced, true);
  assert.equal(state.folded, false);
  subs[0].t.status = 'working';
  assert.equal(agents.helperState(a, subs, view).folded, true);
});

test('shell tabs stop using stale agent labels while custom tab names persist', () => {
  const bars = read('mods/better-tabs-refined/views/tab-bar.js', 'tabBarMethods');
  const tab = {id:'tab', name:'Fish', named:false};
  const pane = {tab:'tab', terminal:'t1', program:{key:'fish', shell:true}};
  const terminals = new Map([['t1', {labels:{'session.title':'Old agent'}}]]);
  assert.equal(bars.tabLabel(tab, [pane], terminals), 'Fish');
  assert.equal(bars.tabLabel({...tab, named:true, name:'Scratch'}, [pane], terminals), 'Scratch');
  assert.equal(bars.tabLabel(tab, [{...pane, program:{agent:true}}], terminals), 'Old agent');
});

test('all host icons are packaged and each registered host gets the same dropdown', () => {
  const catalog = 'mods/better-sidebar-refined/host-icons.js';
  const tools = read(catalog, '({ HOST_MARK_CHOICES, hostMarkIcon })');
  const icons = Object.keys(tools.HOST_MARK_CHOICES).filter(mark => mark !== 'host' && tools.hostMarkIcon(mark));
  assert.equal(icons.length, 32);
  const assets = icons.map(mark => tools.hostMarkIcon(mark));
  assert.equal(new Set(assets).size, icons.length);
  for (const asset of assets) assert.ok(existsSync(join(__dirname, '..', asset)), asset);
  for (const mod of ['task-spaces-refined', 'better-config-refined'])
    assert.equal(readFileSync(join(__dirname, '../mods', mod, 'host-icons.js'), 'utf8').replace(/^export /gm, ''), hostIcons);

  const hosts = [{ name: null }, { name: 'ivm' }];
  const store = { 'better-sidebar.host-marks': { ivm: 'satellite', local: 'glyph' } };
  const dropdowns = new Map();
  const element = () => {
    const node = new Proxy({}, {get: () => () => node});
    return node;
  };
  const view = read('mods/better-config-refined/main.js', 'new BetterConfig()', {
    View: class {}, v_flex: element, h_flex: element, div: element,
    ...require("./workspace-style.cjs"), layouts: () => [],
    SPACE:{card:12}, TYPE:{control:12,title:15}, machines: () => hosts, shared: key => store[key], setShared: (key, value) => { store[key] = value; },
  });
  view.segments = view.button = element;
  view.dropdown = (_t, id, label, choices, selected, pick) => {
    dropdowns.set(id, {label, choices, selected, pick});
    return element();
  };
  view.sidebarPage({});
  assert.deepEqual([...dropdowns.keys()], ['bc-host-mark-local', 'bc-host-mark-ivm']);
  assert.equal(dropdowns.get('bc-host-mark-local').selected, 'glyph');
  hosts.push({name: 'build', connected: false});
  view.sidebarPage({});
  const added = dropdowns.get('bc-host-mark-build');
  assert.equal(added.label, 'Space icon for build');
  assert.equal(added.selected, 'server');
  assert.deepEqual(Object.keys(added.choices), Object.keys(dropdowns.get('bc-host-mark-local').choices));
  added.pick('cloud', {notify(){}});
  assert.deepEqual(plain(store['better-sidebar.host-marks']), {ivm:'satellite', local:'glyph', build:'cloud'});
  assert.ok(!Object.hasOwn(added.choices,'inherit'));
});

test('the terminal reaches the bottom and background services remain mounted exactly once',()=>{
  for (const style of ['glass','islands','refined']) {
    const layout=JSON.parse(readFileSync(join(__dirname,'../layouts/task-spaces-'+style+'.json'),'utf8'));
    const work=layout.children.find(n=>n.id==='work');
    assert.deepEqual(work.children.map(n=>n.id),['tabs-row','work-body']);
    const [bar,body]=work.children;
    for(const id of ['status','session-hub-service','task-spaces-service','merge-requests-service','panel-toggle']){
      const services=bar.children.filter(n=>n.id===id);
      assert.equal(services.length,1);
      assert.equal(services[0].size.px,1);
    }
    const panes=body.children[0].children.filter(n=>n.content.pane);
    for(const pane of panes)assert.notEqual(pane.content.pane.header?.position,'bottom');
    if(style==='glass')assert.equal(panes.find(n=>n.id==='main').content.pane.header,undefined);
    assert.equal(panes.find(n=>n.id==='workspace-split').content.pane.header.position,'top');
  }
});

test('Spaces, Agents and tabs use the exact terminal title instead of an unnamed tab number',()=>{
  const label=read('mods/better-sidebar-refined/views/agents.js','agentLabel');
  const bar=read('mods/better-tabs-refined/views/tab-bar.js','tabBarMethods');
  const tab={id:'ivm/tab',name:'2',named:false};
  const terminal={address:'ivm/t7',title:'OC | User name question',labels:{}};
  const byAddress=new Map([[terminal.address,terminal]]);
  const pane={tab:tab.id,terminal:terminal.address,program:{agent:true,name:'OpenCode'}};
  const agent={address:terminal.address,tab:tab.id,tab_name:'2'};
  const sibling={...pane,terminal:'ivm/t8',title:'Sibling'};
  const caption=label([{tabs:[tab]}],[sibling,pane],byAddress);
  const check=expected=>{
    assert.equal(caption(agent),expected);
    assert.equal(bar.tabLabel(tab,[pane],byAddress),expected);
  };
  check('OC | User name question');
  terminal.title='OC | Renamed';check('OC | Renamed');
  terminal.labels['session.title']='Launch title';check('Launch title');
  pane.name='Manual pane';check('Manual pane');
  tab.named=true;check('2');
  tab.name='Manual tab';check('Manual tab');
  tab.named=false;tab.name='2';delete pane.name;delete terminal.labels['session.title'];
  terminal.title='';check('OpenCode');
  assert.equal(caption({...agent,address:'ivm/t8'}),'Sibling');
});
