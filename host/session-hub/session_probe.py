#!/usr/bin/env python3
"""Read exact native session metadata; never inspect environment values; title mode returns only a capped UI label.

--hook TOOL accepts a SessionStart JSON on stdin and labels this HC terminal.
--verify ADDRESS resolves current foreground authority, ignoring cached IDs.
With --id ID, it also checks whether Codex still has the requested session open.
--probe ADDRESS prints tool/nativeId discovered from exact launch args, hook record,
labels or process-owned open session files. No cwd/title/mtime matching is used.
--summary TOOL --id ID returns a bounded, privacy-filtered native history excerpt.
"""
import argparse,json,os,re,subprocess,sys
from pathlib import Path

TOOLS={'codex','claude','nclaude','pi','opencode'}
UUID=re.compile(r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}')
def valid_id(value):
 return isinstance(value,str) and bool(re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.:-]{5,160}',value))
def exact_cli_id(tool,value):
 return valid_id(value) and (bool(UUID.fullmatch(value)) if tool in {'codex','claude','nclaude','pi'} else value.startswith('ses_'))
def unique_id(ids):
 values={x for x in ids if valid_id(x)}
 return next(iter(values)) if len(values)==1 else None

def from_argv(argv):
 tool=None;start=0
 for i,item in enumerate(argv):
  name=Path(item).name.lower()
  if name in TOOLS or name=='nclaude': tool=name;start=i+1;break
 if not tool:return None,None
 if start>=2 and Path(argv[start-2]).name in {'herdr-agent','herdr-agent.sh'}:
  # The adapter consumes these option/value pairs before passing native arguments.
  while start<len(argv) and argv[start] in {'--herdr-title','--herdr-task','--herdr-new-task','--herdr-model'}:
   start+=2
 rest=argv[start:]
 for i,item in enumerate(rest):
  key,sep,value=item.partition('=')
  if key in {'--resume','--session','--session-id','-r','-s'}:
   candidate=value if sep else rest[i+1] if i+1<len(rest) else None
   if exact_cli_id(tool,candidate):return tool,candidate
  if tool=='codex' and item=='resume' and i+1<len(rest) and exact_cli_id(tool,rest[i+1]):return tool,rest[i+1]
 return tool,None

def header_id(path):
 try:
  with open(path,encoding='utf-8') as f: row=json.loads(f.readline(65536))
  if row.get('type')=='session_meta': row=row.get('payload',{})
  value=row.get('id') or row.get('session_id')
  return value if valid_id(value) else None
 except (OSError,ValueError,AttributeError):return None

def codex_main_id(path):
 try:
  with open(path,encoding='utf-8') as f: row=json.loads(f.readline(65536))
  payload=row.get('payload',{})
  value=payload.get('id')
  return value if row.get('type')=='session_meta' and payload.get('source') in ('cli','vscode') and valid_id(value) else None
 except (OSError,ValueError,AttributeError):return None

def process_start_identity(pid):
 try:
  if sys.platform.startswith('linux'):
   return Path(f'/proc/{int(pid)}/stat').read_text().rsplit(')',1)[1].split()[19]
  if sys.platform=='darwin':
   r=subprocess.run(['ps','-p',str(int(pid)),'-o','lstart='],capture_output=True,text=True,timeout=3,check=False,env={'PATH':os.defpath,'LC_ALL':'C','TZ':'UTC'})
   return r.stdout.strip() or None
 except (OSError,ValueError,IndexError,subprocess.TimeoutExpired):pass
 return None

def claude_pid_id(pid,root=None):
 if not isinstance(pid,int) or pid<=0:return None
 path=(root or Path.home()/'.claude/sessions')/f'{pid}.json'
 try:
  with path.open() as f: data=json.loads(f.read(65536))
  value=data.get('sessionId')
  birth=process_start_identity(pid)
  return value if data.get('pid')==pid and valid_id(value) and birth and data.get('procStart')==birth else None
 except (OSError,ValueError,AttributeError):return None

