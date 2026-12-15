import importlib.util
import io
import json
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('session', Path(__file__).parents[1]/'host/herdr-session.py')
session = importlib.util.module_from_spec(spec)
spec.loader.exec_module(session)


validator_spec = importlib.util.spec_from_file_location('directory', Path(__file__).parents[1]/'mods/agent-launcher-refined/validate-directory.py')
directory = importlib.util.module_from_spec(validator_spec)
validator_spec.loader.exec_module(directory)


class DirectoryRegistry(unittest.TestCase):
    def test_v1_v2_v3_allow_plain_directory_and_guard_reserved_subdirectories(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp).resolve();registry=root/'state.json'
            with patch.dict('os.environ', HERDR_TASK_STATE=str(registry)):
                for version in (1,2,3):
                    state={'version':version,'checkouts':{'legacy':{'folder':str(root/'legacy')}}}
                    if version>=2:state['flat_leases']={'lease-id':{'folder':str(root/'flat')}}
                    registry.write_text(json.dumps(state))
                    directory.check_reservations(root/'plain')
                    for name in (('legacy','flat') if version>=2 else ('legacy',)):
                        with self.assertRaisesRegex(directory.InvalidDirectory,'reserved by a task'):
                            directory.check_reservations(root/name/'subdir')
                registry.write_text(json.dumps({'version':4,'checkouts':{}}))
                with self.assertRaisesRegex(directory.InvalidDirectory,'Could not read'):
                    directory.check_reservations(root/'plain')


