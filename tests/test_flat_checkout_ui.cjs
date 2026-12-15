const { test }=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const vm=require('node:vm');

function fixture() {
  const nodes=new Map(),actions=[],state={},indents=[];
  const element=()=>{const n=new Proxy({},{get(target,key){
    if(key in target)return target[key];
    if(key==='id')return id=>{nodes.set(id,n);return n;};
    if(key==='when')return (condition,fn)=>condition?(fn(n)??n):n;
    if(key==='on_click')return fn=>{target.click=fn;return n;};
    if(key==='hover')return fn=>{target.applyHover=fn;return n;};
    if(key==='bg')return value=>{target.background=value;return n;};
    if(key==='opacity')return value=>{target.alpha=value;return n;};
    return ()=>n;
  }});return n;};
  const code=readFileSync(join(__dirname,'../mods/better-sidebar-refined/views/spaces.js'),'utf8')
    .replace(/^import [\s\S]*?;\n/gm,'').replace(/^export /gm,'');
  const env={div:element,h_flex:element,v_flex:element,Icon:element,sidebarIcon:icon=>icon,
    IconButton:({id,onClick})=>{const n=element().id(id);n.click=onClick;return n;},
    SIDEBAR_TITLE_INSET:40,spaceTitleInset:()=>40,sidebarIndent:(...args)=>{indents.push(args);return 12;},
    spaceChild:row=>row,hasSpaceMarker:()=>true,hostLabel:m=>m ?? "Local",spaceContext:()=>({location:'/tree/a'}),
    openOverlay:x=>actions.push(['overlay',x]),run:(...x)=>actions.push(['run',...x]),
    shared:key=>state[key],setShared:(key,v)=>{state[key]=v;},
    RADIUS:{control:6},rowControlHover:(el,t)=>el.bg(t.foreground+'20'),
    ROW_END:{padding:4,gap:2,status:20},HEIGHT:{row:32,rowTwo:48},TEXT:{caption:11,badge:10},SPACE:{row:8},
    agents:()=>[],focused:()=>({}),attentionRows:()=>[],agentCounts:()=>({working:0,blocked:0,done:0}),
    prPlaceKey:(machine,folder)=>JSON.stringify([machine,folder]),checkoutRowLabels:()=>({title:'a',caption:''}),onActivateKey:fn=>fn};
  const view=vm.runInNewContext(code+'\nnew Spaces()',env);
  view.refinedChrome=true;view.prBadge=()=>null;view.statusCountsForAgents=()=>element();
  const group={id:'visual',space:'ivm/task',machine:'ivm',folder:'/tree/a',agents:[{address:'ivm/a',pane:'p',focused:true}],panes:[{pane:'p',terminal:'ivm/a',focused:true}]};
  return {view,group,nodes,actions,state,indents};
}

test('checkout group plus targets the real task Space and exact checkout folder',()=>{
  const f=fixture();
  assert.equal(typeof f.view.checkoutGroupRow,'function','checkout row must exist');
  f.view.checkoutGroupRow(f.group,{},{});
  f.nodes.get('new-checkout-session-visual').click();
  const p=f.actions[0][1];
  assert.equal(p.mod,'task-spaces-refined');
  assert.equal(p.props.entry,'worktree');
  assert.equal(p.props.space,'ivm/task');
  assert.equal(p.props.folder,'/tree/a');
  assert.equal(p.props.machine,'ivm');
});

test('checkout header focuses the real pane and disclosure only changes presentation',()=>{
  const f=fixture();
  assert.equal(typeof f.view.checkoutGroupRow,'function','checkout row must exist');
  f.view.checkoutGroupRow(f.group,{},{});
  f.nodes.get('checkout-visual').click();
  assert.deepEqual(JSON.parse(JSON.stringify(f.actions[0])),['run','pane.focus',{pane:'p'}]);
  f.nodes.get('fold-checkout-visual').click({}, {stop_propagation(){}});
  assert.equal(f.state['better-sidebar.tree'].folded.visual,true);
});

test('collapsed checkout highlights the focused pane without changing native selection',()=>{
  const f=fixture();f.state['better-sidebar.tree']={folded:{visual:true}};
  f.view.checkoutGroupRow(f.group,{selected:'selected'},{});
  assert.equal(f.nodes.get('checkout-visual').background,'selected');
  assert.deepEqual(f.actions,[]);
});

test('legacy checkout rows share the native checkout group indent',()=>{
  const f=fixture();
  Object.assign(f.view,{under(){},requestsPanel:true,rowTitle:()=>f.nodes.get('title'),withDragging:row=>row});
  f.view.row({w:{id:'ivm/old',name:'old',tabs:[{id:'tab'}]},tree:'├─',g:{branch:'topic'}},{},[],{},false,{});
  assert.deepEqual(f.indents,[[1,true]]);
});

test('worktree disclosure has distinct visible states inside the symbol control',()=>{
  const f=fixture();
  f.view.checkoutGroupRow({...f.group,main:false},{},{});
  assert.equal(f.nodes.get('fold-state-visual-false').alpha,.65);
  assert.equal(f.nodes.get('fold-state-visual-true').alpha,0);
  f.nodes.get('fold-checkout-visual').click({}, {stop_propagation(){}});
  f.view.checkoutGroupRow({...f.group,main:false},{},{});
  assert.equal(f.nodes.get('fold-state-visual-false').alpha,0);
  assert.equal(f.nodes.get('fold-state-visual-true').alpha,1);
});

test('hover-only plus reacts to the owning Space and Hidden removes the worktree action',()=>{
  const f=fixture();
  f.view.plusMode='hover';f.view.hoveredIsland={space:'unrelated'};
  f.view.checkoutGroupRow(f.group,{},{},[],[],'owner');
  assert.equal(f.nodes.get('new-checkout-session-visual').alpha,0);
  f.view.hoveredIsland={space:'owner'};
  f.view.checkoutGroupRow(f.group,{},{},[],[],'owner');
  assert.equal(f.nodes.get('new-checkout-session-visual').alpha,.68);
  f.nodes.delete('new-checkout-session-visual');
  f.view.plusMode='hidden';
  f.view.checkoutGroupRow(f.group,{},{},[],[],'owner');
  assert.equal(f.nodes.has('new-checkout-session-visual'),false);
});

test('checkout disclosure and add button use the shared control hover',()=>{
  const f=fixture();
  f.view.checkoutGroupRow(f.group,{},{foreground:'#aabbcc'});
  for (const id of ['fold-checkout-visual','new-checkout-session-visual']) {
    const button=f.nodes.get(id);
    assert.equal(typeof button.background,'function');
    button.applyHover(button);
    assert.equal(button.background,'#aabbcc20');
    assert.equal(button.alpha,1);
  }
});
