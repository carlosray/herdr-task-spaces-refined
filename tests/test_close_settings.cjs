const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const base = join(__dirname, '..', 'mods');
const policyKey = 'task-spaces.close-policies';

function element(id) {
  const node = { elementId: id, items: [] };
  const proxy = new Proxy(node, {
    get(target, key) {
      if (key in target) return target[key];
      if (key === 'id') return value => { target.elementId = value; return proxy; };
      if (key === 'child') return value => { target.items.push(value); return proxy; };
      if (key === 'children') return values => { target.items.push(...values); return proxy; };
      if (key === 'when') return (condition, callback) => { if (condition) callback(proxy); return proxy; };
      if (key === 'on_click') return callback => { target.click = callback; return proxy; };
      return () => proxy;
    },
  });
  return proxy;
}

function find(node, id) {
  if (node?.elementId === id) return node;
  for (const child of node?.items ?? []) {
    const result = find(child, id);
    if (result) return result;
  }
}

function content(node) {
  return typeof node === 'string' ? node : (node?.items ?? []).map(content).join(' ');
}

function harness(given, responses = [], sharedData = {}, spaceList = []) {
  const calls = [], pending = [];
  let disposed = false;
  const cx = {
    focus_handle: () => ({ focus() {} }),
    notify() {},
    timer: { after: (_delay, callback) => queueMicrotask(callback) },
    spawn(callback) {
      pending.push(Promise.resolve().then(() => {
        if (!disposed) return callback(cx);
      }));
    },
  };
  const sandbox = {
    div: element, v_flex: element, h_flex: element, View: class {},
    theme: () => ({}), props: () => given, spaces: () => spaceList, panes: () => [], DIRECTORY_TINTS: [],
    window: { viewport_size: () => ({ width: 1200, height: 800 }) },
    loadingSpinner: () => element('spinner'),
    InputState: { new: ({ value }) => ({ value: () => value, on() {} }) },
    dialogHeader: title => element().child(title),
    dialogInput: (state, id) => element(id).child(state.value()),
    trackInputFocus() {},
    button: (id, title, onClick) => element(id).child(title).on_click(onClick),
    shared: key => sharedData[key],
    setShared: (key, value) => { sharedData[key] = value; },
    closeOverlay: id => { calls.push(['close', id]); disposed = true; },
    openOverlay: spec => calls.push(['open', spec]),
    run: (name, args) => calls.push(['run', name, args]),
    notify: notice => calls.push(['notice', notice]),
    exec: async (name, args, opts) => {
      calls.push(['exec', name, Array.from(args), opts.on]);
      const data = responses.shift();
      if (data instanceof Error) throw data;
      return data;
    },
  };
  vm.createContext(sandbox);
  for (const path of ['better-sidebar-refined/views/space-menu.js', 'worktree-close-refined/main.js']) {
    const source = readFileSync(join(base, path), 'utf8')
      .replace(/^import [^\n]*\n/gm, '').replace(/^export (?:default )?/gm, '');
    vm.runInContext(source, sandbox);
  }
  return {
    cx, calls, sharedData,
    create: name => vm.runInContext('new ' + name + '()', sandbox),
    settle: () => Promise.all(pending),
  };
}

test('confirmed pool return hands off before the dialog closes and runs in its own window', async () => {
  const given = { space: 'ivm/child', machine: 'ivm', folder: '/repo/work', repo: '/repo/.git', overlay: 'confirm' };
  const visible = [{ id: given.space, machine: 'ivm', tabs: [] }];
  const modal = harness(given, [], {}, visible);
  const confirm = modal.create('WorktreeClose');
  confirm.init({}, modal.cx);
  confirm.choice = 'return';
  confirm.confirm(modal.cx);
  assert.deepEqual(modal.calls.map(([type]) => type), ['open', 'close']);
  const window = modal.calls[0][1];
  assert.equal(window.kind, 'window');
  assert.ok(window.at.x > 600 && window.at.y > 600);
  const progress = harness({ ...window.props, overlay: 'progress' }, [
    { code: 0, stdout: '{}' },
    { code: 0, stdout: '{"working":true}' },
    Error('host disconnected'),
    { code: 0, stdout: '{"action":"return","branch":"work-idle"}' },
  ], {}, visible);
  const worker = progress.create('WorktreeClose');
  worker.init({}, progress.cx);
  assert.ok(find(worker.render(), 'spinner'));
  await progress.settle();
  const operation = ([type, , args]) => type === 'exec' ? JSON.parse(args[2])[0] : type;
  assert.deepEqual(progress.calls.map(operation),
    ['prepare-close-worktree', 'run', 'finish-close-worktree', 'finish-close-worktree', 'finish-close-worktree', 'notice', 'close']);
  const polls = progress.calls.filter(call => operation(call) === 'finish-close-worktree').map(call => call[2]);
  assert.equal(polls[0].at(-1), '--retry');
  assert.deepEqual(polls[1], polls[2]);
  assert.equal(polls[0][2], polls[1][2]);
});

