from contextlib import redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from test_close import backend


class TaskContextTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.main = Path(temp.name).resolve()
        self.state = self.main/'state.json'
        self.root = {'id': 'current', 'name': 'Original task', 'folder': str(self.main),
                     'repo': str(self.main/'.git'), 'gitdir': str(self.main/'.git'), 'main': True}
        self.child = {'task': 'current', 'space': 'linked', 'folder': str(self.main/'linked'),
                      'repo': self.root['repo'], 'gitdir': str(self.main/'.git/worktrees/linked'), 'main': False}
        self.tab = {'id': 'actual-tab', 'root': {'children': [{'content': {'terminal': 't59'}}]}}
        self.spaces = [{**self.root, 'tabs': [self.tab]}, {'id': 'linked', 'folder': self.child['folder'], 'tabs': []}]
        self.meta = {'address': 't59', 'state': 'live', 'cwd': str(self.main),
                     'foreground': {'cwd': str(self.main)},
                     'labels': {'herdr.space': 'linked', 'herdr.tab': 'actual-tab'}}
        with backend.Registry(self.state) as store:
            store.data['tasks']['current'] = self.root
            store.data['checkouts'][self.child['folder']] = self.child
        for ctx in (patch.dict(os.environ, {'HERDR_TASK_STATE': str(self.state), 'HC_TERMINAL_ID': 't59'}),
                    patch.object(backend, 'read_app_layout', return_value=(1, {'spaces': self.spaces})),
                    patch.object(backend, 'checkout', return_value=self.root),
                    patch.object(backend, 'command', side_effect=lambda *a, **k: json.dumps(self.meta))):
            ctx.start()
            self.addCleanup(ctx.stop)

    def command(self, *args):
        output = StringIO()
        with redirect_stdout(output):
            code = backend.main(list(args))
        return code, json.loads(output.getvalue())

    def test_context_uses_native_tab_not_misleading_terminal_label(self):
        code, row = self.command('context')
        self.assertEqual(code, 0)
        self.assertEqual((row['task'], row['space'], row['tab']), ('current', 'current', 'actual-tab'))
        self.assertEqual(row['cwd'], str(self.main))
        self.assertFalse(row['labels_match'])
        self.assertTrue(row['checkout_matches'])

    def test_create_in_current_repo_refuses_duplicate_and_reports_existing_task(self):
        with patch.object(backend, 'create_task', return_value={'unexpected': True}) as create:
            code, row = self.command('create', '--folder', str(self.main), '--name', 'duplicate', '--empty')
        self.assertEqual(code, 1)
        self.assertEqual(row['task'], 'current')
        self.assertIn('--new-task', row['error'])
        create.assert_not_called()

    def test_explicit_create_and_existing_request_replay_remain_supported(self):
        args = ('create', '--folder', str(self.main), '--name', 'New task', '--empty', '--request-id', 'replay')
        with patch.object(backend, 'create_task', return_value={'space': 'new'}) as create:
            self.assertEqual(self.command(*args, '--new-task'), (0, {'space': 'new'}))
            with backend.Registry(self.state) as store:
                store.task('current')['request_id'] = 'replay'
            self.assertEqual(self.command(*args), (0, {'space': 'new'}))
        self.assertEqual(create.call_count, 2)

    def test_context_reports_when_placement_and_git_checkout_disagree(self):
        self.spaces[0]['tabs'] = []
        self.spaces[1]['tabs'] = [self.tab]
        code, row = self.command('context', '--terminal', 't59')
        self.assertEqual(code, 0)
        self.assertEqual((row['task'], row['space']), ('current', 'linked'))
        self.assertTrue(row['labels_match'])
        self.assertFalse(row['checkout_matches'])

    def test_cross_checkout_attach_cannot_silently_leave_codex_in_source(self):
        self.meta['status'] = {'app': 'codex', 'state': 'working'}
        self.meta['labels']['native.session'] = '01a22c04-4168-7e63-ac9f-3956f3e0f2e7'
        args = ('attach', '--task', 'current', '--folder', self.child['folder'], '--empty')
        with patch.object(backend, 'attach_empty', return_value=self.child) as attach:
            code, row = self.command(*args)
            self.assertEqual(code, 1)
            self.assertIn('--handoff', row['error'])
            attach.assert_not_called()
            self.assertEqual(self.command(*args, '--stay'), (0, self.child))

    def test_attach_handoff_queues_exact_existing_conversation_after_assignment(self):
        self.meta['status'] = {'app': 'codex', 'state': 'working'}
        self.meta['labels']['native.session'] = '01a22c04-4168-7e63-ac9f-3956f3e0f2e7'
        def queue(args, retry):
            # Submission runs outside the registry lock.
            with backend.Registry(self.state):
                self.assertEqual(args, ['_move-session', '--terminal', 't59', '--space', 'linked',
                                        '--native', self.meta['labels']['native.session']])
            return {'working': True}
        with patch.object(backend, 'attach_empty', return_value=self.child), patch.object(backend, 'worktree_job', side_effect=queue):
            code, row = self.command('attach', '--task', 'current', '--folder', self.child['folder'], '--empty', '--handoff')
        self.assertEqual(code, 0)
        self.assertEqual(row['handoff'], {'working': True})

    def test_move_waits_for_idle_and_preserves_an_unsent_draft(self):
        self.meta['status'] = {'app': 'codex', 'state': 'working'}
        self.meta['labels']['native.session'] = '01a22c04-4168-7e63-ac9f-3956f3e0f2e7'
        args = ('_move-session', '--terminal', 't59', '--space', 'linked',
                '--native', self.meta['labels']['native.session'])
        calls = []
        def hc_command(argv, **kwargs):
            calls.append(argv[1])
            if argv[1] == 'get':
                return json.dumps(self.meta)
            if argv[1] == 'ls':
                return json.dumps({'terminals': [{'address': 't59'}]})
            if argv[1] == 'read':
                return json.dumps({'text': '› Unsent instruction'})
            self.fail('Unexpected terminal mutation: ' + repr(argv))
        with patch.object(backend, 'command', side_effect=hc_command), \
             patch.object(backend, 'matches_checkout', return_value=True), \
             patch.object(backend, 'git_in_progress', return_value=None):
            code, pending = self.command(*args)
            self.assertEqual(code, 1)
            self.assertTrue(pending['waiting'])
            self.assertEqual(pending['wait_for'], 't59')
            self.meta['status']['state'] = 'idle'
            code, blocked = self.command(*args)
            self.assertEqual(code, 1)
            self.assertIn('input is not empty', blocked['error'])
        self.assertNotIn('kill', calls)
        self.assertNotIn('run', calls)

    def test_move_reconciles_the_saved_native_identity_after_launch(self):
        native = '01a22c04-4168-7e63-ac9f-3956f3e0f2e7'
        args = ('_move-session', '--terminal', 't59', '--space', 'linked', '--native', native)
        calls = []
        self.meta['status'] = {'app': 'codex', 'state': 'idle'}
        self.meta['labels']['native.session'] = native
        self.meta['pid'] = 42
        self.spaces[1]['tabs'] = []
        with TemporaryDirectory() as home:
            p = Path(home) / '.codex/sessions/2026/11/30'
            p.mkdir(parents=True)
            (p / ('rollout-' + native + '.jsonl')).write_text('saved\\n')
            def hc_command(argv, **kwargs):
                nonlocal tab, name
                calls.append(argv[1])
                if argv[1:3] == ['get', 't59']:
                    return json.dumps(self.meta)
                if argv[1:3] == ['get', 't60']:
                    return json.dumps({'address': 't60', 'state': 'live', 'cwd': self.child['folder'],
                                       'labels': {'herdr.space': 'linked', 'herdr.tab': tab, 'native.session': native}})
                if argv[1] == 'ls':
                    rows = ([{'address': 't59'}] if self.meta['state'] == 'live' else [])
                    if any(call == 'run' for call in calls):
                        rows = [{'address': 't60', 'name': name}]
                    return json.dumps({'terminals': rows})
                if argv[1] == 'read':
                    return json.dumps({'text': '› Ask Codex to do anything'})
                if argv[1] == 'kill':
                    self.meta['state'] = 'finished'
                if argv[1] == 'run':
                    tab = next(arg.split('=', 1)[1] for arg in argv if arg.startswith('herdr.tab='))
                    name = argv[argv.index('--name') + 1]
                    self.assertEqual(argv[-4:], ['resume', '-C', self.child['folder'], native])
                    self.spaces[0]['tabs'] = []
                    self.spaces[1]['tabs'] = [{'id': tab, 'root': {'content': {'terminal': 't60'}}}]
                return '{}'
            tab = name = None
            with patch.dict(os.environ, {'CODEX_HOME': str(Path(home)/'.codex')}), \
                 patch.object(backend, 'command', side_effect=hc_command), \
                 patch.object(backend, 'matches_checkout', return_value=True), \
                 patch.object(backend, 'git_in_progress', return_value=None), \
                 patch.object(backend.os, 'access', return_value=True):
                self.assertTrue(self.command(*args)[1]['waiting'])
                self.assertTrue(self.command(*args)[1]['waiting'])
                code, result = self.command(*args)
                self.assertEqual((code, result['terminal'], result['native']), (0, 't60', native))
                self.assertEqual(self.command(*args), (0, result))
        self.assertEqual(calls.count('kill'), 1)
        self.assertEqual(calls.count('run'), 1)
