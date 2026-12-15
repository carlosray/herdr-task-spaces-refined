const {test} = require('node:test');
const assert = require('node:assert/strict');

async function load() {
  return import('../mods/better-sidebar-refined/views/attention-policy.js');
}

const direct = {address: 't1', created_ms: 10, labels: {}, state: 'live'};
const worker = {address: 'ivm/t2', created_ms: 12, state: 'live',
  labels: {'orchestration.parent-session': 'conversation-id'}};

test('managed agents are quiet by default and each session overrides its default', async () => {
  const {silenced, overrideFor, displayStatus} = await load();
  assert.equal(silenced(worker, {}), true);
  assert.equal(silenced(direct, {}), false);
  assert.equal(silenced({...direct, parent: 't3'}, {}), true);
  assert.equal(silenced(worker, {managed: true}), false);
  const preference = {overrides: { ...overrideFor({}, worker, false), ...overrideFor({}, direct, true)}};
  assert.equal(silenced(worker, preference), false);
  assert.equal(silenced(direct, preference), true);
  assert.equal(silenced({...direct, address: 'ivm/t1'}, preference), false);
  assert.equal(silenced({...direct, created_ms: 11}, preference), false);
  assert.equal(displayStatus('done', direct, preference), 'idle');
  assert.equal(displayStatus('blocked', direct, preference), 'idle');
  assert.equal(displayStatus('working', direct, preference), 'working');
});

test('native notification filtering leaves unrelated notifications in place', async () => {
  const {toastAddress} = await load();
  const action = {name: 'agent.focus', args: {terminal: worker.address}};
  assert.equal(toastAddress({title: 'Agent finished', level: 'info', action}), worker.address);
  assert.equal(toastAddress({title: 'Agent needs you', level: 'error', action}), worker.address);
  assert.equal(toastAddress({title: 'Build failed', level: 'error', action}), null);
  assert.equal(toastAddress({title: 'Task finished', action: {name: 'pane.focus', args: {terminal: 't1'}}}), null);
});

test('observes transitions once and supports native child completion without a pane', async () => {
  const {AttentionTransitions, overrideFor} = await load();
  const tracker = new AttentionTransitions();
  const view = {placed: new Set(['t1']), visible: new Set(), owned: new Set(['t1', 'ivm/t2'])};
  const terminals = (a, b) => [{...direct, status: a}, {...worker, status: b, parent: 't3'}];
  assert.deepEqual(tracker.update(terminals('working', 'working'), view, {}), []);
  const done = tracker.update(terminals('idle', 'idle'), view, {});
  assert.deepEqual(done.map(({terminal, kind, needsToast}) => [terminal.address, kind, needsToast]), [['t1', 'done', false]]);
  const prefs = {overrides: overrideFor({}, worker, false)};
  assert.deepEqual(tracker.update(terminals('idle', 'idle'), view, prefs), []);
  const blocked = tracker.update(terminals('idle', 'blocked'), view, prefs);
  assert.deepEqual(blocked.map(({terminal, kind, needsToast}) => [terminal.address, kind, needsToast]), [['ivm/t2', 'blocked', true]]);
  assert.deepEqual(tracker.update(terminals('idle', 'error'), view, prefs), []);
  tracker.update(terminals('working', 'idle'), {...view, visible: new Set(['t1'])}, prefs);
  assert.deepEqual(tracker.update(terminals('idle', 'idle'), {...view, visible: new Set(['t1'])}, prefs), []);
});