class RetainedDirectory(unittest.TestCase):
    def test_exact_git_identity_ignores_inherited_git_env_and_rejects_replacement(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            folder, original, other = (root / name for name in ('checkout', 'original.git', 'other.git'))
            folder.mkdir()
            subprocess.run(['git', 'init', '-q', '--separate-git-dir', str(original), str(folder)], check=True)
            with patch.dict('os.environ', GIT_DIR=str(root / 'not-a-repository'), GIT_WORK_TREE=str(root)):
                response = directory.validate_retained(str(folder), str(original), str(original), str(folder))
                self.assertTrue(response['ok'])
            (folder / '.git').unlink()
            subprocess.run(['git', 'init', '-q', '--separate-git-dir', str(other), str(folder)], check=True)
            with self.assertRaisesRegex(directory.InvalidDirectory, 'retained checkout'):
                directory.validate_retained(str(folder), str(original), str(original), str(folder))


class ConsoleRoute(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.info = {'folder': str(self.home/'slot'), 'repo': '/repo/.git', 'gitdir': '/repo/.git/worktrees/a', 'main': False}
        self.task = {'id': 'root', 'name': 'Project', 'folder': '/repo', 'main': True, 'repo': '/repo/.git'}
        self.lease = {**self.info, 'flat': True, 'space': 'root', 'task': 'root', 'pool_lease': {'id': 'l', 'holder': 'h'}}
        self.state = {'tasks': {'root': self.task}, 'checkouts': {}, 'flat_leases': {}}
        self.calls = []

    def foreign_alias(self):
        self.task.update(folder='/primary-legacy', main=False, repo='/primary/.git',
                         main_space={'phase': 'ready', 'space': 'native-alias', 'folder': '/primary'})
        self.lease['space'] = 'native-alias'
        self.state['version'] = 3

    def resolve(self, pool, *flags):
        def call(argv):
            self.calls.append(argv)
            hint = {'folder': '/next', 'branch': 'next-idle'} if pool=='git' else {'pool':pool,'slot':{'status':'leased','leased':True}}
            if isinstance(pool, dict): hint = pool
            return {'snapshot': self.state, 'suggest-worktree': hint, 'ensure-root': {},
                    'resolve-directory': self.task, 'use-worktree': self.lease,
                    'create': {**self.task, 'space': 'root'}, 'attach': {**self.info, 'task': 'root', 'space': 'child'}}[argv[1]]
        output = io.StringIO()
        with patch.object(session, 'call', side_effect=call), patch.object(session, 'identity', return_value=self.info), \
             patch.object(Path, 'home', return_value=self.home), redirect_stdout(output), \
             patch.object(sys, 'argv', ['resolver', '--tool', 'pi', '--cwd', str(self.home), *flags]):
            session.main()
        return json.loads(output.getvalue())

    def test_missing_treehouse_slot_refuses_before_creating_a_task(self):
        with self.assertRaisesRegex(session.ContextError, 'not registered in the Treehouse pool'):
            self.resolve({'pool': 'treehouse', 'slot': None}, '--new-task', 'New')
        self.assertNotIn('create', [argv[1] for argv in self.calls])
        self.assertNotIn('use-worktree', [argv[1] for argv in self.calls])

    def test_assigned_slot_overrides_unrelated_inherited_space(self):
        self.state['flat_leases']['l'] = self.lease
        result = self.resolve('treehouse', '--current-space', 'unrelated')
        self.assertNotIn('create', [argv[1] for argv in self.calls])
        self.assertEqual(('root', 'root'), (result['task'], result['space']))
        self.assertEqual((True,self.info['folder'],self.lease['pool_lease']),
                         (result['flat'],result['folder'],result['pool_lease']))
        with self.assertRaises(session.ContextError):
            session.plan_context(self.state, {**self.info, 'gitdir': '/different'})

    def test_owned_checkout_conflict_provides_exact_owner_and_requested_task(self):
        self.state['flat_leases']['l'] = self.lease
        self.state['tasks']['other'] = {**self.task, 'id':'other', 'name':'Other task'}
        with self.assertRaises(session.CheckoutConflict) as caught:
            session.plan_context(self.state, self.info, current_space='other')
        self.assertEqual(caught.exception.owner['lease'], self.lease['pool_lease'])
        self.assertEqual(caught.exception.owner['task_name'], 'Project')
        self.assertEqual(caught.exception.destination['id'], 'other')

    def test_interactive_conflict_can_use_owner_or_dispatch_new_worktree(self):
        self.state['flat_leases']['l'] = self.lease
        self.state['tasks']['other'] = {**self.task, 'id':'other', 'name':'Other task'}
        flags=('--current-space','other','--interactive')
        with patch.object(session,'choose_checkout_conflict',return_value='owner'):
            same = self.resolve('treehouse',*flags)
        self.assertEqual((same['task'],same['space'],same['pool_lease']),('root','root',self.lease['pool_lease']))
        with patch.object(session,'choose_checkout_conflict',return_value='allocate'):
            fresh = self.resolve('treehouse',*flags)
        self.assertEqual((fresh['allocate'],fresh['task'],fresh['space']),('/repo','other','other'))
        self.assertNotIn('create',[row[1] for row in self.calls])
        self.assertNotIn('use-worktree',[row[1] for row in self.calls])
        new_info={**self.info,'folder':str(self.home/'fresh'),'gitdir':'/repo/.git/worktrees/fresh'}
        argv=['/bin/herdr-agent','pi','with spaces']
        launched=io.StringIO()
        receipt={**new_info,'flat':True,'task':'other','space':'other','tab':'tb-fresh','terminal':'tf',
                 'pool_lease':{'id':'other-lease','holder':'other-holder'}}
        with patch.object(session,'stamp_terminal') as stamp, patch.object(session,'call',return_value=receipt) as dispatch,              patch.object(session,'identity',return_value=new_info),redirect_stdout(launched):
            session.open_flat_tab(fresh['intent'],argv)
        stamp.assert_called_once()
        self.assertEqual(stamp.call_args.args[0],"tf")
        job=json.loads(dispatch.call_args.args[0][3])
        self.assertEqual(job[:4],['new-worktree','--repo','/repo','--stay'])
        self.assertEqual(json.loads(job[job.index('--argv-json')+1]),argv)
        self.assertEqual(launched.getvalue().strip(),'tf')

    def test_registered_alias_adopts_exact_foreign_slot(self):
        self.foreign_alias()
        result = self.resolve('treehouse', '--current-space', 'native-alias', '--current-task', 'root')
        self.assertEqual((result['task'], result['space'], result['folder']), ('root', 'native-alias', self.info['folder']))
        self.assertEqual(result['repo'], self.info['repo'])
        self.assertEqual(self.calls[-1], ['herdr-task', 'use-worktree', '--task', 'root', '--folder', self.info['folder']])

    def test_registered_alias_launches_existing_foreign_slot(self):
        self.foreign_alias()
        self.state['flat_leases']['l'] = self.lease
        result = self.resolve('treehouse', '--current-space', 'native-alias', '--current-task', 'root')
        self.assertEqual((result['task'], result['space'], result['pool_lease']), ('root', 'native-alias', self.lease['pool_lease']))
        self.assertNotIn('use-worktree', [argv[1] for argv in self.calls])

    def test_explicit_task_keeps_ordinary_foreign_and_nongit_directories(self):
        self.foreign_alias()
        for info in (self.info, {**self.info, 'repo': None, 'gitdir': None, 'main': None},
                     {**self.info, 'main': True}):
            self.info = info
            result = self.resolve('git', '--task', 'root')
            self.assertEqual((result['task'], result['space'], result['flat']), ('root', 'native-alias', False))
        self.assertFalse({'create', 'attach', 'use-worktree', 'ensure-root'} & {a[1] for a in self.calls})

    def test_plain_default_task_can_adopt_a_foreign_pool(self):
        self.task.update(repo=None, main=None, folder='/ordinary')
        result = self.resolve('treehouse', '--task', 'root')
        self.assertEqual((result['task'], result['space'], result['pool_lease']), ('root', 'root', self.lease['pool_lease']))

    def test_stale_and_ambiguous_context_never_dispatch(self):
        self.foreign_alias()
        with self.assertRaises(session.ContextError):
            self.resolve('treehouse', '--current-space', 'native-alias', '--current-task', 'missing')
        self.state['tasks']['another'] = {**self.task, 'id': 'another'}
        with self.assertRaises(session.ContextError):
            self.resolve('treehouse', '--current-space', 'native-alias')
        self.assertEqual({argv[1] for argv in self.calls}, {'snapshot'})

    def test_unknown_inherited_space_with_no_checkout_owner_cannot_create_unsorted(self):
        with self.assertRaisesRegex(session.ContextError, 'not registered'):
            self.resolve('treehouse', '--current-space', 'stale-space')
        self.assertEqual({argv[1] for argv in self.calls}, {'snapshot'})

    def test_backend_cannot_change_requested_alias_on_adoption(self):
        self.foreign_alias()
        self.lease['space'] = 'another-space'
        with self.assertRaisesRegex(session.ContextError, 'exact Treehouse destination'):
            self.resolve('treehouse', '--task', 'root')

    def test_claim_cannot_move_between_two_registered_tasks(self):
        self.state['flat_leases']['l'] = self.lease
        self.state['tasks']['other'] = {**self.task, 'id': 'other'}
        with self.assertRaises(session.ContextError):
            self.resolve('treehouse', '--current-space', 'other')
        self.assertEqual({argv[1] for argv in self.calls}, {'snapshot'})

    def test_exact_unassigned_slot_uses_backend_for_selected_task(self):
        result = self.resolve('treehouse', '--task', 'root')
        self.assertEqual(result['space'], 'root')
        self.assertEqual(result['pool_lease'],self.lease['pool_lease'])
        self.assertEqual(result['folder'],self.info['folder'])
        self.assertIn(['herdr-task', 'use-worktree', '--task', 'root', '--folder', self.info['folder']], self.calls)
        self.assertFalse({'attach', 'inventory', 'new-worktree'} & {a[1] for a in self.calls})

    def test_new_managed_task_created_on_main_before_exact_use(self):
        self.resolve('treehouse', '--new-task', 'New')
        create = next(a for a in self.calls if a[1] == 'create')
        self.assertEqual(create[create.index('--folder')+1], '/repo')
        self.assertIn('--directory', create)
        self.assertEqual(self.calls[-1], ['herdr-task', 'use-worktree', '--task', 'root', '--folder', self.info['folder']])

    def test_flat_receipt_without_pin_is_not_treated_as_a_legacy_owner(self):
        self.state['flat_leases']['original-key']={**self.lease,'flat':False}
        with self.assertRaises(session.ContextError):
            self.resolve('treehouse', '--task', 'root')

    def test_unknown_pool_backend_does_not_fall_back_to_attach(self):
        with self.assertRaises(session.ContextError):
            self.resolve('unknown', '--task', 'root')
        self.assertNotIn('attach', [argv[1] for argv in self.calls])

    def test_unmanaged_linked_checkout_still_uses_native_child(self):
        self.assertEqual(self.resolve('git', '--task', 'root')['space'], 'child')
        self.assertIn('attach', [argv[1] for argv in self.calls])


if __name__ == '__main__':
    unittest.main()
