const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const vm=require('node:vm');

function fixture(folded=false) {
  const rendered=[],headers=[],scopes=[],groupInputs=[],ids=[];
  const node=()=>{const n=new Proxy({},{get(_t,key){
    if(key==='when')return (yes,fn)=>yes?(fn(n)??n):n;
    if(key==='id')return id=>{ids.push(id);return n;};
    return ()=>n;
  }});return n;};
  const space={id:'task',machine:null,tabs:[{id:'one'},{id:'two'}]};
  const all=[{address:'a',space:'task',tab:'one',pane:'pa',status:'working'}, {address:'b',space:'task',tab:'two',pane:'pb',status:'done'}];
  const view={native:all,list:all,focus:{tab:'one'},paneList:[],hosts:{},spaceList:[space],terminalByAddress:new Map(),managers:new Map()};
  const group={id:'g',space:'task',folder:'/tree',agents:[all[1]],panes:[{pane:'pb'}]};
  const titleSource=readFileSync(join(__dirname,'../design/session-title.js'),'utf8').replace(/^export /gm,'');
  const source=titleSource+readFileSync(join(__dirname,'../mods/better-sidebar-refined/views/lists.js'),'utf8').replace(/^import [\s\S]*?;\n/gm,'').replace(/^export /gm,'');
  const env={ ...require("./workspace-style.cjs"),v_flex:node,h_flex:node,theme:()=>({}),shared:()=>null,setAgentOrder:()=>{},window:()=>({}),
    setShared(){},props:()=>({}),layout:()=>({}),settings:()=>({}),run(){},
    flatCheckoutGroups:space=>{groupInputs.push(space);return [group];},checkoutContexts:()=>({}),agentSession:a=>({id:a.address,agent:a}),
    SPACE:{row:8,small:4},HEIGHT:{},TYPE:{},TEXT:{},ROW_END:{padding:8,gap:5},Rail:node,Icon:node,onActivateKey:()=>()=>{}};
  const list=vm.runInNewContext(source+'\nnew Lists()',env);
  list.refinedChrome=false;list.spacesWidth=268;list.tab='spaces';
  list.spaces={settings:{combined:true},collapsed:()=>false,body:()=>{list.spaces.under({w:space,tree:null,kids:0},{},null);return node();},
    checkoutGroupRow:g=>{headers.push(g.folder);return node();},spaceFolded:()=>folded};
  list.agents={readView:()=>view,agentWithSubs:(a,_i,v)=>{rendered.push(a.address);scopes.push(v.scope);return [node()];}};
  list.sessionDrag={frame(){},arrange:(_scope,rows)=>rows};
  list.tabBar=()=>node();
  return {list,rendered,headers,scopes,view,space,groupInputs,ids,group};
}

test('task renders main sessions separately from a checkout group',()=>{
  const f=fixture(); f.list.render();
  assert.deepEqual(f.headers,['/tree']);
  assert.deepEqual(f.rendered,['a','b']);
  assert.notEqual(f.scopes[0],f.scopes[1]);
});

test('folding a checkout hides only that group’s agents',()=>{
  const f=fixture(true); f.list.render();
  assert.deepEqual(f.headers,['/tree']);
  assert.deepEqual(f.rendered,['a']);
});

test('reveal waits for the exact split, then uses a single tab row until the agent appears',()=>{
  const {list,view,space,group,ids}=fixture();
  const target={tab:'two',terminal:'c',pane:'pc',requestId:'r'};
  list.spaces.body=()=>{target.index=-1;list.spaces.under({w:space,tree:null,kids:0},null,target);return list.tabBar();};
  list.render();assert.equal(target.index,-1);assert.ok(!ids.includes('reveal-tab-two'));
  view.paneList.push({tab:'two',terminal:'b',pane:'pb'},{tab:'two',terminal:'c',pane:'pc'});
  group.panes=view.paneList;list.spaces.revealExpanded=new Set();list.render();
  assert.deepEqual(ids.filter(id=>id==='reveal-tab-two'),['reveal-tab-two']);assert.equal(target.index,4);
  const c={tab:'two',address:'c',pane:'pc',space:space.id};group.agents.push(c);view.list.push(c);ids.length=0;
  list.render();assert.equal(target.index,4);assert.ok(!ids.includes('reveal-tab-two'));
});

test('checks projected alias against the actual native Space before grouping',()=>{
  const f=fixture();
  f.view.spaceList=[{...f.space,folder:'/actual'}];
  f.list.spaces.body=()=>{f.list.spaces.under({w:{...f.space,folder:'/projected'},tree:null,kids:0},{},null);return f.list.tabBar();};
  f.list.render();
  assert.equal(f.groupInputs[0].folder,'/actual');
});

test('checkout reservations are hidden until a native pane uses the checkout',()=>{
  const f=fixture();
  f.group.panes=[];f.group.agents=[];
  f.list.render();
  assert.deepEqual(f.headers,[]);
  f.group.panes=[{pane:'shell',terminal:'shell'}];
  f.list.render();
  assert.deepEqual(f.headers,['/tree'],'a shell keeps its checkout group visible');
  f.group.panes=[];
  f.headers.length=0;
  f.list.render();
  assert.deepEqual(f.headers,[],'the group disappears after its last pane closes');
});
