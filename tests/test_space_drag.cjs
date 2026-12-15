const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');

const source = name => readFileSync(join(__dirname, '../mods/better-sidebar-refined/views',name), 'utf8')
  .replace(/^import [\s\S]*?;\n/gm,'').replace(/^export /gm,'');
const SpaceDrag = vm.runInNewContext(source('space-drag.js') + '\nSpaceDrag');
const plain = value => JSON.parse(JSON.stringify(value));
const local = {id:'local',machine:null};
const a = {id:'ivm/a',machine:'ivm'};
const b = {id:'ivm/b',machine:'ivm'};
const child = {id:'ivm/b-child',machine:'ivm'};
const c = {id:'ivm/c',machine:'ivm'};
const native = [local,a,b,child,c];
const pointer = (y,x=100) => ({position:{x,y},bounds:{x:0,y:50,width:260,height:360},pressed_button:'left'});

function fixture(space=a, scroll=0, zoom=1) {
  const drag=new SpaceDrag();
  const parts=[['a'],['b-head','b-agents'],['c']];
  drag.groups.set('ivm',[a,b,c].map((row,i)=>({id:row.id,native:row.id,parts:parts[i],gap:10})));
  for (const [id,height] of [['a',80],['b-head',40],['b-agents',80],['c',60]])
    drag.measure(id,{height:height*zoom});
  const top=(space===a?100:space===b?190:320)*zoom;
  drag.begin(space,{position:{x:100,y:top+12*zoom},bounds:{x:10,y:top+4*zoom}},scroll,zoom);
  return drag;
}

test('space drag opens a full slot for the source and computes the native index including a hidden child and another host',()=>{
  const drag=fixture();
  drag.update(pointer(348),0);
  assert.equal(drag.lift(a.id),true);
  assert.equal(drag.shift(b.id),-90);
  assert.equal(drag.shift(c.id),-90);
  assert.equal(drag.shift(local.id),0);
  assert.deepEqual(plain(drag.drop(pointer(348),0,native)),{id:a.id,index:5});
  assert.equal(drag.shift(c.id),-90);
  const [first, second, third] = drag.groups.get('ivm');
  drag.observe('ivm',[second,third,first]);
  assert.equal(drag.shift(c.id),0);
  assert.equal(drag.orderPublished,true);
  assert.equal(drag.suppressClick,true);
});

test('moving upward pushes the intervening cards down by the actual source height at zoom',()=>{
  const drag=fixture(c,0,1.25);
  drag.update(pointer(150),0);
  assert.equal(drag.lift(c.id),true);
  assert.equal(drag.shift(a.id),70);
  assert.equal(drag.shift(b.id),70);
  assert.deepEqual(plain(drag.drop(pointer(150),0,native)),{id:c.id,index:2});
});

test('release uses its own coordinates, and crossing a host or viewport edge cancels the gesture',()=>{
  const drag=fixture();
  drag.update(pointer(348),0);
  assert.equal(drag.drop(pointer(412),0,native),null);
  const remote=fixture();
  remote.update(pointer(348),0);
  assert.equal(remote.drop(pointer(348,270),0,native),null);
  const top=fixture();
  top.update(pointer(348),0);
  assert.equal(top.drop(pointer(80),0,native),null);
});

test('touching a Space without dragging leaves click selection enabled',()=>{
  const drag=fixture();
  assert.equal(drag.update(pointer(113,200),0),false);
  assert.equal(drag.drop(pointer(113,200),0,native),null);
  assert.equal(drag.suppressClick,false);
});

test('logical slots account for scrolling and refuse a stale native source or target',()=>{
  const drag=fixture();
  drag.update(pointer(290),58);
  assert.equal(drag.shift(c.id),-90);
  assert.equal(drag.drop(pointer(290),58,native.filter(row=>row!==c)),null);
});

test('the Space panel wires window release to one native move, without any Git-dependent action',()=>{
  const calls=[];
  const Spaces=vm.runInNewContext(source('spaces.js')+'\nSpaces',{
    spaces:()=>native,run:(...args)=>calls.push(plain(args)),
  });
  const view=new Spaces();
  view.spaceDrag=fixture();
  view.scroll={offset:()=>({y:0})};
  const cx={notify(){},timer:{after(){}}};
  view.spaceDragUpdate(pointer(348),cx);
  view.spaceDragRelease(pointer(348),cx);
  view.spaceDragRelease(pointer(348),cx);
  assert.deepEqual(calls,[['space.move',{id:a.id,index:5}]]);
});

test('a projected task follows its real Main alias even when a hidden child stays earlier',()=>{
  const taskRows=vm.runInNewContext(source('tree-model.js')+'\ntaskRows');
  const native=[{w:{id:'ivm/anchor',machine:'ivm',name:'Child'}},
    {w:{id:'ivm/other',machine:'ivm',name:'Other'}},{w:{id:'ivm/alias',machine:'ivm',name:'Main'}}];
  const host={ivm:{tasks:{task:{name:'Legacy',main:false,main_space:{space:'alias',folder:'/repo'}}},
    checkouts:{a:{space:'anchor',task:'task',folder:'/tree'}}}};
  const [other,root]=taskRows(native,host,new Set());
  assert.equal(other.w.id,'ivm/other');
  assert.equal(root.w.id,'ivm/alias');
  assert.equal(root.orderSpace,'ivm/alias');
});

test('mixed drag saves the visual order across hosts without proposing a native move',()=>{
  const drag=new SpaceDrag();
  const group=Symbol();
  const slots=[local,a,b].map(row=>({id:row.id,native:row.id,orderKey:row.id,parts:[row.id],gap:10}));
  drag.observe(group,slots);
  for (const slot of slots) drag.measure(slot.id,{height:50});
  drag.begin(local,{position:{x:100,y:112},bounds:{x:10,y:104}},0,1,group);
  drag.update(pointer(255),0);
  assert.equal(drag.shift(a.id),-60);
  assert.deepEqual(plain(drag.drop(pointer(255),0,native)),{order:[a.id,b.id,local.id]});
  assert.deepEqual(native.map(row=>row.id),[local.id,a.id,b.id,child.id,c.id]);
});

test('host mixing remembers order and leaves checkout children with the same Space',()=>{
  const {spaceHostGroups,mixedSpaceRows,saveMixedOrder}=vm.runInNewContext(source('tree-model.js')+
    '\n({spaceHostGroups,mixedSpaceRows,saveMixedOrder})');
  const rows=[{w:local},{w:{...local,id:'two'}},{w:a},{w:child,tree:'└─'},{w:b}];
  const groups=spaceHostGroups(rows,['ivm']);
  assert.deepEqual(plain(mixedSpaceRows(groups).map(row=>row.w.id)),['local','ivm/a','ivm/b-child','two','ivm/b']);
  const order=saveMixedOrder(['two','offline','local','ivm/a'],['ivm/a','two','local','ivm/b']);
  assert.deepEqual(plain(order),['ivm/a','offline','two','local','ivm/b']);
  assert.deepEqual(plain(mixedSpaceRows(groups,order).map(row=>row.w.id)),['ivm/a','ivm/b-child','two','local','ivm/b']);
  assert.deepEqual(plain(groups.map(group=>group.rows.map(row=>row.w.id))),[['local','two'],['ivm/a','ivm/b-child','ivm/b']]);
});
