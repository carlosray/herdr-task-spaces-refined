"""Synthetic-only contract tests for host-native archive summaries."""
import importlib.util
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROBE = ROOT / 'host/session-hub/session_probe.py'
SPEC = importlib.util.spec_from_file_location('archive_summary_probe', PROBE)
probe = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(probe)

CODEX_ID = '11111111-1111-4111-8111-111111111111'
CLAUDE_ID = '22222222-2222-4222-8222-222222222222'
PI_ID = '33333333-3333-4333-8333-333333333333'
OTHER_ID = '44444444-4444-4444-8444-444444444444'
OPENCODE_ID = 'ses_archivefixture0000000000000001'


def write_jsonl(path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(''.join(json.dumps(row) + '\n' for row in rows), encoding='utf-8')


def message(role, text=None, content=None, **extra):
    if content is None:
        content = [{'type': 'text', 'text': text}]
    return {'type': 'message', 'message': {'role': role, 'content': content, **extra}}


class ArchiveSummaryTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.scratch = stack.enter_context(tempfile.TemporaryDirectory(prefix='archive-summary-'))
        self.home = Path(self.scratch)

    def summary(self, tool, native_id, home=None):
        return probe.native_summary(tool, native_id, home=home or self.home)

    def cli(self, *args):
        env = {'HOME': str(self.home), 'PATH': os.environ.get('PATH', ''), 'LC_ALL': 'C'}
        return subprocess.run([sys.executable, '-B', str(PROBE), *args], env=env,
                              capture_output=True, text=True, timeout=10, check=False)

    def test_pi_cli_returns_real_intent_and_latest_final_text_only(self):
        path = self.home / f'.pi/agent/sessions/project/session_{PI_ID}.jsonl'
        write_jsonl(path, [
            {'type': 'session', 'id': PI_ID},
            message('user', '<hc from="t-injected">INJECTED_HC_INSTRUCTION_SENTINEL</hc>'),
            message('user', '<environment_context>AGENTS.md HARNESS_INSTRUCTION_SENTINEL</environment_context>'),
            message('user', 'Repair archive context without exposing terminal history.'),
            message('assistant', content=[{'type': 'text', 'text': "I'll inspect the archive code."},
                                           {'type': 'toolCall', 'name': 'read', 'arguments': {}}],
                    stopReason='toolUse'),
            message('toolResult', content=[{'type': 'text', 'text': 'RAW_TOOL_OUTPUT_SENTINEL'}]),
            message('assistant', 'Added exact native-history summaries with bounded reads.', stopReason='stop'),
        ])
        result = self.cli('--summary', 'pi', '--id', PI_ID)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {
            'summary': 'Request: Repair archive context without exposing terminal history.\n'
                       'Latest result: Added exact native-history summaries with bounded reads.',
            'source': 'native-history',
        })
        self.assertNotIn('SENTINEL', result.stdout)
        self.assertNotIn("I'll inspect", result.stdout)

    def test_codex_ignores_startup_context_tool_output_commentary_and_siblings(self):
        root = self.home / '.codex/sessions/2026/01/02'
        path = root / ('rollout-2026-01-02T00-00-00-' + CODEX_ID + '.jsonl')
        write_jsonl(path, [
            {'type': 'session_meta', 'payload': {'id': CODEX_ID, 'source': 'cli'}},
            {'type': 'response_item', 'payload': {'type': 'message', 'role': 'user', 'content': [
                {'type': 'input_text', 'text': '<user_instructions>HARNESS_INSTRUCTION_SENTINEL</user_instructions>'}]}},
            {'type': 'response_item', 'payload': {'type': 'message', 'role': 'user', 'content': [
                {'type': 'input_text', 'text': 'Fix archived session summaries without guessing.'}]}},
            {'type': 'response_item', 'payload': {'type': 'function_call_output',
                                                   'output': 'RAW_TOOL_OUTPUT_SENTINEL'}},
            {'type': 'response_item', 'payload': {'type': 'message', 'role': 'assistant',
                                                   'phase': 'commentary', 'content': [
                {'type': 'output_text', 'text': 'I am checking the native files.'}]}},
            {'type': 'response_item', 'payload': {'type': 'message', 'role': 'assistant',
                                                   'phase': 'final_answer', 'content': [
                {'type': 'output_text', 'text': 'Archive summaries now use only exact native history.'}]}},
        ])
        other = root / ('rollout-2026-01-02T00-00-00-' + OTHER_ID + '.jsonl')
        write_jsonl(other, [
            {'type': 'session_meta', 'payload': {'id': OTHER_ID, 'source': 'cli'}},
            {'type': 'event_msg', 'payload': {'type': 'user_message', 'message': 'WRONG_SIBLING_SENTINEL'}},
        ])
        result = self.summary('codex', CODEX_ID)
        self.assertEqual(result, {
            'summary': 'Request: Fix archived session summaries without guessing.\n'
                       'Latest result: Archive summaries now use only exact native history.',
            'source': 'native-history',
        })
        self.assertNotIn('SENTINEL', json.dumps(result))

    def test_codex_exact_first_user_sqlite_is_a_best_effort_fallback(self):
        database = self.home / '.codex/state_5.sqlite'
        database.parent.mkdir(parents=True)
        with sqlite3.connect(database) as connection:
            connection.execute('CREATE TABLE threads '
                               '(id TEXT PRIMARY KEY, first_user_message TEXT, has_user_event INTEGER)')
            connection.executemany('INSERT INTO threads VALUES (?, ?, ?)', [
                (CODEX_ID, 'Recover the request from exact Codex metadata.', 1),
                (OTHER_ID, 'WRONG_SIBLING_SENTINEL', 1),
            ])
        self.assertEqual(self.summary('codex', CODEX_ID), {
            'summary': 'Request: Recover the request from exact Codex metadata.',
            'source': 'native-history',
        })
        self.assertEqual(self.summary('codex', '55555555-5555-4555-8555-555555555555'),
                         {'summary': None, 'source': 'unavailable'})

    def test_claude_and_nclaude_skip_meta_sidechains_tool_results_and_tool_calls(self):
        for tool in ('claude', 'nclaude'):
            with self.subTest(tool=tool):
                home = self.home / tool
                path = home / '.claude/projects/-tmp-fixture' / (CLAUDE_ID + '.jsonl')
                write_jsonl(path, [
                    {'type': 'user', 'sessionId': CLAUDE_ID, 'isMeta': True,
                     'message': {'role': 'user', 'content': 'AGENTS.md HARNESS_INSTRUCTION_SENTINEL'}},
                    {'type': 'user', 'message': {'role': 'user', 'content': 'MISSING_SESSION_ID_SENTINEL'}},
                    {'type': 'user', 'sessionId': CLAUDE_ID, 'toolUseResult': {'stdout': 'RAW_TOOL_OUTPUT_SENTINEL'},
                     'message': {'role': 'user', 'content': [
                         {'type': 'tool_result', 'content': 'RAW_TOOL_OUTPUT_SENTINEL'}]}},
                    {'type': 'user', 'sessionId': CLAUDE_ID,
                     'message': {'role': 'user', 'content': 'Summarize the archived repair session.'}},
                    {'type': 'user', 'sessionId': CLAUDE_ID, 'isSidechain': True,
                     'message': {'role': 'user', 'content': 'WRONG_SIDECHAIN_SENTINEL'}},
                    {'type': 'assistant', 'sessionId': CLAUDE_ID,
                     'message': {'role': 'assistant', 'content': [
                         {'type': 'text', 'text': "I'll read the files."},
                         {'type': 'tool_use', 'name': 'Read', 'input': {}}]}},
                    {'type': 'assistant', 'sessionId': CLAUDE_ID,
                     'message': {'role': 'assistant', 'content': [
                         {'type': 'text', 'text': 'Restricted summaries to user intent and final assistant text.'}]}},
                    {'type': 'assistant', 'sessionId': OTHER_ID,
                     'message': {'role': 'assistant', 'content': [
                         {'type': 'text', 'text': 'MISMATCHED_SESSION_ID_SENTINEL'}]}},
                ])
                result = self.summary(tool, CLAUDE_ID, home)
                self.assertEqual(result, {
                    'summary': 'Request: Summarize the archived repair session.\n'
                               'Latest result: Restricted summaries to user intent and final assistant text.',
                    'source': 'native-history',
                })
                self.assertNotIn('SENTINEL', json.dumps(result))

    def test_opencode_uses_exact_sqlite_text_parts_not_tool_parts(self):
        database = self.home / '.local/share/opencode/opencode.db'
        database.parent.mkdir(parents=True)
        with sqlite3.connect(database) as connection:
            connection.executescript('''
                CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT);
                CREATE TABLE message (
                    id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
                    time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL
                );
                CREATE TABLE part (
                    id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL,
                    time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL
                );
            ''')
            connection.execute('INSERT INTO session VALUES (?, ?)', (OPENCODE_ID, 'Fixture'))
            messages = [
                ('m1', OPENCODE_ID, 1, 'user'),
                ('m2', OPENCODE_ID, 2, 'assistant'),
                ('m3', OPENCODE_ID, 4, 'assistant'),
                ('m4', 'ses_other', 5, 'assistant'),
            ]
            for message_id, session_id, created, role in messages:
                connection.execute('INSERT INTO message VALUES (?, ?, ?, ?, ?)',
                                   (message_id, session_id, created, created,
                                    json.dumps({'id': message_id, 'sessionID': session_id, 'role': role})))
            parts = [
                ('p1', 'm1', OPENCODE_ID, 1, {'type': 'text', 'text': 'Show the exact OpenCode archive outcome.'}),
                ('p2', 'm2', OPENCODE_ID, 2, {'type': 'text', 'text': 'Implemented the bounded SQLite archive summary.'}),
                ('p3', 'm3', OPENCODE_ID, 3, {'type': 'text', 'text': "I'll run a tool now."}),
                ('p4', 'm3', OPENCODE_ID, 4, {'type': 'tool', 'state': {'output': 'RAW_TOOL_OUTPUT_SENTINEL'}}),
                ('p5', 'm4', 'ses_other', 5, {'type': 'text', 'text': 'WRONG_SIBLING_SENTINEL'}),
            ]
            for part_id, message_id, session_id, created, data in parts:
                connection.execute('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)',
                                   (part_id, message_id, session_id, created, created, json.dumps(data)))
        result = self.summary('opencode', OPENCODE_ID)
        self.assertEqual(result, {
            'summary': 'Request: Show the exact OpenCode archive outcome.\n'
                       'Latest result: Implemented the bounded SQLite archive summary.',
            'source': 'native-history',
        })
        self.assertNotIn('SENTINEL', json.dumps(result))

    def test_summary_is_capped_plain_text_and_redacts_common_private_values(self):
        path = self.home / '.claude/projects/-tmp-fixture' / (CLAUDE_ID + '.jsonl')
        request = ('Investigate api_key=sk-live-12345678901234567890, password: hunter2 and '
                   'alice@example.com. ' + 'request context ' * 80)
        result = 'Completed safely with Bearer abcdefghijklmnopqrstuvwxyz. ' + 'verified detail ' * 160
        write_jsonl(path, [
            {'type': 'user', 'sessionId': CLAUDE_ID, 'message': {'role': 'user', 'content': request}},
            {'type': 'assistant', 'sessionId': CLAUDE_ID,
             'message': {'role': 'assistant', 'content': [{'type': 'text', 'text': result}]}},
        ])
        data = self.summary('claude', CLAUDE_ID)
        summary = data['summary']
        self.assertLessEqual(len(summary), 900)
        self.assertIn('Request:', summary)
        self.assertIn('\nLatest result:', summary)
        self.assertNotRegex(summary, r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]')
        for private in ('sk-live-12345678901234567890', 'hunter2', 'alice@example.com',
                        'abcdefghijklmnopqrstuvwxyz'):
            self.assertNotIn(private, summary)
        self.assertIn('[redacted]', summary)

    def test_pi_ids_and_parents_keep_intent_and_result_on_the_latest_branch(self):
        path = self.home / f'.pi/agent/sessions/project/session_{PI_ID}.jsonl'
        rows = [
            {'type': 'session', 'id': PI_ID},
            {'type': 'model_change', 'id': 'root', 'parentId': None},
            {**message('user', 'WRONG_BRANCH_INTENT_SENTINEL'), 'id': 'old-user', 'parentId': 'root'},
            {**message('assistant', 'WRONG_BRANCH_RESULT_SENTINEL'), 'id': 'old-result', 'parentId': 'old-user'},
            {**message('user', 'Use the currently selected Pi branch.'), 'id': 'new-user', 'parentId': 'root'},
            {**message('assistant', 'Latest result belongs to the selected Pi branch.'),
             'id': 'new-result', 'parentId': 'new-user', 'stopReason': 'stop'},
            {**message('assistant', 'STALE_BRANCH_RESULT_SENTINEL'), 'id': 'stale-result', 'parentId': 'old-user'},
            {'type': 'model_change', 'id': 'active-leaf', 'parentId': 'new-result'},
        ]
        write_jsonl(path, rows)
        self.assertEqual(self.summary('pi', PI_ID), {
            'summary': 'Request: Use the currently selected Pi branch.\n'
                       'Latest result: Latest result belongs to the selected Pi branch.',
            'source': 'native-history',
        })

    def test_duplicate_exact_session_paths_are_unavailable_instead_of_mixed(self):
        for folder, text in (('one', 'First duplicate request.'), ('two', 'Second duplicate request.')):
            path = self.home / f'.pi/agent/sessions/{folder}/session_{PI_ID}.jsonl'
            write_jsonl(path, [
                {'type': 'session', 'id': PI_ID},
                message('user', text),
                message('assistant', 'Duplicate result.'),
            ])
        self.assertEqual(self.summary('pi', PI_ID), {'summary': None, 'source': 'unavailable'})

    def test_long_history_uses_bounded_head_and_tail_for_intent_and_latest_result(self):
        path = self.home / f'.pi/agent/sessions/project/session_{PI_ID}.jsonl'
        path.parent.mkdir(parents=True)
        prefix = [
            {'type': 'session', 'id': PI_ID},
            message('user', 'Keep the first intent from a very long archive.'),
        ]
        final = message('assistant', 'Recovered the latest result from the end of the long archive.', stopReason='stop')
        with path.open('wb') as stream:
            for row in prefix:
                stream.write(json.dumps(row).encode() + b'\n')
            stream.write(b' ' * (10 * 1024 * 1024) + b'\n')
            stream.write(json.dumps(final).encode() + b'\n')
        self.assertEqual(self.summary('pi', PI_ID), {
            'summary': 'Request: Keep the first intent from a very long archive.\n'
                       'Latest result: Recovered the latest result from the end of the long archive.',
            'source': 'native-history',
        })

    def test_missing_invalid_or_unsupported_history_returns_null_without_guessing(self):
        expected = {'summary': None, 'source': 'unavailable'}
        self.assertEqual(self.summary('pi', '../../' + PI_ID), expected)
        self.assertEqual(self.summary('codex', CODEX_ID), expected)
        self.assertEqual(self.summary('opencode', 'ses_missingfixture00000000000001'), expected)
        self.assertEqual(self.summary('unknown', PI_ID), expected)

    def test_existing_title_mode_is_preserved(self):
        path = self.home / f'.pi/agent/sessions/project/session_{PI_ID}.jsonl'
        write_jsonl(path, [
            {'type': 'session', 'id': PI_ID},
            {'type': 'session_info', 'name': 'Archive synopsis'},
            message('user', 'A real request.'),
        ])
        result = self.cli('--title', 'pi', '--id', PI_ID)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {'title': 'Archive synopsis', 'source': 'native-name'})


if __name__ == '__main__':
    unittest.main()