def hook_record(payload,tool,terminal):
 value=next((payload.get(k) for k in ['session_id','session-id','sessionId','thread_id','threadId'] if valid_id(payload.get(k))),None)
 return {'version':1,'terminal':terminal,'tool':tool,'nativeId':value}

def run(args):
 return subprocess.run(args,capture_output=True,text=True,timeout=8,check=False)

def record_path(address):
 if not re.fullmatch(r'[A-Za-z0-9_-]+',address):raise ValueError('invalid terminal address')
 return Path.home()/'.config/herdr-core/native-sessions'/f'{address}.json'

def process_table():
 rows={}
 for line in run(['ps','-axo','pid=,ppid=,comm=']).stdout.splitlines():
  fields=line.strip().split(None,2)
  if len(fields)==3 and fields[0].isdigit() and fields[1].isdigit():rows[int(fields[0])]=(int(fields[1]),fields[2])
 return rows

def owns_hook_process(owner,parent,tool,rows):
 """Only the owning agent may report. Shells do not hide a nested agent boundary."""
 if owner not in rows:return False
 owner_exe=rows[owner][1];chain=[];seen=set();at=parent
 while at in rows and at not in seen:
  seen.add(at);chain.append(at)
  if at==owner:break
  at=rows[at][0]
 if not chain or chain[-1]!=owner:return False
 def is_agent(pid):
  exe=rows[pid][1];name=Path(exe).name.lower()
  return pid==owner or exe==owner_exe or name in TOOLS or name in {'nclaude','claude-code'} or bool(re.search(r'/claude/versions/[^/]+$',exe)) or (tool=='pi' and name in {'node','nodejs','bun'})
 boundary=next((pid for pid in chain if is_agent(pid)),None)
 if boundary==owner:return True
 # Official Codex npm launcher stays as a Node shim while its native child runs.
 # Accept that one boundary, but reject codex exec/fork children below the native owner.
 if tool=='codex' and Path(owner_exe).name.lower() in {'node','nodejs'} and boundary is not None and Path(rows[boundary][1]).name.lower()=='codex':
  between=chain[chain.index(boundary)+1:-1]
  return not any(is_agent(pid) for pid in between)
 return False

def verified_hook_owner(tool,address):
 if not address or not re.fullmatch(r'[A-Za-z0-9_-]+',address):return None
 try:
  data=json.loads(run([os.environ.get('HERDR_HC_BIN','hc'),'get',address,'--json']).stdout)
  labels=data.get('labels',{});owner=int(labels.get('agent.pid') or 0)
  inherited=int(os.environ.get('HERDR_AGENT_PID') or 0)
  owner_tool=labels.get('agent.tool')
  same=tool==owner_tool or {tool,owner_tool}=={'claude','nclaude'}
  if owner<=0 or (inherited and owner!=inherited) or not same:return None
  if not owns_hook_process(owner,os.getppid(),owner_tool,process_table()):return None
  return owner_tool
 except (OSError,ValueError,TypeError,subprocess.TimeoutExpired):return None

def save_hook(payload,tool,address):
 if not address or tool not in TOOLS:return
 owner_tool=verified_hook_owner(tool,address)
 if not owner_tool:return
 tool=owner_tool
 record=hook_record(payload,tool,address)
 metadata=json.loads(run([os.environ.get('HERDR_HC_BIN','hc'),'get',address,'--json']).stdout)
 labels=metadata.get('labels',{});owner_pid=int(labels.get('agent.pid') or 0)
 owner_birth=process_start_identity(owner_pid)
 if owner_pid<=0 or not owner_birth:return
 if verified_hook_owner(tool,address)!=owner_tool:return
 record.update({'version':2,'ownerPid':owner_pid,'ownerBirth':owner_birth,'generation':labels.get('agent.launch')})
 if not record['nativeId']:return
 path=record_path(address);path.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
 temp=path.with_suffix('.tmp-'+str(os.getpid()))
 fd=os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
 with os.fdopen(fd,'w') as f:json.dump(record,f)
 os.replace(temp,path)
 hc=os.environ.get('HERDR_HC_BIN','hc')
 run([hc,'label',address,'native.session='+record['nativeId'],'agent.tool='+tool])

