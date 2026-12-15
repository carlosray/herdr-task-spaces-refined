"""Space-first console navigation. No real terminals, agents or worktrees."""
import copy
import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('session', Path(__file__).parents[1]/'host/herdr-session.py')
session = importlib.util.module_from_spec(spec)
spec.loader.exec_module(session)


class Picker(unittest.TestCase):
    def setUp(self):
        self.base = dict(id='one', name='Task', folder='/base', main=True, repo='/base/.git')
        self.info = dict(folder='/slot', main=False, repo='/other/.git', gitdir='/other/.git/worktrees/a')
        self.lease = dict(self.info, task='one', space='one', flat=True, pool_lease=dict(id='lease', holder='holder'))
        self.state = dict(tasks={'one':self.base, 'two':dict(self.base,id='two',name='Second',folder='/second'),
                                 'closed':dict(self.base,id='closed',name='Closed')},
                          checkouts={'/legacy':dict(task='one',space='child',folder='/legacy')},
                          flat_leases={'lease':self.lease}, observed={'obs':dict(space='one',folder='/third')})
        self.spaces = {'one':dict(tabs=[dict(id='tab',name='Renamed')]), 'two':{}, 'child':{}}
        self.details = [dict(state='live',address='ta',pid=7,created_ms=5,foreground=dict(name='node',cwd='/slot/sub'),
                             labels={'herdr.space':'one','herdr.tab':'tab','agent.tool':'pi','native.session':'same'}),
                        dict(state='live',address='tb',foreground=dict(name='zsh',cwd='/second'),
                             labels={'herdr.space':'two','agent.tool':'codex'}),
                        dict(state='live',address='tc',foreground=dict(name='codex',cwd='/legacy'),
                             labels={'herdr.space':'child'}),
                        dict(state='live',address='td',foreground=dict(name='codex',cwd='/base'),
                             labels={'herdr.space':'one','orchestration.task':'two'})]
        self.options = SimpleNamespace(allow_attach=True,tool='codex',current_terminal='none')
        self.history = []

    def choose(self, *steps, assigned=False):
        it=iter(steps)
        def select(prompt,rows,hint,**kwargs):
            self.history.append(rows)
            key=next(it)
            if isinstance(key,tuple):return key
            return next(action for action,name in rows if key in name)
        cwd='/slot/sub' if assigned else '/outside'
        info=self.info if assigned else dict(folder=cwd,repo=None,gitdir=None,main=None)
        with patch.object(session,'menu',side_effect=select):
            return session.pick_flow(self.state,info,session.plan_context(self.state,info),self.options,
                                     cwd,self.spaces,self.details)

    def test_one_enter_quick_or_named_space(self):
        self.assertEqual(self.choose('New Codex here'),dict(cwd='/outside',task=None,title=None))
        self.assertEqual(self.choose(('ctrl-n','Hello'),('value','Hello'))['title'],'Hello')
        self.assertFalse(any('Closed' in name for key,name in self.history[0]))

    def test_cross_repo_search_or_drill_down_attaches_exact_renamed_tab(self):
        with patch.object(session,'call',side_effect=[self.state,self.details[0]]),patch.object(session,'identity',return_value=self.info):
            self.assertEqual(self.choose('›  Task','Renamed')['attach'],'ta')
        for page in self.history:
            self.assertTrue(any('Renamed' in text and 'pi' in text and '/slot/sub' in text for _,text in page))
        self.assertTrue(any('shell' in name for _,name in self.history[0]))
        self.assertFalse(any('td' in name or 'Second' in name for _,name in self.history[1]))

    def test_task_folders_include_base_legacy_flat_foreign_observed_and_live_subdirectory(self):
        result=self.choose('›  Task','Choose directory','/slot/sub','New Codex')
        self.assertEqual(result,dict(cwd='/slot/sub',task='one',title=None))
        self.assertEqual({key[1] for key,_ in self.history[2] if key[0]=='dir'},
                         {'/base','/legacy','/slot','/slot/sub','/third','/outside'})
        self.assertTrue(any('Renamed' in name for _,name in self.history[3]))
        self.assertFalse(any('/legacy' in name for _,name in self.history[3]))

    def test_owned_checkout_defaults_to_exact_subdir_and_never_leaks_into_another_task(self):
        self.assertEqual(self.choose('New Codex',assigned=True)['cwd'],'/slot/sub')
        self.assertEqual(self.choose('All Spaces','Second','New Codex',assigned=True)['cwd'],'/second')
        self.assertEqual(self.choose('Choose directory','/base','New Codex',assigned=True)['cwd'],'/base')

    def test_arguments_and_current_pty_are_never_lost_to_attach(self):
        self.options.allow_attach=False
        self.choose('›  Task','New Codex here')
        self.assertFalse(any(key[0]=='attach' for page in self.history for key,_ in page))
        self.options.allow_attach=True
        self.options.current_terminal='ta'
        self.choose('New Codex here')
        self.assertFalse(any('Renamed' in text for _,text in self.history[-1]))

    def test_cancel_name_and_go_back_without_dispatch(self):
        with self.assertRaises(session.Cancelled):
            self.choose('›  Task',('ctrl-n','text'),('back',None),('back',None),('back',None))

    def test_attach_rejects_recycled_lease_or_pty(self):
        choice=session.session_record(self.details[0],self.state)
        changed=copy.deepcopy(self.state)
        changed['flat_leases']['lease']['pool_lease']['holder']='different'
        for state,terminal in [(changed,self.details[0]),(self.state,dict(self.details[0],created_ms=99))]:
            with patch.object(session,'call',side_effect=[state,terminal]),patch.object(session,'identity',return_value=self.info):
                with self.assertRaises(session.ContextError):session.verify_attach(choice,self.state)

    def test_console_attach_only_attaches(self):
        with patch.object(session.os,'execvp') as attach,patch.object(session,'call') as launch:
            session.finish({'attach':'ta'},True)
            attach.assert_called_once_with('hc',['hc','attach','ta'])
            launch.assert_not_called()


if __name__=='__main__':unittest.main()
