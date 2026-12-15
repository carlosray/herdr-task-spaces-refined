#!/usr/bin/env python3
"""Resolve a console agent's host-local task/Space; never run an agent or choose a first Space."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
import re
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import uuid


class ContextError(RuntimeError):
    pass


class CheckoutConflict(ContextError):
    def __init__(self, owner, destination):
        self.owner = owner
        self.destination = destination
        super().__init__(f'This checkout belongs to another task: {label(owner["task_name"])}. '
                         'Open a session in that Space or allocate a new worktree for the requested task.')


def session_title(value):
    value=value.strip()
    if not value or len(value)>160 or any(ord(c)<32 or ord(c)==127 for c in value):
        raise ContextError('Supply a session name (1–160 characters, without control characters).')
    return value


def ready(row):
    if row.get('pool_return_started'):
        raise ContextError('Treehouse return is in progress; wait for that operation before launching.')
    launch=row.get('launch')
    if launch is not None and (not isinstance(launch,dict) or launch.get('phase') not in (None,'ready')):
        raise ContextError('Saved task/checkout launch is unresolved; reconcile its existing intent first.')


def local_id(value):
    return isinstance(value,str) and bool(value) and '/' not in value


def space_owner(state, space):
    if not space:
        return None
    owners={t['id'] for t in state['tasks'].values()
            if space in (t['id'], (t.get('main_space') or {}).get('space'))}
    owners.update(r['task'] for group in ('checkouts','flat_leases') for r in state.get(group,{}).values()
                  if 'placement_space' not in r and r.get('space')==space)
    if len(owners)>1 or owners-state['tasks'].keys():
        raise ContextError('Native Space has ambiguous or missing registered task ownership.')
    return next(iter(owners),None)


def task_space(task):
    alias=(task.get('main_space') or {}) if task.get('main') is False else {}
    if alias and (alias.get('phase')!='ready' or not local_id(alias.get('space'))):
        raise ContextError('The selected Main destination is unresolved; reconcile it before launching.')
    return alias.get('space',task['id'])


def plan_context(state, info, selected_task=None, current_space=None, current_task=None):
    if state.get('version',1) not in (1,2,3):
        raise ContextError('Unsupported host registry version; no fallback assignment was made.')
    tasks=state['tasks'];flat=state.get('flat_leases',{});claims=[*state['checkouts'].values(),*flat.values()]
    context_owner=space_owner(state,current_space)
    if current_task and context_owner!=current_task:
        raise ContextError('The terminal task label does not match its registered native Space.')
    selected=selected_task or context_owner
    matches=[r for r in claims if r.get('folder')==info['folder'] or
             (r.get('gitdir') and r['gitdir']==info.get('gitdir'))]
    if len(matches)>1:
        raise ContextError('Multiple saved owners match this checkout; inspect the registry.')
    if matches:
        row=matches[0]
        ready(row)
        if not row.get('gitdir') or row['gitdir']!=info.get('gitdir'):
            raise ContextError('Assigned checkout identity is unresolved; inspect its saved launch first.')
        if row['folder']!=info['folder']:
            raise ContextError('Assigned checkout moved; reconcile its saved path before launching.')
        migrated='placement_space' in row
        space=row.get('placement_space') if migrated else row.get('space')
        if row.get('repo')!=info.get('repo') or not local_id(space) or space_owner(state,space)!=row['task']:
            raise ContextError('Assigned checkout has no verified registered destination; inspect the saved owner.')
        task=tasks[row['task']];ready(task)
        route={'task':row['task'],'space':space,'task_name':task['name'],'assigned_checkout':True}
        if migrated:
            alias=task.get('main_space') or {}
            anchor=task['folder'] if task.get('main') is True else alias.get('folder')
            if (row.get('flat') or row in flat.values() or row.get('pool_lease') or info.get('main') is not False
                    or task.get('repo')!=row['repo'] or space==row.get('space') or space!=task_space(task)
                    or not isinstance(anchor,str) or not Path(anchor).is_absolute()
                    or (current_space and current_space!=space and selected==row['task'])):
                raise ContextError('The migrated checkout does not match its registered native placement.')
            route['placement_folder']=anchor
        elif row.get('flat') or row in flat.values():
            lease=row.get('pool_lease') or {}
            if (row.get('flat') is not True or row['space']!=task_space(task)
                    or not all(isinstance(lease.get(k),str) and lease[k] for k in ('id','holder'))
                    or flat.get(lease['id'])!=row):
                raise ContextError('Cannot verify the saved Treehouse lease identity.')
            route['lease']=lease
        if selected and selected!=row['task']:
            raise CheckoutConflict(route, tasks.get(selected))
        return route
    if selected:
        task=tasks.get(selected)
        if not task:
            raise ContextError('Selected task is not registered on this host.')
        ready(task)
        space=current_space if selected==context_owner else task_space(task)
        if space==(task.get('main_space') or {}).get('space'):
            task_space(task)  # Do not dispatch into a pending alias.
        if space!=selected and space!=(task.get('main_space') or {}).get('space'):
            for row in claims:
                if row['space']==space:
                    ready(row)
        route={'task':selected,'space':space,'task_name':task['name']}
        if info.get('main') is False:
            route['probe_pool']=True
            # Same-repository legacy linked checkout adoption remains available
            # when there is no already chosen native destination.
            if not context_owner and task.get('repo')==info.get('repo') and task['folder']!=info['folder']:
                route['attach']=True
            route['managed_space']=task_space(task)
        return route
    if current_space:
        raise ContextError('The current Space is not registered; choose --herdr-task or --herdr-new-task explicitly.')
    candidates=[]
    for task in tasks.values():
        same=task['folder']==info['folder'] and task.get('repo')==info.get('repo')
        alias=(task.get('main_space') or {})
        main_alias=alias.get('folder')==info['folder'] and task.get('repo')==info.get('repo')
        if same or main_alias or (info.get('main') is False and task.get('repo')==info.get('repo')):
            candidates.append(task)
    candidates.sort(key=lambda r:(r['name'].casefold(),r['id']))
    return {'candidates':candidates}


def call(argv, stdin=None):
    try:
        r=subprocess.run(argv,input=stdin,text=True,capture_output=True,timeout=45)
    except (OSError,subprocess.TimeoutExpired) as e:
        raise ContextError(f'{argv[0]} unavailable or outcome uncertain; inspect the saved intent before retrying.') from e
    if r.returncode:
        raise ContextError((r.stderr.strip() or r.stdout.strip() or f'{argv[0]} failed')[:1500])
    try:return json.loads(r.stdout)
    except ValueError as e:raise ContextError(f'{argv[0]} returned invalid metadata; no agent was started.') from e


def identity(cwd):
    env={k:v for k,v in os.environ.items() if not k.startswith('GIT_')}
    r=subprocess.run(['git','--no-optional-locks','-C',cwd,'-c','core.fsmonitor=false','rev-parse',
                      '--path-format=absolute','--show-toplevel','--absolute-git-dir','--git-common-dir'],
                     text=True,capture_output=True,env=env,timeout=5)
    if r.returncode:
        if any((p/'.git').exists() for p in (Path(cwd),*Path(cwd).parents)):
            raise ContextError('Could not verify the enclosing Git checkout; no fallback assignment was made.')
        return {'folder':cwd,'repo':None,'gitdir':None,'main':None}
    try:top,gitdir,common=[str(Path(x).resolve(strict=True)) for x in r.stdout.removesuffix('\n').split('\n')]
    except (ValueError,OSError) as e:raise ContextError('Unexpected Git checkout identity.') from e
    return {'folder':top,'repo':common,'gitdir':gitdir,'main':gitdir==common}


def label(value):
    return ''.join(c if c.isprintable() else '?' for c in value)


TOOLS={'claude-code':'claude','claude':'claude','nclaude':'nclaude','codex':'codex','opencode':'opencode','pi':'pi'}


def local_terminals():
    def inspect(address):
        try:
            detail=call(['hc','get',address,'--json'])
        except ContextError as error:
            if 'not_found' in str(error) or 'finished' in str(error):return None
            raise
        return detail if detail.get('address')==address and detail.get('state')=='live' else None

    addresses=[row['address'] for row in call(['hc','ls','--json']).get('terminals',[])
               if local_id(row.get('address')) and not row['address'].startswith('-')
               and row.get('state') in (None,'live')]
    with ThreadPoolExecutor(max_workers=5) as pool:
        return list(filter(None,pool.map(inspect,addresses)))


def open_spaces():
    request={'jsonrpc':'2.0','id':1,'method':'doc.get','params':{'name':'herdr-app'}}
    reply=call(['hc','connect'],stdin=json.dumps(request)+'\n')
    if not isinstance(reply.get('result'),dict):
        raise ContextError('Could not read open Herdr Spaces; no saved history was offered as active.')
    value=reply['result'].get('value')
    if value is None:return {}
    if not isinstance(value,dict) or not isinstance(value.get('spaces'),list):
        raise ContextError('Unexpected native Herdr Space document.')
    folders={}
    for row in value['spaces']:
        ident=row.get('id') if isinstance(row,dict) else None
        if not local_id(ident) or ident in folders:
            raise ContextError('Unexpected host-local Herdr Space identity.')
        folders[ident]=row
    return folders


def open_space_folders():
    return {key:row.get('folder') for key,row in open_spaces().items()}


def verify_placement(route):
    folder=open_space_folders().get(route['space'])
    if not isinstance(folder,str) or not Path(folder).is_absolute() or Path(folder).resolve()!=Path(route['placement_folder']).resolve():
        raise ContextError('The migrated checkout’s native placement is not open at its registered directory.')


def active_task_candidates(state, candidates, open_spaces, terminals):
    active=set(open_spaces)
    active.update((row.get('labels') or {}).get('herdr.space') for row in terminals if row.get('state')=='live')
    visible=[]
    for task in candidates:
        destinations={task['id'],(task.get('main_space') or {}).get('space')}
        destinations.update(row.get('placement_space',row['space']) for row in state['checkouts'].values() if row['task']==task['id'])
        if (destinations-{None}) & active:visible.append(task)
    return visible


class Cancelled(Exception):
    pass


def menu(prompt, rows, hint, *, shortcuts=(), edit=None):
    """Only generated row numbers cross the fzf boundary. Never execute query text."""
    binary=shutil.which('fzf')
    if not binary:raise ContextError('Install fzf 0.70+ or use --herdr-task and --herdr-title.')
    argv=[binary,'--ansi','--layout=reverse','--border=rounded',
          '--info=inline-right','--no-multi','--no-preview','--sync','--delimiter=\t',
          '--with-nth=2..','--tabstop=1','--nth=2..','--accept-nth=1','--tiebreak=index','--print-query',
          '--prompt='+label(prompt)+' › ','--header='+label(hint),'--expect='+','.join(('esc',*shortcuts))]
    env=dict(os.environ,FZF_DEFAULT_OPTS='')
    env.pop('FZF_DEFAULT_OPTS_FILE',None)
    def render(text):
        primary,sep,secondary=label(text).partition('  ·  ')
        return primary+('\033[2m'+sep+secondary+'\033[0m' if sep else '')
    # Filter only destinations. Typing a tool or folder name must never
    # select the similarly named quick-launch action on Enter.
    lines=[]
    for i,(action,text) in enumerate(rows):
        command=action and action[0] in ('quick','ctrl-n','dirs','other','back','allocate')
        columns=(' '+render(text),'') if command else ('',render(text))
        lines.append('\t'.join((str(i),*columns)))
    if edit is not None:
        argv+=['--disabled','--query='+edit]
    else:
        # Wait for the new result set on paste + Enter, preserving arrow selection.
        argv+=['--track','--with-shell=sh -c',
               '--bind=enter:execute-silent(touch "$HERDR_PENDING")+reload-sync(cat "$HERDR_ROWS")',
               '--bind=result:transform:if [ -f "$HERDR_PENDING" ]; then printf accept-or-print-query; fi']
    with tempfile.TemporaryDirectory(prefix='herdr-picker-') as tmp:
        entries=Path(tmp)/'rows'
        entries.write_text('\n'.join(lines)+'\n')
        env.update(HERDR_ROWS=str(entries),HERDR_PENDING=str(Path(tmp)/'pending'))
        with entries.open() as source:
            result=subprocess.run(argv,stdin=source,stdout=subprocess.PIPE,text=True,env=env)
    if result.returncode==130:raise Cancelled()
    if result.returncode not in (0,1):raise ContextError('Could not open fzf. Check the terminal and fzf version.')
    query,key,index,*_=(result.stdout.split('\n')+['','',''])
    if key=='esc':return ('back',None)
    if key in shortcuts:return (key,query.strip())
    if edit is not None:return ('value',query.strip())
    if index.isdecimal() and int(index)<len(rows):return rows[int(index)][0]
    if 'ctrl-n' in shortcuts and query.strip():return ('ctrl-n',query.strip())
    return ('back',None)


def display_path(path):
    home=str(Path.home())
    return '~'+path[len(home):] if path==home or path.startswith(home+'/') else path


def location(path, records):
    record=records.get(path,{})
    if not record.get('gitdir') and not record.get('repo'):
        for parent in Path(path).parents:
            if str(parent) in records:
                record=records[str(parent)]
                break
    branch=record.get('branch')
    if not branch and record.get('gitdir') and record.get('main') is False:
        try:
            head=(Path(record['gitdir'])/'HEAD').read_text().strip()
            branch=head.removeprefix('ref: refs/heads/') if head.startswith('ref: ') else head[:8]
        except (OSError,ValueError):
            pass
    return '  ·  '.join(filter(None,[display_path(path),branch or ('worktree' if record.get('main') is False else '')]))


def session_record(detail,state):
    labels=detail.get('labels') or {}
    fg=detail.get('foreground') or {}
    status=detail.get('status') or {}
    space=labels.get('herdr.space')
    task=space_owner(state,space)
    if detail.get('state')!='live' or labels.get('orchestration.task') not in (None,'',task):return None
    cwd=fg.get('cwd') or detail.get('cwd')
    if not cwd or not Path(cwd).is_absolute():return None
    program=Path(fg.get('name') or '').name
    shell=program in ('zsh','bash','sh','fish')
    tool='shell' if shell else TOOLS.get(labels.get('agent.tool') or status.get('app') or program,program or 'terminal')
    title=labels.get('session.title') or detail.get('title') or detail.get('name') or tool
    return dict(address=detail['address'],space=space,task=task,tab=labels.get('herdr.tab'),
                created=detail.get('created_ms') or 0,pid=detail.get('pid'),launch=labels.get('agent.launch'),
                native=labels.get('native.session'),cwd=cwd,tool=tool,title=title,status=status.get('state'))


def verify_attach(chosen,state):
    # Revalidate the selected terminal, not the shell that opened the picker.
    path=chosen['cwd']
    info=identity(path)
    def binding(snapshot):
        route=plan_context(snapshot,info,chosen['task'],chosen['space']) if chosen['task'] else plan_context(snapshot,info)
        if route.get('task')!=chosen['task'] or route.get('space') not in (None,chosen['space']):
            raise ContextError('This checkout belongs to another Space. Reopen the picker.')
        return route
    before=binding(state)
    current=call(['herdr-task','snapshot'])
    route=binding(current)
    if before!=route or identity(path)!=info:
        raise ContextError('The selected checkout or lease changed. Reopen the picker.')
    if route.get('placement_folder'):verify_placement(route)
    row=session_record(call(['hc','get',chosen['address'],'--json']),current)
    if not row or any(chosen[k]!=row[k] for k in ('address','space','task','tab','created','pid','launch','native','cwd','tool')):
        raise ContextError('That session changed or ended. Reopen the picker.')
    return {'attach':row['address'],'title':row['title']}


def directories(state,task,spaces,sessions):
    records={}
    def add(row):
        path=row.get('folder')
        if path and Path(path).is_absolute():records.setdefault(path,row)
    add(task)
    add(task.get('main_space') or {})
    for group in ('flat_leases','checkouts','observed'):
        for row in state.get(group,{}).values():
            if row.get('task')==task['id'] or (group=='observed' and space_owner(state,row['space'])==task['id']):
                add(row)
    for sid,space in spaces.items():
        if space_owner(state,sid)==task['id']:add(space)
    for row in sessions:
        if row['task']==task['id']:add({'folder':row['cwd']})
    return records


def pick_flow(state,info,route,a,cwd,spaces,terminals,ui=None):
    current=a.current_terminal or os.environ.get('HC_TERMINAL_ID')
    sessions=[]
    names={(sid,t['id']):t.get('name') for sid,space in spaces.items() for t in space.get('tabs',[])}
    for detail in terminals:
        if detail.get('address')==current:continue
        row=session_record(detail,state)
        if row and (row['task'] or row['cwd']==cwd):
            name=names.get((row['space'],row['tab']))
            if name:row['title']=name
            sessions.append(row)
    sessions.sort(key=lambda r:(r['cwd']!=cwd,r['tool']!=a.tool,-r['created'],r['address']))
    tasks=active_task_candidates(state,list(state['tasks'].values()),spaces,terminals)
    by_task={t['id']:directories(state,t,spaces,sessions) for t in tasks}
    owned=route.get('task') if route.get('assigned_checkout') else None
    selected=route.get('task')
    if selected and selected not in by_task:
        by_task[selected]=directories(state,state['tasks'][selected],spaces,sessions)
    def related(t):
        return cwd in by_task[t['id']] or info['folder'] in by_task[t['id']]
    recent={r['task']:r['created'] for r in sorted(sessions,key=lambda r:r['created'])}
    tasks.sort(key=lambda t:(t['id']!=route.get('task'),not related(t),-recent.get(t['id'],0),t['name'].casefold()))
    tool={'codex':'Codex','claude':'Claude','opencode':'OpenCode'}.get(a.tool,a.tool)
    duplicates={t['name'] for t in tasks if sum(x['name']==t['name'] for x in tasks)>1}
    def task_name(t):
        return t['name']+('  ['+t['id'][-6:]+']' if t['name'] in duplicates else '')
    def resume(rows,task=None,folder=None):
        if not a.allow_attach:return
        for s in sessions:
            if task and task!=s['task'] or folder and folder!=s['cwd']:continue
            owner=state['tasks'].get(s['task'],{})
            text='  ·  '.join(filter(None,[s['title'],s['tool'],None if task or not owner else task_name(owner),
                None if folder else location(s['cwd'],by_task.get(s['task'],{})),s['status'],s['address']]))
            rows.append((('attach',s),'↗  '+text))
    def choose(page,prompt,rows,hint,**options):
        if ui:return ui.menu(prompt,rows,hint,page=page,context=selected,**options)
        return menu(prompt,rows,hint,**options)

    def space_rows(task,folder=None):
        tid=task['id']
        paths=by_task[tid]
        here=not owned or owned==tid
        target=folder or (cwd if here and (tid==route.get('task') or related(task)) else task['folder'])
        rows=[(('quick',target),f'＋ New {tool}  ·  {location(target,paths)}')]
        if not folder:
            if here and target!=cwd:rows.append((('quick',cwd),f'＋ New {tool} here  ·  {display_path(cwd)}'))
            rows.append((('dirs',None),'›  Choose directory or worktree…'))
        resume(rows,tid,folder)
        rows.append((('back',None),'‹  '+(task['name'] if folder else 'All Spaces')))
        return target,rows

    home=[]
    if not owned:
        home+=[(('quick',cwd),f'＋ New {tool} here  ·  Unsorted  ·  {display_path(cwd)}'),
               (('ctrl-n',''),'＋ New Space…')]
    for t in tasks:
        count=sum(r['task']==t['id'] for r in sessions)
        home.append((('task',t['id']),f"›  {task_name(t)}  ·  {count} live  ·  {display_path(t['folder'])}"))
    resume(home)
    if ui:
        ui.configure(tool,display_path(cwd),state['tasks'],{t['id'] for t in tasks if related(t)},
                     {t['id']:task_name(t) for t in tasks},
                     {(r['task'],r['cwd']):location(r['cwd'],by_task.get(r['task'],{})) for r in sessions},
                     home,{t['id']:space_rows(t)[1] for t in tasks},len(sessions))
    folder=None
    while True:
        task=state['tasks'].get(selected)
        if not task:
            keys=() if owned else ('ctrl-n','alt-u')
            action,value=choose('home','Spaces',home,'Enter open  ·  Esc cancel' if owned else
                                'Enter open  ·  Ctrl-N new Space  ·  Alt-U quick  ·  Esc cancel',shortcuts=keys)
            target=cwd
        else:
            target,rows=space_rows(task,folder)
            action,value=choose('space',task_name(task)[:36]+(' / '+(Path(folder).name[:24] or '/') if folder else ''),rows,
                                'Ctrl-N name session  ·  Ctrl-D directories  ·  Esc back',shortcuts=('ctrl-n','ctrl-d','alt-u'))
        if action=='back':
            if folder:folder=None
            elif task:selected=None
            else:raise Cancelled()
        elif action=='task':selected=value
        elif action in ('dirs','ctrl-d'):
            choices=dict(by_task[selected])
            if not owned or owned==selected:choices.setdefault(cwd,info)
            rows=[(('dir',path),('Here' if path==cwd else 'Base' if path==task['folder'] else
                   'Worktree' if row.get('main') is False else 'Folder')+'  ·  '+location(path,choices))
                  for path,row in choices.items()]
            rows.append((('other',None),'＋ Enter a path…'))
            choice,path=choose('directories','Directory',rows,task['name']+'  ·  Enter open  ·  Esc back')
            if choice=='other':
                path=''
                while True:
                    _,path=choose('edit','Path',[(None,'Absolute, ~/… or relative to '+display_path(cwd))],
                                  'Enter open  ·  Esc back',edit=path)
                    if not path:break
                    try:
                        candidate=Path(cwd)/Path(path).expanduser()
                        if candidate.is_dir():
                            path=str(candidate.resolve(strict=True))
                            break
                    except (OSError,RuntimeError):
                        pass
                    message='Directory not found: '+label(path)
                    if ui:ui.notice=message
                    else:print(message,file=sys.stderr)
            if path:folder=path
        elif action=='attach':
            return verify_attach(value,state)
        else:
            title=None
            if action=='ctrl-n':
                _,title=choose('edit','Session name' if task else 'Space name',[(None,tool+'  ·  '+display_path(target))],
                             'Enter create  ·  Esc back',edit=value)
                if not title:continue
            if action=='quick':target=value
            return dict(cwd=target,task=selected,title=title)


def choose_checkout_conflict(owner, destination, allow_new):
    options=[(('owner',None),'＋ New session in '+owner['task_name'])]
    if allow_new:
        options.append((('allocate',None),'＋ New worktree in '+destination['name']))
    action,_=menu('Checkout',options,'Owned by '+owner['task_name']+'  ·  Enter select  ·  Esc cancel')
    if action=='back':raise Cancelled()
    return action


def open_flat_tab(intent_path, argv, emit=True):
    # The saved intent pins the original acquisition even if that path is returned and reissued.
    path=Path(intent_path);intent=json.loads(path.read_text())
    allocation = intent.get('allocate')
    lease=intent.get('pool_lease') or {};folder=intent.get('folder');cwd=intent.get('cwd')
    if intent.get('flat') is not True or not argv or not Path(argv[0]).is_absolute():
        raise ContextError('Invalid pinned checkout launch; no session was started.')
    options=['--task',intent['task'],'--request-id',intent['tab_request_id'],
             '--title',intent['title'],'--argv-json',json.dumps(argv)]
    if allocation:
        if not Path(allocation).is_absolute() or not Path(intent['repo']).is_absolute():
            raise ContextError('Invalid repository for the requested worktree.')
        job=['new-worktree','--repo',allocation,'--stay',*options]
    else:
        if (not all(isinstance(lease.get(k),str) and lease[k] for k in ('id','holder'))
                or not folder or not Path(folder).is_absolute() or not cwd or not Path(cwd).is_relative_to(folder)):
            raise ContextError('Invalid pinned checkout launch; no session was started.')
        current=identity(cwd)
        if any(current.get(k)!=intent.get(k) for k in ('folder','repo','gitdir')):
            raise ContextError('The pinned Git checkout changed before dispatch; no session was started.')
        job=['open-worktree-tab','--folder',folder,'--if-lease-id',lease['id'],*options]
        if cwd!=folder:job+=['--cwd',cwd]
    command=['herdr-task','worktree-job','--args',json.dumps(job)]
    try:
        row=call([*command,'--retry'])
        while row.get('working') is True and not row.get('error'):
            time.sleep(1);row=call(command)
        if row.get('error'):raise ContextError(str(row['error']))
        terminal=row.get('terminal');tab=row.get('tab');confirmed=row.get('pool_lease') or {}
        if (row.get('task')!=intent['task'] or row.get('repo')!=intent['repo'] or row.get('flat') is not True
                or not local_id(row.get('space'))
                or not isinstance(tab,str) or not tab or '/' in tab
                or not isinstance(terminal,str) or not re.fullmatch(r't[0-9a-z]+',terminal)):
            raise ContextError('Backend did not confirm the pinned checkout and exact local terminal.')
        if allocation:
            fresh=row.get('folder')
            if (not isinstance(fresh,str) or not Path(fresh).is_absolute()
                    or not all(isinstance(confirmed.get(k),str) and confirmed[k] for k in ('id','holder'))):
                raise ContextError('Backend did not confirm the allocated checkout lease.')
            current=identity(fresh)
            if current.get('main') is not False or any(current.get(k)!=row.get(k) for k in ('folder','repo','gitdir')):
                raise ContextError('The allocated checkout does not match the saved repository.')
            intent.update(space=row['space'],folder=fresh,cwd=fresh,gitdir=row['gitdir'],pool_lease=confirmed)
        elif (any(row.get(k)!=intent[k] for k in ('space','folder','gitdir'))
                or any(confirmed.get(k)!=lease[k] for k in ('id','holder'))):
            raise ContextError('Backend did not confirm the pinned checkout and exact local terminal.')
    except ContextError as e:
        raise ContextError(f'{e} Inspect request {intent["tab_request_id"]} before retrying.') from e
    intent.update(phase='launched',tab=tab,terminal=terminal);path.write_text(json.dumps(intent,indent=2))
    if intent.get('started'):
        stamp_terminal(terminal,intent)
    if emit:print(terminal)
    return terminal


def launch_labels(intent):
    return ['cli.started='+str(intent['started']),'cli.promote='+intent.get('promote','')]


def stamp_terminal(address,intent):
    # The job already succeeded. A missing sidebar hint must never trigger a retry.
    try:
        subprocess.run(['hc','label',address,'orchestration.task='+intent['task'],*launch_labels(intent)],stdout=subprocess.DEVNULL,check=True,timeout=5)
    except (OSError,subprocess.SubprocessError):
        print('Could not update sidebar order for '+address,file=sys.stderr)


def finish(result,console):
    if not console:
        print(json.dumps(result))
        return
    address=result.get('attach')
    if not address:
        if result['flat']:
            address=open_flat_tab(result['intent'],[os.environ.get('SHELL') or '/bin/sh','-l'],emit=False)
        else:
            labels=['herdr.space='+result['space'],'herdr.tab='+result['tab'],'orchestration.task='+result['task'],
                    'session.title='+result['title'],*launch_labels(result)]
            address=call(['hc','run','--bg','--json','--no-parent','--outlive-parent','--keep','--cwd',result['cwd'],
                          *[arg for pair in labels for arg in ('--label',pair)]])['address']
    if not local_id(address) or address.startswith('-'):raise ContextError('Invalid terminal address.')
    os.execvp('hc',['hc','attach',address])


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--cwd');p.add_argument('--tool');p.add_argument('--console',action='store_true')
    p.add_argument('--current-space');p.add_argument('--current-task');p.add_argument('--title');p.add_argument('--task');p.add_argument('--new-task')
    p.add_argument('--interactive',action='store_true')
    p.add_argument('--allow-attach',action='store_true');p.add_argument('--current-terminal')
    a=p.parse_args()
    if a.console:
        if not (os.isatty(0) and os.isatty(1)):os.execvp('hc',['hc'])
        a.interactive=a.allow_attach=True
        a.tool='shell'
        a.cwd=os.getcwd()
        a.current_terminal=os.environ.get('HC_TERMINAL_ID')
        if a.current_terminal:
            labels=call(['hc','get',a.current_terminal,'--json']).get('labels') or {}
            a.current_space=labels.get('herdr.space')
            a.current_task=labels.get('orchestration.task')
    if not a.cwd or not a.tool:p.error('Supply --tool and --cwd or --console')
    if a.task and a.new_task:raise ContextError('Choose --herdr-task OR --herdr-new-task.')
    cwd=str(Path(a.cwd).resolve(strict=True));info=identity(cwd)
    context=(None,None) if a.new_task else (a.current_space,a.current_task)
    state=call(['herdr-task','snapshot'])
    if (a.interactive and not any((a.task,a.title,a.new_task,a.current_task))
            and a.current_space and not space_owner(state,a.current_space)):
        # Old unregistered shells may browse, but never silently adopt their Space.
        context=(None,None)
    allocation = None
    conflict_choice = False
    try:
        route=plan_context(state,info,a.task,*context)
    except CheckoutConflict as conflict:
        if not a.interactive or not conflict.destination:
            raise
        # A shell that cd'ed into an assigned checkout starts at its owner's
        # sessions. Allocating a worktree always requires an explicit choice.
        conflict_choice=bool(a.task or a.title or not a.allow_attach)
        allocate=False
        if conflict_choice:
            pool=call(['herdr-task','suggest-worktree','--repo',info['folder']])
            allocate=choose_checkout_conflict(conflict.owner,conflict.destination,pool.get('pool')=='treehouse')=='allocate'
        if allocate:
            allocation=call(['herdr-task','resolve-directory','--repo',info['repo']])
            if allocation.get('main') is not True or allocation.get('repo')!=info['repo'] or not Path(allocation['folder']).is_absolute():
                raise ContextError('Could not verify the repository for a new Treehouse checkout.')
            destination=conflict.destination
            route={'task':destination['id'],'space':task_space(destination),'task_name':destination['name']}
        else:
            route=conflict.owner
            context=(None,None)  # The user selected this checkout’s owner explicitly.
    if route.get('task') and a.new_task:
        raise ContextError(f'This checkout already belongs to {label(route["task_name"])}. '
                           'Open a session there or choose its main repository for the new task.')
    new_name=a.new_task;unsorted=False;launch=uuid.uuid4().hex
    title=a.title
    promote=False
    if a.interactive and not conflict_choice and not any((a.task,a.new_task,a.title)):
        spaces,terminals=open_spaces(),local_terminals()
        try:
            from herdr_tui import fullscreen
        except ImportError:
            from contextlib import nullcontext as fullscreen
        with fullscreen() as ui:
            picked=pick_flow(state,info,route,a,cwd,spaces,terminals,ui)
        if picked.get('attach'):return finish(picked,a.console)
        title=picked['title']
        chosen=str(Path(picked['cwd']).resolve(strict=True))
        if chosen!=picked['cwd'] or not Path(chosen).is_dir():
            raise ContextError('Selected directory moved or is unavailable. Reopen the picker.')
        selected_info=identity(chosen)
        if chosen==cwd and selected_info!=info:
            raise ContextError('The current checkout changed. Reopen the picker.')
        if chosen!=cwd or picked['task']!=route.get('task'):
            context=(None,None)
        cwd,info=chosen,selected_info
        # Reusing a legacy child after cd would file a new repository under
        # that child. Keep only a current, matching physical destination.
        if picked['task'] and not route.get('assigned_checkout') and context[0]:
            base=state['tasks'][picked['task']]
            if context[0]!=task_space(base) and base['folder']!=info['folder']:
                context=(None,None)
        route=plan_context(state,info,picked['task'],*context)
        if not picked['task']:
            if route.get('task'):raise ContextError('This directory is already assigned. Reopen the picker.')
            new_name=title or 'Unsorted'
            unsorted=not title
        if not title:
            title=f"{a.tool} · {label(Path(cwd).name[:110]) or '/'} · {time.strftime('%H:%M:%S')}"
    if not route.get('task') and not new_name:
        if len(route.get('candidates',[]))>1:
            raise ContextError('Multiple matching tasks; choose an explicit --herdr-task or --herdr-new-task.')
        new_name='Unsorted';unsorted=True
    title=session_title(title or (new_name if new_name and not unsorted else launch[:8]))
    # Validate the title before creating any task, reservation or native Space.
    intent_dir=Path.home()/'.local/state/herdr-agent-launches'
    intent_dir.mkdir(parents=True,exist_ok=True,mode=0o700)
    intent_path=intent_dir/(launch+'.json')
    intent={'cwd':cwd,'title':title,'tool':a.tool,'launch':launch,'phase':'resolving'}
    def save():
        fd=os.open(intent_path,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
        with os.fdopen(fd,'w') as f:json.dump(intent,f,indent=2)
    def managed_repo():
        hint=call(['herdr-task','suggest-worktree','--repo',info['folder'],'--probe-slot'])
        if hint.get('pool')=='treehouse':
            slot=hint.get('slot')
            if not slot:
                raise ContextError(f"{info['folder']} is not registered in the Treehouse pool. Import this checkout or enter a pooled worktree.")
            if slot.get('reserved') or slot.get('status') not in ('leased','available','in-use',"you're here"):
                raise ContextError('Treehouse has reserved this checkout or cannot verify it for launch.')
            if not slot.get('leased') and not (slot.get('status')=='in-use' and os.environ.get('TREEHOUSE_DIR')
                                               and Path(os.environ['TREEHOUSE_DIR']).resolve()==Path(info['folder'])):
                raise ContextError('This Treehouse checkout has no active lease. Enter it through Treehouse first.')
            return True
        if hint.get('pool') in (None,'git') and hint.get('folder') and hint.get('branch'):return False
        raise ContextError('Unknown checkout backend; no fallback assignment was made.')

    def use_managed(task, space):
        intent.update(task=task,space=space,folder=info['folder'],repo=info['repo'],gitdir=info['gitdir']);save()
        row=call(['herdr-task','use-worktree','--task',task,'--folder',info['folder']])
        lease=row.get('pool_lease') or {}
        if (row.get('flat') is not True or row.get('task')!=task or not space or '/' in space or row.get('space')!=space
                or not all(isinstance(lease.get(k),str) and lease[k] for k in ('id','holder'))
                or any(row.get(k)!=info[k] for k in ('folder','repo','gitdir'))):
            raise ContextError('The checkout backend did not confirm the exact Treehouse destination.')
        return {'space':row['space'],'lease':row['pool_lease']}

    if allocation:
        intent.update(flat=True,allocate=allocation['folder'],repo=allocation['repo'],tab_request_id='cli-tab-'+launch)
    elif new_name:
        # A fallback is execution-host + canonical checkout/directory scoped, never global.
        key=hashlib.sha256(json.dumps(info,sort_keys=True).encode()).hexdigest()[:24]
        request='cli-unsorted-v1-'+key if unsorted else 'cli-task-'+launch
        intent.update(request_id=request,new_task=new_name);save()
        managed=info['main'] is False and managed_repo()
        root=call(['herdr-task','resolve-directory','--repo',info['repo']]) if managed else info
        argv=['herdr-task','create','--empty','--folder',root['folder'],'--name',session_title(new_name),'--request-id',request]
        if not unsorted or (a.interactive and a.current_space and not context[0]):argv.append('--new-task')
        if managed or info['main'] is not False:argv.append('--directory')
        existing=next((t for t in state['tasks'].values() if t.get('request_id')==request),None)
        promote=not existing or existing['id'] not in open_spaces()
        result=call(argv);route={'task':result['id'],'space':result['space'],'task_name':result['name']}
        if not local_id(route['task']) or not local_id(route['space']):
            raise ContextError('Backend did not return an exact local destination; inspect the saved create request.')
        if managed:route.update(use_managed(route['task'],route['space']))
    else:
        # Recheck ownership after prompts; assignment races must never be bypassed.
        current_state=call(['herdr-task','snapshot'])
        if identity(cwd)!=info:raise ContextError('The selected checkout changed. Reopen the picker.')
        refreshed=plan_context(current_state,info,route['task'],*context)
        if any(route.get(k)!=refreshed.get(k) for k in ('task','space','lease','attach','probe_pool','managed_space','placement_folder')):
            raise ContextError('The selected destination or lease changed while choosing a session; open the picker again.')
        route=refreshed
        if route.get('placement_folder'):
            verify_placement(route)
        elif route.get('probe_pool') and managed_repo():
            if route['space']!=route['managed_space']:
                raise ContextError('The exact native Space is not the task’s Treehouse destination; adopt from that destination explicitly.')
            route.update(use_managed(route['task'],route['space']))
        elif route.get('attach'):
            request='cli-attach-'+launch;intent.update(request_id=request,task=route['task']);save()
            result=call(['herdr-task','attach','--empty','--task',route['task'],'--folder',info['folder'],'--request-id',request])
            if not local_id(result.get('space')) or result.get('task')!=route['task'] or any(
                    result.get(k)!=info[k] for k in ('folder','repo','gitdir')):
                raise ContextError('Backend did not confirm the legacy assignment; inspect the saved attach request.')
            route['space']=result['space']
        elif not route.get('lease') and route['space']==route['task'] and current_state['tasks'][route['task']].get('main') is not False:
            promote=route['task'] not in open_spaces()
            call(['herdr-task','ensure-root','--task',route['task']])
    if route.get('lease'):
        intent.update(flat=True,folder=info['folder'],repo=info['repo'],gitdir=info['gitdir'],
                      pool_lease=route['lease'],tab_request_id='cli-tab-'+launch)
    elif not allocation:intent.update(flat=False,tab='tb-cli-'+launch)
    if promote:intent['promote']=route['task']
    intent.update(task=route['task'],space=route['space'],phase='resolved',started=time.time_ns()//1_000_000);save()
    finish({**intent,'task_name':route['task_name'],'intent':str(intent_path)},a.console)


if __name__=='__main__':
    try:
        if sys.argv[1:2]==['--open-flat-tab'] and len(sys.argv)>=4:open_flat_tab(sys.argv[2],sys.argv[3:])
        else:main()
    except (Cancelled,KeyboardInterrupt):sys.exit(130)
    except (ContextError,OSError,subprocess.TimeoutExpired,ValueError,KeyError) as e:
        print('herdr-agent: '+str(e),file=sys.stderr);sys.exit(2)