def descendants(pid):
 if not pid:return []
 rows=run(['ps','-axo','pid=,ppid=']).stdout.splitlines();children={}
 for row in rows:
  fields=row.split()
  if len(fields)==2:children.setdefault(int(fields[1]),[]).append(int(fields[0]))
 found={int(pid)};pending=[int(pid)]
 while pending:
  for child in children.get(pending.pop(),[]):
   if child not in found:found.add(child);pending.append(child)
 return sorted(found)

def owned_open_ids(pid,tool):
 roots={'codex':Path.home()/'.codex/sessions','claude':Path.home()/'.claude/projects','nclaude':Path.home()/'.claude/projects','pi':Path.home()/'.pi/agent/sessions'}
 root=roots.get(tool)
 if not root:return []
 try:
  # Codex owns its rollout writers in the foreground app-server process.
  # Short-lived tool descendants make a multi-PID lsof fail during normal work.
  pids=[pid] if pid and tool=='codex' else descendants(pid)
  if not pids:return None
  result=run(['lsof','-Fn','-p',','.join(map(str,pids))])
 except (OSError,subprocess.TimeoutExpired):return None
 if result.returncode!=0:return None
 ids=[]
 for row in result.stdout.splitlines():
  if not row.startswith('n'):continue
  path=Path(row[1:])
  if path.suffix!='.jsonl' or not path.is_relative_to(root):continue
  value=codex_main_id(path) if tool=='codex' else (path.stem if tool in {'claude','nclaude'} and UUID.fullmatch(path.stem) else header_id(path))
  if value:ids.append(value)
 return ids

def owned_hook_id(address,pid,tool,labels):
 """Match a native event to the live owner of the current foreground agent."""
 try:
  saved=json.loads(record_path(address).read_text())
  owner=saved.get('ownerPid')
  generation=labels.get('agent.launch')
  if saved.get('version')!=2 or saved.get('terminal')!=address or saved.get('tool')!=tool:return None
  if not isinstance(owner,int) or owner<=0 or not pid or labels.get('agent.tool')!=tool:return None
  if str(owner)!=str(labels.get('agent.pid')) or not generation or saved.get('generation')!=generation:return None
  if owner!=pid:
   if tool!='codex':return None
   # The npm shim stays alive as the direct parent of the native Codex process.
   rows=process_table()
   parent,exe=rows.get(pid,(None,''))
   shim=Path(rows.get(owner,(None,''))[1]).name.lower()
   if parent!=owner or Path(exe).name.lower()!='codex' or shim not in {'node','nodejs'}:return None
  birth=process_start_identity(owner)
  value=saved.get('nativeId')
  return value if birth and saved.get('ownerBirth')==birth and exact_cli_id(tool,value) else None
 except (OSError,ValueError,AttributeError,subprocess.TimeoutExpired):return None

