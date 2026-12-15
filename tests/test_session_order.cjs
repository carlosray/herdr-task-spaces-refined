const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = join(__dirname, '../mods/better-sidebar-refined/views');
const make = (id, created, parent = null) => ({ id, created, parent });
const ids = rows => rows.map(row => row.id).join(',');
const rows = [make('worker-b', 5, 'manager'), make('later', 2), make('worker-a', 3, 'manager'),
  make('grandchild', 4, 'worker-a'), make('manager', 1)];

function load() {
  const script = readFileSync(join(source, 'session-order.js'), 'utf8');
  return vm.runInNewContext(script.replace(/^export /gm, '') + '\n({ arrangeSessions, sessionDropOrder })');
}

test('sorts roots by creation time and puts each managed subtree directly below its manager', () => {
  assert.equal(ids(load().arrangeSessions(rows)), 'manager,worker-a,grandchild,worker-b,later');
});

test('keeps orphan and cyclic relationships visible once, using stable order when creation time is absent', () => {
  const group = [make('unknown', null), make('orphan', 1, 'outside'), make('a', 2, 'b'),
    make('b', 3, 'a'), make('another-unknown', null)];
  assert.equal(ids(load().arrangeSessions(group)), 'orphan,unknown,another-unknown,a,b');
});

test('manual placement takes precedence and new rows can still follow their manager', () => {
  const { arrangeSessions, sessionDropOrder } = load();
  const defaultRows = arrangeSessions(rows);
  const saved = sessionDropOrder(defaultRows, 'worker-a', 'manager', false);
  assert.equal(Array.from(saved).join(','), 'worker-a,manager,grandchild,worker-b,later');
  const added = [...rows, make('new-child', 6, 'manager'), make('new-root', 8)];
  assert.equal(ids(arrangeSessions(added, saved)), 'worker-a,manager,grandchild,worker-b,new-child,later,new-root');
  assert.equal(sessionDropOrder(defaultRows, 'manager', 'worker-a', false), null);
  assert.equal(sessionDropOrder(defaultRows, 'manager', 'outside', true), null);
});

function dragFixture() {
  const stored = {}, moves = [];
  const scripts = ['session-order.js', 'session-drag.js'].map(file => readFileSync(join(source, file), 'utf8')
    .replace(/^import .*\n/gm, '').replace(/^export /gm, ''));
  const Drag = vm.runInNewContext(scripts.join('\n') + '\nSessionDrag', {
    shared: key => stored[key], setShared: (key, value) => { stored[key] = value; },
    spaceContext: space => ({ folder: space.folder }), notify() {},
  });
  const drag = new Drag();
  const folder = '/demo/repo';
  const view = {
    spaceList: [{ id: 'space', folder }, { id: 'same-folder', folder }, { id: 'other-folder', folder: '/demo/other' }],
    paneList: [{ tab: 'split', terminal: 't1', cwd: folder }, { tab: 'split', terminal: 't2', cwd: folder },
      { tab: 'simple', terminal: 't3', cwd: folder }],
    terminalByAddress: new Map(),
  };
  drag.submit = request => moves.push(request);
  drag.frame(view);
  return { stored, drag, moves, view };
}
const pointer = (y, localY = y) => ({ position: { x: 0, y }, local_position: { y: localY }, bounds: { height: 32 } });
const cx = { notify() {}, stop_propagation() {} };

test('an in-list drag saves its exact scope, even for a session in a split tab', () => {
  const { drag, stored, view, moves } = dragFixture();
  drag.arrange('space-order', rows);
  drag.begin('t1', 'split', 'space', pointer(0), cx, 'space-order', 'manager');
  assert.equal(drag.dropRow('space-order', 'manager', 'space', pointer(1), cx), false);
  assert.deepEqual(stored, {});
  assert.equal(drag.dropRow('space-order', 'later', 'space', pointer(160, 28), cx), true);
  assert.equal(moves.length, 0);
  assert.equal(drag.suppressClick(), true);
  drag.frame(view);
  assert.equal(ids(drag.arrange('space-order', rows)), 'worker-a,grandchild,worker-b,later,manager');
  assert.equal(ids(drag.arrange('host-order', rows)), 'manager,worker-a,grandchild,worker-b,later');
});

test('dropping on another Space still transfers only a single terminal in the same folder', () => {
  const { drag, stored, moves } = dragFixture();
  for (const [tab, terminal, target] of [
    ['simple', 't3', 'other-folder'], ['split', 't1', 'same-folder'], ['simple', 't3', 'same-folder'],
  ]) {
    drag.begin(terminal, tab, 'space', pointer(0), cx, 'space-order', 'manager');
    drag.drop(target, pointer(96), cx);
  }
  assert.equal(JSON.stringify(moves), '[{"source":"space","target":"same-folder","tab":"simple","terminal":"t3"}]');
  assert.deepEqual(stored, {});
});

test('fresh CLI launches lead their group without undoing drags or splitting manager trees', () => {
  const script = readFileSync(join(source, 'session-order.js'), 'utf8');
  const { agentSession, arrangeSessions } = vm.runInNewContext(script.replace(/^export /gm, '') + '\n({agentSession,arrangeSessions})');
  const view = {terminalByAddress:new Map(), managers:new Map([['worker','a']])};
  function entry(address, stamp) {
    view.terminalByAddress.set(address,{created_ms:1,labels:{'cli.started':stamp}});
    return agentSession({address},view);
  }
  const a=entry('a'), b=entry('b'), x=entry('x','12'), y=entry('y','23'), worker=entry('worker','45');
  const list=[a,b,x,y,worker];
  assert.equal(ids(arrangeSessions(list,[b.id,a.id])),ids([y,x,b,a,worker]));
  assert.equal(ids(arrangeSessions(list,[x.id,b.id,y.id,a.id])),ids([x,b,y,a,worker]));
  const reused=entry('b','85');
  assert.equal(ids(arrangeSessions([a,reused,x],[a.id,b.id])),ids([reused,x,a]));
});
