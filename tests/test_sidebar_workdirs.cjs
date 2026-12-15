const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const vm=require('node:vm');

const base=join(__dirname,'../mods/better-sidebar-refined');
const source=(file)=>readFileSync(join(base,file),'utf8').replace(/^import [\s\S]*?;\n/gm,'').replace(/^export /gm,'');
const plain=x=>JSON.parse(JSON.stringify(x));
const read=(expr,files=['views/tree-model.js'],env={})=>vm.runInNewContext(files.map(source).join('\n')+'\n'+expr,{...require('./workspace-style.cjs'),...env});
const w={id:'s',name:'Task',folder:'/org/api/sub/',tabs:[{id:'a'},{id:'b'},{id:'c'},{id:'d'},{id:'plain'}]};
const hosts={local:{version:3,tasks:{s:{folder:w.folder,repo:'/org/api/.git',main:true}},observed:{
  main:{space:'s',folder:'/org/api',repo:'/org/api/.git',main:true},
  external:{space:'s',folder:'/other/api',repo:'/other/api/.git',main:true},
  plain:{space:'s',folder:'/notes',repo:null,main:null},
  stale:{space:'unrelated',folder:'/notes/deep',repo:'/wrong/.git',main:false},
},flat_leases:{l:{flat:true,space:'s',task:'s',folder:'/pool/next/',repo:'/other/api/.git',main:false}},checkouts:{
  moved:{space:'retired',placement_space:'s',task:'s',folder:'/pool/old',repo:'/other/api/.git',main:false},
}}};
const panes=[{tab:'a',pane:'pa',cwd:'/org/api/sub/x'},{tab:'b',pane:'pb',cwd:'/other/api',branch:'main'},
  {tab:'b',pane:'split',cwd:'/org/api/sub'},{tab:'c',pane:'pc',cwd:'/pool/next/sub',branch:'feature'},
  {tab:'c',pane:'pc2',cwd:'/pool/next',branch:'feature'},{tab:'d',pane:'pd',cwd:'/pool/old'},
  {tab:'plain',pane:'pp',cwd:'/notes/deep'}];

test('Spaces checkout groups include same-Space external Git, plain and migrated paths',()=>{
  const group=read('flatCheckoutGroups');
  assert.deepEqual(plain(group(w,hosts,panes,[]).map(g=>[g.folder,g.panes.map(p=>p.pane)])),[
    ['/other/api',['pb']],['/notes',['pp']],['/pool/next',['pc','pc2']],['/pool/old',['pd']],
  ]);
});

test('Workdirs separates hosts and equal repo basenames, deduplicates tasks, and selects a pane in the displayed checkout',()=>{
  const project=read('workdirTree');
  const other={id:'other',name:'Task',folder:'/ignored',tabs:[{id:'other'}]};
  const state={...hosts,local:{...hosts.local,observed:{...hosts.local.observed,
    other:{space:'other',folder:'/other/api',repo:'/other/api/.git',main:true}}}};
  const tree=plain(project([w,other,{id:'ivm/s',machine:'ivm',name:'Remote',folder:'/notes',tabs:[{id:'ivm/t'}]}],state,
    [...panes,{tab:'other',pane:'o',cwd:'/other/api/sub'},{tab:'ivm/t',pane:'remote',cwd:'/notes'}],[],{pane:'pc2',tab:'c'}));
  assert.deepEqual(tree.map(h=>h.machine),[null,'ivm']);
  const local=tree[0].repos;
  const a=local.find(r=>r.folder==='/org/api'), b=local.find(r=>r.folder==='/other/api');
  assert.notEqual(a.label,b.label);
  assert.deepEqual(b.checkouts.map(c=>[c.folder,c.tasks.map(row=>row.target.pane)]),[
    ['/other/api',['pb','o']],['/pool/next',['pc2']],['/pool/old',['pd']],
  ]);
  assert.notEqual(b.checkouts[0].tasks[0].label,b.checkouts[0].tasks[1].label);
  assert.equal(local.find(r=>r.folder==='/notes').checkouts[0].tasks[0].target.tab,'plain');
});

test('ordinary tasks can have an observed Git checkout and unobserved pane directories',()=>{
  const project=read('workdirTree');
  const space={id:'p',name:'Plain task',folder:'/notes',tabs:[{id:'git'},{id:'outside'}]};
  const state={local:{tasks:{p:{folder:'/notes',repo:null}},observed:{
    git:{space:'p',folder:'/repo',repo:'/repo/.git',main:true},
    stale:{space:'p',folder:'/stale',repo:'/stale/.git',main:true},
  }}};
  const [local]=project([space],state,[{tab:'git',pane:'g',cwd:'/repo/sub'},{tab:'outside',pane:'o',cwd:'/elsewhere'}]);
  assert.deepEqual(plain(local.repos.map(r=>r.folder)),['/repo','/elsewhere']);
});