test('a Treehouse lease uses native Space close even with a legacy policy enabled', () => {
  const given = { space: 'ivm/child', machine: 'ivm', repo: '/repo/.git', folder: '/repo/work', overlay: 'confirm' };
  const claim = { space: 'child', main: false, repo: given.repo, pool_lease: { id: 'lease', holder: 'holder' } };
  const h = harness(given, [], {
    'task-spaces.hosts': { ivm: { checkouts: { [given.folder]: claim } } },
    [policyKey]: { [JSON.stringify(['ivm', given.repo])]: { enabled: true } },
  }, [{ id: given.space, machine: 'ivm', tabs: [] }]);
  const view = h.create('WorktreeClose');
  view.init({}, h.cx);
  assert.deepEqual(h.calls.map(([type, name, args]) => [type, name, args?.id]),
    [['close', 'confirm', undefined], ['run', 'space.close', given.space]]);
  assert.equal(h.calls[1][2].confirmed, undefined);
  assert.equal(find(view.render(), 'pick-return'), undefined);
  assert.equal(find(view.render(), 'pick-delete'), undefined);
});

test('a queued legacy close cannot prepare a destructive action for a managed claim', async () => {
  const space = { id: 'child', tabs: [] };
  const h = harness({ mode: 'progress', space: space.id, folder: '/repo/work', choice: 'delete',
    request: 'prev', overlay: 'progress' }, [], {
    'task-spaces.hosts': { local: { checkouts: {
      '/repo/work': { space: space.id, pool_lease: { id: 'lease', holder: 'holder' } },
    } } },
  }, [space]);
  const view = h.create('WorktreeClose');
  view.init({}, h.cx);
  await h.settle();
  assert.deepEqual(h.calls.map(([type, name]) => [type, name]), [['close', 'progress'], ['run', 'space.close']]);
  assert.equal(h.calls[1][2].confirmed, undefined);
});

test('progress refuses to close a Space whose tabs changed during preflight', async () => {
  const space = { id: 'child', tabs: [] };
  const response = { code: 0, stdout: '{}' };
  const h = harness({ mode: 'progress', space: 'child', folder: '/repo/work', choice: 'return',
    request: 'close-one', branch: 'work-idle', command: '', expected: '[[],[]]', overlay: 'progress' },
  [response, response], {}, [space]);
  const worker = h.create('WorktreeClose');
  worker.init({}, h.cx);
  space.tabs.push({ id: 'new-tab' });
  await h.settle();
  assert.deepEqual(h.calls.map(([type, , args]) => type === 'exec' && args[0] === 'worktree-job'
    ? JSON.parse(args[2])[0] : args[0]), ['prepare-close-worktree', 'cancel-close-worktree']);
  assert.match(content(worker.render()), /The tabs changed/);
  assert.equal(find(worker.render(), 'retry'), undefined);
});

test('the directory menu opens settings before its short-lived view is closed', async () => {
  const h = harness({ folder: '/repos/foo', name: 'foo', machine: 'ivm', overlay: 'menu' });
  const menu = h.create('DirectoryMenu');
  menu.init();
  find(menu.render(), 'directory-close-settings').click({}, h.cx);
  await h.settle();
  assert.deepEqual(h.calls.map(([action]) => action), ['open', 'close']);
  assert.equal(h.calls[0][1].mod, 'worktree-close-refined');
  assert.equal(h.calls[0][1].props.folder, '/repos/foo');
  assert.equal(h.calls[0][1].props.machine, 'ivm');
});

test('the settings view resolves the repository on its own host and loads the canonical policy', async () => {
  const key = JSON.stringify(['ivm', '/repos/foo/.git']);
  const h = harness({ mode: 'settings', folder: '/alias', machine: 'ivm', overlay: 'settings' },
    [{ code: 0, stdout: JSON.stringify({ repo: '/repos/foo/.git', folder: '/repos/foo' }) }],
    { [policyKey]: { [key]: { enabled: true, branch: 'pool-idle', command: 'git branch-idle' } } });
  const view = h.create('WorktreeClose');
  view.init({}, h.cx);
  assert.match(content(view.render()), /Checking repository/);
  assert.equal(find(view.render(), 'save'), undefined);
  await h.settle();
  assert.deepEqual(h.calls, [['exec', 'herdr-task', ['resolve-directory', '--folder', '/alias'], 'ivm']]);
  assert.match(content(view.render()), /Return options enabled.*pool-idle.*git branch-idle/);
  assert.ok(find(view.render(), 'save'));
});

test('an unavailable host shows a retry and a plain directory never gets a Save action', async () => {
  const h = harness({ mode: 'settings', folder: '/notes', machine: 'ivm' },
    [Error('IVM offline'), { code: 0, stdout: JSON.stringify({ repo: null, folder: '/notes' }) }]);
  const view = h.create('WorktreeClose');
  view.init({}, h.cx);
  await h.settle();
  assert.match(content(view.render()), /IVM offline/);
  assert.equal(find(view.render(), 'save'), undefined);
  find(view.render(), 'retry-settings').click(h.cx);
  await h.settle();
  assert.match(content(view.render()), /not a Git repository/);
  assert.equal(find(view.render(), 'save'), undefined);
  assert.equal(h.sharedData[policyKey], undefined);
});
