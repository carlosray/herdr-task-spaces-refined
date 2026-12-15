"""Full-screen picker tests without a live core or access to agent processes."""
import curses
import importlib.util
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

HOST = Path(__file__).resolve().parents[1]/'host'
sys.path.insert(0,str(HOST))
import herdr_tui as tui
sys.path.pop(0)
spec = importlib.util.spec_from_file_location('resolver',HOST/'herdr-session.py')
resolver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(resolver)


class Screen:
    def __init__(self,width=105,height=24):
        self.size = (height,width)
        self.frames = []

    def erase(self):
        self.lines = [[' ']*self.size[1] for _ in range(self.size[0])]

    def getmaxyx(self):
        return self.size

    def addstr(self,y,x,text,attr):
        assert 0<=y<self.size[0] and 0<=x and x+sum(map(tui.width,text))<=self.size[1]
        self.lines[y][x:x+len(text)] = text

    def hline(self,y,x,char,n,attr):
        self.addstr(y,x,char*n,attr)

    def refresh(self):
        self.frames.append('\n'.join(''.join(row) for row in self.lines))


class Navigation(unittest.TestCase):
    def setUp(self):
        self.screen = Screen()
        with patch.dict(os.environ,NO_COLOR='1'):
            self.ui = tui.Browser(self.screen)
        self.args = SimpleNamespace(allow_attach=True,tool='codex',current_terminal='t0')
        tasks = {'a':dict(id='a',name='Main project',folder='/base'),
                 'b':dict(id='b',name='Elsewhere',folder='/other')}
        self.state = dict(tasks=tasks,checkouts={},observed={
            'w':dict(space='a',folder='/linked',main=False,branch='feature/tui')})
        self.details = [dict(state='live',address='t'+str(i),cwd=cwd,created_ms=i,
                             labels={'herdr.space':'a','session.title':name,'agent.tool':tool})
                        for i,(name,cwd,tool) in enumerate([('Current','/base','codex'),('Layout','/base','pi'),
                                                            ('Review','/linked','codex'),('Notes','/docs','nclaude')])]

    def play(self,*keys):
        stream = iter(keys)
        self.ui.read = lambda:next(stream)
        return resolver.pick_flow(self.state,{'folder':'/base'},{},self.args,'/base',{'a':{},'b':{}},self.details,self.ui)

    def test_grouped_preview_and_directory_selection(self):
        result = self.play(curses.KEY_DOWN,curses.KEY_DOWN,curses.KEY_RIGHT,'\x04',*'linked','\r','\r')
        self.assertEqual((result['task'],result['cwd']),('a','/linked'))
        preview = self.screen.frames[2]
        for text in ['In this directory','Other Spaces','/linked','feature/tui','/docs','Layout','Notes']:
            self.assertIn(text,preview)
        self.assertNotIn('Current',preview)
        self.assertNotIn('Notes',self.screen.frames[-1])

    def test_search_does_not_activate_creation_row_and_tab_esc_returns(self):
        with patch.object(resolver,'verify_attach',side_effect=lambda row,state:row):
            row = self.play('\t','\x1b',*'ncl notes','\r')
        self.assertEqual(row['address'],'t3')
        self.assertIn('Recent sessions',self.screen.frames[1])

    def test_narrow_resize_and_backtrack(self):
        self.screen.size = (9,35)
        self.assertEqual(self.play(*'main','\r','\x1b','\r')['cwd'],'/base')
        self.assertNotIn('│',self.screen.frames[0])
        self.screen.size = (5,20)
        with self.assertRaises(resolver.Cancelled):
            self.play('\r','\x1b')
        self.assertIn('Resize terminal',self.screen.frames[-1])

    def test_ctrl_n_naming_and_args_suppress_attachment(self):
        self.args.allow_attach = False
        result = self.play(*'Main','\r','\x0e',*'Сверка','\r')
        self.assertEqual((result['task'],result['title']),('a','Сверка'))
        self.assertNotIn('Notes',self.screen.frames[-1])

    def test_untrusted_terminal_title_and_unicode(self):
        self.assertNotIn('\x1b',tui.fit('a\x1b[2J',12))
        self.assertEqual(tui.fit('中abcd',4),'中a…')
        self.assertEqual(tui.fit('abc中文',5,True),'…中文')

    def test_many_rows_scroll_to_last_without_clipping(self):
        self.screen.size = (13,84)
        for i in range(90):
            self.details.append(dict(state='live',address=f't{100+i}',cwd=f'/src/{i}',
                                labels={'herdr.space':'a','agent.tool':'pi','session.title':f'Terminal {i}'}))
        with patch.object(resolver,'verify_attach',side_effect=lambda row,state:row):
            result = self.play('\t',curses.KEY_END,'\r')
        self.assertIn(result['title'],self.screen.frames[-1])


class ShellRouting(unittest.TestCase):
    def test_agent_commands_and_non_interactive_hc_are_native(self):
        with tempfile.TemporaryDirectory() as root:
            home = Path(root)
            (home/'.config/agent-dev').mkdir(parents=True)
            (home/'.config/agent-dev/herdr-session.py').write_text('raise RuntimeError("picker intercepted command")')
            stub = home/'hc'
            stub.write_text('#!/bin/sh\nprintf "%s\\n" native "$@"\nexit 17\n')
            stub.chmod(0o755)
            for shell in ('bash','zsh'):
                if not shutil.which(shell):
                    continue
                for args in [[],['send','t7','a message; $HOME'],['wait','t2'],['run','--bg','--','herdr-agent','pi'],
                             ['exec','--on','ivm','--','true'],['ls','--json'],['attach','t7']]:
                    r = subprocess.run([shell,'-c','source "$1"; shift; hc "$@"','test',str(HOST/'shell.sh'),*args],
                                       env={'HOME':root,'PATH':root+':'+os.environ['PATH']},
                                       stdin=subprocess.DEVNULL,text=True,capture_output=True,timeout=4)
                    self.assertEqual(r.returncode,17,r.stderr)
                    self.assertEqual(r.stdout.splitlines(),['native',*args])
