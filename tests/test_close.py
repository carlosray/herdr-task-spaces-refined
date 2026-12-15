import importlib.util
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

path = Path(__file__).resolve().parents[1] / 'host/herdr_task.py'
spec = importlib.util.spec_from_file_location('task_backend', path)
backend = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backend)


class CloseTests(unittest.TestCase):
    def git(self, cwd, *args):
        return subprocess.check_output(['git', '-C', str(cwd), *args], stderr=subprocess.PIPE, text=True).strip()

    def test_close_actions_preserve_branches_and_hold_pending_claims(self):
        with tempfile.TemporaryDirectory() as root:
            top = Path(root)
            main, work = top/'main', top/'work'
            main.mkdir()
            self.git(main, 'init', '-b', 'main')
            self.git(main, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'Base')
            self.git(main, 'branch', 'work-idle')
            self.git(main, 'worktree', 'add', '-b', 'feature', str(work))
            with backend.Registry(top/'state.json') as store, patch.object(backend, 'closure_activity') as activity:
                store.add_task('root', 'Example', str(main))
                claim = store.claim(str(work), 'root', 'child')
                args = SimpleNamespace(space='child', folder=str(work), request_id='one', action='return', branch='{worktree}-idle', command='')
                backend.prepare_close(store, args)
                self.assertFalse(store.retire_checkout(store.assignment('child'), (set(), set())))
                activity.return_value = ({'child'}, {work})
                with self.assertRaises(backend.TaskError):
                    backend.finish_close(store, args)
                activity.return_value = (set(), set())
                close_git = backend.close_git

                def lose_switch_reply(claim, git_args, **kwargs):
                    result = close_git(claim, git_args, **kwargs)
                    if git_args[0] == 'switch':
                        raise backend.TaskError('lost switch reply')
                    return result

                with patch.object(backend, 'close_git', side_effect=lose_switch_reply):
                    with self.assertRaisesRegex(backend.TaskError, 'lost switch reply'):
                        backend.finish_close(store, args)
                result = backend.finish_close(store, args)
                self.assertEqual(backend.finish_close(store, args), result)
                self.assertEqual(self.git(work, 'branch', '--show-current'), 'work-idle')
                self.assertEqual(self.git(main, 'branch', '--list', 'feature').strip(), 'feature')
                self.assertIsNone(store.assignment('child'))
                store.claim(str(work), 'root', 'child')
                args.action = 'delete'
                (work/'untracked').write_text('keep')
                with self.assertRaises(backend.TaskError):
                    backend.prepare_close(store, args)
                (work/'untracked').unlink()
                backend.prepare_close(store, args)
                backend.finish_close(store, args)
                self.assertFalse(work.exists())
                self.assertTrue(self.git(main, 'branch', '--list', 'work-idle'))


    def test_archive_reopens_registered_plain_root_with_original_identity(self):
        with tempfile.TemporaryDirectory() as root:
            top = Path(root).resolve()
            main, cwd = top / 'project', top / 'cwd'
            main.mkdir()
            cwd.mkdir()
            doc = {'spaces': [{'id': 'unrelated', 'tabs': []}]}

            def native(method, **params):
                if method == 'doc.set':
                    doc.update(params['value'])
                return {'version': 1, 'value': doc}

            with backend.Registry(top / 'state.json') as store, \
                 patch.object(backend, 'app_document', side_effect=native) as bridge, \
                 patch.object(backend, 'live_space_details', return_value=[]) as live:
                task = store.add_task('root', 'Closed project', str(main), metadata=backend.plain_directory(main))
                before = dict(task)
                result = backend.ensure_archive_space(store, 'root', 'root', str(cwd))
                self.assertEqual(result, {'task': 'root', 'space': 'root', 'folder': str(main)})
                self.assertEqual(backend.ensure_archive_space(store, 'root', 'root', str(cwd)), result)
                self.assertEqual(doc['spaces'][-1], {'id': 'root', 'name': 'Closed project', 'folder': str(main), 'tabs': []})
                self.assertEqual(doc['spaces'][0]['id'], 'unrelated')
                self.assertEqual(task, before)
                doc['spaces'].pop()
                live.return_value = [('t1', {})]
                with self.assertRaisesRegex(backend.TaskError, 'live'):
                    backend.ensure_archive_space(store, 'root', 'root', str(cwd))
                live.return_value = []
                main.rmdir()
                with self.assertRaisesRegex(backend.TaskError, 'directory'):
                    backend.ensure_archive_space(store, 'root', 'root', str(cwd))
                self.assertEqual(sum(call.args[0] == 'doc.set' for call in bridge.call_args_list), 1)


    def test_archive_rehydrates_only_the_exact_retained_checkout(self):
        with tempfile.TemporaryDirectory() as root:
            top = Path(root).resolve()
            main, work = top/'main', top/'duty'
            main.mkdir()
            self.git(main, 'init', '-b', 'main')
            self.git(main, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'Base')
            self.git(main, 'worktree', 'add', '-b', 'duty', str(work))
            with backend.Registry(top/'state.json') as store:
                store.add_task('root', 'Example', str(main))
                claim = store.claim(str(work), 'root', 'child')
                claim['pool_lease'] = {'id': 'reservation', 'holder': 'reserved:external:duty'}
                frozen = dict(claim)
                slot = {'status': 'leased', 'lease_id': 'reservation', 'lease_holder': 'reserved:external:duty'}
                doc = {'spaces': []}

                def native(method, **params):
                    if method == 'doc.set':
                        doc.update(params['value'])
                    return {'version': 1, 'value': doc}

                with patch.object(backend, 'app_document', side_effect=native) as bridge, \
                     patch.object(backend, 'live_space_details', return_value=[]) as live, \
                     patch.object(backend, 'pool_slot', return_value=slot):
                    result = backend.ensure_archive_space(store, 'root', 'child', str(work))
                    self.assertEqual(result, {'task': 'root', 'space': 'child', 'folder': str(work)})
                    self.assertEqual(backend.ensure_archive_space(store, 'root', 'child', str(work)), result)
                    self.assertEqual(doc['spaces'], [{'id':'child','name':'duty','folder':str(work),'tabs':[]}])
                    self.assertEqual(sum(call.args[0]=='doc.set' for call in bridge.call_args_list), 1)
                    self.assertEqual(claim, frozen)

                    doc['spaces'] = []
                    slot['lease_id'] = 'another-reservation'
                    with self.assertRaisesRegex(backend.TaskError, 'reservation'):
                        backend.ensure_archive_space(store, 'root', 'child', str(work))
                    slot['lease_id'] = 'reservation'
                    live.return_value = [('t1', {})]
                    with self.assertRaisesRegex(backend.TaskError, 'live'):
                        backend.ensure_archive_space(store, 'root', 'child', str(work))
                    self.assertEqual(doc['spaces'], [])
                    live.return_value = []
                    store.data['tasks']['child'] = {**backend.checkout(work), 'id': 'child', 'name': 'Legacy task'}
                    claim['task'] = 'child'
                    result = backend.ensure_archive_space(store, 'child', 'child', str(work))
                    self.assertEqual(result, {'task': 'child', 'space': 'child', 'folder': str(work)})
                    self.assertEqual(doc['spaces'][0]['name'], 'Legacy task')


if __name__ == '__main__':
    unittest.main()
