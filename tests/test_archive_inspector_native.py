"""HERDR_ARCHIVE_NATIVE=1 python3 -B tests/test_archive_inspector_native.py (macOS, Swift)."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / '.github/ci'))
from preview_capture import CONTROL, isolated_env, start_isolated_core, wait_for, write_json, fixture_layout, LAYOUT

NATIVE_ID = '954c8c42-0fd6-4f6c-bd2e-6f10ae08c4d2'
TITLE = 'Cobalt archive witness'
RESULT = 'The synthetic watershed report is ready.'
VISION = '''import Foundation
import CoreGraphics
import Vision
let request = VNRecognizeTextRequest()
try VNImageRequestHandler(url: URL(fileURLWithPath: CommandLine.arguments[1])).perform([request])
for line in request.results ?? [] { print(line.topCandidates(1).first!.string) }
'''


@unittest.skipUnless(sys.platform == 'darwin' and os.getenv('HERDR_ARCHIVE_NATIVE') == '1',
                     'opt in to isolated macOS App/Core smoke')
class ArchiveInspectorSmoke(unittest.TestCase):
    def test_select_does_not_restore_and_close_caches_summary(self):
        layout_name = os.getenv('HERDR_TEST_LAYOUT', LAYOUT)
        self.assertIn(layout_name, (LAYOUT, 'task-spaces-glass', 'task-spaces-islands'))
        scratch = Path(self.enterContext(tempfile.TemporaryDirectory(prefix='hars-', dir='/tmp'))).resolve()
        env = isolated_env(scratch, scratch.name)
        home, config = map(Path, (env['HOME'], env['HERDR_APP_HOME']))
        binaries = home / '.local/bin'
        app, hc = (shutil.which(name) for name in ('herdr-app', 'hc'))
        self.assertTrue(app and hc)
        (binaries / 'hc').symlink_to(hc)
        env['PATH'] = str(binaries) + ':/usr/bin:/bin:/usr/sbin:/sbin'
        for tree in ('mods', 'layouts', 'icons'):
            shutil.copytree(ROOT / tree, config / tree)
        control = config / 'mods/preview-control'
        control.mkdir()
        write_json(control/'mod.json', {'place':'none','overlay':{'kind':'popup','width':120,'height':50}})
        (control/'main.js').write_text(CONTROL)
        # Feed the production sidebar callbacks in the isolated window. The
        # separate Node fixture drives the actual modifier's click handlers.
        sidebar = config/'mods/better-sidebar-refined/views/lists.js'
        original_sidebar = sidebar.read_text()
        anchor = '    this.tab = TABS.includes(saved) ? saved : "spaces";'
        self.assertIn(anchor, original_sidebar)
        sidebar.write_text(original_sidebar.replace(anchor, anchor + '''
    cx.timer.every(100, cx => {
      const request = shared('fixture.archive-operation');
      if (!request || request === this.fixtureOperation) return;
      this.fixtureOperation = request;
      const entry = this.archive.rows().find(row => row.title === "Cobalt archive witness");
      if (request === 'archive') this.pick('archive',cx);
      else if (request === 'details' && entry) this.archive.activate(entry,cx);
      else if (request.startsWith('restore') && entry) cx.spawn(cx => this.archive.restore(entry,cx));
      setShared('fixture.archive-ack', request);
    });'''))
        layout_file = config / 'layouts' / (layout_name + '.json')
        layout = json.loads(layout_file.read_text())
        with patch('preview_capture.FROZEN_SERVICES', {'merge-requests-service'}):
            fixture_layout(layout)
        write_json(layout_file, layout)
        write_json(config / 'shared.json', {'frame.welcomed': 'skipped'})
        write_json(config / 'seen.json', ['frame-welcome', 'frame-whatsnew'])
        write_json(config / 'settings.json', {'appearance': 'dark', 'zoom': 1, 'telemetry': False})
        write_json(config / 'window.json', {'state': 'normal', 'bounds': [30, 45, 1140, 780]})
        study = home / 'study'
        study.mkdir()
        subprocess.run(['/usr/bin/git', '-C', str(study), 'init', '-q'], env=env, check=True)
        history = home / '.pi/agent/sessions/study'
        history.mkdir(parents=True)
        session = history / f'2026-12-01T10-00-00-000Z_{NATIVE_ID}.jsonl'
        rows = [
            {'type':'session','version':3,'id':NATIVE_ID,'cwd':str(study)},
            {'type':'message','id':'01234567','parentId':None,'message':{'role':'user','content':'Prepare a watershed report.'}},
            {'type':'message','id':'89abcdef','parentId':'01234567','message':
             {'role':'assistant','stopReason':'stop','content':[{'type':'text','text':RESULT}]}},
        ]
        session.write_text(''.join(json.dumps(row) + '\n' for row in rows))
        helper = binaries / 'herdr-session-probe'
        shutil.copyfile(ROOT / 'host/session-hub/session_probe.py', helper)
        helper.chmod(0o755)
        task = binaries / 'herdr-task'
        shutil.copyfile(ROOT / 'host/herdr_task.py', task)
        task.chmod(0o755)

        def call(*args, check=True, input=None):
            return subprocess.run(args, env=env, cwd=home, capture_output=True, text=True,
                                  check=check, timeout=30, input=input)

        def status():
            return json.loads(call(app, 'status').stdout)

        def action(command, **args):
            call(app, 'do', command, json.dumps(args))

        def spaces():
            return json.loads(call(app, 'ls').stdout)['spaces']

        def archives():
            return json.loads((config/'shared.json').read_text()).get('session-hub.state', {}).get('archive', [])

        def fake_agent():
            return ['/bin/sh', '-c', 'printf "\\033]7501;state=working:app=pi\\033\\134"; exec sleep 120']

        # Stub the launcher, not Session Hub's launch/confirmation path. It records
        # exact argv and gives the isolated Core the reporting identity when ready.
        launcher = binaries / 'herdr-agent'
        launcher.write_text('#!/bin/sh\nprintf "%s\\n" "$@" > "$HOME/restore-argv"\n'
                            + f'hc label "$HC_TERMINAL_ID" agent.tool=pi native.session={NATIVE_ID} >/dev/null\n'
                            + fake_agent()[2] + '\n')
        launcher.chmod(0o755)
        write_json(config / 'update-notes.json', {'last_run': call(app, '--version').stdout.split()[-1]})
        self.assertNotEqual(call(app, 'status', check=False).returncode, 0)
        start_isolated_core(call, hc, env)

        def cleanup():
            for terminal in json.loads(call(hc, 'ls', '--json').stdout)['terminals']:
                call(hc, 'kill', terminal['address'], check=False)
            call(hc, 'server', 'stop', check=False)

        self.addCleanup(cleanup)
        log = self.enterContext((scratch/'window.log').open('w'))
        window = subprocess.Popen([app], env=env, cwd=home, stdin=subprocess.DEVNULL, stdout=log, stderr=log)
        self.addCleanup(window.wait, 10)
        self.addCleanup(window.terminate)
        shot = scratch / 'archive.png'

        def frame():
            call(app, 'shot', str(shot))
            return call('/usr/bin/swift', '-', str(shot), input=VISION).stdout

        def sidebar_operation(operation):
            write_json(control/'step.json', {'shared':{'fixture.archive-operation':operation}})
            action('mod.open', name='preview-control')
            wait_for(lambda: json.loads((config/'shared.json').read_text()).get('fixture.archive-ack') == operation)

        def tab_named(name):
            return next((t for s in spaces() for t in s['tabs'] if t['name'] == name and t['terminals']), None)

        try:
            wait_for(status)
            action('layout.switch', name=layout_name)
            wait_for(lambda: status()['layout'] == layout_name)
            # The sidebar consumes its reveal request on render. macOS can suspend
            # drawing a covered fixture window while its native Core still runs.
            call('osascript','-l','JavaScript','-e',
                 f"ObjC.import('AppKit'); $.NSRunningApplication.runningApplicationWithProcessIdentifier({window.pid}).activateWithOptions(2)")
            action('layout.hide', id='panel')
            for _ in status()['overlays']:
                action('overlay.close')
            action('space.new', name='Archive fixture', tab='Workspace', folder=str(study), argv=['/bin/cat'])
            workspace = wait_for(lambda: tab_named('Workspace'))
            space = next(s['id'] for s in spaces() if s['name'] == 'Archive fixture')
            call(str(task), 'register', '--space', space, '--name', 'Archive fixture', '--folder', str(study))
            snapshot = json.loads(call(str(task), 'snapshot').stdout)
            write_json(control/'step.json', {'shared': {'task-spaces.hosts': {'local': snapshot}}})
            action('mod.open', name='preview-control')
            wait_for(lambda: space in json.loads((config/'shared.json').read_text())
                     .get('task-spaces.hosts', {}).get('local', {}).get('tasks', {}))
            action('tab.new', name='Notes', space=space, folder=str(study), argv=['/bin/cat'], focus=False)
            other = wait_for(lambda: tab_named('Notes'))
            expected_tabs = [workspace['id'], other['id']]
            action('tab.new', name=TITLE, space=space, folder=str(study), argv=fake_agent())
            original = wait_for(lambda: tab_named(TITLE))
            address = original['terminals'][0]['terminal']
            call(hc, 'label', address, 'agent.tool=pi', f'native.session={NATIVE_ID}', 'agent.launch=fixture-first')
            wait_for(lambda: json.loads((config/'shared.json').read_text()).get('session-hub.state', {})
                     .get('live', {}).get(address, {}).get('nativeId') == NATIVE_ID)
            action('tab.close', id=original['id'])
            archived = wait_for(lambda: next((row for row in archives() if RESULT in (row.get('summary') or '')), None))
            self.assertEqual(archived['nativeId'], NATIVE_ID)
            self.assertEqual([t['id'] for s in spaces() for t in s['tabs']], expected_tabs)
            sidebar_operation('archive')
            sidebar_operation('details')
            text = wait_for(lambda: txt if 'Resume ID' in (txt := frame()) else None, timeout=12)
            for value in (TITLE, 'Resume ID', NATIVE_ID[-22:], 'Working directory', 'Worktree', 'Pi', RESULT, 'Back to workspace', 'Search archived sessions'):
                self.assertIn(value, text)
            self.assertFalse((home/'restore-argv').exists())
            self.assertEqual([t['id'] for s in spaces() for t in s['tabs']], expected_tabs)
            if evidence := os.getenv('HERDR_ARCHIVE_EVIDENCE'):
                shutil.copyfile(shot, evidence)
            native_tab = other if status()['tab'] == workspace['id'] else workspace
            action('tab.select', id=native_tab['id'])
            wait_for(lambda: json.loads((config/'shared.json').read_text()).get('session-hub.archive-preview') is None)
            wait_for(lambda: 'Resume ID' not in frame(), timeout=12)
            action('space.close', id=space, confirmed=True)
            wait_for(lambda: all(s['id'] != space for s in spaces()))
            action('space.new', name='Established', tab='Older', folder=str(home), argv=['/bin/cat'])
            wait_for(lambda: tab_named('Older'))
            action('space.new', name='Recent', tab='Newer', folder=str(home), argv=['/bin/cat'])
            wait_for(lambda: tab_named('Newer'))
            previous_order = [s['id'] for s in spaces()]
            mixed_order = list(reversed(previous_order))
            write_json(control/'step.json', {'shared': {'better-sidebar.host-grouping': 'mixed',
                                                      'better-sidebar.mixed-order': mixed_order}})
            action('mod.open', name='preview-control')
            wait_for(lambda: json.loads((config/'shared.json').read_text())
                     .get('better-sidebar.mixed-order') == mixed_order)
            sidebar_operation('restore')
            wait_for(lambda: (home/'restore-argv').exists())
            self.assertEqual((home/'restore-argv').read_text().splitlines(), ['pi','--herdr-title',TITLE,'--session',NATIVE_ID])
            restored = wait_for(lambda: tab_named(TITLE))
            reopened = next(s for s in spaces() if s['id'] == space)
            self.assertEqual(reopened['folder'], str(study))
            self.assertEqual([tab['id'] for tab in reopened['tabs']], [restored['id']])
            wait_for(lambda: not archives())
            expected_order = [space, *previous_order]
            wait_for(lambda: [s['id'] for s in spaces()] == expected_order)
            wait_for(lambda: json.loads((config/'shared.json').read_text())
                     .get('better-sidebar.mixed-order') == [space, *mixed_order])
            action('tab.new', name='Open workspace', space=space, folder=str(study), argv=['/bin/cat'])
            wait_for(lambda: tab_named('Open workspace'))
            action('tab.close', id=restored['id'], confirmed=True)
            wait_for(lambda: any(row.get('lastRestoredAt') for row in archives()))
            action('space.move', id=space, index=len(expected_order))
            wait_for(lambda: [s['id'] for s in spaces()] == [*previous_order, space])
            write_json(control/'step.json', {'shared': {'better-sidebar.mixed-order': [*mixed_order, space]}})
            action('mod.open', name='preview-control')
            wait_for(lambda: json.loads((config/'shared.json').read_text())
                     .get('better-sidebar.mixed-order') == [*mixed_order, space])
            sidebar_operation('restore-existing')
            restored_again = wait_for(lambda: tab if (tab := tab_named(TITLE)) and tab['id'] != restored['id'] else None)
            wait_for(lambda: not archives())
            def revealed_again():
                state = json.loads((config/'shared.json').read_text())
                reveal = state.get('better-sidebar.reveal-current', {})
                return reveal.get('tab') == restored_again['id'] and state.get('better-sidebar.revealed') == reveal['requestId']
            wait_for(revealed_again)
            self.assertEqual([s['id'] for s in spaces()], [*previous_order, space])
            self.assertEqual(json.loads((config/'shared.json').read_text())['better-sidebar.mixed-order'],
                             [*mixed_order, space])
            self.assertFalse(status().get('errors'), status())
        except Exception:
            print(status(), archives(), (scratch/'window.log').read_text()[-2500:], file=sys.stderr)
            if shot.exists() and (evidence := os.getenv('HERDR_ARCHIVE_EVIDENCE')):
                shutil.copyfile(shot, evidence)
            raise


if __name__ == '__main__':
    unittest.main()
