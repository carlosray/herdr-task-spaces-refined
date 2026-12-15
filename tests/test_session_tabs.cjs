const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');

function load(files, expression, env) {
  const sources = files.map(file => readFileSync(join(__dirname, '../mods', file+'.js'), 'utf8')
    .replace(/^import .*;$/gm,'').replace(/^export (default )?/gm,''));
  return vm.runInNewContext([...sources,expression].join('\n'),env);
}

function fixture() {
  const space = {id:'ivm/task',machine:'ivm',folder:'/repo',active:true,tabs:[]};
  const all = [space], ts = [], ps = [], moves = [], overlays = [], clicks = {}, state = {}, view = {};
  const add = (id, created, cwd='/repo', labels={'agent.tool':'pi'}, n=1) => {
    space.tabs.push({id,panes:n});
    const address='ivm/'+id;
    ps.push({terminal:address,tab:id,cwd,pane:'pane-'+id});
    ts.push({address,created_ms:created,state:'live',labels});
  };
  function node() {
    let id;
    const el = new Proxy({}, {get:(_,key)=>(...args)=>{
      if (key==='id') id=args[0];
      if (key==='when' && args[0]) args[1](el);
      if (key==='on_click') clicks[id]=args[0];
      return el;
    }});
    return el;
  }
  const env = {
    spaces:()=>all, agents:()=>[], panes:()=>ps, terminals:()=>ts,
    shared:key=>state[key], setShared:(key,value)=>state[key]=value,
    theme:()=>({}), v_flex:node, h_flex:node, div:node, Icon:node, ATTENTION_PREFS:'attention', silenced:()=>false,
    HEIGHT:{control:30},SPACE:{row:4},TYPE:{control:13},
    openOverlay:obj=>overlays.push(obj), closeOverlay(){},
    run:(cmd,args)=>{
      moves.push([cmd,JSON.parse(JSON.stringify(args))]);
      if(cmd!=='tab.move') return;
      const i=space.tabs.findIndex(t=>t.id===args.id);
      assert.ok(i>=0);
      space.tabs.splice(args.index-1,0,space.tabs.splice(i,1)[0]);
    }
  };
  const api=load(['session-order','tree-model','tab-sync','close-route'].map(p=>'better-tabs-refined/views/'+p)
    .concat('better-sidebar-refined/views/space-menu'),
    '({syncTabOrder,syncTabDrop,SessionMenu})',env);
  api.tabBarMethods=load(['better-tabs-refined/views/tab-bar'],'tabBarMethods',{...env});
  function menu(id) {
    env.props=()=>({terminal:'ivm/'+id,space:space.id});
    const m=new api.SessionMenu();
    m.init(); m.render();
    return clicks['session-close'];
  }
  return {state, space, all, ts, ps, moves, overlays, add, menu, clicks, node, api,
    ids:()=>space.tabs.map(t=>t.id).join(' '),sync:()=>api.syncTabOrder(view)};
}

test('sync is opt-in, respects checkout slots, CLI priority, manager families and independent manual orders',()=>{
  const h=fixture();
  h.add('late',10);h.add('w1',3,'/work');h.add('shell',1,'/repo',{});
  h.add('child',1,'/repo',{'agent.tool':'pi','orchestration.parent':'parent'});
  h.add('split',2,'/repo',undefined,2);h.add('parent',4);
  h.add('w2',7,'/work');h.add('cli',8,'/repo',{'agent.tool':'pi','cli.started':'11'});
  h.add('settled',1);h.space.tabs.at(-1).settled=true;
  const scope=JSON.stringify(['checkout','ivm/task','/work']);
  h.state['better-sidebar.session-order']={[scope]:['ivm/w2@7','ivm/w1@3']};
  h.sync();assert.equal(h.moves.length,0);
  h.state['refined.syncSessionTabs']=true;
  h.state['refined.showSessionTabs']=false;
  h.sync();assert.equal(h.moves.length,0);
  h.state['refined.showSessionTabs']=true;
  h.sync();
  assert.equal(h.ids(),'cli w2 shell parent split child w1 late settled');
  assert.ok(h.moves.every(([,args])=>!['shell','split','settled'].includes(args.id)));
  h.moves.length=0;h.sync();assert.equal(h.moves.length,0);
  assert.equal(h.api.syncTabDrop(h.space,{id:'w2',target:{id:'w1',after:true}}),true);
  h.sync();
  assert.equal(h.ids(),'cli w1 shell parent split child w2 late settled');
  assert.equal(h.state['better-sidebar.session-order'][scope].join(),'ivm/w1@3,ivm/w2@7');
  assert.deepEqual(Object.keys(h.state['better-sidebar.session-order']),[scope]);
});

test('hidden strip retains the full picker, active position and launcher',()=>{
  const h=fixture();
  h.add('tool',1,'/repo',{});h.add('active',2);h.space.tabs[1].active=true;
  h.state['refined.showSessionTabs']=false;
  const bar={...h.api.tabBarMethods,tabLabel:t=>t.id,simple(id,node,label,fn){h.clicks[id]=fn;return node;}};
  bar.renderTabList({},true);
  h.clicks['session-switcher']();h.clicks['tab-new']();
  assert.equal(h.overlays[0].props.index,1);
  assert.equal(h.overlays[0].props.mode,'workspace-tab-menu');
  assert.equal(h.overlays[1].props.space,h.space.id);
  assert.equal(h.overlays[1].mod,'agent-launcher-refined');
});

test('session menu targets the clicked placement and never a replacement terminal',()=>{
  for (const n of [1,2]) {
    const h=fixture();h.add('focused',1);h.add('other',2,'/repo',undefined,n);
    h.menu('other')();
    assert.deepEqual(h.moves,n===1?[['tab.close',{id:'other'}]]:[['pane.close',{pane:'pane-other'}]]);
  }
  for(const replace of [h=>h.ts[0].created_ms++,h=>h.ps[0].pane='new',
    h=>h.ts[0].labels['native.session']='new',h=>h.ts[0].state='dead',h=>h.space.tabs=[]]) {
    const h=fixture();h.add('first',1);
    const click=h.menu('first');replace(h);click();
    assert.deepEqual(h.moves,[]);
  }
  const h=fixture();h.add('child',1);h.ps.length=0;
  assert.equal(h.menu('child'),undefined);
});

test('last checkout routes to worktree policy, plain Space keeps native confirmation',()=>{
  const h=fixture();h.add('only',1);
  h.state['task-spaces.hosts']={ivm:{checkouts:{one:{space:'task',main:false,repo:'/repo',folder:'/work'}}}};
  h.state['task-spaces.close-policies']={'["ivm","/repo"]':{enabled:true}};
  h.menu('only')();
  assert.equal(h.overlays[0].mod,'worktree-close-refined');assert.deepEqual(h.moves,[]);
  h.state['task-spaces.hosts']={};
  h.menu('only')();
  assert.deepEqual(h.moves,[['tab.close',{id:'only'}]]);
});
