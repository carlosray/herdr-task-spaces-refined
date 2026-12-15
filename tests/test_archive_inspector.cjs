const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');

const source = path => readFileSync(join(__dirname, '../mods', path), 'utf8')
  .replace(/^import[\s\S]*?from ["'][^"']+["'];\n/gm, '').replace(/export default SessionHub;/, '').replace(/\bexport /g, '');
const plain = value => JSON.parse(JSON.stringify(value));
const now = Date.now();
const archive = (at = now - 5000) => ({
  id: 'pi-entry', nativeId: 'original-pi', tool: 'pi', machine: 'ivm', isAgent: true, reason: 'closed',
  cwd: '/pool/slots/one/subdir', checkout: {folder: '/pool/slots/one', main: false}, checkoutBranch: 'feature/maps',
  closedAt: at, title: 'Session recovery', spaceName: 'Orbit', lastUsedAt: now - 20000,
  lastRestoredAt: now - 90000, summary: 'Latest result from a synthetic session.',
});
function inventory(rows = [archive()]) {
  const values = { 'session-hub.state': {live: {}, archive: rows, restoring: {}} };
  const ops = [], requests = [], events = {}, texts = [], clipboard = [], tasks = [];
  let activeTab = 'active';
  const node = () => {
    let id;
    const element = new Proxy({}, {get: (_, method) => (...args) => {
      if (method === 'id') id = args[0];
      if (method === 'when' && args[0]) args[1](element);
      if (method === 'child' && typeof args[0] === 'string') texts.push(args[0]);
      if (method.startsWith('on_') && id) events[id + ':' + method] = args.at(-1);
      return element;
    }});
    return element;
  };
  const context = { ...require("./workspace-style.cjs"), View: class {}, spaces: () => [{id:'root', active:true, tabs:[{id:activeTab, active:true,pane:1}]}],
    machines: () => [{name:'ivm', layout:'ready'}], agents: () => [], focused: () => null, panes: () => [],
    props: () => ({}), checking: () => false, shared: key => values[key], setShared: (key, value) => values[key] = value,
    run: (...args) => ops.push(plain(args)), closeOverlay() {}, theme: () => ({}), div: node, h_flex: node, v_flex: node,
    svg: node, image: node, Input: {new: node}, Scrollbar: {vertical: node}, localStorage: {setItem() {}},
    exec: async (...args) => { requests.push(plain(args)); return {code:0, stdout:JSON.stringify({summary:'Cached remotely.'})}; } };
  const api = vm.runInNewContext([
    source('session-hub-refined/model.js'), source('session-hub-refined/row.js'), source('session-hub-refined/main.js'),
    '({ SessionHub, reconcile, initialState, recordVisit, conversationKey, archiveRows, archiveTags })',
  ].join('\n'), context);
  const cx = {notify() {}, stop_propagation() {}, write_to_clipboard(value) {clipboard.push(value);},
    spawn(fn) {tasks.push(fn(cx));}};
  const view = kind => Object.assign(new api.SessionHub(), {
    view:kind, filter:'', at:0, busy:new Set(), summaryAttempts:new Map(),
    scroll:{scroll_to_item(){}}, tagInput:{value:()=> 'Follow up', set_value() {}}
  });
  return {api, cx, view, ops, values, events, texts, clipboard, requests, tasks, context, changeTab(id) { activeTab = id; }};
}

test('clicking the archive row and submitting the search reveal details without starting anything', () => {
  const h = inventory(), list = h.view('archive'), detail = h.view('archive-details');
  list.render(h.cx);
  for (const label of ['Closed','Used','Restored']) assert.ok(!h.texts.includes(label));
  h.events['hub-pi-entry:on_click']({},h.cx);
  assert.deepEqual(plain(h.values['session-hub.archive-preview']),{id:'pi-entry',closedAt:archive().closedAt,space:'root',tab:'active'});
  detail.render(h.cx);
  for (const expected of ['Session recovery','Pi','original-pi','/pool/slots/one/subdir','/pool/slots/one','feature/maps',
     'Latest result from a synthetic session.','Last restored','Last used','Restore session'])
    assert.ok(h.texts.includes(expected), expected);
  h.events['copy-Resume ID:on_click']({},h.cx);
  assert.deepEqual(h.clipboard,['original-pi']);
  detail.tagFor = 'pi-entry';
  detail.addTag(h.cx);
  assert.deepEqual(plain(h.values['session-hub.state'].archive[0].tags), ['Follow up']);
  h.events['archive-inspector-close:on_click']({},h.cx);
  assert.equal(h.values['session-hub.archive-preview'],null);
  h.events['session-hub:on_key_down']({key:'enter'},h.cx);
  assert.equal(h.values['session-hub.archive-preview'].id,'pi-entry');
  assert.deepEqual(h.ops, []);
  assert.deepEqual(h.requests, []);
});

test('workspace switches only layout, restores native workspace on tab change or when the row disappears', () => {
  const h = inventory(), entry = archive(), list = h.view('archive');
  const stack = {id:'workspace-content', active:'main', children:[{id:'main'}, {id:'archive-details'}]};
  h.context.layout = () => stack;
  const methods = vm.runInNewContext(
    source('better-tabs-refined/actions/engine.js') + '\n' +
    source('better-tabs-refined/views/tab-bar.js') + '\ntabBarMethods', h.context);
  list.previewArchive(entry,h.cx);
  methods.syncEmptyWorkspace();
  assert.deepEqual(h.ops.pop(),['layout.select',{stack:'workspace-content',child:'archive-details'}]);
  stack.active='archive-details';
  h.changeTab('other');
  methods.syncEmptyWorkspace();
  assert.deepEqual(h.ops.pop(),['layout.select',{stack:'workspace-content',child:'main'}]);
  assert.equal(h.values['session-hub.archive-preview'],null);
  list.previewArchive(entry,h.cx);
  h.values['session-hub.state'].archive=[];
  methods.syncEmptyWorkspace();
  assert.deepEqual(h.ops.pop(),['layout.select',{stack:'workspace-content',child:'main'}]);
});

