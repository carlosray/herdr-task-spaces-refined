from contextlib import redirect_stdout
from copy import deepcopy
from io import StringIO
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from test_close import backend


class FlatPlacementTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        base = Path(temp.name).resolve()
        self.state = base / 'state.json'
        main, linked = str(base / 'main'), str(base / 'linked')
        self.root = {'id': 'root', 'name': 'Example', 'folder': main, 'main': True,
                     'repo': main + '/.git', 'gitdir': main + '/.git'}
        self.flat = {'task': 'root', 'space': 'root', 'folder': linked, 'flat': True,
                     'repo': self.root['repo'], 'gitdir': main + '/.git/worktrees/linked',
                     'pool_lease': {'id': 'lease-1', 'holder': 'herdr:example'}}
        self.tab = {'id': 'tb-1', 'name': 'Exact title', 'root': {'content': {'terminal': 't12'}}}
        self.doc = {'spaces': [{'id': 'root', 'folder': main, 'tabs': [self.tab]}]}
        self.detail = {'address': 't12', 'state': 'live', 'cwd': linked,
                       'foreground': {'cwd': linked + '/sub'}, 'pid': 42, 'created_ms': 100,
                       'status': {'app': 'codex', 'state': 'working'},
                       'labels': {'herdr.space': 'root', 'herdr.tab': 'tb-1',
                                  'native.session': '01a22c04-4168-7e63-ac9f-3956f3e0f2e7',
                                  'session.title': 'Exact title'}}
        with backend.Registry(self.state) as store:
            store.data['tasks']['root'] = self.root
            store.data['flat_leases'] = {'lease-1': self.flat}
        for ctx in (
            patch.dict(os.environ, {'HERDR_TASK_STATE': str(self.state), 'HC_TERMINAL_ID': 't12'}),
            patch.object(backend, 'read_app_layout', side_effect=lambda **_: (1, self.doc)),
            patch.object(backend, 'checkout', side_effect=self.checkout),
            patch.object(backend, 'flat_root', create=True, side_effect=self.flat_root),
            patch.object(backend, 'command', side_effect=self.hc_command),
        ):
            ctx.start()
            self.addCleanup(ctx.stop)

    def flat_root(self, store, logical_id, *, ensure_alias=False):
        self.assertFalse(ensure_alias)
        task = store.task(logical_id)
        alias = task.get('main_space', {})
        return {**task, 'space': alias.get('space', logical_id), 'folder': alias.get('folder', task['folder'])}

    def checkout(self, cwd):
        for row in (self.flat, self.root):
            if Path(cwd).is_relative_to(row['folder']):
                return row
        raise backend.TaskError('Not a checkout')

    def hc_command(self, argv, **_):
        if argv[:3] == ['hc', 'get', 't12']:
            return json.dumps(self.detail)
        self.fail(f'Unexpected command: {argv}')

    def cli(self, *args):
        output = StringIO()
        with redirect_stdout(output):
            code = backend.main(list(args))
        return code, json.loads(output.getvalue())

    def test_archive_reopens_root_before_managed_launch_without_reacquiring_lease(self):
        folder = Path(self.flat['folder'])
        folder.mkdir()
        self.flat.update(tab='tb-previous', launch={'phase': 'ready'})
        with backend.Registry(self.state) as store:
            store.data['flat_leases']['lease-1'] = self.flat
        self.doc['spaces'] = []
        calls = []

        def reopen(store, task, space):
            self.assertEqual((task, space), (self.root, 'root'))
            self.doc['spaces'].append({'id': 'root', 'folder': self.root['folder'], 'tabs': []})
            calls.append('reopen')

        def hc(argv, **kwargs):
            if argv[1] == 'run':
                self.assertEqual(calls, ['reopen'])
                self.assertEqual(argv[-3:], ['pi', '--session', 'original'])
                tab = next(label.split('=', 1)[1] for label in argv if label.startswith('herdr.tab='))
                self.detail['labels']['herdr.tab'] = tab
                self.doc['spaces'][0]['tabs'].append({**self.tab, 'id': tab})
                calls.append('run')
                return json.dumps({'address': 't12'})
            return self.hc_command(argv, **kwargs)

        with patch.object(backend, 'verify_flat_lease', return_value=self.flat), \
             patch.object(backend, 'matches_checkout', return_value=True), \
             patch.object(backend, 'archive_task_space', side_effect=reopen, create=True), \
             patch.object(backend, 'command', side_effect=hc):
            args = ('open-worktree-tab', '--task', 'root', '--folder', str(folder),
                    '--request-id', 'archive-request', '--title', 'Restored',
                    '--argv-json', '["pi","--session","original"]', '--if-lease-id', 'lease-1')
            before, _ = self.cli(*args)
            self.assertEqual(before, 1)
            self.assertEqual(calls, [])
            code, result = self.cli(*args, '--reopen-archived-space')
            self.assertEqual((code, result.get('terminal')), (0, 't12'), result)
            self.assertEqual(result['pool_lease'], self.flat['pool_lease'])
            self.assertEqual(self.cli(*args, '--reopen-archived-space'), (0, result))
            self.assertEqual(calls, ['reopen', 'run'])

    def test_context_uses_linked_cwd_in_root_even_with_old_space_label(self):
        self.detail['labels']['herdr.space'] = 'old'
        with patch.object(backend, 'verify_flat_lease', create=True, return_value=self.flat):
            code, result = self.cli('context')
        self.assertEqual((code, result['space'], result['folder']), (0, 'root', self.flat['folder']))
        self.assertTrue(result['checkout_matches'])
        self.assertFalse(result['labels_match'])

    def test_context_rejects_another_tasks_lease(self):
        with backend.Registry(self.state) as store:
            store.data['flat_leases']['lease-1']['task'] = 'other'
        with patch.object(backend, 'verify_flat_lease', create=True, return_value=self.flat) as verify:
            _, result = self.cli('context')
        self.assertFalse(result['checkout_matches'])
        verify.assert_not_called()

    def test_flat_handoff_submission_pins_the_checkout_and_lease(self):
        native = self.detail['labels']['native.session']
        result = {'space': 'root', 'folder': self.flat['folder'], 'flat': True,
                  'pool_lease': self.flat['pool_lease']}
        with patch.object(backend, 'verify_flat_lease', create=True, return_value=self.flat), \
             patch.object(backend, 'new_worktree', return_value=result), \
             patch.object(backend, 'worktree_job', return_value={'working': True}) as submit:
            code, row = self.cli('new-worktree', '--task', 'root', '--branch', 'topic', '--handoff')
        self.assertEqual((code, row.get('handoff')), (0, {'working': True}))
        submit.assert_called_once_with(['_move-session', '--terminal', 't12', '--space', 'root', '--native', native,
                                        '--folder', self.flat['folder'], '--lease-id', 'lease-1'], False)

    def test_same_space_but_different_checkout_does_not_short_circuit_handoff(self):
        self.detail['cwd'] = self.root['folder']
        self.detail.pop('foreground')
        self.detail['status']['state'] = 'idle'
        native = self.detail['labels']['native.session']

        def hc(argv, **_):
            if argv[1] == 'ls':
                return json.dumps({'terminals': [{'address': 't12'}]})
            if argv[1] == 'read':
                return json.dumps({'text': '› Unsent draft remains open'})
            return self.hc_command(argv)

        with patch.object(backend, 'verify_flat_lease', create=True, return_value=self.flat), \
             patch.object(backend, 'git_in_progress', return_value=False), \
             patch.object(backend, 'command', side_effect=hc):
            code, row = self.cli('_move-session', '--terminal', 't12', '--space', 'root', '--native', native,
                                 '--folder', self.flat['folder'], '--lease-id', 'lease-1')
        self.assertEqual(code, 1)
        self.assertIn('input is not empty', row['error'])

    def test_cross_repo_handoff_pins_before_stopping_and_marks_exact_resume_ready(self):
        self.flat['repo'] = str(self.state.parent / 'other/.git')
        self.flat['gitdir'] = self.flat['repo'] + '/worktrees/linked'
        with backend.Registry(self.state) as store:
            store.require_version(3)
            store.data['flat_leases']['lease-1'] = self.flat
        self.detail['cwd'] = self.root['folder']
        self.detail.pop('foreground')
        self.detail['status']['state'] = 'idle'
        native = self.detail['labels']['native.session']
        tab, name = None, None
        resumed = False
        calls = []
        base = self.state.parent / 'codex'
        p = base / 'sessions/2026/12/03'
        p.mkdir(parents=True)
        (p / f'rollout-{native}.jsonl').write_text('saved\n')

        def hc(argv, **_):
            nonlocal tab, name, resumed
            calls.append(argv[1])
            if argv[:3] == ['hc', 'get', 't13']:
                return json.dumps({'address': 't13', 'state': 'live', 'cwd': self.flat['folder'],
                                   'labels': {'native.session': native, 'herdr.space': 'root', 'herdr.tab': tab}})
            if argv[1] == 'ls':
                terminals = ([{'address': 't12'}] if self.detail['state'] == 'live' else
                             ([{'address': 't13', 'name': name}] if resumed else []))
                return json.dumps({'terminals': terminals})
            if argv[1] == 'read':
                return json.dumps({'text': '› Ask Codex to do anything'})
            if argv[1] == 'kill':
                state = json.loads(self.state.read_text())
                self.assertEqual(state['version'], 3)
                pin, = state['flat_requests'].values()
                self.assertEqual((pin['lease_id'], pin['phase']), ('lease-1', 'pending'))
                self.detail['state'] = 'finished'
                return '{}'
            if argv[1] == 'run':
                pin, = json.loads(self.state.read_text())['flat_requests'].values()
                self.assertEqual((pin['lease_id'], pin['phase']), ('lease-1', 'pending'))
                tab = next(arg.split('=', 1)[1] for arg in argv if arg.startswith('herdr.tab='))
                self.assertEqual(pin['tab'], tab)
                self.assertEqual(argv[-4:], ['resume', '-C', self.flat['folder'], native])
                name = argv[argv.index('--name') + 1]
                self.doc['spaces'][0]['tabs'] = [{'id': tab, 'root': {'content': {'terminal': 't13'}}}]
                resumed = True
                return '{}'
            if argv[1] == 'keep':
                return '{}'
            return self.hc_command(argv)

        args = ('_move-session', '--terminal', 't12', '--space', 'root', '--native', native,
                '--folder', self.flat['folder'], '--lease-id', 'lease-1')
        with patch.dict(os.environ, {'CODEX_HOME': str(base)}), \
             patch.object(backend, 'verify_flat_lease', create=True, return_value=self.flat), \
             patch.object(backend, 'git_in_progress', return_value=False), \
             patch.object(backend, 'command', side_effect=hc), patch.object(backend.os, 'access', return_value=True):
            self.assertTrue(self.cli(*args)[1]['waiting'])
            self.assertTrue(self.cli(*args)[1]['waiting'])
            self.assertEqual(self.cli(*args)[1]['terminal'], 't13')
            self.assertEqual(self.cli(*args)[1]['terminal'], 't13')
        pin, = json.loads(self.state.read_text())['flat_requests'].values()
        self.assertEqual((pin['phase'], pin['tab'], pin['terminal']), ('ready', tab, 't13'))
        self.assertEqual((calls.count('kill'), calls.count('run')), (1, 1))

    def test_flat_handoff_resolves_ready_main_alias_by_logical_task(self):
        sid = 'main-alias'
        self.flat['space'] = sid
        self.doc['spaces'][0]['id'] = sid
        self.detail['labels']['herdr.space'] = sid
        self.detail['status']['state'] = 'idle'
        native = self.detail['labels']['native.session']
        with backend.Registry(self.state) as store:
            store.task('root').update(main=False, folder=str(self.state.parent / 'old-linked'),
                                      main_space={'space': sid, 'folder': self.root['folder'], 'phase': 'ready'})
            store.data['flat_leases']['lease-1'] = self.flat

        def hc(argv, **_):
            if argv[1] == 'ls':
                return json.dumps({'terminals': [{'address': 't12'}]})
            return self.hc_command(argv)

        with patch.object(backend, 'verify_flat_lease', create=True, return_value=self.flat) as verify, \
             patch.object(backend, 'git_in_progress', return_value=False), \
             patch.object(backend, 'command', side_effect=hc):
            code, result = self.cli('_move-session', '--terminal', 't12', '--space', sid, '--native', native,
                                    '--folder', self.flat['folder'], '--lease-id', 'lease-1')
        self.assertEqual((code, result.get('terminal'), result.get('space')), (0, 't12', sid), result)
        self.assertEqual([call.args[1:] for call in verify.call_args_list], [('root', self.flat['folder'])] * 2)

    def test_move_rejects_reacquisition_before_touching_the_source(self):
        with patch.object(backend, 'verify_flat_lease', create=True, return_value=self.flat), \
             patch.object(backend, 'command') as hc:
            code, row = self.cli('_move-session', '--terminal', 't12', '--space', 'root',
                                 '--native', self.detail['labels']['native.session'], '--folder', self.flat['folder'],
                                 '--lease-id', 'replaced')
        self.assertEqual(code, 1)
        self.assertIn('lease changed', row['error'])
        hc.assert_not_called()


class FlatMigrationTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        base = Path(temp.name).resolve()
        self.state = base / 'state.json'
        main, linked = str(base / 'main'), str(base / 'linked')
        self.root = {'id': 'root', 'name': 'Example', 'folder': main, 'main': True,
                     'repo': main + '/.git', 'gitdir': main + '/.git'}
        self.claim = {'task': 'root', 'space': 'old', 'folder': linked, 'repo': self.root['repo'],
                      'gitdir': main + '/.git/worktrees/linked', 'main': False,
                      'pool_lease': {'id': 'keep-me', 'holder': 'herdr:old'}}
        self.slot = {'path': linked, 'status': 'leased', 'lease_id': 'keep-me', 'lease_holder': 'herdr:old'}
        self.tab = {'id': 'tb-1', 'name': 'Exact title', 'root': {'type': 'row', 'children': [
            {'type': 'block', 'content': {'terminal': 't12'}}]}}
        self.unsupported = {'id': 'tb-other', 'root': {'children': [
            {'content': {'terminal': 't13'}}, {'content': {'mod': 'notes'}}]}}
        self.doc = {'spaces': [{'id': 'root', 'folder': main, 'tabs': []},
                               {'id': 'old', 'folder': linked, 'tabs': [deepcopy(self.tab), self.unsupported]}]}
        self.detail = {'address': 't12', 'state': 'live', 'cwd': linked,
                       'foreground': {'cwd': linked + '/sub'}, 'parent': 't999', 'pid': 42, 'created_ms': 100,
                       'labels': {'herdr.space': 'old', 'herdr.tab': 'tb-1', 'native.session': 'native-1',
                                  'session.title': 'Exact title', 'orchestration.parent': 't999'}}
        self.version, self.doc_writes, self.label_writes = 1, 0, 0
        self.failure = None
        self.extra = None
        with backend.Registry(self.state) as store:
            store.data['tasks']['root'] = self.root
            store.data['checkouts'][linked] = self.claim
        for ctx in (
            patch.dict(os.environ, {'HERDR_TASK_STATE': str(self.state)}),
            patch.object(backend, 'app_document', side_effect=self.app_document),
            patch.object(backend, 'matches_checkout', side_effect=self.matches_checkout),
            patch.object(backend, 'checkout', side_effect=lambda cwd: self.root if cwd == main else self.claim),
            patch.object(backend, 'git_in_progress', return_value=False),
            patch.object(backend, 'pool_slot', side_effect=lambda *_: deepcopy(self.slot)),
            patch.object(backend, 'command', side_effect=self.hc_command),
        ):
            ctx.start()
            self.addCleanup(ctx.stop)

    def app_document(self, method, **params):
        if method == 'doc.get':
            return {'version': self.version, 'value': deepcopy(self.doc)}
        self.assertEqual(method, 'doc.set')
        self.assertEqual(params['version'], self.version)
        self.doc_writes += 1
        if self.failure == 'conflict':
            self.version += 1
            self.doc['unrelated'] = 'GUI edit'
            raise backend.TaskError('simulated CAS conflict')
        if self.failure == 'late-tab' and len(params['value']['spaces']) == 1:
            self.version += 1
            self.doc['spaces'][1]['tabs'].append(self.unsupported)
            raise backend.TaskError('simulated CAS conflict: GUI added another child tab')
        self.version += 1
        self.doc = deepcopy(params['value'])
        if self.failure == 'lost-reply' or (self.failure == 'lost-remove' and len(self.doc['spaces']) == 1):
            raise backend.TaskError('simulated lost reply')
        return {'version': self.version}

    def matches_checkout(self, cwd, row):
        return bool(cwd and Path(cwd).is_relative_to(row['folder']))

    def hc_command(self, argv, **_):
        if argv[:3] == ['hc', 'ls', '--json']:
            return json.dumps({'terminals': [self.detail] + ([self.extra] if self.extra else [])})
        if argv[:3] == ['hc', 'get', 't12']:
            return json.dumps(self.detail)
        if argv[:3] == ['hc', 'get', 't13'] and self.extra:
            return json.dumps(self.extra)
        if argv[:2] == ['hc', 'label'] and argv[2] in ('t12', 't13'):
            detail = self.detail if argv[2] == 't12' else self.extra
            self.label_writes += 1
            if self.failure == 'labels':
                raise backend.TaskError('simulated label failure')
            for field in argv[3:]:
                if not field.startswith('--'):
                    key, val = field.split('=', 1)
                    detail['labels'][key] = val
            return '{}'
        self.fail(f'Migration unexpectedly attempted a command: {argv}')

    def cli(self, *args):
        output = StringIO()
        with redirect_stdout(output):
            code = backend.main(list(args))
        return code, json.loads(output.getvalue())

    def migrate(self, mode):
        return self.cli('migrate-placement', '--task', 'root', '--folder', self.claim['folder'], mode)

    def assert_old_association(self):
        with backend.Registry(self.state) as store:
            self.assertEqual(store.assignment('old'), self.claim)
            self.assertEqual(store.data.get('flat_leases', {}), {})

    def test_preview_and_apply_preserve_tab_identity_labels_and_claim(self):
        code, preview = self.migrate('--dry-run')
        self.assertEqual(code, 0)
        self.assertEqual(preview['eligible'], ['tb-1'])
        self.assertIn('tb-other', preview['retained'])
        self.assertEqual((self.doc_writes, self.label_writes), (0, 0))
        self.assertEqual({p.name for p in self.state.parent.iterdir()}, {'state.json', 'state.lock'})
        before = deepcopy(self.detail)
        code, result = self.migrate('--apply')
        self.assertEqual((code, result['migrated']), (0, ['tb-1']))
        self.assertEqual(self.doc['spaces'][0]['tabs'], [self.tab])
        self.assertEqual(self.doc['spaces'][1]['tabs'], [self.unsupported])
        before['labels'].update({'herdr.space': 'root', 'orchestration.task': 'root'})
        self.assertEqual(self.detail, before)
        self.assert_old_association()
        code, row = self.cli('context', '--terminal', 't12')
        self.assertEqual((code, row['task'], row['space'], row['folder']), (0, 'root', 'root', self.claim['folder']))
        self.assertTrue(row['checkout_matches'])

    def make_split(self):
        self.tab['root']['children'].append({'type': 'block', 'content': {'terminal': 't13'}})
        self.doc['spaces'][1]['tabs'] = [deepcopy(self.tab)]
        self.extra = {**deepcopy(self.detail), 'address': 't13', 'pid': 43}
        self.extra['labels'].pop('native.session')  # ordinary shell alongside an agent

    def make_unmanaged(self):
        del self.claim['pool_lease']
        with backend.Registry(self.state) as store:
            store.data['checkouts'][self.claim['folder']] = self.claim

    def test_unmanaged_split_retains_original_claim_without_fabricating_lease(self):
        self.make_split()
        self.make_unmanaged()
        before = self.state.read_bytes()
        code, preview = self.migrate('--dry-run')
        self.assertEqual(preview['eligible'], ['tb-1'])
        self.assertEqual(preview['panes'], {'tb-1': ['t12', 't13']})
        self.assertEqual(preview['would_finalize'], 'retain-claim')
        self.assertEqual(self.state.read_bytes(), before)
        code, result = self.migrate('--apply')
        self.assertEqual((code, result.get('finalized')), (0, True), result)
        self.assertEqual(self.doc['spaces'][0]['tabs'], [self.tab])
        self.assertEqual(len(self.doc['spaces']), 1)
        with backend.Registry(self.state) as store:
            self.assertEqual(store.data['version'], 3)
            retained = {**self.claim, 'placement_space': 'root', 'migrated_tabs': ['tb-1'],
                        'migrated_terminals': ['t12', 't13']}
            self.assertEqual(store.assignment('old'), retained)
            self.assertFalse(store.reclaim_closed_checkout(retained, (set(), set())))
            self.assertFalse(store.data.get('flat_leases'))
        for verb in ('reconcile', 'release-checkout'):
            self.assertEqual(self.cli(verb, '--space', 'old')[0], 1)
        for address in ('t12', 't13'):
            code, row = self.cli('context', '--terminal', address)
            self.assertTrue(row.get('checkout_matches'), row)
        self.assertEqual(self.migrate('--apply')[1].get('finalized'), True)
        self.assertEqual((self.doc_writes, self.label_writes), (2, 2))

    def test_unlabelled_native_user_pane_and_dry_run_census(self):
        self.make_split()
        self.extra['labels'] = {}
        code, preview = self.migrate('--dry-run')
        self.assertEqual(code, 0)
        evidence = preview['identities']['tb-1']
        self.assertEqual([p['terminal'] for p in evidence],
                         [backend.placement_identity(x) for x in (self.detail, self.extra)])
        self.assertEqual(evidence[1]['foreground'], self.extra['foreground']['cwd'])
        self.assertEqual(self.migrate('--apply')[0], 0)
        self.assertEqual(self.extra['labels'], {'herdr.tab': 'tb-1', 'herdr.space': 'root', 'orchestration.task': 'root'})

    def test_incomplete_other_claim_only_blocks_actual_checkout_collision(self):
        self.make_split()
        other = self.state.parent / 'other'
        other.mkdir()
        with backend.Registry(self.state) as store:
            store.data['checkouts'][str(other)] = {'task': 'different', 'space': 'other', 'folder': str(other)}
        def physical(path):
            if str(path) == str(other):
                return checked
            return self.root if str(path) == self.root['folder'] else self.claim
        for collides in (False, True):
            checked = {'folder': str(other), 'gitdir': self.claim['gitdir'] if collides else str(other / '.git')}
            with self.subTest(collides=collides), patch.object(backend, 'checkout', side_effect=physical):
                code, report = self.migrate('--dry-run')
                if collides:
                    self.assertEqual(code, 1, report)
                    self.assertIn('Conflicting checkout', report['error'])
                else:
                    self.assertEqual(code, 0, report)
                    self.assertEqual(report['eligible'], ['tb-1'])
        self.assertEqual((self.doc_writes, self.label_writes), (0, 0))

    def test_competing_adoption_keeps_legacy_native_placement(self):
        self.make_split()
        with backend.Registry(self.state) as store:
            store.data['flat_adoptions'] = {self.claim['folder']: {'gitdir': self.claim['gitdir']}}
        code, report = self.migrate('--apply')
        self.assertEqual(code, 1, report)
        self.assertEqual((self.doc_writes, self.label_writes), (0, 0))

    def test_incomplete_native_inventory_blocks_child_removal(self):
        self.make_split()
        def omit_second(argv, **kwargs):
            if argv[:3] == ['hc', 'ls', '--json']:
                return json.dumps({'terminals': [self.detail]})
            return self.hc_command(argv, **kwargs)
        with patch.object(backend, 'command', side_effect=omit_second):
            code, preview = self.migrate('--dry-run')
        self.assertEqual(code, 0)
        self.assertNotIn('would_finalize', preview)
        self.assertIn('inventory', preview['finalization_blocked'])

    def test_unlabelled_agent_needs_native_identity_for_entire_split(self):
        self.make_split()
        self.extra['labels'] = {}
        for app, program in [('codex', 'zsh'), ('shell', '/usr/local/bin/codex'),
                             ('claude-code', 'node'), (None, 'pi'), ('opencode', 'opencode')]:
            with self.subTest(app=app, program=program):
                self.extra.update(status={'app': app}, foreground={'name': program, 'cwd': self.claim['folder']})
                report = self.migrate('--apply')[1]
                self.assertIn('native conversation', report['retained']['tb-1'])
                self.assertEqual((self.doc_writes, self.label_writes), (0, 0))
        self.extra['labels']['native.session'] = 'native-2'
        self.assertEqual(self.migrate('--dry-run')[1]['eligible'], ['tb-1'])

    def test_cross_task_label_refuses_whole_split(self):
        self.make_split()
        self.extra['labels']['orchestration.task'] = 'elsewhere'
        result = self.migrate('--apply')[1]
        self.assertIn('t13', result['retained']['tb-1'])
        self.assertEqual((self.doc_writes, self.label_writes), (0, 0))

    def test_legacy_one_pane_intent_can_resume_without_replacing_it(self):
        self.doc['spaces'][1]['tabs'] = [deepcopy(self.tab)]
        with backend.Registry(self.state) as store:
            binding = backend.legacy_migration_binding(store, self.root, self.claim)
            path = backend.migration_path(store, 'root', self.claim['folder'])
            path.parent.mkdir()
            old, _ = backend.migration_terminal('t12', 'tb-1', self.claim, binding, ('old',))
            backend.write_json(path, {'binding': binding, 'tabs': {'tb-1': old}})
            store.data['version'] = 2
        self.assertEqual(self.migrate('--apply')[1]['finalized'], True)
        self.assertEqual(json.loads(path.read_text())['tabs']['tb-1'], {**old, 'done': True})
        self.assertEqual(json.loads(self.state.read_text())['version'], 3)

    def test_pending_unmanaged_journal_guards_reconcile_release_and_observe(self):
        self.make_unmanaged()
        self.failure = 'lost-reply'
        self.assertEqual(self.migrate('--apply')[0], 1)
        with patch.object(backend, 'live_space_details', return_value=[]):
            for verb in ('reconcile', 'release-checkout'):
                self.assertEqual(self.cli(verb, '--space', 'old')[0], 1)
        with backend.Registry(self.state) as store:
            self.assertFalse(store.reclaim_closed_checkout(store.assignment('old'), (set(), set())))
            self.assertEqual(store.assignment('old'), self.claim)

    def test_retry_after_partial_split_labels_rejects_changed_second_pane(self):
        self.make_split()
        def stop_second(argv, **kwargs):
            if argv[:3] == ['hc', 'label', 't13']:
                raise backend.TaskError('label unavailable')
            return self.hc_command(argv, **kwargs)
        with patch.object(backend, 'command', side_effect=stop_second):
            self.assertEqual(self.migrate('--apply')[0], 1)
        self.assertEqual((self.doc_writes, self.label_writes), (1, 1))
        self.extra['pid'] += 1
        self.assertEqual(self.migrate('--apply')[0], 1)
        self.extra['pid'] -= 1
        self.assertEqual(self.migrate('--apply')[1]['finalized'], True)
        self.assertEqual((self.doc_writes, self.label_writes), (2, 2))

    def test_split_with_one_wrong_foreground_keeps_entire_tab(self):
        self.make_split()
        self.extra['foreground']['cwd'] = self.root['folder']
        code, report = self.migrate('--apply')
        self.assertEqual(report['eligible'], [])
        self.assertIn('t13', report['retained']['tb-1'])
        self.assertEqual((self.doc_writes, self.label_writes), (0, 0))

    def test_protected_child_never_moves(self):
        with patch.dict(os.environ, {'HERDR_PROTECTED_WORKTREES': json.dumps([self.claim['folder']])}):
            code, result = self.migrate('--apply')
        self.assertEqual(code, 1, result)
        self.assertIn('protected', result['error'].lower())
        self.assertEqual((self.doc_writes, self.label_writes), (0, 0))

    def test_complete_managed_child_collapses_to_root_and_exact_flat_lease(self):
        self.doc['spaces'][1]['tabs'].remove(self.unsupported)
        code, result = self.migrate('--apply')
        self.assertEqual((code, result.get('finalized')), (0, True))
        self.assertEqual([(s['id'], s['tabs']) for s in self.doc['spaces']], [('root', [self.tab])])
        with backend.Registry(self.state) as store:
            self.assertIsNone(store.assignment('old'))
            flat = store.data['flat_leases']['keep-me']
            self.assertEqual(flat, {**self.claim, 'space': 'root', 'flat': True,
                                    'launch': {'phase': 'ready'}, 'tab': None, 'terminal': None,
                                    'migrated_tabs': ['tb-1'], 'migrated_terminals': ['t12']})
        self.assertEqual(self.migrate('--apply')[0], 0)
        self.assertEqual((self.doc_writes, self.label_writes), (2, 1))

    def test_lost_empty_child_removal_reply_keeps_old_lease_pinned_until_retry(self):
        self.doc['spaces'][1]['tabs'].remove(self.unsupported)
        self.failure = 'lost-remove'
        self.assertEqual(self.migrate('--apply')[0], 1)
        self.assertEqual([s['id'] for s in self.doc['spaces']], ['root'])
        with backend.Registry(self.state) as store:
            claim = store.assignment('old')
            self.assertEqual(claim['launch']['phase'], 'migrating-flat')
            self.assertFalse(store.retire_checkout(claim, (set(), set()), check_only=True))
            self.assertEqual(store.data.get('flat_leases', {}), {})
        self.assertEqual(self.cli('reconcile', '--space', 'old')[0], 1)
        self.failure = None
        self.assertEqual(self.migrate('--apply')[0], 0)
        self.assertEqual((self.doc_writes, self.label_writes), (2, 1))

    def test_removal_conflict_leaves_concurrent_child_tabs_and_pins_ownership(self):
        self.doc['spaces'][1]['tabs'].remove(self.unsupported)
        self.failure = 'late-tab'
        self.assertEqual(self.migrate('--apply')[0], 1)
        self.failure = None
        code, result = self.migrate('--apply')
        self.assertEqual((code, result.get('finalized')), (0, False))
        self.assertEqual(self.doc['spaces'][1]['tabs'], [self.unsupported])
        with backend.Registry(self.state) as store:
            self.assertEqual(store.assignment('old')['launch'], {'phase': 'migrating-flat'})
            self.assertEqual(store.data.get('flat_leases', {}), {})
        self.assertEqual((self.doc_writes, self.label_writes), (2, 1))

    def test_completed_migration_fences_old_request_from_relaunch(self):
        self.doc['spaces'][1]['tabs'].remove(self.unsupported)
        with backend.Registry(self.state) as store:
            store.assignment('old')['request_id'] = 'legacy-request'
        self.assertEqual(self.migrate('--apply')[0], 0)
        with backend.Registry(self.state) as store:
            self.assertEqual(store.data['flat_leases']['keep-me']['request_id'], 'legacy-request')
            marker = store.data['flat_requests']['legacy-request']
            self.assertTrue(marker['released'])
            self.assertEqual(marker['intent']['lease_id'], 'keep-me')
        with patch.object(backend, 'new_worktree') as allocate:
            code, row = self.cli('new-worktree', '--task', 'root', '--request-id', 'legacy-request', '--branch', 'topic')
        self.assertEqual(code, 1)
        self.assertIn('migrated', row['error'])
        allocate.assert_not_called()

    def test_conflicting_saved_request_prevents_finalization(self):
        self.doc['spaces'][1]['tabs'].remove(self.unsupported)
        with backend.Registry(self.state) as store:
            store.assignment('old')['request_id'] = 'legacy-request'
            store.data['pool_requests'] = {'legacy-request': {'space': 'different-space'}}
        code, result = self.migrate('--apply')
        self.assertEqual((code, result.get('finalized')), (0, False))
        self.assertIn('request', result['finalization_blocked'])
        with backend.Registry(self.state) as store:
            self.assertEqual(store.data['pool_requests']['legacy-request'], {'space': 'different-space'})
            self.assertNotIn('launch', store.assignment('old'))
        self.assertEqual([s['id'] for s in self.doc['spaces']], ['root', 'old'])

    def test_hidden_terminal_keeps_the_legacy_child_and_lease(self):
        self.doc['spaces'][1]['tabs'].remove(self.unsupported)
        self.extra = {**self.detail, 'address': 't13', 'pid': 43}
        code, result = self.migrate('--apply')
        self.assertEqual((code, result.get('finalized')), (0, False))
        self.assertIn('t13', result['finalization_blocked'])
        self.assertEqual([s['id'] for s in self.doc['spaces']], ['root', 'old'])
        self.assert_old_association()

    def test_retry_after_cas_conflict_uses_fresh_layout(self):
        self.failure = 'conflict'
        code, _ = self.migrate('--apply')
        self.assertEqual(code, 1)
        self.assertEqual((len(self.doc['spaces'][0]['tabs']), self.label_writes), (0, 0))
        self.failure = None
        self.assertEqual(self.migrate('--apply')[0], 0)
        self.assertEqual(self.doc['unrelated'], 'GUI edit')
        self.assertEqual((self.doc_writes, self.label_writes), (2, 1))
        self.assert_old_association()

    def test_retry_after_unknown_write_or_labels_repairs_without_second_move(self):
        self.failure = 'lost-reply'
        self.assertEqual(self.migrate('--apply')[0], 1)
        self.assertEqual((self.doc_writes, self.label_writes), (1, 0))
        self.failure = 'labels'
        self.assertEqual(self.migrate('--apply')[0], 1)
        self.failure = None
        self.assertEqual(self.migrate('--apply')[0], 0)
        self.assertEqual((self.doc_writes, self.label_writes), (1, 2))
        self.assert_old_association()

    def test_label_repair_never_targets_a_live_terminal_displaced_from_tab(self):
        def swap_after_cas(method, **params):
            reply = self.app_document(method, **params)
            if method == 'doc.set':
                self.doc['spaces'][0]['tabs'][0]['root']['children'][0]['content']['terminal'] = 't31'
                self.version += 1
            return reply

        with patch.object(backend, 'app_document', side_effect=swap_after_cas):
            self.assertEqual(self.migrate('--apply')[0], 1)
        self.assertEqual(self.label_writes, 0)
        self.assert_old_association()

    def test_retry_stops_on_changed_terminal_or_lease(self):
        self.failure = 'lost-reply'
        self.assertEqual(self.migrate('--apply')[0], 1)
        self.failure = None
        self.detail['pid'] += 1
        self.assertEqual(self.migrate('--apply')[0], 1)
        self.detail['pid'] -= 1
        self.slot['lease_id'] = 'elsewhere'
        self.assertEqual(self.migrate('--apply')[0], 1)
        self.assertEqual((self.doc_writes, self.label_writes), (1, 0))
        self.assert_old_association()


if __name__ == '__main__':
    unittest.main()
