const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const vm=require('node:vm');

test('refreshes branch and PR data for each flat checkout rather than the first Space pane',()=>{
  const sp={id:'task',machine:null,tabs:[{id:'t'}],folder:'/main'};
  const pane={tab:'t',pane:'p',terminal:'a',cwd:'/tree/src',branch:'feature'};
  const groups=[{folder:'/tree',machine:null,panes:[pane],agents:[]}];
  const source=readFileSync(join(__dirname,'../mods/better-sidebar-refined/views/spaces.js'),'utf8')
    .replace(/^import [\s\S]*?;\n/gm,'').replace(/^export /gm,'');
  let places,keys;
  const env={spaces:()=>[sp],panes:()=>[pane],shared:()=>({}),
    flatCheckoutGroups:()=>groups,checkoutContexts:()=>({}),prPlaceKey:(m,f)=>JSON.stringify([m,f]),spaceFolder:()=>'/main',
    findNode:()=>({id:'merge-requests'}),layout:()=>({}),window:()=>({active:true})};
  const view=vm.runInNewContext(source+'\nnew Spaces()',env);
  Object.assign(view,{shown:new Set(['task']),born:{},git:{},settings:{pull_request_status:true,git:{retry_after:'15s'}},
    checked:{},unsure:new Set(),folded:new Set(),requestsPanel:true,updateColors(){},publishParents(){},due:()=>new Set(),
    prObserver:{refresh:p=>{places=p;}},refreshGit:k=>{keys=[...k];}});
  view.checkNew({notify(){}});
  assert.ok(keys?.includes('[null,"/tree"]'),'checkout metadata must be fetched');
  assert.ok(places?.some(p=>p.folder==='/tree'&&p.branch==='feature'),'checkout PR lookup must use its own branch');
});

test('task row retains its main checkout even when its first pane is in a worktree',()=>{
  const sp={id:'task',machine:null,tabs:[{id:'t'}],folder:'/main'};
  const pane={tab:'t',pane:'p',terminal:'a',cwd:'/tree/sub',branch:'feature'};
  const hosts={local:{tasks:{task:{id:'task',folder:'/main',repo:'/main/.git',main:true}}}};
  const source=readFileSync(join(__dirname,'../mods/better-sidebar-refined/views/spaces.js'),'utf8')
    .replace(/^import [\s\S]*?;\n/gm,'').replace(/^export /gm,'');
  const env={spaces:()=>[sp],panes:()=>[pane],shared:()=>hosts,spaceFolder:()=>'/tree/sub',
    checkoutKey:()=>JSON.stringify([null,'/tree/sub']),prPlaceKey:(m,f)=>JSON.stringify([m,f]),
    flatCheckoutGroups:()=>[{folder:'/tree',panes:[pane]}],checkoutContexts:()=>({primary:{folder:'/main',known:true,panes:[]}}),taskRows:rows=>rows};
  const view=vm.runInNewContext(source+'\nnew Spaces()',env);
  Object.assign(view,{shown:new Set(['task']),born:{},git:{'[null,"/main"]':{branch:'main'},'[null,"/tree/sub"]':{branch:'feature'}},collapsed:()=>false});
  const row=view.ordered([sp],[pane],hosts,{} )[0];
  assert.equal(row.w.folder,'/main');
  assert.equal(row.g.branch,'main');
});
