"""Verify the live session independently of cached labels and launch arguments."""
import importlib.util
import json
import subprocess
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('session_probe', ROOT / 'host/session-hub/session_probe.py')
probe = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(probe)

ACTIVE = '11111111-1111-4111-8111-111111111111'
PREVIOUS = '22222222-2222-4222-8222-222222222222'
ARCHIVED = '33333333-3333-4333-8333-333333333333'


class LiveSessionTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.record = {
            'version': 2, 'terminal': 't1', 'tool': 'codex', 'nativeId': ACTIVE,
            'ownerPid': 101, 'ownerBirth': 'process-birth', 'generation': 'current-launch',
        }
        self.terminal = {
            'state': 'live', 'argv': ['herdr-agent', 'codex', 'resume', PREVIOUS],
            'foreground': {'argv': ['codex', 'resume', PREVIOUS], 'pid': 101},
            'labels': {'agent.tool': 'codex', 'agent.pid': '101', 'agent.launch': 'current-launch',
                       'native.session': PREVIOUS},
        }
        self.record_file = Path(stack.enter_context(tempfile.TemporaryDirectory())) / 't1.json'
        stack.enter_context(patch.object(probe, 'record_path', return_value=self.record_file))
        stack.enter_context(patch.object(probe, 'process_start_identity', return_value='process-birth'))
        stack.enter_context(patch.object(
            probe, 'run', side_effect=lambda args: subprocess.CompletedProcess(args, 0, json.dumps(self.terminal))))
        self.open_ids = stack.enter_context(patch.object(probe, 'owned_open_ids', return_value=[ACTIVE, PREVIOUS]))

    def verify(self, requested_id=None):
        self.record_file.write_text(json.dumps(self.record))
        return probe.probe('t1', verify=True, requested_id=requested_id)

    def test_codex_resolves_current_id_with_multiple_open_rollouts(self):
        self.assertEqual(self.verify(ARCHIVED), {
            'tool': 'codex', 'nativeId': ACTIVE, 'source': 'owned-native-event', 'holdsRequestedId': False,
        })
        self.assertTrue(self.verify(PREVIOUS)['holdsRequestedId'])

    def test_live_exact_match_only_needs_the_verified_hook(self):
        self.assertEqual(self.verify(ACTIVE)['nativeId'], ACTIVE)
        self.open_ids.assert_not_called()

    def test_unavailable_file_inspection_is_not_a_negative_match(self):
        self.open_ids.return_value = None
        self.assertIsNone(self.verify(ARCHIVED)['holdsRequestedId'])

    def test_idle_codex_without_a_session_can_exclude_the_requested_id(self):
        self.record['version'] = 1
        self.terminal['foreground']['argv'] = ['codex', '--no-daemon']
        self.open_ids.return_value = []
        self.assertEqual(self.verify(ARCHIVED), {
            'tool': 'codex', 'nativeId': None, 'source': 'unavailable', 'holdsRequestedId': False,
        })

    def test_explicit_resume_reserves_the_id_before_opening_its_rollout(self):
        self.record['version'] = 1
        self.terminal['foreground']['argv'] = ['codex', 'resume', ARCHIVED]
        self.open_ids.return_value = []
        self.assertTrue(self.verify(ARCHIVED)['holdsRequestedId'])

    def test_stale_records_cannot_resolve_ambiguous_open_rollouts(self):
        valid_record = self.record.copy()
        for field, value in [('version', 1), ('terminal', 't2'), ('generation', 'old-launch'),
                             ('ownerPid', 202), ('ownerBirth', 'prior-process')]:
            with self.subTest(field=field):
                self.record = {**valid_record, field: value}
                self.assertIsNone(self.verify(ARCHIVED)['nativeId'])

    def test_single_open_rollout_is_still_supported_without_a_hook(self):
        self.record['version'] = 1
        self.open_ids.return_value = [ACTIVE]
        self.assertEqual(self.verify(ARCHIVED)['source'], 'open-file')

    def test_npm_shim_must_directly_own_the_foreground_codex(self):
        self.terminal['foreground']['pid'] = 102
        rows = {101: (1, '/bin/node'), 102: (101, '/bin/codex')}
        with patch.object(probe, 'process_table', return_value=rows):
            self.assertEqual(self.verify()['nativeId'], ACTIVE)
            rows[102] = (103, '/bin/codex')
            self.assertIsNone(self.verify()['nativeId'])

    def test_finished_terminal_does_not_own_a_live_conversation(self):
        self.terminal['state'] = 'finished'
        self.assertIsNone(self.verify()['nativeId'])
        self.open_ids.assert_not_called()


if __name__ == '__main__':
    unittest.main()
