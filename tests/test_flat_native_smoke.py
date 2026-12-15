"""Opt-in real App/Core/Treehouse smoke (requires desktop session or Xvfb).

HERDR_FLAT_NATIVE=1 python3 -B tests/test_flat_native_smoke.py -v
Set HERDR_FLAT_SOURCE to test a different source checkout and
HERDR_FLAT_MIGRATION=1 to include the optional native placement migration.
All commands inherit only fixture state. Never drive an already running window.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / '.github/ci'))
from preview_capture import core_doc, isolated_env, start_isolated_core, wait_for  # noqa: E402


@unittest.skipUnless(os.environ.get('HERDR_FLAT_NATIVE') == '1', 'opt in to isolated native smoke')
class FlatNativeSmoke(unittest.TestCase):
    def setUp(self):
        tools = {name: shutil.which(name) for name in ('hc', 'herdr-app', 'treehouse', 'git')}
        self.assertTrue(all(tools.values()), f'Missing smoke dependencies: {tools}')
        self.hc, self.app, self.treehouse = (tools[name] for name in ('hc', 'herdr-app', 'treehouse'))
        temp = tempfile.TemporaryDirectory(prefix='hf-native-', dir='/tmp')
        self.addCleanup(temp.cleanup)
        self.scratch = Path(temp.name).resolve()
        self.env = isolated_env(self.scratch, self.scratch.name)
        self.env['TREEHOUSE_ROOT'] = str(self.scratch / 'pool')
        self.home = Path(self.env['HOME'])
        self.source = Path(os.environ.get('HERDR_FLAT_SOURCE', ROOT)).resolve()
        task_script = self.source / 'host/herdr_task.py'
        self.assertTrue(task_script.is_file(), f'Backend not found: {task_script}')
        # Production workers use their own script path. The UI and diagnostics
        # use the fixture PATH; never allow an installed herdr-task to resolve.
        (self.home / '.local/bin/herdr-task').symlink_to(task_script)
        initialized = Path(self.env['HERDR_APP_HOME'])
        initialized.mkdir()
        (initialized / 'settings.json').write_text(json.dumps({'telemetry': False}))
        self.repo = self.home / 'atlas'
        self.repo.mkdir()
        self.git('init', '-q', '-b', 'trunk')
        self.git('config', 'herdr.worktreePool', 'treehouse')
        (self.repo / 'README.txt').write_text('Synthetic fixture\n')
        self.git('add', 'README.txt')
        self.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Baseline')
        self.assertNotEqual(self.call(self.app, 'status', check=False).returncode, 0,
                            'Refusing to drive a pre-existing App window')
        start_isolated_core(self.call, self.hc, self.env)
        self.addCleanup(self.stop_core)
        with (self.scratch / 'app.log').open('w') as log:
            window = subprocess.Popen([self.app], env=self.env, cwd=self.home, stdin=subprocess.DEVNULL,
                                      stdout=log, stderr=log)
        self.addCleanup(self.stop_window, window)
        wait_for(lambda: self.call(self.app, 'status', check=False).returncode == 0)
        self.action('space.new', name='Atlas QA', folder=str(self.repo), tab='Main', argv=self.marker_argv('Main'))
        self.root = wait_for(lambda: next((s for s in self.spaces() if s['name'] == 'Atlas QA' and s['tabs']), None))
        self.sid = self.root['id']
        self.main_tab = self.root['tabs'][0]['id']
        self.task('register', '--space', self.sid, '--name', 'Atlas QA', '--folder', str(self.repo))
        wait_for(lambda: self.main_tab in self.doc_tabs(self.sid))

    def call(self, *argv, check=True, cwd=None, input=None):
        result = subprocess.run(argv, env=self.env, cwd=cwd or self.home, input=input,
                                capture_output=True, text=True, timeout=40)
        if check and result.returncode:
            raise RuntimeError(f'{argv[0]} {argv[1:]}: {result.returncode}: {result.stderr or result.stdout}')
        return result

    def get(self, *argv, **kwargs):
        return json.loads(self.call(*argv, **kwargs).stdout)

    def git(self, *argv):
        return self.call('git', *argv, cwd=self.repo).stdout.strip()

    def task(self, *argv, check=True):
        return self.get(sys.executable, '-B', str(self.source / 'host/herdr_task.py'), *argv, check=check)

    def allocate(self, *argv):
        provisional_tabs = set()

        def reconcile():
            reply = self.task('new-worktree', '--task', self.sid, '--stay', *argv, check=False)
            if reply.get('waiting') is True:
                provisional_tabs.add(reply['tab'])
                self.assertEqual(len(provisional_tabs), 1, 'Retry changed the assigned tab ID')
                return None
            self.assertNotIn('error', reply)
            if provisional_tabs:
                self.assertEqual(provisional_tabs, {reply['tab']})
            return reply

        return wait_for(reconcile)

    def action(self, command, **kwargs):
        self.call(self.app, 'do', command, json.dumps(kwargs))

    def spaces(self):
        return self.get(self.app, 'ls')['spaces']

    def doc_tabs(self, sid):
        return {tab['id']: tab for space in (core_doc(self.call, self.hc)['value'] or {}).get('spaces', [])
                if space['id'] == sid for tab in space['tabs']}

    def get_terminal(self, address):
        return self.get(self.hc, 'get', address, '--json')

    def leases(self):
        rows = self.get(self.treehouse, 'status', '--json', cwd=self.repo)
        for row in rows:
            self.assertTrue(Path(row['path']).resolve().is_relative_to(self.scratch), 'Pool escaped scratch state')
        return {row['lease_id']: row for row in rows if row.get('lease_id')}

    def marker_argv(self, name):
        return [sys.executable, '-I', '-c', 'import sys,time; print(sys.argv[1],flush=True); time.sleep(180)', name]

    def stop_window(self, window):
        if window.poll() is None:
            window.terminate()
            try:
                window.wait(timeout=8)
            except subprocess.TimeoutExpired:
                window.kill()
                window.wait(timeout=3)

    def stop_core(self):
        try:
            for row in self.get(self.hc, 'ls', '--json')['terminals']:
                if row['state'] == 'live' and '/' not in row['address']:
                    self.call(self.hc, 'kill', row['address'], check=False)
        finally:
            self.call(self.hc, 'server', 'stop', check=False)

    def tab_for(self, sid, tab_id):
        return next((t for s in self.spaces() if s['id'] == sid for t in s['tabs']
                     if t['id'] == tab_id and t['terminals']), None)

    def tabs_named(self, sid, title):
        return next((t for s in self.spaces() if s['id'] == sid for t in s['tabs']
                     if t['name'] == title and t['terminals']), None)

    def assert_native(self, sid, tab_id, address, folder):
        tab = wait_for(lambda: self.tab_for(sid, tab_id))
        self.assertEqual([x['terminal'] for x in tab['terminals']], [address])
        detail = self.get_terminal(address)
        self.assertEqual(detail['state'], 'live')
        self.assertEqual(Path(detail['cwd']).resolve(), Path(folder).resolve())
        wait_for(lambda: tab_id in self.doc_tabs(sid))
        return detail

    def close_tab(self, tab_id, address):
        self.action('tab.select', id=tab_id)
        self.action('tab.close', id=tab_id)
        wait_for(lambda: tab_id not in self.doc_tabs(self.sid))
        wait_for(lambda: not any(x['address'] == address and x['state'] == 'live'
                                 for x in self.get(self.hc, 'ls', '--json')['terminals']))

    def rescan(self):
        # No mock or fabricated disappearance: complete observations reflect the
        # fixture App's currently published tabs and only the actual Core cwd.
        rows = [{'space': self.sid, 'folder': str(self.repo)}]
        for tab_id in self.doc_tabs(self.sid):
            tab = self.tab_for(self.sid, tab_id)
            for terminal in (tab or {}).get('terminals', []):
                detail = self.get_terminal(terminal['terminal'])
                rows.append({'space': self.sid, 'folder': detail['cwd'], 'terminal': detail['address'], 'tab': tab_id})
        return self.task('observe', '--complete', '--json', json.dumps(rows))

    def test_two_leases_replay_and_independent_guarded_return(self):
        one = ['--request-id', 'request-a', '--branch', 'feature-a']
        first = self.allocate(*one)
        repeated = self.allocate(*one)
        self.assertEqual(first['pool_lease'], repeated['pool_lease'])
        # The frozen baseline successfully acquires a real lease but opens a child Space.
        self.assertEqual(first['space'], self.sid, 'allocation escaped the main-backed native task Space')
        self.assertTrue(first['flat'])
        for key in ('task', 'space', 'tab', 'terminal', 'folder'):
            self.assertEqual(first[key], repeated[key], key)
        second = self.allocate('--request-id', 'request-b')
        self.assertTrue(second['flat'])
        self.assertEqual({first['task'], second['task'], first['space'], second['space']}, {self.sid})
        self.assertNotEqual(first['folder'], second['folder'])
        a, b = (row['pool_lease']['id'] for row in (first, second))
        self.assertNotEqual(a, b)
        self.assertEqual(set(self.leases()), {a, b})
        snapshot = self.task('snapshot')
        for row, lease in ((first, a), (second, b)):
            self.assertEqual(self.leases()[lease]['lease_holder'], row['pool_lease']['holder'])
            self.assertEqual(snapshot['flat_leases'][lease]['space'], self.sid)
            self.assert_native(self.sid, row['tab'], row['terminal'], row['folder'])
        self.assertEqual([s['id'] for s in self.spaces() if s['id'] == self.sid or any(
            t['id'] in {first['tab'], second['tab']} for t in s['tabs'])], [self.sid])
        native_order = list(self.doc_tabs(self.sid))
        self.assertCountEqual(native_order, [self.main_tab, first['tab'], second['tab']])
        for row in (first, second):
            self.action('tab.select', id=row['tab'])
            self.assertEqual(list(self.doc_tabs(self.sid)), native_order)
            root = next(s for s in self.spaces() if s['id'] == self.sid)
            self.assertEqual([t['id'] for t in root['tabs']], native_order)

        self.action('tab.new', space=self.sid, name='Second user of A', folder=first['folder'],
                    argv=self.marker_argv('Other user of A'))
        another = wait_for(lambda: self.tabs_named(self.sid, 'Second user of A'))
        another_addr = another['terminals'][0]['terminal']
        self.assert_native(self.sid, another['id'], another_addr, first['folder'])
        self.close_tab(first['tab'], first['terminal'])
        self.rescan()
        self.assertEqual(set(self.leases()), {a, b}, 'A is still occupied by the second native terminal')

        dirty = Path(first['folder']) / 'do-not-delete.txt'
        dirty.write_text('synthetic unsaved work\n')
        self.close_tab(another['id'], another_addr)
        self.close_tab(second['tab'], second['terminal'])

        def only_a_remains():
            self.rescan()
            self.assertEqual(dirty.read_text(), 'synthetic unsaved work\n')
            current = self.leases()
            self.assertIn(a, current, 'dirty checkout A lost its lease')
            return set(current) == {a}

        wait_for(only_a_remains)
        self.assertEqual(list(self.doc_tabs(self.sid)), [self.main_tab])
        dirty.unlink()

        def all_returned():
            self.rescan()
            return not self.leases()

        wait_for(all_returned)
        self.assertEqual(list(self.doc_tabs(self.sid)), [self.main_tab])

    @unittest.skipUnless(os.environ.get('HERDR_MULTI_NATIVE') == '1', 'optional multi-repository smoke not enabled')
    def test_multi_repository_leases_return_to_their_own_pools(self):
        other = self.home / 'client'
        other.mkdir()
        self.call('git', 'init', '-q', '-b', 'trunk', cwd=other)
        self.call('git', 'config', 'herdr.worktreePool', 'treehouse', cwd=other)
        (other / 'client.txt').write_text('Synthetic client fixture\n')
        self.call('git', 'add', 'client.txt', cwd=other)
        self.call('git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
                  'commit', '-qm', 'Client baseline', cwd=other)

        first = self.allocate('--request-id', 'request-atlas', '--branch', 'feature-a')
        second = self.allocate('--request-id', 'request-client', '--repo', str(other), '--branch', 'feature-a')
        self.assertEqual({first['space'], second['space']}, {self.sid})
        self.assertEqual({first['task'], second['task']}, {self.sid})
        self.assertNotEqual(first['repo'], second['repo'])
        self.assertEqual(second['repo'], str(other / '.git'))
        for row in (first, second):
            self.assert_native(self.sid, row['tab'], row['terminal'], row['folder'])
        replay = self.allocate('--request-id', 'request-client', '--repo', str(other), '--branch', 'feature-a')
        self.assertEqual({key: replay[key] for key in ('space', 'tab', 'terminal', 'pool_lease')},
                         {key: second[key] for key in ('space', 'tab', 'terminal', 'pool_lease')})
        self.assertIn('error', self.task('new-worktree', '--task', self.sid, '--stay',
                                        '--request-id', 'request-client', '--repo', str(self.repo),
                                        '--branch', 'feature-a', check=False))

        def leases_at_client():
            return {row['lease_id'] for row in self.get(self.treehouse, 'status', '--json', cwd=other)
                    if row.get('lease_id')}

        self.assertEqual(leases_at_client(), {second['pool_lease']['id']})
        self.close_tab(second['tab'], second['terminal'])

        def client_returned():
            self.rescan()
            self.assertEqual(set(self.leases()), {first['pool_lease']['id']})
            return not leases_at_client()

        wait_for(client_returned)
        self.assertEqual(list(self.doc_tabs(self.sid)), [self.main_tab, first['tab']])

    @unittest.skipUnless(os.environ.get('HERDR_MULTI_NATIVE') == '1', 'optional multi-repository smoke not enabled')
    def test_non_git_default_accepts_repository_worktree(self):
        plain = self.home / 'coordination'
        plain.mkdir()
        root = self.task('create', '--folder', str(plain), '--name', 'Coordination',
                         '--directory', '--empty', '--new-task', '--request-id', 'plain-root')
        self.sid = root['id']
        self.assertEqual(root['folder'], str(plain))
        self.assertIsNone(self.task('snapshot')['tasks'][self.sid]['repo'])
        wait_for(lambda: next((s for s in self.spaces() if s['id'] == self.sid), None))
        self.action('tab.new', space=self.sid, name='Coordinator', folder=str(plain),
                    argv=self.marker_argv('Coordinator'))
        tab = wait_for(lambda: self.tabs_named(self.sid, 'Coordinator'))
        address = tab['terminals'][0]['terminal']
        self.assert_native(self.sid, tab['id'], address, str(plain))
        row = self.allocate('--request-id', 'worktree-in-plain-task', '--repo', str(self.repo))
        self.assertEqual(row['space'], self.sid)
        self.assert_native(self.sid, row['tab'], row['terminal'], row['folder'])
        self.assertCountEqual(self.doc_tabs(self.sid), [tab['id'], row['tab']])
        self.close_tab(row['tab'], row['terminal'])

        def returned():
            self.task('observe', '--complete', '--json', json.dumps([
                {'space': self.sid, 'folder': str(plain), 'declared': True},
            ]))
            return not self.leases()

        wait_for(returned)
        self.assertEqual(self.get_terminal(address)['cwd'], str(plain))
        self.assertEqual(list(self.doc_tabs(self.sid)), [tab['id']])

    @unittest.skipUnless(os.environ.get('HERDR_FLAT_MIGRATION') == '1', 'optional migration not enabled')
    def test_unmanaged_split_child_keeps_both_processes_and_claim(self):
        folder = str(self.home / 'unmanaged')
        self.git('worktree', 'add', '--detach', folder)
        child = self.task('attach', '--task', self.sid, '--folder', folder, '--empty', '--request-id', 'old')['space']
        wait_for(lambda: any(s['id'] == child for s in self.spaces()))
        self.action('tab.new', space=child, name='User split', folder=folder, argv=self.marker_argv('Left marker'))
        tid = wait_for(lambda: self.tabs_named(child, 'User split'))['id']
        self.action('tab.select', id=tid)
        self.action('pane.split', direction='right')
        tab = wait_for(lambda: (t if (t := self.tab_for(child, tid)) and len(t['terminals']) == 2 else None))
        addresses = [row['terminal'] for row in tab['terminals']]
        self.call(self.hc, 'label', addresses[0], 'native.session=fixture-native')

        def identities():
            return [{**{key: row[key] for key in ('address', 'pid', 'created_ms', 'parent', 'cwd')},
                     'native': row['labels'].get('native.session')} for row in map(self.get_terminal, addresses)]

        before = identities()
        self.assertTrue(all(Path(p['cwd']).resolve() == Path(folder) for p in before), before)
        op = ('migrate-placement', '--task', self.sid, '--folder', folder)
        # App may still be publishing a resize and Core may not yet report the
        # marker's foreground after pane.split. Only retry a read-only preview.
        def settled_preview():
            dry = self.task(*op, '--dry-run')
            if 'changed' in dry.get('finalization_blocked', ''):
                return None
            return dry

        dry = wait_for(settled_preview)
        self.assertEqual(dry.get('would_finalize'), 'retain-claim', dry)
        self.assertCountEqual(dry['panes'][tid], addresses)
        original = self.doc_tabs(child)[tid]
        result = self.task(*op, '--apply')
        self.assertTrue(result['finalized'], result)
        wait_for(lambda: self.tab_for(self.sid, tid) and not any(s['id'] == child for s in self.spaces()))
        self.assertEqual(self.doc_tabs(self.sid)[tid], original)
        self.assertEqual(identities(), before)
        self.assertTrue(all(self.task('context', '--terminal', address)['checkout_matches'] for address in addresses))
        state = json.loads(Path(self.env['HERDR_TASK_STATE']).read_text())
        row = state['checkouts'][folder]
        self.assertEqual((row['space'], row['placement_space'], row['task']), (child, self.sid, self.sid))
        self.assertFalse(row.get('pool_lease'))
        self.assertTrue(Path(folder, '.git').is_file())

    @unittest.skipUnless(os.environ.get('HERDR_FLAT_MIGRATION') == '1', 'optional migration not enabled')
    def test_migration_moves_exact_tab_and_preserves_process(self):
        slot = self.get(self.treehouse, 'get', '--no-fetch', '--base', 'trunk', '--branch', 'legacy',
                        '--lease', '--json', '--lease-holder', 'legacy-fixture', cwd=self.repo)
        folder = str(Path(slot['path']).resolve())
        self.assertTrue(Path(folder).is_relative_to(self.scratch))
        legacy = self.task('attach', '--task', self.sid, '--folder', folder, '--empty', '--request-id', 'legacy')
        child = legacy['space']
        self.assertNotEqual(child, self.sid)
        wait_for(lambda: any(s['id'] == child for s in self.spaces()))
        self.action('tab.new', space=child, name='Exact process', folder=folder,
                    argv=self.marker_argv('Exact process migration marker'))
        tab = wait_for(lambda: self.tabs_named(child, 'Exact process'))
        address = tab['terminals'][0]['terminal']
        self.call(self.hc, 'label', address, f'herdr.space={child}', f'herdr.tab={tab["id"]}',
                  f'orchestration.task={self.sid}', 'native.session=fixture-native-conversation')
        before = self.assert_native(child, tab['id'], address, folder)
        self.assertEqual(before['labels']['native.session'], 'fixture-native-conversation')
        old_tab = self.doc_tabs(child)[tab['id']]
        marker = 'Exact process migration marker'
        wait_for(lambda: marker in self.call(self.hc, 'read', address, '--lines', '10').stdout)
        operation = ('migrate-placement', '--task', self.sid, '--folder', folder)
        dry_run = self.task(*operation, '--dry-run')
        self.assertIn(tab['id'], dry_run['eligible'], {'report': dry_run, 'native_root': old_tab['root']})
        self.assertEqual(self.doc_tabs(child)[tab['id']], old_tab)
        self.assertNotIn(tab['id'], self.doc_tabs(self.sid))
        report = self.task(*operation, '--apply')
        self.assertIn(tab['id'], report['migrated'], report)
        self.assertIn(tab['id'], self.doc_tabs(self.sid), report)
        after = self.assert_native(self.sid, tab['id'], address, folder)
        self.assertIn(marker, self.call(self.hc, 'read', address, '--lines', '10').stdout)
        self.assertEqual(self.doc_tabs(self.sid)[tab['id']], old_tab)
        self.assertNotIn(tab['id'], self.doc_tabs(child))
        self.assertEqual(after['labels']['herdr.space'], self.sid)
        self.assertEqual(after['labels']['herdr.tab'], tab['id'])
        self.assertEqual(after['labels']['native.session'], before['labels']['native.session'])
        for key in ('address', 'pid', 'created_ms', 'cwd', 'parent'):
            self.assertEqual(after[key], before[key], key)
        self.assertEqual(self.leases()[slot['lease_id']]['lease_holder'], slot['lease_holder'])


if __name__ == '__main__':
    unittest.main()
