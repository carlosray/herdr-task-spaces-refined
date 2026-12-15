const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const source = readFileSync(join(__dirname, '../mods/linked-changes-refined/main.js'), 'utf8')
  .replace(/^import [^\n]*\n/gm, '').replace('export default ', '');

test('Changes follows the focused checkout outside render without polling Git on every tick', async () => {
  let active = '/fixture/main', inRender = false, text = '', now = 1000;
  const timers = [], pending = [], git = [], reset = [];
  const el = new Proxy({}, { get: () => () => el });
  const cx = {
    timer: { every: (ms, callback) => { timers.push({ ms, callback }); } },
    spawn: callback => { pending.push(callback(cx)); },
    focus_handle() {}, notify() {},
  };
  const view = vm.runInNewContext(source + '\nnew Changes()', {
    View: class {}, v_flex: () => el, div: () => el, cardHeader: () => el, Editor: { new: () => el },
    theme: () => ({}), settings: () => ({}), TYPE: {}, RADIUS: {}, SPACE: {},
    props: () => ({}), referenceFocus() {}, checking: () => false, Date: { now: () => now },
    EditorState: { new: () => ({ value: () => text, set_value: value => { text = value; },
      set_selected_range: () => { assert.equal(inRender, false, 'EditorState mutation during render'); reset.push('editor'); } }) },
    InputState: { new: () => ({ on() {},
      set_value: () => { assert.equal(inRender, false, 'InputState mutation during render'); reset.push('input'); } }) },
    spaces: () => [{ active: true, folder: '/fixture/main' }],
    focused: () => ({ pane: 'focused' }), panes: () => [{ pane: 'focused', cwd: active }],
    diffRows: () => [], exec: async (_tool, _args, { cwd }) => {
      git.push(cwd);
      return { code: 1, stderr: 'not a git repository' };
    },
  });
  view.init({}, cx);
  await Promise.all(pending.splice(0));
  assert.deepEqual(git.splice(0), ['/fixture/main']);
  reset.length = 0;
  text = 'Previous diff';
  active = '/fixture/checkout-a';
  inRender = true;
  try {
    view.render(cx);
    active = '/fixture/checkout-b';
    view.render(cx);
  } finally { inRender = false; }
  assert.deepEqual(reset, []);
  assert.equal(timers.length, 1);
  const { ms, callback } = timers[0];
  assert.ok(ms < 1000, 'Focus refresh should not wait for the Git status poll');
  callback(cx);
  await Promise.all(pending.splice(0));
  assert.deepEqual(reset, ['editor', 'input']);
  assert.deepEqual(git, ['/fixture/checkout-b']);
  assert.deepEqual(JSON.parse(view.context), { cwd: '/fixture/checkout-b', on: null });
  now += 1000;
  callback(cx);
  assert.deepEqual(git, ['/fixture/checkout-b']);
  now += 9000;
  callback(cx);
  await Promise.all(pending.splice(0));
  assert.deepEqual(git, ['/fixture/checkout-b', '/fixture/checkout-b']);
});
