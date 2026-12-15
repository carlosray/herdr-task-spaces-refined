"""HERDR_RECENT_NATIVE=1 python3 -B tests/test_session_recent_native.py (macOS, Swift).

Assert on the isolated App's own frame, not the inventory, overlay ID or status.errors:
a rejected virtual row renderer can leave all three looking healthy.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / '.github/ci'))
from preview_capture import isolated_env, start_isolated_core, wait_for, write_json

# Read only the first row underneath the overlay's search field, not the tab bar or sidebar.
TITLE = 'Cobalt Witness'
OCR = '''import Foundation
import Vision
let request = VNRecognizeTextRequest()
try VNImageRequestHandler(url: URL(fileURLWithPath: CommandLine.arguments[1])).perform([request])
let lines = request.results ?? []
if let search = lines.first(where: { $0.topCandidates(1).first!.string.contains("Search by task") }) {
    let box = search.boundingBox
    for line in lines {
        let row = line.boundingBox, dy = box.midY - row.midY
        if abs(row.minX - box.minX) < 0.06 && dy > 0 && dy < box.height * 5 {
            print(line.topCandidates(1).first!.string)
        }
    }
}
'''


@unittest.skipUnless(sys.platform == 'darwin' and os.getenv('HERDR_RECENT_NATIVE') == '1',
                     'opt in to isolated macOS App/Core smoke')
class RecentSmoke(unittest.TestCase):
    def test_agent_row_visible(self):
        scratch = Path(self.enterContext(tempfile.TemporaryDirectory(prefix='hr-', dir='/tmp')))
        env = isolated_env(scratch, scratch.name)
        home, config = map(Path, (env['HOME'], env['HERDR_APP_HOME']))
        app, hc = (shutil.which(name) for name in ('herdr-app', 'hc'))
        self.assertTrue(app and hc, 'herdr-app and hc required')
        (home / '.local/bin/hc').symlink_to(hc)
        env['PATH'] = str(home / '.local/bin') + ':/usr/bin:/bin:/usr/sbin:/sbin'
        source = Path(os.getenv('HERDR_RECENT_SOURCE', ROOT))
        mod = 'session-recent-refined'
        shutil.copytree(source / 'mods' / mod, config / 'mods' / mod)
        shutil.copytree(source / 'icons', config / 'icons')

        def call(*args, input=None, check=True):
            return subprocess.run(args, env=env, cwd=home, capture_output=True, text=True,
                                  input=input, timeout=30, check=check)

        def status():
            return json.loads(call(app, 'status').stdout)

        def action(command, **args):
            call(app, 'do', command, json.dumps(args))

        write_json(config / 'shared.json', {'frame.welcomed': 'skipped'})
        write_json(config / 'update-notes.json', {'last_run': call(app, '--version').stdout.split()[-1]})
        write_json(config / 'settings.json', {'telemetry': False})
        self.assertNotEqual(call(app, 'status', check=False).returncode, 0, 'Refusing pre-existing window')
        start_isolated_core(call, hc, env)
        self.addCleanup(call, hc, 'server', 'stop', check=False)
        log = self.enterContext((scratch / 'window.log').open('w'))
        window = subprocess.Popen([app], env=env, cwd=home, stdin=subprocess.DEVNULL, stdout=log, stderr=log)
        self.addCleanup(window.wait, 10)
        self.addCleanup(window.terminate)
        wait_for(status)
        action('space.new', name='Fixture', tab=TITLE, folder=str(home), argv=[
            '/bin/sh', '-c', 'printf "\\033]7501;state=working:app=pi\\033\\134"; exec sleep 120'])
        agent = wait_for(lambda: status()['agent'])
        self.addCleanup(call, hc, 'kill', agent, check=False)
        # No Session Hub service or probes installed. Open the production Cmd-E command.
        action('mod.open', name=mod)
        wait_for(lambda: mod in status()['overlays'])
        shot = scratch / 'recent.png'

        def visible_text():
            call(app, 'shot', str(shot))
            return call('/usr/bin/swift', '-', str(shot), input=OCR).stdout

        try:
            wait_for(lambda: TITLE in visible_text())
        except RuntimeError as exc:
            self.fail(f'Missing Recent row: {visible_text()}\n{(scratch / "window.log").read_text()[:600]}\n{exc}')
        self.assertNotIn('error in virtual list item renderer', (scratch / 'window.log').read_text())


if __name__ == '__main__':
    unittest.main()