test('archive stays newest closed first even with a legacy sort argument; tags and cwd are searchable', () => {
  const restored = {...archive(), id:'restored', nativeId:'old-session', tags:['Bugfix'], closedAt:now-50};
  const newClose = {...archive(), id:'just-closed', nativeId:'new-session', lastRestoredAt:undefined,
    closedAt:now, lastUsedAt:now-1000, cwd:'/other'};
  const h=inventory([restored,newClose]);
  const ids = (filter, order) => plain(h.api.archiveRows(h.values['session-hub.state'],filter,order).map(row=>row.id));
  assert.deepEqual(ids('', 'closed'),['just-closed','restored']);
  assert.deepEqual(ids('', 'used'),['just-closed','restored']);
  assert.deepEqual(ids('', 'restored'),['just-closed','restored']);
  assert.deepEqual(ids('slot bugfix','closed'),['restored']);
  assert.deepEqual(plain(h.api.archiveTags(['Bugfix',' bugfix ','Later'])),['Bugfix','Later']);
});

test('exact observed restore preserves tags and records restoration; switching sessions cannot inherit them', () => {
  const h=inventory();
  const entry={...archive(), tags:['review']};
  const live={...entry, address:'t-live', firstSeen:now, generation:'new', space:'fixture'};
  const key=h.api.conversationKey(entry);
  const launch = {at:now-10,existing:[],space:live.space,cwd:entry.cwd};
  const initial={...h.api.initialState(), archive:[entry], restoreStarted:{[key]:launch}};
  const restored=h.api.reconcile(initial,{entries:[live]},now+100);
  assert.equal(restored.archive.length,0);
  assert.equal(restored.live['t-live'].lastRestoredAt,now+100);
  const switched=h.api.reconcile(restored,{entries:[{...live,tags:undefined,lastRestoredAt:undefined,
    nativeId:'different',firstSeen:now}],focused:live.address},now+120);
  assert.ok(!switched.live['t-live'].tags);
  assert.ok(!switched.live['t-live'].lastRestoredAt);
  assert.equal(switched.archive[0].nativeId,entry.nativeId);
  assert.equal(switched.archive[0].lastRestoredAt,now+100);
  assert.equal(switched.archive[0].summaryPending,true);
  assert.equal(switched.archive[0].summary,undefined);
  assert.deepEqual(plain(switched.archive[0].tags),['review']);
  const alreadyLive=h.api.reconcile({...initial,restoreStarted:{[key]:{...launch,existing:[live.address]}}},
    {entries:[{...live,firstSeen:now-100}]},now+100);
  assert.equal(alreadyLive.archive.length,1);
  assert.equal(alreadyLive.live['t-live'].lastRestoredAt,entry.lastRestoredAt);
});

test('managed restoration waits for the receipt and exact terminal, tab, cwd and lease', () => {
  const h=inventory(), entry = {...archive(), checkout: {
    flat:true, folder:'/pool/slots/one', task:'task', space:'task', repo:'/repo/.git',
    gitdir:'/repo/.git/worktrees/one', pool_lease:{id:'lease',holder:'owner'}}};
  const key=h.api.conversationKey(entry);
  const launch={at:now-10,existing:[],managed:true,space:'ivm/task',cwd:entry.cwd};
  const initial={...h.api.initialState(), archive:[entry], restoreStarted:{[key]:launch}};
  const row = {...entry, space:'ivm/task', tab:'ivm/tab', address:'ivm/t2', firstSeen:now, lastRestoredAt:undefined};
  const early = h.api.reconcile(initial, {entries:[row]}, now);
  assert.equal(early.archive.length,1);
  assert.equal(early.live[row.address].lastRestoredAt,undefined);
  const receipt={...launch,terminal:row.address,tab:row.tab};
  const ready={...early,restoreStarted:{[key]:receipt}};
  const wrong=h.api.reconcile(ready,{entries:[{...row,cwd:'/other'}]},now+100);
  assert.equal(wrong.archive.length,1);
  assert.equal(wrong.live[row.address].lastRestoredAt,undefined);
  const restored=h.api.reconcile(ready,{entries:[row]},now+100);
  assert.equal(restored.archive.length,0);
  assert.equal(restored.live[row.address].lastRestoredAt,now+100);
  assert.deepEqual(plain(restored.restoreStarted),{});
});

test('summary is retrieved on the exact owning host and stale completions cannot overwrite a later close', async () => {
  const old = {...archive(), summaryPending:true};
  const h = inventory([old]), service = h.view('service');
  let done;
  h.context.exec = (...args) => { h.requests.push(plain(args)); return new Promise(resolve => done=resolve); };
  service.collectArchiveSummary(h.cx);
  service.collectArchiveSummary(h.cx);
  assert.equal(h.requests.length,1);
  assert.deepEqual(h.requests[0],['herdr-session-probe',['--summary','pi','--id','original-pi'],{on:'ivm',timeout:5000}]);
  const newer = {...old, closedAt:now, summary:undefined};
  h.values['session-hub.state'].archive=[newer];
  done({code:0,stdout:'{"summary":"no longer current"}'});
  await Promise.all(h.tasks);
  assert.equal(h.values['session-hub.state'].archive[0].summary,undefined);
  assert.equal(h.values['session-hub.state'].archive[0].summaryPending,true);
  assert.deepEqual(h.ops,[]);
});
