const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');

function script(path) {
  return readFileSync(join(__dirname, '../mods', path), 'utf8')
    .replace(/^import[\s\S]*?from ["'][^"']+["'];\n/gm, '').replace(/export default SessionHub;/, '').replace(/\bexport /g, '');
}

for (const [dir, file] of [['session-hub-refined','main.js'], ['session-recent-refined','hub.js'], ['better-sidebar-refined/views/session-hub','main.js']]) {
  test(`${dir}: Recent paints and opens the selected session`, () => {
    const events = {}, texts = [], actions = [], menus = [];
    let inRow = false;
    const el = new Proxy({}, {get: (_, name) => (...args) => {
      if (name === 'when' && args[0]) args[1](el);
      if (name === 'child' && typeof args[0] === 'string') texts.push(args[0]);
      if (name.startsWith('on_')) {
        assert.ok(!inRow, `${name} registered during virtual list layout`);
        events[name] = args.at(-1);
      }
      return el;
    }});
    const entry = (address,title,isAgent) => ({address,title,isAgent,status:'idle',cwd:'/repo',space:'demo',firstSeen:1});
    const live = {t1:entry('t1','Fixture agent',true), t2:entry('t2','Fixture shell',false)};
    const context = { ...require("./workspace-style.cjs"), View:class {}, checking:()=>false, theme:()=>({}), machines:()=>[], agents:()=>[],
      props:()=>({overlay:'recent'}), shared:key=>key==='session-hub.state'?{live,visits:{t1:2,t2:1}}:null,
      run:(op,{terminal})=>actions.push([op,terminal]), closeOverlay:id=>actions.push(['close',id]),
      openOverlay:opts=>menus.push(opts.props), div:()=>el, h_flex:()=>el, v_flex:()=>el, svg:()=>el,
      Input:{new:()=>el}, Scrollbar:{vertical:()=>el},
      v_virtual_list:(_id,n,_height,key,render)=>{
        inRow=true;
        try { assert.equal(render({start:0,end:n}).length,n); } finally { inRow=false; }
        return el;
      }};
    const Hub = vm.runInNewContext([script(`${dir}/model.js`),script(`${dir}/row.js`),script(`${dir}/${file}`),'SessionHub'].join('\n'),context);
    const view = new Hub(); Object.assign(view,{view:'recent',filter:'',at:0,busy:new Set(),scroll:{scroll_to_item(){}}});
    const cx = {stop_propagation(){}, notify(){}};
    view.render(cx);
    assert.ok(texts.includes('Fixture agent') && texts.includes('Fixture shell'));
    events.on_key_down({key:'down'},cx);
    events.on_key_down({key:'enter'},cx);
    assert.deepEqual(actions.splice(0),[['pane.focus','t2'],['close','recent']]);
    events.on_key_down({key:'up'},cx);
    events.on_key_down({key:'enter'},cx);
    assert.deepEqual(actions.splice(0),[['agent.focus','t1'],['close','recent']]);
    events.on_item_click('t1',cx);
    assert.deepEqual(actions.splice(0),[['agent.focus','t1'],['close','recent']]);
    for (const key of ['t2','absent','t1']) events.on_item_secondary_click(key,{},cx);
    assert.deepEqual(menus.map(menu=>[menu.view,menu.terminal]),[['session-menu','t1']]);
    view.filter='no such session'; view.render(cx);
    assert.ok(texts.includes('No matching sessions. Clear the search.'));
    events.on_key_down({key:'enter'},cx); assert.equal(actions.length,0);
    delete live.t1; delete live.t2; view.filter=''; view.render(cx);
    assert.ok(texts.includes('No recent sessions yet.'));
  });
}
