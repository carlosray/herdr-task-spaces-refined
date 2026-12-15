import json
import os
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from test_close import backend


@unittest.skipUnless(os.environ.get('TREEHOUSE_TEST_BIN'), 'Requires a Treehouse build with --if-clean')
class TreehousePoolTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        top = Path(temp.name).resolve()
        home = top / 'home'
        home.mkdir()
        bin_dir = top / 'bin'
        bin_dir.mkdir()
        (bin_dir / 'treehouse').symlink_to(os.environ['TREEHOUSE_TEST_BIN'])
        self.patches = [patch.dict(os.environ, HOME=str(home), PATH=str(bin_dir) + os.pathsep + os.environ['PATH']),
                        patch.object(backend, 'native_spaces', return_value=[]),
                        patch.object(backend, 'read_app_layout', return_value=(1, {'spaces': []})),
                        patch.object(backend, 'closure_activity', return_value=(set(), set())),
                        patch.object(backend, 'start_shell', side_effect=self.start_shell)]
        for item in self.patches:
            item.start()
            self.addCleanup(item.stop)
        self.main = top / 'repo'
        self.main.mkdir()
        self.git('init', '-b', 'trunk')
        self.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
                 'commit', '--allow-empty', '-m', 'Base')
        self.git('config', 'herdr.worktreePool', 'treehouse')
        self.registry = top / 'state.json'
        with backend.Registry(self.registry) as store:
            store.add_task('root', 'Example', str(self.main))
        self.launches = []

    def git(self, *args):
        return subprocess.check_output(['git', '-C', str(self.main), *args],
                                       stderr=subprocess.PIPE, text=True).strip()

    def start_shell(self, store, sid, folder, name, row):
        self.launches.append(sid)
        row['launch']['phase'] = 'ready'
        store.save()
        return 't42'

    def args(self, store, request='first'):
        # Replay a pre-flat allocation from its already persisted child-Space intent.
        task = store.task('root')
        if not backend.request_record(store, request):
            intent = {'task': 'root', 'repo': task['repo'], 'branch': 'feature-' + request, 'base': 'trunk'}
            store.data.setdefault('pool_requests', {}).setdefault(request, {'intent': intent, 'space': 'child-' + request})
            store.save()
        return SimpleNamespace(task='root', folder=None, branch='feature-' + request,
                               start_point='trunk', request_id=request)

    def status(self):
        return json.loads(subprocess.check_output(['treehouse', 'status', '--json'], cwd=self.main))

    def test_acquire_reconciles_lost_reply_and_reuses_space(self):
        run = backend.command
        lost = False

        def lost_reply(argv, **kwargs):
            nonlocal lost
            result = run(argv, **kwargs)
            if argv[:2] == ['treehouse', 'get'] and not lost:
                lost = True
                raise backend.TaskError('Treehouse allocation reply was lost')
            return result

        with patch.object(backend, 'command', side_effect=lost_reply):
            with backend.Registry(self.registry) as store:
                first = backend.new_worktree(store, self.args(store))
        with backend.Registry(self.registry) as store:
            repeated = backend.new_worktree(store, self.args(store))
        self.assertTrue(lost)
        self.assertEqual(self.launches, [first['space']])
        self.assertEqual(repeated['space'], first['space'])
        self.assertEqual(first['pool_lease']['id'], self.status()[0]['lease_id'])
        self.assertEqual(len(self.status()), 1)

    def test_return_preserves_dirty_worktree_then_reuses_clean_slot(self):
        with backend.Registry(self.registry) as store:
            row = backend.new_worktree(store, self.args(store))
        path = Path(row['folder'])
        (path / 'keep').write_text('local edit')
        with self.assertRaisesRegex(backend.TaskError, 'untracked path'):
            with backend.Registry(self.registry) as store:
                backend.retire_treehouse_worktree(store, row['space'])
        self.assertEqual((path / 'keep').read_text(), 'local edit')
        self.assertEqual(self.status()[0]['lease_id'], row['pool_lease']['id'])
        (path / 'keep').unlink()
        with backend.Registry(self.registry) as store:
            backend.retire_treehouse_worktree(store, row['space'])
            self.assertIsNone(store.assignment(row['space']))
            replacement = backend.new_worktree(store, self.args(store, 'second'))
        self.assertEqual(replacement['folder'], row['folder'])
        self.assertNotEqual(replacement['pool_lease']['id'], row['pool_lease']['id'])
        self.assertEqual(self.git('branch', '--list', 'feature-first').strip(), 'feature-first')

    def test_legacy_available_checkout_is_not_offered_by_the_new_pool(self):
        legacy = self.main.parent / 'legacy'
        self.git('worktree', 'add', '-b', 'legacy-idle', str(legacy))
        with backend.Registry(self.registry) as store:
            self.assertEqual(backend.suggest_worktree(store, str(self.main))['pool'], 'treehouse')
            info = backend.inventory(store, str(self.main))
            self.assertEqual(info['pool'], 'treehouse')
            self.assertFalse(next(r for r in info['checkouts'] if r['folder'] == str(legacy))['available'])

    def test_return_recovers_after_lost_success_reply(self):
        with backend.Registry(self.registry) as store:
            row = backend.new_worktree(store, self.args(store))
        run = backend.command

        def lost_reply(argv, **kwargs):
            result = run(argv, **kwargs)
            if argv[:2] == ['treehouse', 'return']:
                raise backend.TaskError('Treehouse return reply was lost')
            return result

        with patch.object(backend, 'command', side_effect=lost_reply):
            with self.assertRaisesRegex(backend.TaskError, 'return reply was lost'):
                with backend.Registry(self.registry) as store:
                    backend.retire_treehouse_worktree(store, row['space'])
        self.assertEqual(self.status()[0]['status'], 'available')
        with patch.object(backend, 'pool_slot', side_effect=backend.TaskError('status unavailable', definite=True)):
            with self.assertRaisesRegex(backend.TaskError, 'status unavailable'):
                with backend.Registry(self.registry) as store:
                    backend.retire_treehouse_worktree(store, row['space'])
        with backend.Registry(self.registry) as store:
            self.assertTrue(store.assignment(row['space'])['pool_return_started'])
            backend.retire_treehouse_worktree(store, row['space'])
            self.assertIsNone(store.assignment(row['space']))

    def test_git_lease_can_be_attached_and_transferred_with_same_identity(self):
        argv = ['treehouse', 'get', '--no-fetch', '--base', 'trunk', '--lease', '--json']
        lease = json.loads(subprocess.check_output(argv, cwd=self.main))
        with backend.Registry(self.registry) as store:
            store.add_task('other', 'Other task', str(self.main))
            claim = store.claim(lease['path'], 'root', 'child')
            self.assertEqual(claim['pool_lease']['id'], lease['lease_id'])
            self.assertEqual(store.transfer('child', 'other')['pool_lease']['id'], lease['lease_id'])

    def test_pending_allocation_is_not_available_for_another_task(self):
        holder = 'herdr:pending-space'
        self.git('branch', 'pool-base')
        argv = ['treehouse', 'get', '--no-fetch', '--base', 'trunk', '--lease', '--json', '--lease-holder', holder]
        lease = json.loads(subprocess.check_output(argv, cwd=self.main))
        with backend.Registry(self.registry) as store:
            store.data['pool_requests'] = {'pending': {'space': 'pending-space'}}
            self.assertFalse(next(r for r in backend.inventory(store, str(self.main))['checkouts']
                                  if r['folder'] == lease['path'])['available'])
            with self.assertRaisesRegex(backend.TaskError, 'unfinished allocation'):
                store.claim(lease['path'], 'root', 'different-space')

    def test_observe_attempts_return_again_for_never_observed_closed_space(self):
        with backend.Registry(self.registry) as store:
            row = backend.new_worktree(store, self.args(store))
            with patch.object(backend, 'worktree_job', return_value={'error': 'dirty'}) as job:
                store.observe([], complete=True)
                store.observe([], complete=True)
        self.assertEqual(job.call_count, 2)
        job.assert_called_with(['return-treehouse-worktree', '--space', row['space']], retry=True)
