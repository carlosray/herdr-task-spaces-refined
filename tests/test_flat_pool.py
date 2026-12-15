"""Real Git and Treehouse in a temp pool; no access to a running Core or app."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from test_close import backend


@unittest.skipUnless(os.environ.get('TREEHOUSE_TEST_BIN'), 'Set TREEHOUSE_TEST_BIN for the isolated pool')
class FlatPoolTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(); self.addCleanup(temp.cleanup)
        self.top = Path(temp.name).resolve(); self.root = self.top / 'main'; self.root.mkdir()
        bin_dir = self.top / 'bin'; bin_dir.mkdir(); (bin_dir / 'treehouse').symlink_to(os.environ['TREEHOUSE_TEST_BIN'])
        self.add(patch.dict(os.environ, HOME=str(self.top), TREEHOUSE_ROOT=str(self.top/'pool'), PATH=str(bin_dir)+os.pathsep+os.environ['PATH']))
        self.git('init', '-b', 'trunk'); self.git('-c', 'user.name=Test', '-c', 'user.email=t@example.invalid', 'commit', '--allow-empty', '-m', 'base')
        self.git('config', 'herdr.worktreePool', 'treehouse')
        self.store = backend.Registry(self.top/'registry'); self.store.__enter__(); self.addCleanup(self.store.lock.close)
        self.store.add_task('root', 'Example', str(self.root)); self.store.save()
        self.doc = {'spaces':[{'id':'root', 'folder':str(self.root), 'tabs':[]}]}; self.terms = {}; self.runs = []; self.gets = []
        self.lose_run = self.lose_get = self.deny_get = False
        self.real = backend.command; self.add(patch.object(backend, 'command', side_effect=self.cmd))
        self.add(patch.object(backend, 'read_app_layout', side_effect=lambda **kw:(1,self.doc)))

    def add(self, p):
        self.addCleanup(p.stop); return p.start()

    def git(self, *args):
        return subprocess.check_output(['git','-C',str(self.root),*args], stderr=subprocess.PIPE,text=True).strip()

    def cmd(self, argv, **kw):
        if argv[:2] == ['treehouse','get']:
            self.gets.append(argv)
            if self.deny_get: raise backend.TaskError('unknown outcome')
            reply = self.real(argv, **kw)
            if self.lose_get: raise backend.TaskError('lost get')
            return reply
        if argv[0] != 'hc': return self.real(argv, **kw)
        if argv[1] == 'ls': return json.dumps({'terminals':list(self.terms.values())})
        if argv[1] == 'get': return json.dumps(self.terms[argv[2]])
        if argv[1] == 'run':
            self.runs.append(argv); t='t'+str(len(self.runs)); labels=dict(argv[i+1].split('=',1) for i,k in enumerate(argv) if k=='--label')
            self.terms[t]={'address':t,'cwd':argv[argv.index('--cwd')+1],'state':'live','labels':labels}
            space = next(s for s in self.doc['spaces'] if s['id'] == labels['herdr.space'])
            space['tabs'].append({'id':labels['herdr.tab'],'root':{'content':{'terminal':t}}})
            if self.lose_run: raise backend.TaskError('lost run')
            return json.dumps({'address':t})
        self.fail('Unexpected native command '+str(argv))

    def allocate(self, request='r1', branch=None, repo=None):
        return backend.new_worktree(self.store,SimpleNamespace(task='root',folder=None,branch=branch,start_point=None,request_id=request,repo=repo))

    def other_repo(self):
        other=self.top/'second'/'main'; other.mkdir(parents=True)
        def git(*args):
            subprocess.check_call(['git','-C',str(other),*args],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        git('init','-b','other'); git('-c','user.name=Test','-c','user.email=t@example.invalid','commit','--allow-empty','-m','other')
        git('config','herdr.worktreePool','treehouse')
        return other

    def test_two_pools_share_native_space_and_return_independently(self):
        other=self.other_repo()
        a=self.allocate(); b=self.allocate('r2',repo=str(other))
        self.assertEqual((a['space'],b['space']),('root','root'))
        self.assertEqual((a['repo'],b['repo']),(str(self.root/'.git'),str(other/'.git')))
        self.assertEqual(json.loads(self.store.path.read_text())['version'],3)
        self.assertEqual(self.allocate('r2',repo=str(other))['tab'],b['tab'])
        with self.assertRaises(backend.TaskError): self.allocate('r2')
        self.assertEqual(backend.terminal_context(self.store,b['terminal'])['repo'],b['repo'])
        self.assertEqual(backend.open_worktree_tab(self.store,'root',b['folder'],'more',None,[])['space'],'root')
        self.terms.pop(a['terminal']); self.doc['spaces'][0]['tabs'].pop(0)
        backend.retire_flat_lease(self.store,a['pool_lease']['id'])
        self.assertIn(b['pool_lease']['id'],self.store.data['flat_leases'])

    def test_plain_base_observes_and_returns_other_repo(self):
        plain=self.top/'ordinary'; plain.mkdir()
        self.store.task('root').update(backend.plain_directory(plain)); self.store.save()
        self.doc['spaces'][0]['folder']=str(plain)
        other=self.other_repo()
        with self.assertRaises(backend.TaskError): self.allocate()
        self.assertFalse(self.gets)
        row=self.allocate(repo=str(other)); lease=row['pool_lease']['id']
        native='01a22c04-4168-7e63-ac9f-3956f3e0f2e7'
        self.terms['tbase']={'address':'tbase','state':'live','cwd':str(plain),'status':{'app':'codex'},
                             'labels':{'herdr.space':'root','herdr.tab':'tb-base','native.session':native}}
        self.doc['spaces'][0]['tabs'].append({'id':'tb-base','root':{'content':{'terminal':'tbase'}}})
        with patch.dict(os.environ,HC_TERMINAL_ID='tbase'):
            args=SimpleNamespace(verb='new-worktree',stay=False,handoff=True,task='root',repo=str(other))
            self.assertEqual(backend.allocation_handoff(self.store,args),('tbase',native))
        self.assertEqual(backend.flat_handoff_destination(self.store,'root',row['folder'],lease)[1],row)
        with patch.object(backend,'worktree_job') as job:
            self.store.observe([{'space':'root','folder':str(plain),'declared':True},
                                {'space':'root','folder':row['folder']}],complete=True)
            job.assert_not_called()
        self.doc['spaces'].clear(); self.terms.clear(); plain.rmdir()
        backend.retire_flat_lease(self.store,lease)
        self.assertNotIn(lease,self.store.data['flat_leases'])

    def test_observe_plain_pane_without_assuming_a_git_failure_is_plain(self):
        plain=self.top/'elsewhere'; plain.mkdir()
        broken=self.top/'broken'; broken.mkdir(); (broken/'.git').write_text('gitdir: /missing/git-directory\n')
        self.store.observe([{'space':'root','folder':str(plain)},
                            {'space':'root','folder':str(broken)},
                            {'space':'root','folder':str(self.top/'missing')}],complete=True)
        observed=list(self.store.data['observed'].values())
        self.assertEqual(observed,[{'space':'root',**backend.plain_directory(plain),'terminals':[]}])

    def test_new_worktree_can_start_exact_agent_in_the_first_tab(self):
        args = SimpleNamespace(task='root', folder=None, branch=None, start_point=None,
                               request_id='fresh-agent', repo=str(self.root), title='Review',
                               argv_json='["herdr-agent", "pi", "two words"]')
        row = backend.new_worktree(self.store, args)
        self.assertEqual(self.runs[0][-4:], ['--', 'herdr-agent', 'pi', 'two words'])
        self.assertIn('session.title=Review', self.runs[0])
        self.assertEqual(backend.new_worktree(self.store, args)['tab'], row['tab'])
        self.assertEqual(len(self.runs), 1)
        args.argv_json = '["another-command"]'
        with self.assertRaisesRegex(backend.TaskError, 'Request changed'):
            backend.new_worktree(self.store, args)
        self.assertEqual(len(self.gets), 1)

    def test_imported_checkout_opens_the_exact_existing_branch_without_allocation(self):
        folder = self.top/'existing'
        self.git('worktree','add','-b','existing',str(folder))
        (folder/'notes').write_text('keep my files')
        self.assertIsNone(backend.suggest_worktree(self.store,str(folder),True)['slot'])
        plan = backend.bind_imported_worktree(self.store,str(folder),None,False)
        slot = json.loads(self.real(['treehouse','import',str(folder),'--lease-holder',plan['holder'],'--json'],
                                    cwd=str(self.root)))
        self.assertEqual(backend.suggest_worktree(self.store,str(folder),True)['slot'],
                         {'status':'leased','leased':True,'reserved':False})
        with patch.object(Path,'cwd',return_value=folder):
            row = backend.use_worktree(self.store,'root',str(folder))
        opened = backend.open_worktree_tab(self.store,'root',str(folder),'imported','New session',[])
        self.assertEqual((opened['folder'],opened['space'],opened['pool_lease']['id']),
                         (str(folder),'root',slot['lease_id']))
        self.assertEqual(row['pool_lease'],opened['pool_lease'])
        self.assertEqual((folder/'notes').read_text(),'keep my files')
        self.assertEqual(backend.close_git(row,['branch','--show-current']).strip(),'existing')
        self.assertFalse(self.gets)

    def test_imported_flat_checkout_waits_before_automatic_return(self):
        row = self.allocate()
        receipt = self.store.data['flat_leases'][row['pool_lease']['id']]
        receipt['awaiting_first_use'] = True
        with patch.object(backend,'worktree_job') as job:
            self.store.observe([],complete=True)
            job.assert_not_called()
            self.store.observe([{'space':'root','folder':row['folder']}],complete=True)
            self.store.observe([],complete=True)
            job.assert_called_once_with(['return-treehouse-worktree','--lease-id',row['pool_lease']['id']],retry=True)

    def test_adopt_exact_external_lease_from_other_repo(self):
        other=self.other_repo(); slot=json.loads(self.real(['treehouse','get','--no-fetch','--lease','--json'],cwd=str(other)))
        with patch.object(Path,'cwd',return_value=Path(slot['path'])):
            row=backend.use_worktree(self.store,'root',slot['path'])
        self.assertEqual((row['repo'],row['space'],row['pool_lease']['id']),(str(other/'.git'),'root',slot['lease_id']))
        self.assertEqual(json.loads(self.store.path.read_text())['version'],3)

    def test_directory_creation_preserves_exact_git_subdirectory(self):
        sub=self.root/'sub'; sub.mkdir()
        resolved=json.loads(subprocess.check_output([sys.executable,'-B',backend.__file__,'resolve-directory','--folder',str(sub)]))
        self.assertEqual((resolved['folder'],resolved['cwd']),(str(self.root),str(sub)))
        def save_doc(method,**kwargs):
            self.assertEqual(method,'doc.set'); self.doc=kwargs['value']
        with patch.object(backend,'app_document',side_effect=save_doc):
            row=backend.create_empty_task(self.store,str(sub),'sub','sub-request',directory=True)
        self.assertEqual((row['folder'],row['repo']),(str(sub),str(self.root/'.git')))
        self.assertEqual(self.doc['spaces'][-1]['folder'],str(sub))
        self.assertEqual(backend.ensure_root(self.store,row['id'])['folder'],str(sub))
        allocated=backend.new_worktree(self.store,SimpleNamespace(task=row['id'],folder=None,branch=None,start_point=None,request_id='sub-allocate'))
        self.assertEqual(allocated['space'],row['id'])

    def test_explicit_repo_must_be_a_main_root_not_a_subdirectory(self):
        sub=self.root/'sub'; sub.mkdir()
        with self.assertRaisesRegex(backend.TaskError,'main checkout'):
            self.allocate(repo=str(sub))
        self.assertFalse(self.gets)

    def test_legacy_linked_root_acquires_in_lazy_main_alias(self):
        linked = self.top/'legacy'; self.git('worktree','add','-b','legacy',str(linked))
        self.store.task('root').update(backend.checkout(linked)); self.store.save()
        original = self.doc['spaces'][0]; original['folder'] = str(linked)
        with self.assertRaises(backend.TaskError): backend.flat_root(self.store,'root')
        self.assertNotIn('main_space',self.store.task('root'))

        def lose_alias_reply(method, **params):
            self.assertEqual(method,'doc.set'); self.doc = params['value']
            raise backend.TaskError('lost alias reply')
        with patch.object(backend,'app_document',side_effect=lose_alias_reply):
            with self.assertRaisesRegex(backend.TaskError,'confirm the native task root'):
                self.allocate()
        alias = self.store.task('root')['main_space']; sid = alias['space']
        self.assertEqual(alias['phase'],'pending'); self.assertFalse(self.gets); self.assertFalse(self.runs)
        row = self.allocate(); self.assertEqual((row['task'],row['space']),('root',sid))
        self.assertEqual(self.allocate()['tab'],row['tab']); self.assertEqual(len(self.gets),1)
        anchor = backend.flat_root(self.store,'root')
        self.assertEqual((anchor['id'],anchor['space'],anchor['folder']),('root',sid,str(self.root)))
        b = backend.open_worktree_tab(self.store,'root',row['folder'],'follow',None,[])
        self.assertEqual(b['space'],sid)
        with patch.object(Path,'cwd',return_value=Path(row['folder'])):
            self.assertEqual(backend.use_worktree(self.store,'root',row['folder'])['space'],sid)
        self.assertEqual(original['tabs'],[]); self.assertEqual(self.store.task('root')['folder'],str(linked))
        self.assertEqual(self.doc['spaces'][1]['id'],sid); self.assertEqual(len(self.doc['spaces']),2)
        self.terms.clear(); self.doc['spaces'].pop(1)
        legacy_claim = {**backend.checkout(linked), 'space':'root', 'task':'root'}
        self.store.data['checkouts'][str(linked)] = legacy_claim
        self.assertFalse(self.store.retire_checkout(legacy_claim,(set(),set()),check_only=True))
        with self.assertRaises(backend.TaskError): backend.open_worktree_tab(self.store,'root',row['folder'],'closed',None,[])
        self.assertEqual(len(self.doc['spaces']),1); self.assertEqual(len(self.runs),2)
        backend.retire_flat_lease(self.store,row['pool_lease']['id'])
        self.assertEqual(self.store.task('root')['folder'],str(linked))

    def test_named_request_launches_in_root_space(self):
        self.assertEqual(self.allocate(branch='feature')['space'], 'root')

    def test_detached_default_and_named_branch_two_tabs_one_space(self):
        a=self.allocate(); b=self.allocate('r2','feature')
        self.assertEqual((a['space'],b['space']),('root','root')); self.assertNotEqual(a['tab'],b['tab'])
        self.assertNotEqual(a['folder'],b['folder']); self.assertNotIn('--branch',self.gets[0]); self.assertIn('feature',self.gets[1]); self.assertEqual(self.store.data['checkouts'],{})
        self.assertEqual(self.allocate()['terminal'],a['terminal']); self.assertEqual(len(self.gets),2)
        with self.assertRaises(backend.TaskError): self.allocate('r1','different')

    def test_related_tab_shares_lease_and_replays_same_launch(self):
        a=self.allocate(); open_tab=lambda: backend.open_worktree_tab(self.store,'root',a['folder'],'second','Review',['reviewer'])
        b=open_tab(); self.assertEqual(open_tab()['tab'],b['tab']); self.assertEqual(b['pool_lease'],a['pool_lease']); self.assertNotEqual(a['tab'],b['tab']); self.assertEqual((len(self.runs),len(self.gets)),(2,1)); self.assertEqual(self.runs[-1][-1],'reviewer')

    def test_first_flat_operation_fences_out_v1_only_helpers(self):
        self.assertEqual(self.store.data['version'],1); self.deny_get=True
        with self.assertRaises(backend.TaskError): self.allocate()
        self.assertEqual(json.loads(self.store.path.read_text())['version'],2)
        self.store.load()

    def test_archive_launches_in_exact_subdir_not_nested_git(self):
        a=self.allocate(); sub=Path(a['folder'])/'sub'; sub.mkdir()
        b=backend.open_worktree_tab(self.store,'root',a['folder'],'restore','Old',[],a['pool_lease']['id'],str(sub))
        self.assertEqual(self.terms[b['terminal']]['cwd'],str(sub))
        other=sub/'repo'; other.mkdir(); subprocess.check_call(['git','-C',str(other),'init','-q'])
        with self.assertRaises(backend.TaskError): backend.open_worktree_tab(self.store,'root',a['folder'],'nested','Bad',[],cwd=str(other))
        with self.assertRaises(backend.TaskError): backend.open_worktree_tab(self.store,'root',a['folder'],'restore','Old',[],cwd=a['folder'])
        self.assertEqual(len(self.runs),2)

    def test_archive_rejects_previous_lease_id_before_launch(self):
        a=self.allocate(); old=a['pool_lease']['id']; self.terms.clear(); self.doc['spaces'][0]['tabs']=[]
        backend.retire_flat_lease(self.store,old); b=self.allocate('r2'); self.assertEqual(a['folder'],b['folder'])
        with self.assertRaisesRegex(backend.TaskError,'lease'):
            backend.open_worktree_tab(self.store,'root',b['folder'],'restore','Old',[],old)
        self.assertEqual(len(self.runs),2)

    def test_retire_fences_foreign_lease_and_recovers_lost_reply(self):
        a=self.allocate(); lease=a['pool_lease']['id']; self.terms.clear(); self.doc['spaces'][0]['tabs']=[]
        with patch.object(backend,'pool_slot',return_value={'status':'leased','lease_id':'other','lease_holder':'someone'}):
            with self.assertRaisesRegex(backend.TaskError,'changed before return'): backend.retire_flat_lease(self.store,lease)
        run=backend.pool_command
        def lost(*args,**kwargs):
            reply=run(*args,**kwargs)
            if args[1][0]=='return': raise backend.TaskError('lost return')
            return reply
        with patch.object(backend,'pool_command',side_effect=lost), self.assertRaisesRegex(backend.TaskError,'lost return'):
            backend.retire_flat_lease(self.store,lease)
        replacement=json.loads(self.real(['treehouse','get','--no-fetch','--lease','--json'],cwd=str(self.root)))
        backend.retire_flat_lease(self.store,lease)
        self.assertEqual(backend.pool_slot(self.store.task('root'),a['folder'])['lease_id'],replacement['lease_id'])

    def test_pending_secondary_launch_pins_checkout(self):
        a=self.allocate(); self.lose_run=True
        with self.assertRaises(backend.TaskError): backend.open_worktree_tab(self.store,'root',a['folder'],'second',None,[])
        self.terms.clear(); self.doc['spaces'][0]['tabs']=[]
        with self.assertRaisesRegex(backend.TaskError,'pending launch'): backend.retire_flat_lease(self.store,a['pool_lease']['id'])

    def test_lost_run_and_get_resume_without_replaying(self):
        self.lose_get=self.lose_run=True
        try: self.allocate()
        except backend.TaskError: pass
        a=self.allocate(); self.assertEqual(a['terminal'],'t1'); self.assertEqual((len(self.gets),len(self.runs)),(1,1))

    def test_ambiguous_empty_status_never_issues_second_get(self):
        self.deny_get=True
        for _ in range(2):
            with self.assertRaises(backend.TaskError): self.allocate()
        self.assertEqual(len(self.gets),1)

    def test_closed_tab_returns_exact_lease_while_root_lives(self):
        a=self.allocate(); lease=a['pool_lease']['id']; folder=Path(a['folder']); b=self.allocate('r2'); self.terms.pop('t1')
        with self.assertRaises(backend.TaskError): backend.retire_flat_lease(self.store,lease) # tab still present
        self.doc['spaces'][0]['tabs'].pop(0); (folder/'keep').write_text('mine')
        with self.assertRaises(backend.TaskError): backend.retire_flat_lease(self.store,lease)
        self.assertEqual((folder/'keep').read_text(),'mine'); (folder/'keep').unlink()
        backend.retire_flat_lease(self.store,lease); self.assertNotIn(lease,self.store.data['flat_leases']); self.assertIn(b['pool_lease']['id'],self.store.data['flat_leases'])
        with self.assertRaises(backend.TaskError): self.allocate()
        self.assertEqual(len(self.gets),2)

    def test_interactive_subshell_only_converts_exact_entered_slot(self):
        shell = self.top / 'interactive-shell'
        shell.write_text('#!/bin/sh\nprintf "%s\\n" "$TREEHOUSE_DIR"\nread release\n'); shell.chmod(0o755)
        with subprocess.Popen(['treehouse','get','--no-fetch'],cwd=self.root,env=dict(os.environ,SHELL=str(shell)),
                              text=True,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE) as proc:
            try:
                path=proc.stdout.readline().strip(); self.assertTrue(Path(path).is_absolute())
                with patch.object(Path,'cwd',return_value=Path(path)), patch.dict(os.environ,TREEHOUSE_DIR=str(self.root)):
                    with self.assertRaises(backend.TaskError): backend.use_worktree(self.store,'root',path)
                with patch.object(Path,'cwd',return_value=Path(path)), patch.dict(os.environ,TREEHOUSE_DIR=path):
                    row=backend.use_worktree(self.store,'root',path)
                self.assertTrue(row['pool_lease']['id']); self.assertFalse(self.runs)
            finally:
                proc.communicate('exit\n',timeout=15)
        # Exiting the original Treehouse shell must leave the newly converted lease intact.
        self.assertEqual(backend.pool_slot(self.store.task('root'),path)['lease_id'],row['pool_lease']['id'])

    def test_migrated_terminal_or_tab_alone_holds_lease_after_cd(self):
        row = self.allocate(); lease = row['pool_lease']['id']
        receipt = self.store.data['flat_leases'][lease]
        receipt.update(migrated_tabs=['tb-moved'], migrated_terminals=['t88']); self.store.save()
        tabs = self.doc['spaces'][0]['tabs']; tabs.clear(); self.terms.clear()
        self.terms['t88'] = {'address':'t88','state':'live','cwd':str(self.root),'foreground':{'cwd':str(self.root)}}
        with self.assertRaisesRegex(backend.TaskError,'still uses'):
            backend.retire_flat_lease(self.store,lease)
        self.terms.clear(); tabs.append({'id':'tb-moved','root':{'content':{'terminal':'t99'}}})
        with self.assertRaisesRegex(backend.TaskError,'still uses'):
            backend.retire_flat_lease(self.store,lease)
        tabs.clear(); backend.retire_flat_lease(self.store,lease)
        self.assertNotIn(lease,self.store.data['flat_leases'])

    def test_observe_root_open_queues_by_lease_only_on_complete_view(self):
        a=self.allocate(); self.terms.clear(); self.doc['spaces'][0]['tabs']=[]
        rows=[{'space':'root','folder':str(self.root)}]
        with patch.object(backend,'worktree_job') as job:
            sub = Path(a['folder'])/'sub'; sub.mkdir()
            self.store.observe([*rows,{'space':'root','folder':str(sub)}],complete=True); job.assert_not_called()
            self.store.observe(rows,complete=False); job.assert_not_called()
            self.store.observe(rows,complete=True)
            job.assert_called_once_with(['return-treehouse-worktree','--lease-id',a['pool_lease']['id']],retry=True)
        with patch.object(backend,'read_app_layout',side_effect=backend.TaskError('Core offline')):
            with self.assertRaisesRegex(backend.TaskError,'offline'):
                backend.retire_flat_lease(self.store,a['pool_lease']['id'])
        self.assertIn(a['pool_lease']['id'],self.store.data['flat_leases'])

    def test_external_exact_lease_adopts_without_launch_or_child(self):
        slot=json.loads(self.real(['treehouse','get','--no-fetch','--lease','--json'],cwd=str(self.root))); path=slot['path']
        with patch.object(Path,'cwd',return_value=Path(path)):
            row=backend.use_worktree(self.store,'root',path); again=backend.use_worktree(self.store,'root',path)
        self.assertEqual(row,again); self.assertEqual(row['space'],'root'); self.assertFalse(self.runs); self.assertEqual(row['pool_lease']['id'],slot['lease_id']); self.assertFalse(self.store.data['checkouts'])