test('Workdirs does not invent a repository for a branching pane before observation',()=>{
  const project=read('workdirTree');
  assert.deepEqual(plain(project([w],{},[{tab:'a',pane:'g',cwd:'/unknown/cwd',branch:'feature'}])),[]);
});

test('Workdirs click and keyboard select the exact checkout pane, not a different tab in its Space',()=>{
  const actions=[];
  const nodes=new Map();
  const node=()=>{
    const x=new Proxy({},{get(obj,key){
      if(key==='when')return (yes,fn)=>yes?(fn(x)??x):x;
      if(key==='id')return id=>{nodes.set(id,x);return x;};
      if(key==='on_click'||key==='on_key_down')return fn=>{obj[key]=fn;return x;};
      return obj[key]??(()=>x);
    }});
    return x;
  };
  const workdirs=read('new Workdirs({avatar:div,statusCountsForAgents:div})',['host-icons.js','views/ui.js','views/workdirs.js'],{
    h_flex:node,div:node,HEIGHT:{row:28},run:(action,args)=>actions.push([action,args]),
  });
  const row={id:'a',name:w.name,label:w.name,active:false,space:w,target:{pane:'pc',tab:'c'},agents:[]};
  workdirs.task(row,{folder:'/pool/next'},0,{});
  const props=Object.getOwnPropertyDescriptors(nodes.get('workdirs-task:a'));
  let consumed=0;
  props.on_key_down.value({key:'enter',is_held:true},{stop_propagation(){consumed++;}});
  props.on_key_down.value({key:'space'},{stop_propagation(){consumed++;}});
  props.on_click.value();
  workdirs.task({...row,id:'b',target:{tab:'b'}},{folder:'/other/api'},0,{});
  Object.getOwnPropertyDescriptors(nodes.get('workdirs-task:b')).on_click.value();
  assert.equal(consumed,1);
  assert.deepEqual(plain(actions),[['pane.focus',{pane:'pc'}],['pane.focus',{pane:'pc'}],['tab.select',{id:'b'}]]);
});

test('Spaces are grouped by host only, keeping task children adjacent',()=>{
  const project=read('spaceHostGroups');
  const rows=[{w}, {w:{id:'ivm/s',machine:'ivm'}}, {w:{id:'child'},tree:'└─'}, {w:{id:'other',folder:'/different'}}];
  assert.deepEqual(plain(project(rows,['ivm']).map(g=>[g.machine,g.rows.map(row=>row.w.id)])),[
    [null,['s','child','other']],['ivm',['ivm/s']],
  ]);
});

test('reveal temporarily expands a folded host/task and scrolls to the native tab row',()=>{
  const nodes=[],scrolled=[];
  const node=()=>{const el=new Proxy({},{get(_obj,key){
    if(key==='when')return (yes,fn)=>yes?(fn(el)??el):el;
    if(key==='id')return id=>{nodes.push(id);return el;};
    return ()=>el;
  }});return el;};
  const state={folded:{'spaces-host:local':true,s:true}};
  const spaces=read('new Spaces()',['views/tree-model.js','views/spaces.js'],{
    shared:key=>key==='better-sidebar.host-grouping'?'grouped':key==='better-sidebar.tree'?state:null,setShared:(key,id)=>{assert.equal(key,'better-sidebar.revealed');assert.equal(id,'r3');},
    v_flex:node,div:node,ROW_END:{cardInset:4},RADIUS:{surface:8},
  });
  Object.assign(spaces,{machines:[],refinedChrome:true,requestsPanel:false,
    revealRequest:{space:'s',tab:'c',requestId:'r3'},revealScroll:{scroll_to_item:i=>scrolled.push(i)},
    ordered:()=>[{w,members:['s']}],row:()=>node(),machineHeader:()=>node().id('host'),
    under:(_row,_paint,target)=>{assert.equal(target.tab,'c');target.index=1;return [node()];},
  });
  spaces.grouped({},false,{spaceList:[w],paneList:[],hosts:{},focus:{}},2);
  assert.deepEqual(scrolled,[4]);
  assert.equal(state.folded.s,true,'reveal is presentation-only');
  assert.equal(state.folded['spaces-host:local'],true);
  assert.ok(nodes.includes('project-s-current-r3'));
  assert.ok(!nodes.some(id=>id.startsWith('directory-')));
});

