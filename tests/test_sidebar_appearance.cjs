const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const source = readFileSync(join(__dirname, '../mods/better-sidebar-refined/views/ui.js'), 'utf8')
  .replace(/^import .*?;\n/gms, '').replace(/^export /gm, '');

function sidebar(preference, highlight, div) {
  return vm.runInNewContext(source + '\n({sidebarIndent, SIDEBAR_ICON_SLOT, SIDEBAR_TITLE_INSET,' +
    ' taskMode: typeof taskSeparation === "function" ? taskSeparation : undefined,' +
    ' highlightMode: sessionHighlight, paintHighlight: highlightSession})', { ...require("./workspace-style.cjs"),
    shared: key => ({
      'better-sidebar.appearance': preference,
      'better-sidebar.session-highlight': highlight,
    })[key],
    div,
  });
}

test('spaces remember each separation style and fall back to Classic', () => {
  assert.equal(typeof sidebar().taskMode, 'function');
  assert.equal(sidebar().taskMode(),'guides');
  for (const value of ['classic', 'future-style']) assert.equal(sidebar(value).taskMode(), 'classic');
  for (const value of ['islands', 'dividers', 'spaced', 'guides']) assert.equal(sidebar(value).taskMode(), value);
});

test('icon and text columns align for each task and checkout', () => {
  const { sidebarIndent, SIDEBAR_ICON_SLOT, SIDEBAR_TITLE_INSET } = sidebar('islands');
  const disclosure = 12 + 5;
  assert.equal(sidebarIndent(1, false), disclosure);
  assert.equal(sidebarIndent(2, false), sidebarIndent(1, true) + disclosure);
  assert.equal(SIDEBAR_TITLE_INSET, disclosure + SIDEBAR_ICON_SLOT + 5);
});

test('session highlight is independent of task background and defaults to the left bar', () => {
  for (const style of ['classic', 'islands', 'dividers', 'spaced', 'guides']) {
    assert.equal(typeof sidebar(style).highlightMode, 'function');
    assert.equal(sidebar(style).highlightMode(),'bar');
    for (const mode of ['fill', 'unknown']) assert.equal(sidebar(style, mode).highlightMode(), 'fill');
    for (const mode of ['outline', 'bar', 'underline']) assert.equal(sidebar(style, mode).highlightMode(), mode);
  }
});

test('alternate session highlights paint an overlay without changing row dimensions', () => {
  function element() {
    const calls = new Map();
    const node = new Proxy({}, {get(_, method) {
      if (method === 'calls') return calls;
      return (...args) => { calls.set(method, args); return node; };
    }});
    return node;
  }
  const { paintHighlight } = sidebar('classic', 'fill', element);
  assert.equal(typeof paintHighlight, 'function');
  const theme = { selected: 'selected', accent: 'accent' };
  const expected = {
    outline: { border_1: [], border_color: ['accent'] },
    bar: { w: [2], left: [0] },
    underline: { h: [1], bottom: [0] },
  };
  for (const [mode, properties] of Object.entries(expected)) {
    const row = element();
    assert.equal(paintHighlight(row, theme, mode), row);
    assert.deepEqual([...row.calls.keys()], ['relative', 'child']);
    const [overlay] = row.calls.get('child');
    assert.ok(overlay.calls.has('absolute'));
    for (const [method, args] of Object.entries(properties)) assert.deepEqual(overlay.calls.get(method), args);
  }
  const row = element();
  paintHighlight(row, theme, 'fill', 'tinted');
  assert.deepEqual([...row.calls], [['bg', ['tinted']]]);
});

test('indented and guided children use only the left edge and preserve the original row', () => {
  function element() {
    const calls = new Map(), children = [];
    const el = new Proxy({}, {get(_, method) {
      if (method === 'calls') return calls;
      if (method === 'children') return children;
      if (method === 'when') return (yes, fn) => yes ? fn(el) : el;
      if (method === 'child') return child => {children.push(child); return el;};
      return (...args) => {calls.set(method,args); return el;};
    }});
    return el;
  }
  const spaceChild = vm.runInNewContext(source + '\nspaceChild',{h_flex:element,div:element});
  for (const [mode, inset] of [[undefined,17], ['aligned',17], ['indent',29], ['line',29]]) {
    const row=element();
    const result=spaceChild(row,17,mode,{foreground:'ink'},true);
    assert.deepEqual(result.calls.get('pl'),[inset]);
    assert.ok(!result.calls.has('pr') && !result.calls.has('padding'));
    assert.equal(result.children.at(-1),row);
    assert.deepEqual([...row.calls.keys()],['flex_1','min_w']);
    if (mode==='line') {
      const guide=result.children[0];
      assert.deepEqual(guide.calls.get('left'),[14]);
      assert.deepEqual(guide.calls.get('bg'),['ink']);
      assert.deepEqual(guide.calls.get('opacity'),[.18]);
    }
  }
});

test('layout settings do not expose historical per-mod controls',()=>{
  const config=readFileSync(join(__dirname,'../mods/better-config-refined/main.js'),'utf8');
  assert.doesNotMatch(config,/SIDEBAR_HIERARCHY|TASK_SEPARATORS|SESSION_HIGHLIGHTS|fieldsOf/);
  assert.match(config,/Experimental/);
});
