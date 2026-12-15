const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');

function fixture(ids) {
  const calls = [], saved = {};
  const all = ids.map(id=>({id, machine:id.includes('/') ? 'ivm' : null, folder:'/main', tabs:[{id}]}));
  const sources = ['tree-model','navigation'].map(part=>
    readFileSync(join(__dirname,'../mods/better-sidebar-refined/views/'+part+'.js'),'utf8')
      .replace(/^import .*;$/gm,'').replace(/^export /gm,''));
  const nav = vm.runInNewContext([...sources,'new SpaceNavigation()'].join('\n'),{
    spaces:()=>all, machines:()=>[{name:'ivm'}], layout:()=>({}), findNode:()=>({hidden:true}),
    shared:key=>saved[key], setShared:(k,v)=>saved[k]=v, ARCHIVE_PREVIEW:'archive',
    run:(cmd,args)=>calls.push([cmd,args.id]),
  });
  function move(id, step) {
    for (const s of all) s.active = s.id===id;
    nav.move(step);
  }
  return {all, saved, calls, move};
}

test('brackets follow mixed task order, skip child worktrees and restore the last member',()=>{
  const h=fixture(['a','b','child','ivm/r']);
  h.saved['task-spaces.hosts']={local:{tasks:{a:{folder:'/main'}},checkouts:{child:{task:'a',space:'child',folder:'/tree'}}}};
  h.saved['better-sidebar.mixed-order']=['b','ivm/r','a'];
  h.move('child',-1); h.move('ivm/r',1); h.move('child',1); h.move('b',-1);
  assert.deepEqual(h.calls,[['space.select','ivm/r'],['space.select','child'],
    ['space.select','b'],['space.select','child']]);
});

test('grouped order ignores mixed ranking and a single logical task stays put',()=>{
  const h=fixture(['a','ivm/r','b']);
  h.saved['better-sidebar.host-grouping']='grouped';
  h.saved['better-sidebar.mixed-order']=['b','a','ivm/r'];
  h.move('a',1);h.move('a',-1);
  assert.deepEqual(h.calls,[['space.select','b'],['space.select','ivm/r']]);
  const solo=fixture(['a']);
  solo.move('a',1);solo.move('a',-1);
  assert.deepEqual(solo.calls,[]);
});

test('Command brackets switch tabs and Shift switches logical Spaces without taking arrow keys',()=>{
  for (const bindings of Object.values(require('../keys.json'))) {
    assert.equal(bindings['cmd-alt-['],'better-sidebar-refined.space-prev');
    assert.equal(bindings['cmd-alt-]'],'better-sidebar-refined.space-next');
    assert.equal(bindings['cmd-['],'tab.prev');
    assert.equal(bindings['cmd-]'],'tab.next');
    assert.equal(bindings['cmd-shift-['],'better-sidebar-refined.space-prev');
    assert.equal(bindings['cmd-shift-]'],'better-sidebar-refined.space-next');
    assert.ok(!Object.keys(bindings).some(k=>/^cmd-(shift-)?(up|down|left|right)$/.test(k)));
  }
});
