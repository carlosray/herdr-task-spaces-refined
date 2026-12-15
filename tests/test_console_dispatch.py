"""Run the real console wrapper + resolver against an isolated host API."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HOST = Path(__file__).resolve().parents[1]/'host'
STUB = '''
import json, os, sys
from pathlib import Path
cmd=Path(sys.argv[0]).name;args=sys.argv[1:];home=Path.home();folder=str(home/'slot')
log=home/'calls'
with log.open('a') as f:f.write(json.dumps([cmd,*args])+'\\n')
lease={'id':'original','holder':'h'}
mode=os.environ.get('MODE')
alias=mode=='v3'
migrated=mode in ('migrated','migrated-closed','migrated-stale')
space='native-alias' if alias else 'root'
receipt={'space':space,'task':'root','flat':True,'folder':folder,'repo':str(home/'common'),
         'gitdir':str(home/'gitdir'),'pool_lease':lease}
if cmd=='git':
    print(folder)
    if '--absolute-git-dir' in args:print(str(home/'gitdir')+'\\n'+str(home/'common'))
elif cmd=='herdr-task' and args[0]=='snapshot':
    task={'id':'root','name':'Task','folder':'/repo','repo':receipt['repo']}
    if alias:task.update(main=False,repo='/default/.git',main_space={'space':space,'folder':'/default','phase':'ready'})
    if migrated:task['main']=True
    claim={k:v for k,v in receipt.items() if k not in ('flat','pool_lease')}
    claim.update(space='old-child',placement_space='root')
    print(json.dumps({'version':3 if alias or migrated else 2,'tasks':{'root':task},
                      'checkouts':{folder:claim} if migrated else {},'flat_leases':{} if migrated else {'original':receipt}}))
elif cmd=='herdr-task' and args[0]=='ensure-root':print('{}')
elif cmd=='herdr-task' and args[0]=='worktree-job':
    job=json.loads(args[args.index('--args')+1]);mode=os.environ.get('MODE','ok')
    if '--if-lease-id' not in job or job[job.index('--if-lease-id')+1] != 'original':sys.exit('missing exact lease pin')
    if mode=='stale':print(json.dumps({'error':'lease replaced'}))
    elif '--retry' in args:print(json.dumps({'working':True}))
    else:
        if mode=='mismatch':lease['id']='reissued'
        print(json.dumps(dict(receipt,terminal='t7',tab='tab-real')))
elif cmd=='hc' and args[0]=='connect' and migrated:
    print(json.dumps({'result':{'value':{'spaces':[] if mode=='migrated-closed' else [{'id':'root','folder':'/repo'}]}}}))
elif cmd=='hc' and args[0]=='get':
    print(json.dumps({'address':args[1],'labels':{'herdr.space':'old-child' if mode=='migrated-stale' else space,'orchestration.task':'root'},
                      'argv':['herdr-agent','pi'] if args[1]=='t7' else ['bash','-l']}))
elif cmd=='hc' and args[0] in ('attach','label'):pass
elif cmd=='hc' and args[0]=='run' and os.environ.get('MODE')=='legacy':pass
elif cmd=='pi':pass
else:sys.exit('unexpected mock host command '+cmd+': '+repr(args))
'''


class ConsoleDispatch(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory();self.addCleanup(temp.cleanup)
        self.home=Path(temp.name).resolve();bin=self.home/'bin';bin.mkdir()
        for p in ('slot/subdir','gitdir','common','.config/agent-dev'):(self.home/p).mkdir(parents=True)
        (self.home/'.config/agent-dev/herdr-session.py').symlink_to(HOST/'herdr-session.py')
        self.helper=bin/'herdr-agent';self.helper.symlink_to(HOST/'herdr-agent.sh')
        for command in ('hc','herdr-task','git','pi'):
            path=bin/command;path.write_text('#!'+sys.executable+'\n'+STUB);path.chmod(0o755)
        self.env={'HOME':str(self.home),'PATH':str(bin)+os.pathsep+os.environ['PATH']}

    def run_cli(self,*args,**env):
        proc=subprocess.run([str(self.helper),'pi',*args],cwd=self.home/'slot/subdir',env={**self.env,**env},
                            capture_output=True,text=True,timeout=12)
        path=self.home/'calls';calls=[json.loads(s) for s in path.read_text().splitlines()] if path.exists() else []
        return proc,calls

    def test_guarded_job_polls_stable_request_and_attaches_exact_terminal(self):
        prompt='two words; $HOME';p,calls=self.run_cli('--herdr-title','UI helper','--herdr-model','vendor/model',prompt)
        self.assertEqual(p.returncode,0,p.stderr)
        jobs=[c for c in calls if c[:2]==['herdr-task','worktree-job']]
        self.assertEqual(len(jobs),2);self.assertEqual(jobs[0],jobs[1]+['--retry'])
        job=json.loads(jobs[0][jobs[0].index('--args')+1]);self.assertEqual(job[0],'open-worktree-tab')
        for flag,value in {'--task':'root','--folder':str(self.home/'slot'),'--cwd':str(self.home/'slot/subdir'),
                           '--if-lease-id':'original','--title':'UI helper'}.items():
            self.assertEqual(job[job.index(flag)+1],value)
        self.assertTrue(job[job.index('--request-id')+1]);self.assertEqual(json.loads(job[job.index('--argv-json')+1]),
            [str(self.helper),'pi','--herdr-model','vendor/model',prompt])
        label,attach=[c for c in calls if c[0]=='hc']
        self.assertEqual(label[:4],['hc','label','t7','orchestration.task=root'])
        self.assertRegex(label[4],r'^cli.started=[0-9]+$')
        self.assertEqual(label[5:]+attach,['cli.promote=','hc','attach','t7'])
        self.assertFalse(any(c[0]=='pi' for c in calls))

    def test_registered_alias_launch_preserves_task_and_foreign_lease_end_to_end(self):
        p,calls=self.run_cli('--herdr-title','Helper',HC_TERMINAL_ID='t1',MODE='v3')
        self.assertEqual(p.returncode,0,p.stderr)
        saved,=list((self.home/'.local/state/herdr-agent-launches').glob('*.json'))
        intent=json.loads(saved.read_text())
        self.assertEqual((intent['task'],intent['space'],intent['repo'],intent['pool_lease']['id']),
                         ('root','native-alias',str(self.home/'common'),'original'))
        self.assertEqual([c for c in calls if c[0]=='hc'],[['hc','get','t1','--json'],
                         ['hc','label','t7','orchestration.task=root','cli.started='+str(intent['started']),'cli.promote='],['hc','attach','t7']])

    def test_migrated_unmanaged_shell_keeps_original_terminal_in_verified_placement(self):
        p,calls=self.run_cli('--herdr-title','Helper',HC_TERMINAL_ID='t1',MODE='migrated')
        self.assertEqual(p.returncode,0,p.stderr)
        saved,=list((self.home/'.local/state/herdr-agent-launches').glob('*.json'))
        intent=json.loads(saved.read_text())
        self.assertEqual((intent['task'],intent['space'],intent['flat']),('root','root',False))
        self.assertIn(['hc','connect'],calls)
        self.assertIn(['hc','label','t1','orchestration.task=root'],calls)
        self.assertFalse(any(c[1] in ('run','attach','ensure-root','use-worktree','worktree-job')
                             for c in calls if c[0] in ('hc','herdr-task')))
        self.assertEqual(calls[-1],['pi'])

    def test_missing_or_stale_migrated_placement_never_creates_another_space(self):
        for mode in ('migrated-closed','migrated-stale'):
            p,calls=self.run_cli('--herdr-title','Helper',HC_TERMINAL_ID='t1',MODE=mode)
            self.assertNotEqual(p.returncode,0,p.stderr)
            self.assertRegex(p.stderr,'placement|native Space')
            self.assertFalse(any(c[0]=='pi' or c[:2] in (['hc','run'],['hc','label'],['herdr-task','ensure-root']) for c in calls))

    def test_same_space_human_shell_cannot_bypass_stale_lease(self):
        p,calls=self.run_cli('--herdr-title','Helper',HC_TERMINAL_ID='t1',MODE='stale');self.assertNotEqual(p.returncode,0)
        self.assertIn('lease replaced',p.stderr);self.assertFalse(any(c[0]=='pi' or c[:2] in (['hc','run'],['hc','attach'],['hc','label']) for c in calls))

    def test_mismatched_result_is_not_attached(self):
        p,calls=self.run_cli('--herdr-title','Helper',MODE='mismatch');self.assertNotEqual(p.returncode,0)
        self.assertFalse(any(c[0] in ('hc','pi') for c in calls))

    def test_bad_model_does_not_submit_a_job(self):
        p,calls=self.run_cli('--herdr-model','-bad');self.assertNotEqual(p.returncode,0)
        self.assertFalse(any(c[0] in ('hc','herdr-task','pi') for c in calls))

    def use_resolver_result(self,result):
        resolver=self.home/'.config/agent-dev/herdr-session.py';resolver.unlink()
        resolver.write_text('print('+repr(json.dumps(result))+')\n')

    def test_unversioned_route_cannot_silently_downgrade_to_raw_launch(self):
        self.use_resolver_result({'space':'root','task':'root','title':'Helper','tab':'old-tab','launch':'old'})
        p,calls=self.run_cli('--herdr-title','Helper');self.assertNotEqual(p.returncode,0)
        self.assertFalse(any(c[0] in ('pi','hc') for c in calls))

    def test_explicit_legacy_route_keeps_original_hc_run(self):
        self.use_resolver_result({'flat':False,'space':'child','task':'root','title':'Helper','tab':'old-tab','launch':'old'})
        p,calls=self.run_cli('--herdr-model','vendor/model','prompt',MODE='legacy');self.assertEqual(p.returncode,0,p.stderr)
        self.assertEqual(calls[-1][:2],['hc','run']);self.assertIn('herdr.space=child',calls[-1])
        self.assertEqual(calls[-1][-5:],[str(self.helper),'pi','--herdr-model','vendor/model','prompt'])

    def test_switching_folder_in_same_task_opens_new_pty_at_selected_path(self):
        self.use_resolver_result({'flat':False,'space':'root','task':'root','title':'Helper','tab':'other',
                                  'launch':'new','cwd':str(self.home),'started':777})
        p,calls=self.run_cli('--herdr-title','Helper',HC_TERMINAL_ID='t1',MODE='legacy')
        self.assertEqual(p.returncode,0,p.stderr)
        run=calls[-1]
        self.assertEqual(run[:2],['hc','run'])
        self.assertEqual(run[run.index('--cwd')+1],str(self.home))
        self.assertIn('cli.started=777',run)
        self.assertFalse(any(c[:2]==['hc','label'] for c in calls))

    def test_same_space_adoption_preserves_terminal_and_sets_logical_owner(self):
        self.use_resolver_result({'flat':False,'space':'root','task':'logical','title':'Helper','tab':'old-tab','launch':'old'})
        p,calls=self.run_cli('--herdr-title','Helper',HC_TERMINAL_ID='t1');self.assertEqual(p.returncode,0,p.stderr)
        labels=[x for c in calls if c[:3]==['hc','label','t1'] for x in c[3:]]
        self.assertIn('orchestration.task=logical',labels)
        self.assertFalse(any(c[:2]==['hc','run'] for c in calls))

    def test_existing_selected_terminal_is_attached_without_starting_a_job(self):
        self.use_resolver_result({'attach':'t7','title':'existing'})
        p,calls=self.run_cli();self.assertEqual(p.returncode,0,p.stderr)
        self.assertEqual([c for c in calls if c[0]!='git'],[['hc','attach','t7']])

    def test_guarded_child_executes_agent_without_resolving_again(self):
        p,calls=self.run_cli('--herdr-model','vendor/model','prompt',HC_TERMINAL_ID='t7');self.assertEqual(p.returncode,0,p.stderr)
        self.assertNotIn('herdr-task',[c[0] for c in calls]);self.assertEqual(calls[-1],['pi','--model','vendor/model','prompt'])


if __name__=='__main__':unittest.main()
