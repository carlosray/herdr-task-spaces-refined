from contextlib import redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from test_close import backend


class WorktreeCreationTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.top = Path(temp.name).resolve()
        self.main = self.top / 'main'
        self.main.mkdir()
        self.git('init', '-b', 'main')
        self.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
                 'commit', '--allow-empty', '-m', 'Base')
        self.registry = self.top / 'state.json'
        with backend.Registry(self.registry) as store:
            self.task = store.add_task('root', 'Example', str(self.main))
        self.calls = []
        self.patch(backend, 'native_spaces', return_value=[])
        self.patch(backend, 'read_app_layout', return_value=(1, {'spaces': []}))
        self.patch(backend, 'closure_activity', return_value=(set(), set()))
        self.patch(backend, 'live_space_details', return_value=[])
        self.patch(backend, 'start_shell', side_effect=self.start_shell)

    def patch(self, target, name, **options):
        context = patch.object(target, name, **options)
        self.addCleanup(context.stop)
        return context.start()

    def start_shell(self, store, sid, folder, name, row):
        self.calls.append(sid)
        row['launch']['phase'] = 'ready'
        store.save()
        return 't42'

    def git(self, *args):
        return subprocess.check_output(['git', '-C', str(self.main), *args],
                                       stderr=subprocess.PIPE, text=True).strip()

    def args(self, name='work'):
        return SimpleNamespace(task='root', folder=str(self.top / name), branch=name + '-idle',
                               start_point=None, request_id=name)

    def test_lost_git_reply_reuses_a_completed_worktree(self):
        call = backend.command
        adds = []

        def interrupted(argv, *args, **kwargs):
            result = call(argv, *args, **kwargs)
            if argv[3:5] == ['worktree', 'add']:
                adds.append(argv)
                raise backend.TaskError('git timed out')
            return result

        with patch.object(backend, 'command', side_effect=interrupted):
            with backend.Registry(self.registry) as store:
                row = backend.new_worktree(store, self.args())
            with backend.Registry(self.registry) as store:
                self.assertEqual(backend.new_worktree(store, self.args())['space'], row['space'])
        self.assertEqual(len(adds), 1)
        self.assertEqual(self.calls, [row['space']])
        self.assertEqual(row['launch']['phase'], 'ready')

    def test_retry_keeps_the_reserved_identity_and_other_worktrees_work(self):
        call = backend.command

        def unavailable(argv, *args, **kwargs):
            if argv[3:5] == ['worktree', 'add']:
                raise backend.TaskError('git timed out')
            return call(argv, *args, **kwargs)

        with patch.object(backend, 'command', side_effect=unavailable):
            with self.assertRaisesRegex(backend.TaskError, 'git timed out'):
                with backend.Registry(self.registry) as store:
                    backend.new_worktree(store, self.args())
        with backend.Registry(self.registry) as store:
            saved = store.data['checkouts'][str(self.top / 'work')]
            self.assertEqual(saved['creation']['branch'], 'work-idle')
            self.assertEqual(saved['creation']['start'], self.git('rev-parse', 'HEAD'))
            other = backend.new_worktree(store, self.args('other'))
            row = backend.resume_worktree(store, saved['space'])
            self.assertEqual(row['space'], saved['space'])
            self.assertNotEqual(other['space'], row['space'])
        self.assertEqual(len(self.calls), 2)

    def test_legacy_pending_checkout_is_recovered_without_recreating_it(self):
        folder = str(self.top / 'work')
        self.git('worktree', 'add', '-b', 'work-idle', folder)
        with backend.Registry(self.registry) as store:
            store.data['checkouts'][folder] = {'folder': folder, 'repo': self.task['repo'],
                'main': False, 'task': 'root', 'space': 'child', 'request_id': 'old',
                'launch': {'phase': 'creating-checkout'}}
            row = backend.resume_worktree(store, 'child')
            self.assertEqual(row['space'], 'child')
            self.assertEqual(row['gitdir'], backend.checkout(folder)['gitdir'])
            self.assertEqual(row['launch']['phase'], 'ready')
        self.assertEqual(self.calls, ['child'])

    def test_legacy_pending_checkout_with_an_existing_native_space_is_not_relaunched(self):
        folder = str(self.top / 'work')
        self.git('worktree', 'add', '-b', 'work-idle', folder)
        with backend.Registry(self.registry) as store:
            store.data['checkouts'][folder] = {**backend.checkout(folder), 'task': 'root', 'space': 'child',
                'start_point_commit': self.git('rev-parse', 'HEAD'), 'launch': {'phase': 'unknown'}}
            with patch.object(backend, 'read_app_layout', return_value=(1, {'spaces': [
                {'id': 'child', 'folder': folder, 'tabs': [{'id': 'already-there'}]},
            ]})):
                row = backend.resume_worktree(store, 'child')
            self.assertEqual(row['launch']['phase'], 'ready')
        self.assertEqual(self.calls, [])

    def test_interrupted_checkout_with_local_changes_is_preserved(self):
        folder = self.top / 'work'
        self.git('worktree', 'add', '-b', 'work-idle', str(folder))
        (folder / 'user-file').write_text('preserve')
        with backend.Registry(self.registry) as store:
            store.data['checkouts'][str(folder)] = {'folder': str(folder), 'repo': self.task['repo'],
                'main': False, 'task': 'root', 'space': 'child', 'launch': {'phase': 'creating-checkout'}}
            with self.assertRaisesRegex(backend.TaskError, 'incomplete or has local changes'):
                backend.resume_worktree(store, 'child')
            self.assertEqual(store.assignment('child')['launch']['phase'], 'creating-checkout')
        self.assertEqual((folder / 'user-file').read_text(), 'preserve')
        self.assertEqual(self.calls, [])

    def reserve_initializing_checkout(self, phase='not-found'):
        for name in ('existing.txt', 'missing.txt'):
            (self.main/name).write_text(f'{name} in Git\n')
        self.git('add', 'existing.txt', 'missing.txt')
        self.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
                 'commit', '-m', 'Track worktree fixture files')
        folder = self.top / 'work'
        self.git('worktree', 'add', '--no-checkout', '-b', 'work-idle', str(folder))
        self.git('worktree', 'lock', '--reason', 'initializing', str(folder))
        (folder/'existing.txt').write_bytes((self.main/'existing.txt').read_bytes())
        start = self.git('rev-parse', 'HEAD')
        with backend.Registry(self.registry) as store:
            store.data['checkouts'][str(folder)] = {'folder': str(folder), 'repo': self.task['repo'],
                'main': False, 'task': 'root', 'space': 'child', 'request_id': 'work',
                'creation': {'branch': 'work-idle', 'start': start, 'start_ref': None},
                'launch': {'phase': phase}}
        return folder

    def test_resume_repairs_git_phase_lost_to_reconcile_and_completes_missing_files(self):
        folder = self.reserve_initializing_checkout()
        with backend.Registry(self.registry) as store:
            row = backend.resume_worktree(store, 'child')
            self.assertEqual(row['gitdir'], backend.checkout(folder)['gitdir'])
            self.assertEqual(row['launch']['phase'], 'ready')
        self.assertEqual((folder/'missing.txt').read_bytes(), (self.main/'missing.txt').read_bytes())
        self.assertEqual((folder/'existing.txt').read_bytes(), (self.main/'existing.txt').read_bytes())
        self.assertNotIn('locked', self.git('worktree', 'list', '--porcelain'))
        self.assertEqual(self.calls, ['child'])

    def test_unowned_initializing_checkout_is_not_offered_as_free(self):
        folder = self.reserve_initializing_checkout()
        with backend.Registry(self.registry) as store:
            del store.data['checkouts'][str(folder)]
            row = next(row for row in backend.inventory(store, str(self.main))['checkouts']
                       if row['folder'] == str(folder))
            self.assertFalse(row['available'])
            self.assertEqual(row['operation'], 'initializing')
            with self.assertRaisesRegex(backend.TaskError, 'unfinished Git operation'):
                store.claim(str(folder), 'root', 'other')

    def test_inventory_repairs_an_unobserved_closed_assignment(self):
        folder = self.top / 'work'
        self.git('worktree', 'add', '-b', 'feature', str(folder))
        with backend.Registry(self.registry) as store:
            claim = store.claim(str(folder), 'root', 'closed')
            store.data['observed'] = {'closed': {**claim, 'terminals': []}}

        with backend.Registry(self.registry) as store:
            row = self.inventory_row(store, folder)
            self.assertTrue(row['available'])
            self.assertIsNone(row['owner'])
            self.assertEqual(row['spaces'], [])
        with backend.Registry(self.registry) as store:
            self.assertIsNone(store.assignment('closed'))
            self.assertEqual(store.native(self.task['repo']), [])
        self.assertEqual(self.git('worktree', 'list', '--porcelain').count('worktree '), 2)
        self.assertEqual(self.git('-C', str(folder), 'branch', '--show-current'), 'feature')

    def test_inventory_shows_closed_protected_checkout_without_releasing_it(self):
        folder = self.top / 'duty'
        self.git('worktree', 'add', '-b', 'duty', str(folder))
        with patch.dict(os.environ, {'HERDR_PROTECTED_WORKTREES': json.dumps([str(folder)])}):
            with backend.Registry(self.registry) as store:
                checkout = backend.checkout(folder)
                store.data['tasks']['legacy'] = {**checkout, 'id': 'legacy', 'launch': None, 'name': 'Duty'}
                store.data['checkouts'][str(folder)] = {**checkout, 'task': 'legacy', 'space': 'legacy'}
                self.git('worktree', 'lock', '--reason', 'reserved', str(folder))
                row = self.inventory_row(store, folder)
                self.assertFalse(row['available'])
                self.assertTrue(row['protected'])
                self.assertEqual(row['owner_state'], 'closed')
                self.assertEqual(row['owner']['task'], 'legacy')
                self.assertIn('legacy', store.data['tasks'])

    def test_inventory_keeps_assignments_while_occupied_or_unverified(self):
        folder = self.top / 'work'
        self.git('worktree', 'add', '-b', 'feature', str(folder))
        with backend.Registry(self.registry) as store:
            store.claim(str(folder), 'root', 'child')
            for case, activity in [('open', ({'child'}, set())), ('closed', (set(), {folder/'subdir'}))]:
                with self.subTest(case=case), patch.object(backend, 'closure_activity', return_value=activity):
                    row = self.inventory_row(store, folder)
                    self.assertFalse(row['available'])
                    self.assertEqual(row['owner_state'], case)
                    self.assertIsNotNone(store.assignment('child'))
            with patch.object(backend, 'closure_activity', side_effect=backend.TaskError('doc.get unavailable')):
                row = self.inventory_row(store, folder)
                self.assertFalse(row['available'])
                self.assertEqual(row['owner_state'], 'unverified')
                self.assertIsNotNone(store.assignment('child'))

    def test_inventory_does_not_reclaim_an_unfinished_assignment(self):
        folder = self.reserve_initializing_checkout('checkout-created')
        with backend.Registry(self.registry) as store:
            row = self.inventory_row(store, folder)
            self.assertFalse(row['available'])
            self.assertEqual(row['owner']['launch']['phase'], 'checkout-created')
            self.assertEqual(row['operation'], 'initializing')

    def inventory_row(self, store, folder):
        return next(row for row in backend.inventory(store, str(self.main))['checkouts']
                    if row['folder'] == str(folder))

    def test_reconcile_preserves_the_git_phase_before_native_launch(self):
        folder = self.reserve_initializing_checkout('creating-checkout')
        output = StringIO()
        with patch.dict(os.environ, {'HERDR_TASK_STATE': str(self.registry)}), redirect_stdout(output):
            self.assertEqual(backend.main(['reconcile', '--space', 'child']), 1)
        self.assertIn('Resume', json.loads(output.getvalue())['error'])
        with backend.Registry(self.registry) as store:
            row = store.assignment('child')
            self.assertEqual(row['launch']['phase'], 'creating-checkout')
            self.assertNotIn('gitdir', row)
        self.assertFalse((folder/'missing.txt').exists())
        self.assertEqual(self.calls, [])

    def test_initializing_checkout_never_overwrites_existing_user_content(self):
        folder = self.reserve_initializing_checkout()
        (folder/'existing.txt').write_text('local content\n')
        with backend.Registry(self.registry) as store:
            with self.assertRaisesRegex(backend.TaskError, 'incomplete or has local changes'):
                backend.resume_worktree(store, 'child')
        self.assertEqual((folder/'existing.txt').read_text(), 'local content\n')
        self.assertEqual(self.calls, [])

    def test_retry_handles_a_saved_branch_without_a_checkout(self):
        call = backend.command

        def interrupted(argv, *args, **kwargs):
            if argv[3:5] == ['worktree', 'add']:
                self.git('branch', 'work-idle')
                raise backend.TaskError('git timed out after writing the branch')
            return call(argv, *args, **kwargs)

        with patch.object(backend, 'command', side_effect=interrupted):
            with self.assertRaisesRegex(backend.TaskError, 'git timed out'):
                with backend.Registry(self.registry) as store:
                    backend.new_worktree(store, self.args())
        with backend.Registry(self.registry) as store:
            row = backend.new_worktree(store, self.args())
        self.assertFalse(row['main'])
        self.assertEqual(self.calls, [row['space']])
