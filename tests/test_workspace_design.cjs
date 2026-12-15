const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const {join}=require('node:path');
const read=path=>fs.readFileSync(join(__dirname,'..',path),'utf8');
const code=path=>read(path).replace(/^import .*?;$/gm,'').replace(/^export /gm,'');
const layout=()=>JSON.parse(read('layouts/task-spaces-refined.json'));
const find=(node,id)=>node.id===id?node:node.children?.map(child=>find(child,id)).find(Boolean);

test('right panel and tab actions use the same two targets',()=>{
  const root=layout(), targets=['merge-requests','automations'];
  assert.equal(find(root,'sidebar').size.px,429);
  assert.equal(find(root,'panel').size.px,473);
  assert.equal(find(root,'panel').hidden,true);
  assert.equal(find(root,'panel-body').active,'automations');
  assert.deepEqual(find(root,'panel-body').children.map(c=>c.id),targets);
  for(const name of ['tabs','panel-toolbar'])
    assert.deepEqual(find(root,name).content.props.buttons.map(b=>b.action.target),targets);
  assert.ok(fs.existsSync(join(__dirname,'..',root.preview)));
  const keys=JSON.parse(read('keys.json'))['layout:task-spaces-refined'];
  assert.equal(keys['cmd-p'],'mod.open:session-hub-refined');
  assert.equal(keys['cmd-e'],'mod.open:session-recent-refined');
  assert.equal(keys['cmd-,'],'mod.open:better-config-refined');
});

test('immediate Space switches keep the chosen panel and Zen restores the previous visibility',()=>{
  const root=layout(), panel=find(root,'panel'), sidebar=find(root,'sidebar');
  const data={}, storage={}; let id='A';
  const env={layout:()=>root, spaces:()=>[{id,active:true}], find,
    shared:k=>data[k],setShared:(k,v)=>data[k]=v,
    localStorage:{setItem:(k,v)=>storage[k]=JSON.parse(v)},
    run:(cmd,args)=>{if(cmd==='layout.select')find(root,args.stack).active=args.child;
      else find(root,args.id).hidden=cmd==='layout.hide';}};
  const api=vm.runInNewContext(code('design/zen.js')+'\n'+code('mods/better-tabs-refined/views/panel-memory.js')+
    '\n({toggleZen,rememberPanel,panelMemoryMethods})',env);
  const view={...api.panelMemoryMethods,panels:{},config:()=>find(root,'tabs').content.props};
  view.syncPanel();
  api.rememberPanel('automations');
  panel.hidden=false;find(root,'panel-body').active='automations';
  id='B';view.syncPanel();assert.equal(panel.hidden,true);
  id='A';view.syncPanel();assert.equal(panel.hidden,false);
  assert.equal(find(root,'panel-body').active,'automations');
  api.toggleZen();view.syncPanel();assert.ok(panel.hidden&&sidebar.hidden);
  api.toggleZen();view.syncPanel();assert.ok(!panel.hidden&&!sidebar.hidden);
  assert.equal(storage.panels[JSON.stringify(['panel','panel-body','A'])],'automations');
});

test('custom icon survives editing another field and switching back from a built-in icon',()=>{
  const api=vm.runInNewContext(code('mods/agent-settings-refined/model.js')+'\n({editAgent,catalog,iconsFor})');
  const agents=[{key:'codex',name:'Codex',icon:'original.svg'}];
  const icon='icons/custom-'+'a'.repeat(64)+'.png';
  let data={}, row=()=>api.catalog(data,agents)[0];
  data=api.editAgent(data,row(),{choice:'custom',customIcon:icon});
  assert.equal(data.programs.codex.icon,icon);
  data=api.editAgent(data,row(),{name:'My agent',choice:'mono'});
  data=api.editAgent(data,row(),{choice:'custom'});
  assert.equal(data.programs.codex.icon,icon);
  assert.equal(data.programs.codex.tint,false);
  assert.throws(()=>api.editAgent(data,row(),{choice:'custom',customIcon:'../icon.png'}));
});

test('session captions start with task and distinguish identically named checkout folders',()=>{
  const caption=vm.runInNewContext(code('mods/session-hub-refined/row.js')+'\nsessionContext');
  assert.equal(caption('/repo/orbit','Survey','/pool/study'),'Survey  ›  orbit  ›  study');
  assert.equal(caption('/repo/atlas','Survey','/pool/study'),'Survey  ›  atlas  ›  study');
});