test('Git repo header opens close settings for its verified host and checkout; plain header keeps only plus',()=>{
  const actions=[], nodes=new Map();
  const node=()=>{
    const obj={};
    const x=new Proxy(obj,{get(_obj,key){
      if(key==='when')return (yes,fn)=>yes?(fn(x)??x):x;
      if(key==='id')return id=>{nodes.set(id,obj);return x;};
      if(key==='on_mouse_down')return (button,fn)=>{obj[button]=fn;return x;};
      if(key==='on_click')return fn=>{obj.click=fn;return x;};
      return ()=>x;
    }});
    return x;
  };
  const checkouts=[{id:'checkout',folder:'/pool/exact',main:false,tasks:[]}];
  const repos=[{id:'git',label:'Repo',repo:'/metadata/repo',folder:'/metadata/repo',checkouts},
    {id:'plain',label:'Notes',repo:null,folder:'/notes',checkouts:[]}];
  const {view,menu}=read('({view:new Workdirs({hostFoldID(){},machineHeader:div,spaceFolded:()=>false}),menu:new DirectoryMenu()})',
    ['host-icons.js','views/ui.js','views/workdirs.js','views/space-menu.js'].map(x=>x),{
    div:node,h_flex:node,v_flex:node,svg:node,Scrollbar:{vertical:node},HEIGHT:{row:32},
    openOverlay:o=>actions.push(plain(o)),closeOverlay(){},theme:()=>({}),prPlaceKey:()=>'',
    workdirTree:()=>[{machine:'ivm',repos}],checkoutRowLabels:()=>({title:'exact',caption:''}),
    DIRECTORY_TINTS:[['blue','Blue','#0000ff']],
  });
  view.render({},{});
  assert.equal(nodes.get('plain').right,undefined);
  assert.ok(nodes.has('new-task-git')&&nodes.has('new-task-plain'));
  let consumed=0;
  nodes.get('git').right({}, {stop_propagation(){consumed++;}});
  assert.equal(consumed,1);
  assert.deepEqual(actions[0].props,{view:'directory-menu',name:'Repo',machine:'ivm',folder:'/pool/exact',
    repo:'/metadata/repo',newTaskFolder:'/metadata/repo',hideTint:true});
  menu.p=actions[0].props;
  menu.render();
  assert.ok(!nodes.has('directory-color-reset')&&!nodes.has('directory-color-blue'));
  const cx={stop_propagation(){}};
  nodes.get('directory-close-settings').click({},cx);
  assert.deepEqual(actions[1].props,{mode:'settings',machine:'ivm',folder:'/pool/exact',repo:'/metadata/repo'});
  nodes.get('directory-new-task').click({},cx);
  assert.equal(actions[2].props.folder,'/metadata/repo');
});

test('sidebar retains only Spaces, Agents and Archive',()=>{
  assert.deepEqual(plain(read('TABS',['views/lists.js'])),['spaces','agents','archive']);
});

test('ordinary external Git roots lead with the working location and show the branch just once',()=>{
  const labels=read('checkoutRowLabels');
  const group={folder:'/home/workdir',repo:'/home/workdir/.git',main:true};
  const repos=['/project/.git',group.repo,null];
  assert.deepEqual(plain(labels(group,'master',repos)),{title:'workdir',caption:'master'});
  assert.deepEqual(plain(labels(group,undefined,repos)),{title:'workdir',caption:''});
  assert.deepEqual(plain(labels(group,'users/m/feature',['/other/workdir/.git',...repos])),
    {title:'/home/workdir',caption:'feature'});
});

test('linked checkout captions still lead with branch and identify both roots in mixed contexts',()=>{
  const caption=read('checkoutRowLabels');
  const group={folder:'/pool/next',repo:'/other/api/.git'};
  assert.deepEqual(plain(caption(group,'users/m/feature',['/other/api/.git'])),{title:'feature',caption:'next'});
  assert.deepEqual(plain(caption(group,'users/m/feature',['/org/api/.git','/other/api/.git'])),{title:'feature',caption:'/other/api · next'});
  assert.deepEqual(plain(caption({...group,folder:'/pool/api',main:false},'feature',['/org/other/.git',group.repo])),
    {title:'feature',caption:'/other/api · /pool/api'});
});

