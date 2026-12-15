const {test}=require('node:test');
const assert=require('node:assert/strict'),vm=require('node:vm');
const source=require('node:fs').readFileSync(require('node:path').join(__dirname,'../mods/task-spaces-refined/main.js'),'utf8').replace(/^import .*?;\n/gm,'').replace(/^export default /gm,'');
function fixture(request,terminals=[]){
  const task={id:'ivm/task',machine:'ivm',index:3,tabs:[]};
  const spaces=[{id:'task',index:1,tabs:[{id:'tab',name:request.marker}]},{id:'ivm/other',machine:'ivm',index:2},task];
  const state={'task-spaces.launches':{r:request}},panes=[],runs=[];
  const obj=vm.runInNewContext(source+'\nnew TaskSpaces()', {View:class{},spaces:()=>spaces,panes:()=>panes,terminals:()=>terminals,layout:()=>({}),focused:()=>({space:'ivm/task',tab:'ivm/tab',pane:'ivm/p'}),run:(k,v)=>runs.push([k,v]),shared:k=>state[k],setShared:(k,v)=>state[k]=v});
  return {obj,state,task,panes,runs};
}
test('late remote result: never choose another host, old focus, or first sibling pane',()=>{
  const f=fixture({space:'ivm/task',terminal:'ivm/t1',tab:'ivm/tab'});
  f.obj.consumeLaunches(); assert.equal(f.runs.length,0);
  f.task.tabs.push({id:'ivm/tab'}); f.panes.push({tab:'ivm/tab',terminal:'ivm/t2',pane:'ivm/wrong'});
  f.obj.consumeLaunches(); assert.equal(f.runs.length,0);
  f.panes.push({tab:'ivm/tab',terminal:'ivm/t1',pane:'ivm/exact'});f.obj.consumeLaunches();
  assert.equal(f.state['better-sidebar.reveal-current'].terminal,'ivm/t1');
  assert.equal(f.state['better-sidebar.reveal-current'].requestId,'r');
  assert.deepEqual(f.runs.map(([k])=>k),['pane.focus','layout.show']);
  assert.deepEqual(f.runs.filter(x=>x[0]==='pane.focus').map(x=>x[1].pane),['ivm/exact']);
  const count=f.runs.length;f.obj.consumeLaunches();assert.equal(f.runs.length,count);
});
test('native launch matches the per-request marker once, restores title and leaves keyboard focus alone',()=>{
  const f=fixture({space:'ivm/task',marker:'request-r',name:'Build'});
  f.task.tabs.push({id:'ivm/wrong',name:'Build'},{id:'ivm/tab',name:'request-r'});
  f.panes.push({tab:'ivm/tab',terminal:'ivm/t1',pane:'ivm/p'});f.obj.consumeLaunches();
  assert.equal(f.state['better-sidebar.reveal-current'].tab,'ivm/tab');
  assert.deepEqual(f.runs.map(([k])=>k),['tab.rename','layout.show']);
});
test('a restored Space waits for its exact pane before moving first on its host',()=>{
  const f=fixture({space:'ivm/task',terminal:'ivm/t1',promote:true});
  f.task.tabs.push({id:'ivm/tab'});
  f.panes.push({tab:'ivm/tab',terminal:'ivm/t0',pane:'ivm/other'});
  f.obj.consumeLaunches();
  assert.equal(f.runs.length,0);
  f.panes.push({tab:'ivm/tab',terminal:'ivm/t1',pane:'ivm/exact'});
  f.obj.consumeLaunches();
  assert.deepEqual(JSON.parse(JSON.stringify(f.runs[0])),['space.move',{id:'ivm/task',index:2}]);
  assert.equal(f.state['better-sidebar.promote-spaces'][0],'ivm/task');
});
test('a newly created empty Space is promoted before its first tab',()=>{
  const f=fixture({space:'ivm/task',empty:true,promote:true});
  f.obj.consumeLaunches();
  assert.deepEqual(JSON.parse(JSON.stringify(f.runs)),[['space.move',{id:'ivm/task',index:2}]]);
  assert.equal(f.state['better-sidebar.promote-spaces'][0],'ivm/task');
});
test('a late result cannot move focus back after the user switched tasks',()=>{
  const f=fixture({space:'ivm/task',tab:'ivm/tab',terminal:'ivm/t1',origin:'ivm/old'});
  f.task.tabs.push({id:'ivm/tab'});
  f.panes.push({tab:'ivm/tab',terminal:'ivm/t1',pane:'ivm/exact'});
  f.obj.consumeLaunches();
  assert.equal(f.runs.length,0);
  assert.equal(f.state['better-sidebar.reveal-current'],undefined);
  assert.equal(f.state['task-spaces.launches'].r,undefined);
});
test('a CLI root receipt waits for its own host and pane and is consumed once without focus',()=>{
  const labels={'cli.started':'100','herdr.space':'task','herdr.tab':'tab','orchestration.task':'task'};
  const f=fixture({},[{state:'live',address:'ivm/t1',labels}]);
  f.task.tabs.push({id:'ivm/tab'});
  f.panes.push({tab:'ivm/tab',terminal:'t1',pane:'ivm/wrong'});
  f.obj.consumeConsoleLaunches();
  labels['cli.promote']='task';
  f.obj.consumeConsoleLaunches();
  assert.equal(f.runs.length,0);
  f.panes.push({tab:'ivm/tab',terminal:'ivm/t1',pane:'ivm/exact'});
  f.obj.consumeConsoleLaunches();
  f.obj.consumeConsoleLaunches();
  assert.deepEqual(JSON.parse(JSON.stringify(f.runs)),[['space.move',{id:'ivm/task',index:2}]]);
  assert.equal(f.state['better-sidebar.promote-spaces'][0],'ivm/task');
  assert.equal(f.state['better-sidebar.reveal-current'],undefined);
});
