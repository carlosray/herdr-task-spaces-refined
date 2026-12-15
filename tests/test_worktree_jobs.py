from pathlib import Path
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest

from test_close import backend


class WorktreeJobTests(unittest.TestCase):
    def test_detached_job_returns_a_durable_result_to_later_clients(self):
        with tempfile.TemporaryDirectory() as temp:
            state = Path(temp)/'state.json'
            bin_path = state.parent/'bin'
            bin_path.mkdir()
            hc = bin_path/'hc'
            hc.write_text(f'#!{sys.executable}\n'
                          'import subprocess, sys\n'
                          'args=sys.argv[sys.argv.index("--")+1:]\n'
                          'subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, '
                          'stderr=subprocess.DEVNULL, start_new_session=True)\n')
            hc.chmod(0o755)
            env = dict(os.environ, HERDR_TASK_STATE=str(state),
                       PATH=str(bin_path)+os.pathsep+os.environ['PATH'])
            args = [sys.executable, '-B', str(backend.__file__), 'worktree-job', '--args',
                    json.dumps(['resume-worktree', '--space', 'missing'])]
            initial = subprocess.check_output(args, env=env, text=True, timeout=5)
            self.assertEqual(json.loads(initial), {'working': True})
            for _ in range(50):
                output = subprocess.check_output(args, env=env, text=True, timeout=5)
                result = json.loads(output)
                if not result.get('working'):
                    break
                time.sleep(.05)
            self.assertIn('No matching worktree creation', result['error'])
            self.assertEqual(json.loads(subprocess.check_output(args, env=env)), result)

    def test_releasing_the_registry_reloads_unrelated_changes(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)/'state.json'
            with backend.Registry(path) as active:
                active.data['before'] = 'preserved'
                with active.worktree_lease('/one'), active.without_lock():
                    with backend.Registry(path) as other:
                        self.assertEqual(other.data['before'], 'preserved')
                        other.data['other'] = 'updated'
                        with self.assertRaisesRegex(backend.TaskError, 'already running'):
                            with other.worktree_lease('/one'):
                                self.fail()
                self.assertEqual(active.data['other'], 'updated')