def probe(address,verify=False,requested_id=None):
 data=json.loads(run(['hc','get',address,'--json']).stdout)
 launch_tool,launch_id=from_argv(data.get('argv',[]));labels=data.get('labels',{})
 foreground=data.get('foreground') or {}
 current_tool,current_id=from_argv(foreground.get('argv',[]))
 tool=labels.get('agent.tool') or ('nclaude' if launch_tool=='nclaude' and current_tool=='claude' else current_tool or launch_tool)
 same_tool=current_tool is None or current_tool==launch_tool or {current_tool,launch_tool}=={'claude','nclaude'}
 explicit=current_id or (launch_id if same_tool else None)
 pid=foreground.get('pid') or data.get('pid')
 if verify:
  # Current foreground authority only: launch args may reference a conversation
  # that /new has since replaced, and inherited hooks may have poisoned labels.
  tool=('nclaude' if current_tool=='claude' and launch_tool=='nclaude' else current_tool)
  if data.get('state')!='live' or tool not in TOOLS:return {'tool':None,'nativeId':None,'source':'unavailable'}
  if tool in {'claude','nclaude'}:
   value=claude_pid_id(pid)
   return {'tool':tool,'nativeId':value,'source':'pid-index' if value else 'unavailable'}
  hook_id=owned_hook_id(address,foreground.get('pid'),tool,labels) if tool in {'codex','pi'} else None
  check_requested=tool=='codex' and exact_cli_id(tool,requested_id) and requested_id!=hook_id
  # Codex can keep multiple rollout files open. SessionStart identifies the
  # foreground conversation, but any open copy of the requested ID can still
  # be a writer and must prevent launching a second terminal for it.
  open_ids=owned_open_ids(foreground.get('pid'),tool) if check_requested or (not hook_id and tool!='pi') else []
  value=hook_id or unique_id(open_ids or [])
  result={'tool':tool,'nativeId':value,'source':'owned-native-event' if hook_id else 'open-file' if value else 'unavailable'}
  if check_requested:
   starting_resume=not hook_id and current_id==requested_id
   result['holdsRequestedId']=True if starting_resume else requested_id in open_ids if open_ids is not None else None
  return result
 if tool not in TOOLS:return {'tool':None,'nativeId':None,'source':'unavailable'}
 # SessionStart labels are authoritative after a native /new or /resume.
 if valid_id(labels.get('native.session')):return {'tool':tool,'nativeId':labels['native.session'],'source':'label'}
 try:
  saved=json.loads(record_path(address).read_text())
  if saved.get('generation') and saved.get('generation')==labels.get('agent.launch') and saved.get('tool')==tool and valid_id(saved.get('nativeId')):return {'tool':tool,'nativeId':saved['nativeId'],'source':'hook'}
 except (OSError,ValueError):pass
 if explicit:return {'tool':tool,'nativeId':explicit,'source':'argv'}
 if tool in {'claude','nclaude'}:
  value=claude_pid_id(pid)
  if value:return {'tool':tool,'nativeId':value,'source':'pid-index'}
 value=unique_id(owned_open_ids(pid,tool) or [])
 return {'tool':tool,'nativeId':value,'source':'open-file' if value else 'unavailable'}

def compact_title(value):
 """A small UI label only, never a dump of native messages or harness text."""
 if not isinstance(value,str):return None
 text=re.sub(r'<environment_context\b[^>]*>[\s\S]*?</environment_context>','',value,flags=re.I).strip()
 if not text or re.match(r'(?:#\s*(?:AGENTS\.md|Instructions)|<[^>]+>|Caveat:|The user provided the following instructions|You are (?:Codex|Claude)|/\w)',text,re.I):return None
 if re.search(r'\b(?:sk-[A-Za-z0-9_-]{10,}|[A-Za-z_]*(?:api[_ -]?key|token|password|secret)\s*[:=])',text,re.I):return None
 if re.match(r'^(?:new|untitled)\s+(?:session|chat)(?:\s*[-·:]|$)',text,re.I):return None
 text=' '.join(re.sub(r'[\x00-\x1f\x7f]',' ',text).split())
 if not text:return None
 words=text.split();selected=[]
 for word in words[:5]:
  if selected and len(' '.join(selected+[word]))>32:break
  selected.append(word[:32])
 short=' '.join(selected);clipped=len(selected)<len(words) or len(text)>32
 return short[:31].rstrip(' ,;:-')+'…' if clipped else short

def title_rows(path):
 """Bounded reads only inside the already-identified native session."""
 try:
  with path.open(encoding='utf-8') as stream:
   consumed=0
   for _ in range(20000):
    line=stream.readline(262145)
    if not line:return
    consumed+=len(line)
    if len(line)>262144 or consumed>8*1024*1024:return
    try:row=json.loads(line)
    except ValueError:continue
    if isinstance(row,dict):yield row
 except OSError:return