test('Spaces and Workdirs omit host create buttons without removing the Agents host entrypoint',()=>{
  const rendered=[];
  const node=()=>{
    const state={};
    const el=new Proxy(state,{get(_obj,key){
      if(key==='when')return (yes,fn)=>yes?(fn(el)??el):el;
      return value=>{state[key]=value;return el;};
    }});
    rendered.push(state);
    return el;
  };
  const spaces=read('new Spaces()',['views/spaces.js'],{
    h_flex:node,div:node,Icon:node,TEXT:{},onActivateKey:fn=>fn,
    machines:()=>[{name:null,layout:'ready'},{name:'ivm',layout:'ready'}],
  });
  Object.assign(spaces,{machines:[{name:'ivm',state:'connected'}],folded:new Set(),spaceFolded:()=>false});
  for(const machine of [null,'ivm']){
    for(const view of ['spaces','workdirs',null]){
      rendered.length=0;
      spaces.machineHeader(machine,{},false,view?spaces.hostFoldID(view,machine):null);
      assert.equal(rendered.some(n=>n.id===`machine-add-${machine??'local'}`),view===null);
      assert.equal(rendered.some(n=>n.id==='setup-host-ivm'),machine==='ivm');
    }
  }
});

test('only disconnected hosts show a connection icon and expose the reason',()=>{
  const rendered=[];
  const node=()=>{
    const state={};
    const el=new Proxy(state,{get(_obj,key){
      if(key==='when')return (yes,fn)=>yes?(fn(el)??el):el;
      return value=>{state[key]=value;return el;};
    }});
    rendered.push(state);
    return el;
  };
  let live=[];
  const spaces=read('new Spaces()',['views/spaces.js'],{
    h_flex:node,div:node,Icon:name=>node().glyph(name),TEXT:{},onActivateKey:fn=>fn,machines:()=>live,
  });
  const t={ansi3:'amber',dim:'dim'};
  for(const [name,state,layout,status,disconnected] of [
    [null,'connected','ready','Connected, layout ready',false],
    [null,'connected','unavailable','Connected, layout not ready',false],
    ['ivm','connected','ready','Connected, layout ready',false],
    ['ivm','connected','loading','Connected, layout loading',false],
    ['ivm','connected','unavailable','Connected, layout not ready',false],
    ['ivm','connecting','loading','Not connected: connecting',false],
    ['ivm',undefined,'loading','Not connected: asleep',false],
    ['ivm','reconnecting',null,'Not connected: reconnecting',true],
    ['ivm','needs_login',null,'Not connected: needs login',true],
  ]){
    rendered.length=0;
    live=layout?[{name,layout}]:[];
    Object.assign(spaces,{machines:name?[{name,state}]:[],spaceFolded:()=>false});
    spaces.machineHeader(name,t,false,spaces.hostFoldID('spaces',name));
    const label=`${name?'IVM':'Local'} · ${status}`;
    const header=rendered.find(n=>n.id===`machine-${name??'local'}`);
    assert.equal(header.accessibility_label,`${label} · Expanded`);
    const icon=rendered.find(n=>n.id===`machine-status-${name??'local'}`);
    assert.equal(Boolean(icon),disconnected,label);
    if(icon) {
      assert.equal(icon.glyph,'server-off');
      assert.equal(icon.tooltip,label);
    }
  }
});

test('request indexing resolves external checkout roots and leaves known ordinary directories out',()=>{
  const places=read('requestPlaces',['views/tree-model.js','git/requests-index.js'],{prPlaceKey:(m,p)=>JSON.stringify([m,p])});
  assert.deepEqual(plain(places([w],panes,[],hosts).map(p=>p.folder).sort()),['/org/api','/other/api','/pool/next','/pool/old']);
});

test('Spaces hides an empty legacy native checkout while preserving its root task and live siblings',()=>{
  const ws=[{...w,id:'s',tabs:[]},{id:'empty',folder:'/old',tabs:[]},{id:'live',folder:'/live',tabs:[{id:'tab'}]}];
  const state={local:{tasks:{s:{name:'Task',folder:'/org/api',repo:'/org/api/.git',main:true}},
    checkouts:{a:{space:'empty',task:'s',folder:'/old'},b:{space:'live',task:'s',folder:'/live'}}}};
  const view=read('new Spaces()',['views/tree-model.js','views/spaces.js'],{shared:()=>null,prPlaceKey:(m,f)=>f});
  Object.assign(view,{shown:new Set(ws.map(s=>s.id)),git:{},born:{},collapsed:()=>false,
    displayCheckout:space=>({folder:space.folder})});
  assert.deepEqual(plain(view.ordered(ws,[],state,{}).map(r=>r.w.id)),['s','live']);
});
