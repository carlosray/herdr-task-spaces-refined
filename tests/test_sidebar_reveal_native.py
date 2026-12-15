"""Opt-in macOS GUI/Core fixture; never send global events or run an agent.

HERDR_REVEAL_NATIVE=1 python3 -B tests/test_sidebar_reveal_native.py
"""
import ctypes
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / '.github/ci'))
from preview_capture import isolated_env, start_isolated_core, wait_for, write_json, LAYOUT


def keys_in_window(pid, character='x', keycode=7, flags=0, count=6):
    # Post only to this fixture PID. A direct hc send would bypass GUI focus.
    cg = ctypes.CDLL('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
    cf = ctypes.CDLL('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
    event = ctypes.c_void_p
    cg.CGEventCreateKeyboardEvent.argtypes = [event, ctypes.c_uint16, ctypes.c_bool]
    cg.CGEventCreateKeyboardEvent.restype = event
    cg.CGEventPostToPid.argtypes = [ctypes.c_int, event]
    cg.CGEventKeyboardSetUnicodeString.argtypes = [event, ctypes.c_ulong, ctypes.POINTER(ctypes.c_uint16)]
    cg.CGEventSetFlags.argtypes = [event, ctypes.c_uint64]
    letter = ctypes.c_uint16(ord(character))
    cf.CFRelease.argtypes = [event]
    for _ in range(count):
        for down in (True, False):
            key = cg.CGEventCreateKeyboardEvent(None, keycode, down)
            cg.CGEventSetFlags(key,flags)
            cg.CGEventKeyboardSetUnicodeString(key, 1, ctypes.byref(letter))
            cg.CGEventPostToPid(pid, key)
            cf.CFRelease(key)
        time.sleep(.04)


@unittest.skipUnless(sys.platform == 'darwin' and os.getenv('HERDR_REVEAL_NATIVE') == '1', 'opt-in Mac GUI fixture')
class Reveal(unittest.TestCase):
    def test_creation_and_current_tab(self):
        layout_name = os.getenv('HERDR_TEST_LAYOUT', LAYOUT)
        self.assertIn(layout_name, (LAYOUT, 'task-spaces-glass', 'task-spaces-islands'))
        scratch = tempfile.TemporaryDirectory(dir='/tmp', prefix='hrv-')
        self.addCleanup(scratch.cleanup)
        root = Path(scratch.name).resolve()
        env = isolated_env(root, root.name)
        home, app = Path(env['HOME']), Path(env['HERDR_APP_HOME'])
        for tree in ('mods', 'layouts', 'icons'):
            shutil.copytree(ROOT / tree, app / tree)
        bindings = json.loads((ROOT / 'keys.json').read_text())
        bindings['global'] = {'cmd-p':'mod.open:picker', 'cmd-e':'mod.open:session-recent', 'cmd-,':'app.settings'}
        write_json(app / 'keys.json', bindings)
        write_json(app / 'settings.json', {'telemetry': False})
        write_json(app / 'seen.json', ['frame-welcome', 'frame-whatsnew'])
        write_json(app / 'shared.json', {'frame.welcomed': 'skipped'})
        task = home / '.local/bin/herdr-task'
        shutil.copy2(ROOT / 'host/herdr_task.py', task)
        task.chmod(0o755)
        # Supply form values in the disposable overlays, without mocking the
        # wizard submit, backend job, native launcher, reveal or focus paths.
        for mod, inputs in [('task-spaces-refined', f'''if(!this.service)cx.timer.after(200,c=>{{this.beginTask({{machine:null,folder:{json.dumps(str(home))}}},c);this.name.set_value('Fixture task');this.create(c,true);}});'''),
                            ('agent-launcher-refined', "cx.timer.after(400,c=>{const a={key:'fixture',name:'Synthetic agent',run:['/bin/cat']};this.selector.loading=false;this.selector.agents=[a];this.selectAgent(a,c);this.next(c);});")]:
            main = app / 'mods' / mod / 'main.js'
            main.rename(main.with_name('production.js'))
            main.write_text("import Original from './production.js';\nexport default class Fixture extends Original {init(p,cx){super.init(p,cx);"+inputs+"}}\n")
        # Open the same callback as a footer click from a fixture command.
        footer = app / 'mods/better-sidebar-refined/views/footer.js'
        body = footer.read_text().replace('  render() {', '''  render() {
    if(shared('fixture.locate')&&!this.located){this.located=true;this.revealCurrent();}''')
        footer.write_text(body)
        ctl = app / 'mods/fixture-locate'; ctl.mkdir()
        write_json(ctl/'mod.json', {'place':'none','title':'Fixture locate','overlay':{'kind':'popup','width':100,'height':50}})
        (ctl/'main.js').write_text("import {View,div} from 'gpui-kit'; import {props,setShared,closeOverlay} from 'herdr'; export default class X extends View{init(){closeOverlay(props().overlay);setShared('fixture.locate',true);}render(){return div();}}")

        def call(*args, check=True, input=None):
            return subprocess.run(args, env=env, cwd=home, capture_output=True, text=True, check=check, timeout=15, input=input)
        def action(command, **args): call('herdr-app','do',command,json.dumps(args))
        def status(): return json.loads(call('herdr-app','status').stdout)
        def spaces(): return json.loads(call('herdr-app','ls').stdout)['spaces']
        def shared(): return json.loads((app/'shared.json').read_text())
        write_json(app/'update-notes.json',{'last_run':call('herdr-app','--version').stdout.split()[-1]})
        self.assertNotEqual(call('herdr-app','status',check=False).returncode,0)
        start_isolated_core(call,'hc',env)
        def cleanup():
            for t in json.loads(call('hc','ls','--json').stdout)['terminals']:
                if t['state']=='live':call('hc','kill',t['address'],check=False)
            call('hc','server','stop',check=False)
        self.addCleanup(cleanup)
        with (root/'app.log').open('w') as log:
            window=subprocess.Popen(['herdr-app'],env=env,cwd=home,stdin=subprocess.DEVNULL,stdout=log,stderr=log)
            def stop():
                window.terminate();window.wait(timeout=10)
            self.addCleanup(stop)
            try:
                wait_for(status); action('layout.switch',name=layout_name);wait_for(lambda:status()['layout']==layout_name)
                for _ in status()['overlays']:action('overlay.close')
                action('space.new', name='Established',folder=str(home),tab='Older')
                older=wait_for(lambda:next((s for s in spaces() if s['name']=='Established' and s['tabs']),None))
                order=[s['id'] for s in spaces()];wait_for(lambda:not status()['overlays'])
                if os.getenv('HERDR_TEST_CONSOLE'):
                    # Resolve, create and reopen using the real host, Core and UI. Replace
                    # only the final interactive attachment with an address readback.
                    resolver=ROOT/'host/herdr-session.py'
                    def launch(*args):
                        plan=json.loads(call(sys.executable,'-B',str(resolver),'--cwd',str(home),'--tool','shell',*args).stdout)
                        program=("import runpy,sys,json,os; m=runpy.run_path(sys.argv[1]); "
                                 "os.execvp=lambda _,args:print(args[-1]); m['finish'](json.loads(sys.argv[2]),True)")
                        address=call(sys.executable,'-B','-c',program,str(resolver),json.dumps(plan)).stdout.strip()
                        wait_for(lambda:any(p['terminal']==address for s in spaces() if s['id']==plan['space']
                                          for t in s['tabs'] for p in t['terminals']))
                        return plan
                    first=launch('--new-task','CLI one')
                    wait_for(lambda:spaces()[0]['id']==first['task'])
                    second=launch('--new-task','CLI two')
                    wait_for(lambda:spaces()[0]['id']==second['task'])
                    wait_for(lambda:shared().get('better-sidebar.mixed-order',[])[:2]==[second['task'],first['task']])
                    again=launch('--task',first['task'],'--title','Another')
                    self.assertNotIn('promote',again)
                    time.sleep(3)
                    self.assertEqual([s['id'] for s in spaces()],[second['task'],first['task'],*order])
                    self.assertEqual(shared()['better-sidebar.mixed-order'][:2],[second['task'],first['task']])
                    self.assertFalse(status().get('errors'))
                    return
                call('osascript','-l','JavaScript','-e',f"ObjC.import('AppKit'); $.NSRunningApplication.runningApplicationWithProcessIdentifier({window.pid}).activateWithOptions(2)")
                time.sleep(.4);keys_in_window(window.pid)
                old_address=older['tabs'][0]['terminals'][0]['terminal']
                wait_for(lambda:'xxxxxx' in call('hc','read',old_address).stdout,timeout=5)
                # Exercise layout shortcuts with the terminal focused and global defaults present.
                for char, code, overlay in [('p', 35, 'session-hub-refined'), ('e', 14, 'session-recent-refined'),
                                            (',', 43, 'better-config-refined')]:
                    keys_in_window(window.pid, char, code, 1 << 20, 1)
                    wait_for(lambda: overlay in status()['overlays'], timeout=6)
                    action('overlay.close')
                    wait_for(lambda: not status()['overlays'])
                for enabled in (True, False):
                    keys_in_window(window.pid, 'z', 6, (1 << 20) | (1 << 19), 1)
                    wait_for(lambda: bool(shared().get('refined.zen')) == enabled, timeout=6)
                self.assertEqual(status()['tab'], older['tabs'][0]['id'])
                action('layout.resize',id='sidebar',px=58)
                keys_in_window(window.pid,'n',45,1 << 20,1)  # real Cmd-N, this fixture PID only
                def revealed():
                    data=shared(); r=data.get('better-sidebar.reveal-current') or {}
                    return r if r.get('requestId') and data.get('better-sidebar.revealed')==r['requestId'] else None
                result=wait_for(revealed); created=spaces()[0]; tab=created['tabs'][0];address=tab['terminals'][0]['terminal']
                self.assertEqual(created['name'],'Fixture task');self.assertEqual(len(created['tabs']),1)
                self.assertEqual((result['space'],result['tab'],result['terminal']),(created['id'],tab['id'],address))
                self.assertEqual(tab['name'],'Fixture task');self.assertEqual(status()['tab'],tab['id'])
                self.assertIn('/bin/cat',json.loads(call('hc','get',address,'--json').stdout)['argv'])
                call('hc','label',address,'agent.tool=pi')  # classifier arrival upgrades the same row
                self.assertEqual([s['id'] for s in spaces()[1:]],order)
                wait_for(lambda:not status()['overlays']);keys_in_window(window.pid)
                wait_for(lambda:'xxxxxx' in call('hc','read',address).stdout,timeout=5)
                action('tab.select',id=older['tabs'][0]['id']);action('mod.open',name='fixture-locate')
                current=wait_for(lambda:(r if (r:=revealed()) and r['requestId'].startswith('current-') else None))
                self.assertEqual(current['tab'],older['tabs'][0]['id']);self.assertEqual([s['id'] for s in spaces()],[created['id'],*order]);self.assertFalse(status().get('errors'))
            except Exception:
                print('Native fixture:',status(),shared().get('task-spaces.launches'),shared().get('better-sidebar.reveal-current'),spaces(),(root/'app.log').read_text()[-900:],file=sys.stderr)
                for s in spaces():
                    for t in s['tabs']:
                        for p in t['terminals']:print('fixture PTY:',repr(call('hc','read',p['terminal']).stdout[-350:]),file=sys.stderr)
                raise

if __name__=='__main__': unittest.main()