def content_text(content):
 if isinstance(content,str):return content
 if isinstance(content,list):return '\n'.join(x.get('text','') for x in content if isinstance(x,dict) and x.get('type') in ('text','input_text') and isinstance(x.get('text'),str))
 return ''

def sqlite_title(path,query,params):
 import sqlite3
 try:
  if not path.is_file():return None
  with sqlite3.connect(path.resolve().as_uri()+'?mode=ro',uri=True,timeout=1) as connection:
   row=connection.execute(query,params).fetchone()
   return row
 except (OSError,sqlite3.Error):return None

def native_title(tool,native_id,home=None):
 """Use exact native identity only. Never infer identity from cwd/title/newest."""
 result={'title':None,'source':'unavailable'}
 if tool not in TOOLS or not exact_cli_id(tool,native_id):return result
 home=home or Path.home();root=home/'.codex' if tool=='codex' else home/'.claude/projects' if tool in ('claude','nclaude') else home/'.pi/agent/sessions'
 def found(value,source):
  title=compact_title(value)
  return {'title':title,'source':source} if title else None
 if tool=='codex':
  # This exact installed schema separates real user activity from startup context.
  for db in sorted(root.glob('state_*.sqlite'),reverse=True):
   row=sqlite_title(db,'SELECT name,title,first_user_message,has_user_event FROM threads WHERE id=?',(native_id,))
   if row and row[3]:
    for value,source in [(row[0],'native-name'),(row[1],'native-title'),(row[2],'first-user')]:
     value=found(value,source)
     if value:return value
  for path in root.glob(f'sessions/**/rollout-*{native_id}.jsonl'):
   if codex_main_id(path)!=native_id:continue
   for row in title_rows(path):
    payload=row.get('payload',{})
    if row.get('type')=='event_msg' and payload.get('type')=='user_message':
     value=found(payload.get('message'),'first-user')
     if value:return value
 elif tool in ('claude','nclaude'):
  # Exact filename + row sessionId for native title entries; no sibling inference.
  first=None;title=None
  for path in root.glob(f'*/{native_id}.jsonl'):
   if not path.resolve().is_relative_to(root.resolve()):continue
   for row in title_rows(path):
    if row.get('sessionId') not in (None,native_id) or row.get('isSidechain'):continue
    if row.get('type')=='custom-title':title=found(row.get('customTitle'),'native-title') or title
    message=row.get('message',{})
    if not first and row.get('type')=='user' and message.get('role')=='user' and not row.get('isMeta'):
     first=found(content_text(message.get('content')),'first-user')
  if title:return title
  if first:return first
 elif tool=='pi':
  first=None;title=None
  for path in root.glob(f'**/*_{native_id}.jsonl'):
   if not path.resolve().is_relative_to(root.resolve()) or header_id(path)!=native_id:continue
   for row in title_rows(path):
    if row.get('type')=='session_info':title=found(row.get('name'),'native-name') or title
    message=row.get('message',{})
    if not first and row.get('type')=='message' and message.get('role')=='user':first=found(content_text(message.get('content')),'first-user')
  if title:return title
  if first:return first
 elif tool=='opencode':
  row=sqlite_title(home/'.local/share/opencode/opencode.db','SELECT title FROM session WHERE id=?',(native_id,))
  if row:
   value=found(row[0],'native-title')
   if value:return value
 return result


SUMMARY_HEAD_BYTES=1024*1024
SUMMARY_TAIL_BYTES=4*1024*1024
SUMMARY_MAX_LINE=262144

