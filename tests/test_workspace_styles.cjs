const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const root = require('node:path').resolve(__dirname, '..');
const source = path => fs.readFileSync(root+'/'+path,'utf8')
  .replace(/^import .*?;$/gm,'').replace(/^export (?:default )?/gm,'');

function settings() {
  const values = {layout:'task-spaces-refined'};
  const events = {}, calls = [];
  function node() {
    let name;
    const element = new Proxy({}, {get:(_,key)=>(...args)=>{
      if (key==='id') name=args[0];
      if (key==='when' && args[0]) args[1](element);
      if (key==='on_click' || key==='on_key_down') events[name+':'+key]=args[0];
      return element;
    }});
    return element;
  }
  const context = {View:class {}, h_flex:node, v_flex:node, div:node, svg:node,
    shared:key=>values[key], layouts:()=>fs.readdirSync(root+'/layouts').filter(x=>x.endsWith('.json')).map(x=>x.slice(0,-5)),
    run:(cmd,args)=>calls.push([cmd,args.name]), props:()=>({}), Scrollbar:{vertical:node}};
  const tools=vm.runInNewContext([source('design/ui-kit.js'),source('mods/better-config-refined/main.js'),
    '({STYLES,workspaceStyle,HEIGHT,view:new BetterConfig()})'].join('\n'),context);
  tools.view.styleFocus=[1,2,3];
  return {values,events,calls,...tools};
}

test('every installed workspace style has a layout, preview and identical shortcut defaults',()=>{
  const {STYLES,values,workspaceStyle,HEIGHT}=settings();
  const keys=require('../keys.json');
  assert.deepEqual(Array.from(STYLES,s=>s.name),['Classic','Glass','Islands']);
  for(const style of STYLES) {
    values.layout=style.id;
    assert.equal(workspaceStyle(),style);
    assert.equal(HEIGHT.band,style.band);
    const layout=require(root+'/layouts/'+style.id+'.json');
    assert.ok(fs.statSync(root+'/'+layout.preview).size>0);
    assert.deepEqual(keys['layout:'+style.id], keys['layout:task-spaces-refined']);
  }
  values.layout='other';
  assert.equal(workspaceStyle().classic,true);
});

test('style selector switches once via native action, respects current and expanded states',()=>{
  const {view,events,calls}=settings();
  view.stylePicker({});
  events['style-Classic:on_click']();
  events['style-Glass:on_click']();
  events['style-Islands:on_key_down']({key:'enter'},{stop_propagation(){}});
  assert.deepEqual(calls,[['layout.switch','task-spaces-glass'],['layout.switch','task-spaces-islands']]);
  const locked=settings();
  locked.values['refined.zen']={};
  locked.view.stylePicker({});
  assert.equal(locked.events['style-Glass:on_click'],undefined);
});

test('host icon list scrolls to the active row, cancels cleanly and commits only on pick',()=>{
  const {view,events}=settings();
  const moves=[],picked=[];
  const cx={notify(){},stop_propagation(){}};
  view.triggerFocus=new Map([['ivm',{focus(){}}]]);
  view.menuFocus={focus(){}};
  view.menuScroll={scroll_to_item:i=>moves.push(i)};
  const options=Object.fromEntries(Array.from({length:34},(_,i)=>['m'+i,'Mark '+i]));
  view.dropdown({},'bc-host-mark-ivm','IVM',options,'m3',v=>picked.push(v),()=>null);
  const open=()=>{events['bc-host-mark-ivm-trigger:on_click']({},cx);view.iconList({});};
  const key=key=>events['host-icons-page:on_key_down']({key},cx);
  open();key('end');key('escape');
  assert.equal(view.openMenu,null);
  assert.deepEqual(picked,[]);
  open();key('pagedown');key('end');key('enter');
  assert.deepEqual(moves,[3,33,3,13,33]);
  assert.deepEqual(picked,['m33']);
  assert.equal(view.openMenu,null);
});