def history_rows(path):
 """Read bounded head and tail chunks; never follow a partial oversized line."""
 try:
  with path.open('rb') as stream:
   stream.seek(0,2);size=stream.tell();head_size=min(size,SUMMARY_HEAD_BYTES)
   stream.seek(0);head=stream.read(head_size);chunks=[(head,False,size>head_size)]
   if size>head_size:
    stream.seek(max(head_size,size-SUMMARY_TAIL_BYTES));chunks.append((stream.read(SUMMARY_TAIL_BYTES),True,False))
 except OSError:return
 for data,is_tail,drop_last in chunks:
  lines=data.split(b'\n')
  if is_tail:lines=lines[1:]
  if drop_last and not data.endswith(b'\n'):lines=lines[:-1]
  if size>head_size:lines=lines[-20000:] if is_tail else lines[:10000]
  for line in lines:
   if len(line)>SUMMARY_MAX_LINE:continue
   try:row=json.loads(line)
   except (ValueError,UnicodeDecodeError):continue
   if isinstance(row,dict):yield row


def history_text(value):
 """Keep human prose, exclude harness envelopes and redact common secrets."""
 if not isinstance(value,str):return None
 text=value
 for tag in ('environment_context','user_instructions','developer_instructions','system-reminder',
             'command-message','command-name','command-args','local-command-stdout','local-command-stderr',
             'permissions instructions','turn_context','tool_result','tool-use-result'):
  text=re.sub(r'<'+re.escape(tag)+r'\b[^>]*>[\s\S]*?</'+re.escape(tag)+r'\s*>',' ',text,flags=re.I)
 text=re.sub(r'<hc\b[^>]*>[\s\S]*?</hc\s*>',' ',text,flags=re.I)
 if re.search(r'</?hc\b',text,re.I):return None
 if re.match(r'^\s*<(?:environment_context|user_instructions|developer_instructions|system-reminder|permissions instructions)\b',text,re.I):return None
 text=re.sub(r'-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----','[redacted]',text)
 text=re.sub(r'\bBearer\s+[A-Za-z0-9._~+/=-]{8,}','Bearer [redacted]',text,flags=re.I)
 text=re.sub(r'\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b','[redacted]',text)
 text=re.sub(r'(?i)\b(?:api[_ -]?key|access[_ -]?token|auth[_ -]?token|client[_ -]?secret|token|password|passwd|secret)\s*[:=]\s*(?:"[^"]*"|\'[^\']*\'|[^\s,;]+)','[redacted]',text)
 text=re.sub(r'\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|glpat-[A-Za-z0-9_-]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b','[redacted]',text)
 text=re.sub(r'\b[A-Za-z0-9.!#$%&\'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b','[redacted]',text)
 text=re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]',' ',text)
 text=' '.join(re.sub(r'[\x00-\x1f\x7f]',' ',text).split())
 if not text:return None
 if re.match(r'(?:#\s*(?:AGENTS\.md|Instructions)|<[^>]+>|Caveat:|The user provided the following instructions|You are (?:Codex|Claude)|/\w)',text,re.I):return None
 return text


def assistant_text(content):
 if isinstance(content,str):return content
 if isinstance(content,list):return '\n'.join(x.get('text','') for x in content if isinstance(x,dict) and x.get('type') in ('text','output_text') and isinstance(x.get('text'),str))
 return ''


def has_tool_content(content):
 return isinstance(content,list) and any(isinstance(x,dict) and str(x.get('type','')).lower() in {'tool','toolcall','tool_call','tool_use','functioncall','function_call'} for x in content)


def substantive_result(value):
 text=history_text(value)
 if not text:return None
 if len(text)<240 and re.match(r"(?:i(?:'|’)ll\b|i will\b|let me\b|i(?:'|’)m going to\b|i am going to\b|i am (?:checking|inspecting|reading|running|searching|looking|working)\b|next,? i\b|now,? i\b|checking\b|inspecting\b|reading\b|running\b|searching\b|looking\b|working\b)",text,re.I):return None
 return text


def pi_active_branch(rows):
 """Follow the newest entry's parent chain when this Pi format has tree identity."""
 identified=[row for row in rows if isinstance(row.get('id'),str) and row.get('id') and 'parentId' in row]
 if not identified:return rows
 by_id={}
 for row in identified:
  if row['id'] in by_id:return []
  by_id[row['id']]=row
 branch=[];seen=set();at=identified[-1]['id']
 for _ in range(len(by_id)+1):
  if at is None:break
  if not isinstance(at,str) or at in seen:return []
  seen.add(at);row=by_id.get(at)
  if row is None:break
  branch.append(row);at=row.get('parentId')
 branch.reverse()
 return branch


def jsonl_history(tool,native_id,path):
 intent=None;latest=None
 rows=history_rows(path)
 if tool=='pi':rows=pi_active_branch(list(rows))
 for row in rows:
  if tool=='codex':
   payload=row.get('payload',{})
   if not isinstance(payload,dict):continue
   kind=payload.get('type');content=payload.get('content');role=payload.get('role')
   if row.get('type')=='event_msg':
    if kind=='user_message' and intent is None:intent=history_text(payload.get('message'))
    elif kind=='agent_message':latest=substantive_result(payload.get('message')) or latest
    continue
   if row.get('type')!='response_item' or kind!='message':continue
   if role=='user' and intent is None:intent=history_text(content_text(content))
   elif role=='assistant' and payload.get('phase') in (None,'final_answer') and not has_tool_content(content):
    latest=substantive_result(assistant_text(content)) or latest
   continue
  if tool in ('claude','nclaude') and row.get('sessionId')!=native_id:continue
  if tool=='pi' and row.get('sessionId') not in (None,native_id):continue
  if row.get('isSidechain') or row.get('isMeta'):continue
  message=row.get('message',{})
  if not isinstance(message,dict):continue
  role=message.get('role');content=message.get('content')
  if role=='user' and intent is None and not row.get('toolUseResult'):intent=history_text(content_text(content))
  elif role=='assistant' and not has_tool_content(content) and message.get('stopReason') not in ('toolUse','tool_use') and message.get('stop_reason') not in ('toolUse','tool_use'):
   latest=substantive_result(assistant_text(content)) or latest
 return intent,latest


def opencode_history(path,native_id):
 import sqlite3
 if not path.is_file():return None,None
 try:
  with sqlite3.connect(path.resolve().as_uri()+'?mode=ro',uri=True,timeout=1) as connection:
   required={'id','session_id','time_created','data'}
   for table in ('message','part'):
    columns={row[1] for row in connection.execute('PRAGMA table_info('+table+')')}
    if not required<=columns:return None,None
   def rows(role,descending):
    direction='DESC' if descending else 'ASC'
    tool_filter="AND NOT EXISTS (SELECT 1 FROM part t WHERE t.message_id=m.id AND t.session_id=m.session_id AND lower(json_extract(t.data,'$.type')) IN ('tool','toolcall','tool_call','tool_use','tool-invocation','function_call'))" if role=='assistant' else ''
    query="SELECT m.id,substr(CAST(json_extract(p.data,'$.text') AS TEXT),1,8192) FROM message m JOIN part p ON p.message_id=m.id AND p.session_id=m.session_id WHERE m.session_id=? AND json_extract(m.data,'$.role')=? AND json_extract(p.data,'$.type')='text' "+tool_filter+" ORDER BY m.time_created "+direction+",m.id "+direction+",p.time_created ASC,p.id ASC LIMIT 512"
    return connection.execute(query,(native_id,role)).fetchall()
   def grouped(rows):
    result=[];current=None;parts=[]
    for message_id,text in rows:
     if message_id!=current:
      if current is not None:result.append('\n'.join(parts))
      current=message_id;parts=[]
     if isinstance(text,str):parts.append(text)
    if current is not None:result.append('\n'.join(parts))
    return result
   intent=next((text for text in (history_text(value) for value in grouped(rows('user',False))) if text),None)
   latest=next((text for text in (substantive_result(value) for value in grouped(rows('assistant',True))) if text),None)
   return intent,latest
 except (OSError,sqlite3.Error,ValueError):return None,None


def summary_excerpt(text,limit):
 if len(text)<=limit:return text
 cut=text[:limit-1];space=cut.rfind(' ')
 if space>=limit//2:cut=cut[:space]
 return cut.rstrip(' ,;:-')+'…'


def compose_summary(intent,latest):
 if not intent and not latest:return {'summary':None,'source':'unavailable'}
 if intent and latest:text='Request: '+summary_excerpt(intent,360)+'\nLatest result: '+summary_excerpt(latest,510)
 elif intent:text='Request: '+summary_excerpt(intent,900-len('Request: '))
 else:text='Latest result: '+summary_excerpt(latest,900-len('Latest result: '))
 return {'summary':text,'source':'native-history'}


def codex_db_intent(home,native_id):
 for index,path in enumerate(sorted((home/'.codex').glob('state_*.sqlite'),reverse=True)):
  if index>=4:break
  row=sqlite_title(path,'SELECT first_user_message FROM threads WHERE id=? AND has_user_event=1',(native_id,))
  if row:
   intent=history_text(row[0])
   if intent:return intent
 return None


def native_summary(tool,native_id,home=None):
 """Best-effort host-native excerpt selected by exact session identity only."""
 unavailable={'summary':None,'source':'unavailable'}
 if tool not in TOOLS or not exact_cli_id(tool,native_id):return unavailable
 home=home or Path.home()
 if tool=='opencode':
  intent,latest=opencode_history(home/'.local/share/opencode/opencode.db',native_id)
  return compose_summary(intent,latest)
 root=home/'.codex' if tool=='codex' else home/'.claude/projects' if tool in ('claude','nclaude') else home/'.pi/agent/sessions'
 pattern=f'sessions/**/rollout-*{native_id}.jsonl' if tool=='codex' else f'*/{native_id}.jsonl' if tool in ('claude','nclaude') else f'**/*_{native_id}.jsonl'
 try:resolved_root=root.resolve()
 except OSError:return unavailable
 matches=[]
 # A hard candidate cap prevents a duplicated archive from becoming a bulk scan.
 for index,path in enumerate(root.glob(pattern)):
  if index>=8:return unavailable
  try:
   if not path.resolve().is_relative_to(resolved_root):continue
  except (OSError,RuntimeError):continue
  if tool=='codex' and codex_main_id(path)!=native_id:continue
  if tool=='pi' and header_id(path)!=native_id:continue
  matches.append(path)
  if len(matches)>1:return unavailable
 intent=latest=None
 if matches:intent,latest=jsonl_history(tool,native_id,matches[0])
 if tool=='codex' and not intent:intent=codex_db_intent(home,native_id)
 return compose_summary(intent,latest)


def main():
 ap=argparse.ArgumentParser(description=__doc__);mode=ap.add_mutually_exclusive_group(required=True)
 mode.add_argument('--hook',choices=sorted(TOOLS));mode.add_argument('--probe');mode.add_argument('--verify');mode.add_argument('--pi-session');mode.add_argument('--title',choices=sorted(TOOLS));mode.add_argument('--summary',choices=sorted(TOOLS));ap.add_argument('--id');args=ap.parse_args()
 if args.hook or args.pi_session:
  # Hooks must never print, block the harness, or leak their untrusted payload.
  try:
   payload={'session_id':args.pi_session} if args.pi_session else json.loads(sys.stdin.read(1048576))
   save_hook(payload,'pi' if args.pi_session else args.hook,os.environ.get('HC_TERMINAL_ID'))
  except Exception:pass
 else:
  try:result=native_title(args.title,args.id) if args.title else native_summary(args.summary,args.id) if args.summary else probe(args.verify or args.probe,verify=bool(args.verify),requested_id=args.id)
  except Exception:result={'summary':None,'source':'unavailable'} if args.summary else {'tool':None,'nativeId':None,'source':'unavailable'}
  print(json.dumps(result))
if __name__=='__main__':main()
