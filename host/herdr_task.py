#!/usr/bin/env python3
"""Cooperative Herdr task/worktree ownership and durable Git operations."""
import argparse
import contextlib
import fcntl
import hashlib
import io
import json
import os
import re
import shlex
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import uuid


WORKTREE_JOBS = {'open-worktree-tab', 'new-worktree', 'resume-worktree', 'prepare-close-worktree', 'finish-close-worktree', '_move-session', 'return-treehouse-worktree'}


class TaskError(Exception):
    def __init__(self, message, **context):
        super().__init__(message)
        self.context = context


def command(argv, cwd=None, timeout=30, input=None, env=None):
    try:
        if env is None and argv[0] == 'git':
            excluded={'GIT_DIR','GIT_WORK_TREE','GIT_COMMON_DIR','GIT_INDEX_FILE','GIT_OBJECT_DIRECTORY','GIT_PREFIX'}
            env={k:v for k,v in os.environ.items() if k not in excluded}
        r = subprocess.run(argv, cwd=cwd, input=input, capture_output=True, text=True, timeout=timeout, env=env)
    except (OSError, subprocess.TimeoutExpired) as e:
        raise TaskError(f'{argv[0]} unavailable or timed out; inspect before retrying') from e
    if r.returncode:
        reason = r.stdout.strip() if argv[:2] == ['treehouse', 'return'] and r.returncode == 4 else ''
        raise TaskError(f'{argv[0]} failed (exit {r.returncode}): {(r.stderr.strip() or reason)[:300]}', definite=True, exit_code=r.returncode)
    return r.stdout


def checkout(folder):
    p = str(Path(folder).expanduser().resolve(strict=True))
    top = str(Path(command(['git', '-C', p, 'rev-parse', '--show-toplevel']).removesuffix('\n')).resolve())
    common = str(Path(command(['git', '-C', top, 'rev-parse', '--path-format=absolute', '--git-common-dir']).removesuffix('\n')).resolve())
    gitdir = str(Path(command(['git', '-C', top, 'rev-parse', '--absolute-git-dir']).removesuffix('\n')).resolve())
    return {'folder': top, 'repo': common, 'gitdir': gitdir, 'main': common == gitdir}


def plain_directory(path):
    return {'folder': str(path), 'repo': None, 'gitdir': None, 'main': None}


def resolve_directory(folder, claims=(), *, exact=False):
    try:
        path = Path(folder).expanduser()
    except RuntimeError as error:
        raise TaskError('Use an absolute path or an existing home directory') from error
    if not path.is_absolute():
        raise TaskError('Use an absolute directory path')
    try:
        path = path.resolve(strict=True)
    except (OSError, ValueError, RuntimeError) as error:
        raise TaskError('Choose an existing, accessible directory on this host') from error
    if not path.is_dir() or not os.access(path, os.X_OK):
        raise TaskError('Choose an existing, accessible directory on this host')

    env = {key: value for key, value in os.environ.items() if not key.startswith('GIT_')}
    selected = None
    # Inspect all physical ancestors, even when the closest repository is standalone.
    for ancestor in (path, *path.parents):
        try:
            (ancestor / '.git').lstat()
        except FileNotFoundError:
            continue
        try:
            raw = command(['git', '--no-optional-locks', '-C', str(ancestor), '-c', 'core.fsmonitor=false',
                           'rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'],
                          env=env, timeout=4)
            top, gitdir, common = (Path(line).resolve(strict=True) for line in raw.removesuffix('\n').split('\n'))
        except (TaskError, OSError, ValueError, RuntimeError) as error:
            raise TaskError('Could not verify the Git directory. Choose a main checkout or an existing Space.') from error
        if gitdir != common:
            raise TaskError('This directory is inside a linked worktree. Open its existing Space or add it from a task.')
        if not path.is_relative_to(top):
            raise TaskError('This directory does not belong to the detected Git checkout')
        if selected is None:
            selected = {'folder': str(top), 'repo': str(common), 'gitdir': str(gitdir), 'main': True}
    for claim in claims:
        if path.is_relative_to(Path(claim['folder']).resolve()):
            raise TaskError('This directory is reserved by a task. Open its existing Space.')
    if selected and exact and str(path) != selected['folder']:
        selected.update(folder=str(path), checkout_root=selected['folder'])
    return selected or plain_directory(path)


def matches_checkout(folder, saved):
    if not folder or not saved.get('gitdir'):
        return False
    try:
        current = checkout(folder)
    except (TaskError, OSError):
        return False
    return (current['folder'] == saved.get('checkout_root', saved['folder'])
            and current['repo'] == saved.get('repo') and current['gitdir'] == saved['gitdir'])


def repository_main(repo, known=()):
    raw = command(['git', '--git-dir', repo, 'worktree', 'list', '--porcelain', '-z'])
    first = raw.split('\0', 1)[0]
    folders = ([first[9:]] if first.startswith('worktree ') else []) + list(known)
    if folders and Path(folders[0]).resolve() == Path(repo):
        # Separate Git metadata can lack a backlink to the primary checkout.
        with contextlib.suppress(TaskError):
            configured = command(['git', '--git-dir', repo, 'config', '--local', '--path', '--get', 'core.worktree']).removesuffix('\n')
            if configured:
                folders.append(str(Path(repo) / configured))
    for folder in folders:
        with contextlib.suppress(TaskError, OSError):
            main = checkout(folder)
            if main['main'] and main['repo'] == repo:
                return main
    raise TaskError('Git has no accessible main checkout for this repository')


def write_json(path, value):
    fd, tmp = tempfile.mkstemp(prefix='.state-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as f:
            json.dump(value, f, indent=2)
            f.write('\n')
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(tmp)


def protected_worktrees():
    return {str(Path(folder).expanduser().resolve())
            for folder in json.loads(os.environ.get('HERDR_PROTECTED_WORKTREES', '[]'))}


class Registry:
    def __init__(self, path=None):
        self.path = Path(path or os.environ.get('HERDR_TASK_STATE', Path.home() / '.local/state/herdr-tasks/state.json'))

    def __enter__(self):
        self.path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
        self.lock = open(self.path.with_suffix('.lock'), 'a+')
        try:
            os.chmod(self.lock.name, 0o600)
            self.acquire()
            self.load()
            return self
        except Exception:
            self.lock.close()
            raise

    def acquire(self):
        deadline = time.monotonic() + 25
        while True:
            try:
                fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return
            except BlockingIOError:
                if time.monotonic() > deadline:
                    raise TaskError('Task registry busy; try again')
                time.sleep(.025)

    def load(self):
        self.data = json.loads(self.path.read_text()) if self.path.exists() else {'version': 1, 'tasks': {}, 'checkouts': {}}
        if self.data.get('version') not in (1, 2, 3) or not isinstance(self.data.get('tasks'), dict) or not isinstance(self.data.get('checkouts'), dict):
            raise TaskError('Unsupported or invalid registry; preserve it and inspect manually')
        self.before = json.dumps(self.data, sort_keys=True)

    def require_version(self, version):
        self.data['version'] = max(self.data['version'], version)

    def save(self):
        write_json(self.path, self.data)
        self.before = json.dumps(self.data, sort_keys=True)

    def __exit__(self, kind, value, tb):
        try:
            if kind is None and json.dumps(self.data, sort_keys=True) != self.before:
                self.save()
        finally:
            self.lock.close()

    @contextlib.contextmanager
    def worktree_lease(self, folder):
        locks = self.path.parent / 'worktree-locks'
        locks.mkdir(mode=0o700, exist_ok=True)
        key = hashlib.sha256(os.fsencode(folder)).hexdigest()
        with (locks / key).open('a') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as exc:
                raise TaskError('A Git operation is already running for this worktree', waiting=True) from exc
            yield

    @contextlib.contextmanager
    def without_lock(self):
        if json.dumps(self.data, sort_keys=True) != self.before:
            self.save()
        fcntl.flock(self.lock, fcntl.LOCK_UN)
        try:
            yield
        finally:
            self.acquire()
            self.load()

    def task(self, ident):
        if ident not in self.data['tasks']:
            raise TaskError('Unknown task ID; use herdr-task snapshot')
        return self.data['tasks'][ident]

    def main_owner(self, space):
        return next((task for task in self.data['tasks'].values()
                     if task.get('main_space', {}).get('space') == space), None)

    def owns_flat_work(self, task):
        return (any(r['task'] == task for r in self.data.get('flat_adoptions', {}).values()) or
                any(r['task'] == task for r in self.data.get('flat_leases', {}).values()) or
                any(r['intent']['task'] == task and not r.get('released') for r in self.data.get('flat_requests', {}).values()))

    def protect_main_binding(self, task):
        if self.owns_flat_work(task['id']):
            raise TaskError('Resolve outstanding Treehouse leases/requests before changing task ownership')
        alias = task.get('main_space')
        if not alias:
            return
        sid = alias['space']
        if alias['phase'] != 'ready':
            raise TaskError('Main Space is pending; retry ensure-main before changing ownership', space=sid)
        if (any(row['space'] == sid for row in self.data.get('observed', {}).values())
                or any(live_space_details(sid))
                or has_task_root(read_app_layout()[1]['spaces'], {'id': sid, 'folder': alias['folder']})):
            raise TaskError('The task Main Space still exists; close it before changing ownership', space=sid)

    def ensure_main(self, ident):
        task = self.task(ident)
        if task.get('main') is not False or not task.get('repo'):
            raise TaskError('This task already uses its own directory or main checkout')
        if task.get('launch', {}).get('phase') not in (None, 'ready'):
            raise TaskError('Resolve the existing task launch before opening Main')
        alias = task.get('main_space')
        records = (*self.data['tasks'].values(), *self.data.get('observed', {}).values())
        known = [row['folder'] for row in records if row.get('repo') == task['repo'] and row.get('main') is True]
        if alias:
            known.insert(0, alias['folder'])
        folder = repository_main(task['repo'], known)['folder']
        retrying = alias is not None
        if alias is None:
            alias = {'space': 'sp-task-' + uuid.uuid4().hex, 'folder': folder, 'phase': 'pending'}
            task['main_space'] = alias
            self.save()
        elif alias['folder'] != folder:
            raise TaskError('Git main checkout moved; inspect the saved Main Space before changing its folder',
                            task=ident, space=alias['space'], folder=alias['folder'])
        root = {'id': alias['space'], 'name': 'Main', 'folder': folder}
        try:
            materialize_root(root, alias, 'Retry ensure-main with the same --task', guard_live=retrying)
        except TaskError as e:
            raise TaskError(str(e), **{**e.context, 'task': ident}) from e
        alias['phase'] = 'ready'
        return {'task': ident, **alias}

    def observe(self, rows, complete=False):
        """GUI reports exact visible Spaces, including kept shells with no agent."""
        old = self.data.get('observed', {})
        observed = {} if complete else dict(old)
        cache = {}
        for row in rows:
            if not isinstance(row,dict) or not isinstance(row.get('folder'),str):
                raise TaskError('Observe requires a list of {space,folder} string pairs')
            sid = row.get('space')
            if not isinstance(sid, str) or not sid or '/' in sid:
                raise TaskError('Observe requires local native Space IDs')
            try:
                if not Path(row['folder']).is_absolute():
                    raise TaskError('Observe requires a host-local absolute directory')
                if row['folder'] not in cache:
                    try:
                        cache[row['folder']] = checkout(row['folder'])
                    except TaskError:
                        # Git failure is not proof of a plain directory. Verify the
                        # path and its physical ancestors before using the fallback.
                        plain = resolve_directory(row['folder'])
                        if plain['repo'] is not None:
                            raise
                        cache[row['folder']] = plain
                c = cache[row['folder']]
                observed[sid+'|'+c['folder']] = {'space': sid, **c, 'terminals': []}
            except (TaskError, OSError):
                observed.update({k:v for k,v in old.items() if v['space']==sid})
        self.data['observed'] = observed
        if complete:
            self.retire_disappeared(old, {row['space'] for row in rows})
            visible_paths = {r['folder'] for r in observed.values()}
            for lease_id, receipt in self.data.get('flat_leases', {}).items():
                if receipt.get('awaiting_first_use'):
                    seen = observed.get(receipt['space'] + '|' + receipt['folder'], {})
                    if not all(seen.get(key) == receipt[key] for key in ('folder', 'repo', 'gitdir')):
                        continue
                    receipt.pop('awaiting_first_use')
                if (receipt.get('pool_return_started') or receipt['folder'] not in visible_paths) and receipt['launch']['phase'] == 'ready':
                    worktree_job(['return-treehouse-worktree', '--lease-id', lease_id], retry=True)

    def retire_disappeared(self, previous, visible):
        candidates = set(self.data.get('closing', []))
        candidates.update(row['space'] for row in previous.values())
        candidates.update(r['space'] for r in self.data['checkouts'].values() if r.get('pool_lease'))
        protected = protected_worktrees()
        claims = {row['space']: row for row in self.data['checkouts'].values()
                  if row['folder'] not in protected and not row.get('placement_space')}
        closing = (candidates - visible) & claims.keys()
        if closing:
            # Keep candidates across polls if close is still in flight, the
            # host loses its document, or a terminal is still using the checkout.
            with contextlib.suppress(TaskError, OSError, ValueError, KeyError, TypeError, AttributeError):
                activity = closure_activity()
                for sid in sorted(closing):
                    if self.reclaim_closed_checkout(claims[sid], activity):
                        closing.remove(sid)
        if closing:
            self.data['closing'] = sorted(closing)
        else:
            self.data.pop('closing', None)

    def reclaim_closed_checkout(self, claim, activity):
        """Retire only a settled assignment with a confirmed absent Space."""
        if claim.get('pool_lease'):
            if claim['pool_lease']['holder'].startswith('reserved:external:'):
                return False
            if self.retire_checkout(claim, activity, check_only=True):
                with contextlib.suppress(TaskError):
                    worktree_job(['return-treehouse-worktree', '--space', claim['space']], retry=True)
            return False
        task = self.data['tasks'].get(claim['task'])
        if not task or claim['space'] in activity[0]:
            return False
        if any((row.get('launch') or {}).get('phase') not in (None, 'ready') for row in (claim, task)):
            return False
        if not claim.get('gitdir') or git_in_progress(claim):
            return False
        if not self.retire_checkout(claim, activity):
            return False
        observed = self.data.get('observed', {})
        for key in [key for key, row in observed.items() if row['space'] == claim['space']]:
            del observed[key]
        return True

    def retire_checkout(self, claim, activity, allow_missing=False, check_only=False, finishing=False):
        """Forget a confirmed closed linked assignment, without touching Git or Herdr."""
        if self.protected_legacy_placement(claim):
            return False  # The legacy Space is not authoritative during or after migration.
        sid, folder = claim['space'], claim['folder']
        task = self.task(claim['task'])
        root = task['id'] == sid
        records = (claim, task) if root else (claim,)
        if any((record.get('launch') or {}).get('phase') not in (None, 'ready', 'not-found') for record in records):
            return False
        if claim.get('detach_to') or (claim.get('close_action') and not finishing):
            return False
        if not (matches_checkout(folder, claim) or (allow_missing and not Path(folder).exists())):
            return False
        space_ids, paths = activity
        if root:
            if self.owns_flat_work(sid):
                return False
            alias = task.get('main_space')
            if alias and (alias['phase'] != 'ready' or alias['space'] in space_ids):
                return False
            if any(row['task'] == sid and row['space'] != sid for row in self.data['checkouts'].values()):
                return False
        if sid in space_ids or any(path.is_relative_to(folder) for path in paths):
            return False
        if check_only:
            return True
        del self.data['checkouts'][folder]
        if root:
            del self.data['tasks'][sid]
        return True

    def native(self, repo, active_space_ids=None):
        rows = native_spaces(repo)
        known = {(r['space'], r['folder']) for r in rows}
        return rows + [r for r in self.data.get('observed', {}).values()
                       if r['repo'] == repo and (r['space'], r['folder']) not in known
                       and (active_space_ids is None or r['space'] in active_space_ids)]

    def add_task(self, ident, name, folder, metadata=None):
        if self.main_owner(ident):
            raise TaskError('This Space is already the Main destination of a registered task', space=ident)
        c = metadata if metadata is not None else checkout(folder)
        if ident in self.data['tasks']:
            old = self.task(ident)
            if old['folder'] != c['folder']:
                raise TaskError('Task ID already belongs to a different checkout')
            old['name'] = name
            return old
        if c['main'] is False:
            raise TaskError('Create or register a task in the main checkout, then use attach --task TASK --folder LINKED --space SPACE to adopt this linked Space')
        if self.assignment(ident):
            raise TaskError('Space is already assigned; use transfer')
        row = {**c, 'id': ident, 'name': name, 'created': int(time.time())}
        if c.get('checkout_root'):
            self.require_version(3)
        self.data['tasks'][ident] = row
        return row

    def assignment(self, space):
        return next((r for r in self.data['checkouts'].values() if r['space'] == space), None)

    def protected_legacy_placement(self, claim):
        return bool(claim and (claim.get('placement_space') or
                              migration_path(self, claim['task'], claim['folder']).exists()))

    def check_free(self, folder, gitdir=None):
        if any(r['folder'] == folder or r['gitdir'] == gitdir for r in self.data.get('flat_leases', {}).values()):
            raise TaskError('Checkout already has a task Treehouse lease')
        old = self.data['checkouts'].get(folder) or next((r for r in self.data['checkouts'].values() if gitdir and r.get('gitdir')==gitdir),None)
        if old:
            phase = old.get('launch', {}).get('phase')
            if phase not in (None, 'ready') and creation_record(old):
                raise TaskError('Worktree creation is unfinished; use Resume worktree setup or resume-worktree',
                                space=old['space'], folder=old['folder'])
            if phase == 'creating-root':
                owner = self.task(old['task'])
                raise TaskError('Checkout has an unfinished task root; retry create with the original --request-id',
                                task=owner['id'], space=old['space'], folder=old['folder'], request_id=owner['request_id'])
            if phase not in [None, 'ready']:
                raise TaskError('Checkout has an unfinished intent; use reconcile/release-checkout before retrying',space=old['space'],folder=old['folder'])
            raise TaskError(f'Checkout belongs to task {old["task"]}; transfer it explicitly')

    def claim(self, folder, task, space):
        owner = self.task(task)
        if self.main_owner(space):
            raise TaskError('This Space is already the Main destination of a registered task', space=space)
        c = checkout(folder)
        if c['main'] or c['repo'] != owner['repo']:
            raise TaskError('Attach a linked worktree of this task repository')
        old = self.data['checkouts'].get(c['folder'])
        if old and old['task'] == task and old['space'] == space:
            return old
        if c['folder'] in protected_worktrees():
            raise TaskError('This worktree is reserved outside the task pool')
        if git_in_progress(c):
            raise TaskError('This checkout has an unfinished Git operation; finish it before attaching')
        self.check_free(c['folder'],c.get('gitdir'))
        if space in self.data['tasks'] or self.assignment(space):
            raise TaskError('Space is already assigned; use transfer')
        row = {**c, 'task': task, 'space': space}
        if repository_pool(owner) == 'treehouse':
            slot = pool_slot(owner, c['folder'])
            if slot:
                if reserved_treehouse_slot(slot):
                    raise TaskError('Treehouse checkout is reserved for an external owner')
                if slot.get('lease_holder') in pending_pool_holders(self):
                    raise TaskError('This Treehouse lease is reserved for an unfinished allocation')
                if slot.get('status') in ('damaged', 'quarantined', 'unverified', 'locked'):
                    raise TaskError('Treehouse cannot verify this slot; inspect it with treehouse status')
                if not slot.get('lease_id'):
                    if not Path.cwd().resolve().is_relative_to(c['folder']):
                        raise TaskError('Acquire an unleased checkout through Treehouse before attaching it')
                    slot = pool_command(owner, ['lease', '--lease-holder', 'herdr:' + space,
                                               '--json', slot['name']])
                row['pool_lease'] = lease_identity(slot)
        self.data['checkouts'][c['folder']] = row
        return row

    def transfer(self, space, task):
        target = self.task(task)
        row = self.assignment(space)
        if self.protected_legacy_placement(row):
            raise TaskError('Cannot transfer a checkout during or after native placement migration')
        if row and row.get('pool_return_started'):
            raise TaskError('Treehouse return is in progress; wait for its result')
        if row and row.get('close_action'):
            raise TaskError('Finish or cancel the pending worktree close action first')
        if not row or row['repo'] != target['repo']:
            raise TaskError('No matching worktree assignment for this task repository')
        phases=[row.get('launch',{}).get('phase'),self.data['tasks'].get(space,{}).get('launch',{}).get('phase')]
        if any(phase not in [None,'ready'] for phase in phases):
            raise TaskError('Uncertain checkout launch; reconcile before transferring',space=space,folder=row['folder'])
        if row.get('detach_to'):
            raise TaskError('Unfinished detach; retry detach before transferring', space=space, folder=row['folder'])
        if space == task:
            return row
        if space in self.data['tasks']:
            if any(r['task'] == space and r['space'] != space for r in self.data['checkouts'].values()):
                raise TaskError('Task has attached worktrees; move them separately first')
            self.protect_main_binding(self.task(space))
            del self.data['tasks'][space]
        row['task'] = task
        return row

    def detach(self, space):
        row = self.assignment(space)
        if not row:
            raise TaskError('Unknown checkout space')
        if self.protected_legacy_placement(row):
            raise TaskError('Cannot detach a checkout during or after native placement migration')
        if row.get('pool_return_started'):
            raise TaskError('Treehouse return is in progress; wait for its result')
        if row.get('close_action'):
            raise TaskError('Finish or cancel the pending worktree close action first')
        if space in self.data['tasks']:
            raise TaskError('Already a standalone task; reservation retained')
        owner = self.task(row['task'])
        if owner.get('detached_space') == space:
            return task_result(owner, row)
        phase = row.get('launch', {}).get('phase')
        if phase not in [None, 'ready']:
            raise TaskError('Unfinished checkout launch; resolve it before detaching', space=space, folder=row['folder'])
        anchor = repository_main(row['repo'])
        if 'detach_to' not in row:
            row['detach_to'] = 'sp-task-' + uuid.uuid4().hex
            self.save()
        root = self.add_task(row['detach_to'], owner['name'], anchor['folder'])
        root['detached_space'] = space
        materialize_root(root, row, 'Retry detach with the same --space')
        row['task'] = row.pop('detach_to')
        return task_result(root, row)


def native_spaces(repo=None):
    """Read only required public terminal metadata; do not expose argv/transcripts."""
    fleet = json.loads(command(['hc', 'ls', '--json']))
    found = {}
    for t in fleet.get('terminals', []):
        address = t.get('address', '')
        if '/' in address or t.get('state') != 'live' or not t.get('cwd'):
            continue
        try:
            c = checkout(t['cwd'])
        except (TaskError, OSError):
            continue
        if repo and c['repo'] != repo:
            continue
        detail = json.loads(command(['hc', 'get', address, '--json']))
        sid = (detail.get('labels') or {}).get('herdr.space')
        if sid:
            found.setdefault((sid,c['folder']), {'space': sid, **c, 'terminals': []})['terminals'].append(address)
        elif not c['main']:
            found.setdefault('unassigned:' + address, {'space': None, **c, 'terminals': [address]})
    return list(found.values())


def live_space_details(space):
    for terminal in json.loads(command(['hc', 'ls', '--json'])).get('terminals', []):
        address = terminal['address']
        if '/' in address or terminal.get('state') != 'live':
            continue
        detail = json.loads(command(['hc', 'get', address, '--json']))
        if (detail.get('labels') or {}).get('herdr.space') == space:
            yield address, detail


def assert_available(c, existing, allowed=None):
    if not c['main']:
        others = [r for r in existing if r['folder'] == c['folder'] and (allowed is None or r['space'] != allowed)]
        if others:
            raise TaskError('Checkout already has a native Space or unmanaged live terminal; explicitly adopt/transfer it')


def app_document(method, **params):
    req = {'jsonrpc': '2.0', 'id': 1, 'method': method, 'params': {'name': 'herdr-app', **params}}
    reply = command(['hc', 'connect'], input=json.dumps(req) + '\n', timeout=20)
    for line in reply.splitlines():
        msg = json.loads(line)
        if msg.get('id') != req['id']:
            continue
        if 'error' in msg:
            raise TaskError(f'{method} rejected: {msg["error"].get("message", "native protocol error")}')
        return msg['result']
    raise TaskError(f'{method} returned no matching reply')


def read_app_layout(require_initialized=False):
    doc = app_document('doc.get')
    version, value = doc['version'], doc['value']
    if value is None and not require_initialized:
        value = {'spaces': []}
    if type(version) is not int or not isinstance(value, dict) or not isinstance(value.get('spaces'), list):
        raise TaskError('Unexpected native app document shape')
    return version, value


def closure_activity(*, bound_tabs=(), bound_terminals=(), lease_folder=None):
    """Get authoritative host-local blockers before releasing an assignment."""
    space_ids, paths = set(), set()

    def add_folder(folder):
        if folder and Path(folder).is_absolute():
            paths.add(Path(folder).resolve())

    for terminal in json.loads(command(['hc', 'ls', '--json']))['terminals']:
        address = terminal['address']
        if '/' in address or terminal.get('state') != 'live':
            continue
        detail = json.loads(command(['hc', 'get', address, '--json']))
        if lease_folder and (detail.get('address') != address or detail.get('state') != 'live' or not Path(detail.get('cwd') or '').is_absolute()):
            raise TaskError('Incomplete host terminal snapshot; Treehouse lease retained')
        if lease_folder and (address in bound_terminals or (detail.get('labels') or {}).get('herdr.tab') in bound_tabs):
            add_folder(lease_folder)
        space_ids.add((detail.get('labels') or {}).get('herdr.space'))
        add_folder(detail.get('cwd'))
        add_folder((detail.get('foreground') or {}).get('cwd'))

    _, layout = read_app_layout(require_initialized=True)
    for space in layout['spaces']:
        space_ids.add(space['id'])
        add_folder(space.get('folder'))
        if lease_folder and any(tab['id'] in bound_tabs or bound_terminals.intersection(tab_terminals(tab['root']))
                                for tab in space['tabs']):
            add_folder(lease_folder)
    return space_ids, paths


def tab_terminals(node):
    """Yield host-local terminal IDs from a native tab's split tree."""
    content = node.get('content') or {}
    if terminal := content.get('terminal'):
        yield terminal
    for child in node.get('children', []):
        yield from tab_terminals(child)


def flat_handoff_destination(store, sid, folder, lease_id=None):
    owner = store.main_owner(sid) or store.task(sid)
    task = flat_root(store, owner['id'])
    if task['space'] != sid or store.assignment(sid):
        raise TaskError('A flat destination must be the task’s registered native Space')
    path = Path(folder).expanduser()
    if not path.is_absolute():
        raise TaskError('Use the absolute linked checkout folder')
    folder = str(path.resolve())
    claim = verify_flat_lease(store, task['id'], folder)
    if (claim['folder'] != folder or claim['space'] != sid or claim['task'] != task['id']
            or claim.get('close_action') or claim.get('pool_return_started')
            or (claim.get('launch') or {}).get('phase') not in (None, 'ready')):
        raise TaskError('The destination must be a ready flat checkout in this task root')
    if lease_id is not None and lease_id != claim['pool_lease']['id']:
        raise TaskError('The destination lease changed; no handoff was performed')
    return task, claim


def terminal_context(store, address, detail=None):
    if not address or '/' in address or address.startswith('-'):
        raise TaskError('Supply a host-local terminal ID or run from a Herdr terminal')
    if detail is None:
        detail = json.loads(command(['hc', 'get', address, '--json']))
    if detail.get('address') != address or detail.get('state') != 'live':
        raise TaskError('Could not verify a live host-local terminal')
    _, doc = read_app_layout(require_initialized=True)
    placements = [(space, tab) for space in doc['spaces'] for tab in space['tabs']
                  if address in tab_terminals(tab['root'])]
    labels = detail.get('labels') or {}
    if not placements:
        # New terminals may be published after hc run returns. Do not
        # mistake the gap for an unassigned terminal in a registered Space.
        labelled = labels.get('herdr.space')
        if labelled and (labelled in store.data['tasks'] or store.assignment(labelled) or store.main_owner(labelled)):
            raise TaskError('The terminal has a registered Space but its native tab is not published yet; retry context')
        return {'terminal': address, 'task': None, 'space': None}
    if len(placements) != 1:
        raise TaskError('The terminal appears in multiple native tabs; reconcile the layout first')
    space, tab = placements[0]
    sid = space['id']
    claim = store.assignment(sid)
    task = (store.task(claim['task']) if claim else
            store.data['tasks'].get(sid) or store.main_owner(sid))
    binding = claim or (task.get('main_space') if task and task['id'] != sid else task)
    cwd = (detail.get('foreground') or {}).get('cwd') or detail.get('cwd')
    wanted = (binding or space).get('folder')
    checkout_matches = False
    actual_repo = None
    if cwd and wanted and Path(cwd).is_absolute():
        actual = Path(cwd).resolve()
        if actual.is_relative_to(Path(wanted).resolve()):
            if (binding or {}).get('gitdir'):
                checkout_matches = matches_checkout(cwd, binding)
                if checkout_matches:
                    actual_repo = binding['repo']
            elif task and task.get('repo'):
                with contextlib.suppress(TaskError, OSError):
                    physical = checkout(cwd)
                    checkout_matches = (physical['folder'] == wanted and physical['repo'] == task['repo'])
                    if checkout_matches:
                        actual_repo = physical['repo']
            elif task:
                with contextlib.suppress(TaskError, OSError):
                    checkout_matches = resolve_directory(cwd)['repo'] is None
            else:
                checkout_matches = True
        if task and not claim:
            rows = [row for row in store.data.get('flat_leases', {}).values()
                    if row['space'] == sid and row['task'] == task['id']
                    and actual.is_relative_to(row['folder'])]
            if rows:
                checkout_matches = False
                actual_repo = None
                if len(rows) == 1:
                    with contextlib.suppress(TaskError, OSError):
                        flat = flat_handoff_destination(store, sid, rows[0]['folder'], rows[0]['pool_lease']['id'])[1]
                        if matches_checkout(cwd, flat):
                            wanted, checkout_matches, actual_repo = flat['folder'], True, flat['repo']
        if task and not claim and not checkout_matches:
            migrated = migrated_checkout(store, task, sid, tab['id'], detail, cwd)
            if migrated:
                wanted, checkout_matches, actual_repo = migrated['folder'], True, migrated['repo']
    return {'terminal': address, 'task': task and task['id'], 'task_name': task and task['name'],
            'repo': actual_repo, 'task_repo': task and task.get('repo'),
            'space': sid, 'tab': tab['id'], 'cwd': cwd, 'folder': wanted,
            'labels_match': labels.get('herdr.space') == sid and labels.get('herdr.tab') == tab['id'],
            'checkout_matches': checkout_matches}


def guard_create_context(store, args):
    address = os.environ.get('HC_TERMINAL_ID')
    if not address or args.new_task or request_record(store, args.request_id):
        return
    current = terminal_context(store, address)
    if not current['task']:
        return
    requested = resolve_directory(args.folder, exact=True) if args.directory else checkout(args.folder)
    same_context = (requested['repo'] in (current['repo'], current['task_repo']) if requested['repo'] else
                    store.task(current['task'])['folder'] == requested['folder'])
    if same_context:
        raise TaskError('This terminal already has a task in this repository. Reuse that task; '
                        'use --new-task only for an explicitly requested separate task.',
                        task=current['task'], space=current['space'])


def codex_conversation(detail):
    labels = detail.get('labels') or {}
    native = labels.get('native.session') or ''
    if ((detail.get('status') or {}).get('app') != 'codex'
            or not re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}', native)):
        raise TaskError('An exact native Codex conversation is required for a handoff')
    return native


def handoff_arguments(address, space, native, folder=None, lease_id=None):
    args = ['_move-session', '--terminal', address, '--space', space, '--native', native]
    if folder is not None:
        args.extend(('--folder', folder))
    if lease_id is not None:
        args.extend(('--lease-id', lease_id))
    return args


def allocation_handoff(store, args):
    if args.verb not in ('attach', 'new-worktree') or args.stay:
        return None
    address = os.environ.get('HC_TERMINAL_ID')
    if not address:
        if args.handoff:
            raise TaskError('Run --handoff from the Codex terminal that should continue in the worktree')
        return None
    detail = json.loads(command(['hc', 'get', address, '--json']))
    if (detail.get('status') or {}).get('app') != 'codex':
        if args.handoff:
            raise TaskError('--handoff currently supports a native Codex session')
        return None
    context = terminal_context(store, address, detail)
    target = store.task(args.task)
    same_repo = bool(context['task'] and context['repo'] and context['repo'] == target['repo'])
    selected = getattr(args, 'repo', None)
    flat_target = (args.verb == 'new-worktree' and (selected is not None or
                   (not same_repo and target.get('repo') and repository_pool(target) == 'treehouse')))
    if args.handoff:
        if not context['task'] or not context['checkout_matches'] or not (same_repo or flat_target):
            raise TaskError('Handoff requires a verified registered source and a managed or same-repository destination')
        return address, codex_conversation(detail)
    requested_folder = str(Path(args.folder).expanduser().resolve()) if args.folder else None
    if (same_repo or (flat_target and context['task'] == args.task)) and (context['task'] != args.task or context['folder'] != requested_folder):
        raise TaskError('Assign with --handoff to continue this Codex conversation in the worktree, '
                        'or --stay if coordinating an independent worker there')
    return None


def session_move(store, args):
    address, sid, native = args.terminal, args.space, args.native
    if not re.fullmatch(r't[0-9a-z]+', address):
        raise TaskError('Use an exact host-local terminal address for this move')
    destination = [address, native, sid]
    lease = None
    if args.folder is not None:
        task, claim = flat_handoff_destination(store, sid, args.folder, args.lease_id)
        lease = claim['pool_lease']
        destination.extend((claim['folder'], lease['id']))
        space_folder = task['folder']
    else:
        if args.lease_id is not None:
            raise TaskError('A flat lease requires an explicit checkout folder')
        claim = store.assignment(sid)
        if (not claim or store.protected_legacy_placement(claim) or claim.get('close_action') or claim.get('detach_to')
                or (claim.get('launch') or {}).get('phase') not in (None, 'ready')
                or not matches_checkout(claim['folder'], claim)):
            raise TaskError('The destination must be an assigned, ready linked checkout')
        task = store.task(claim['task'])
        space_folder = claim['folder']
    folder = claim['folder']
    _, layout = read_app_layout(require_initialized=True)
    if not has_task_root(layout['spaces'], {'id': sid, 'folder': space_folder}):
        raise TaskError('The destination checkout Space is not open')

    key = hashlib.sha256(json.dumps(destination).encode()).hexdigest()[:24]
    directory = store.path.parent / 'session-moves'
    directory.mkdir(mode=0o700, exist_ok=True)
    record = directory / (key + '.json')
    name = 'handoff-' + key
    saved = json.loads(record.read_text()) if record.exists() else None
    if saved and (saved['task'], saved['folder'], saved.get('lease')) != (task['id'], folder, lease):
        raise TaskError('The destination changed since this move started')
    if saved and saved.get('result'):
        return saved['result']

    def handoff_pin(create=False, terminal=None):
        if lease is None:
            return
        pins = store.data.setdefault('flat_requests', {})
        pin_key = 'handoff:' + key
        identity = {'lease_id': lease['id'], 'tab': saved['tab'], 'intent': {
            'kind': 'handoff', 'task': task['id'], 'space': sid, 'folder': folder,
            'native': native, 'source': address,
        }}
        expected = dict(identity, phase='pending')
        current = pins.get(pin_key)
        if current is None and create:
            if any(row.get('phase') == 'pending' and row.get('intent', {}).get('kind') == 'handoff'
                   and row['intent'].get('native') == native for row in pins.values()):
                raise TaskError('This native conversation already has a pending handoff')
            pins[pin_key] = expected
            store.require_version(2)
            store.save()  # The target cannot return after this, even if its initial shell closes.
        elif current != expected:
            ready = terminal and dict(identity, phase='ready', terminal=terminal)
            if current != ready or not ready:
                raise TaskError('The saved handoff lease pin changed or is missing; no session was started')
        if terminal is not None and current == expected:
            pins[pin_key] = dict(identity, phase='ready', terminal=terminal)
            store.save()

    old = json.loads(command(['hc', 'get', address, '--json']))
    if old.get('address') != address or (old.get('labels') or {}).get('native.session') != native:
        raise TaskError('The source terminal no longer identifies the same native conversation')
    matches = json.loads(command(['hc', 'ls', '--json', '--label', 'native.session=' + native]))['terminals']
    if saved and saved['phase'] in ('starting', 'started'):
        candidates = json.loads(command(['hc', 'ls', '--json', '--label', 'herdr.tab=' + saved['tab']]))['terminals']
        if not candidates:
            if saved['phase'] == 'starting':
                raise TaskError('Launch outcome unknown; inspect the saved terminal name before retrying', name=name)
            raise TaskError('The resumed terminal ended; the original native conversation is still saved', name=name)
        if len(candidates) != 1 or candidates[0].get('name') != name or old['state'] == 'live':
            raise TaskError('Unexpected terminal identity during handoff; inspect the saved move')
        terminal = candidates[0]['address']
        fresh = json.loads(command(['hc', 'get', terminal, '--json']))
        labels = fresh.get('labels') or {}
        if (labels.get('native.session') not in (None, '', native)
                or any(row['address'] != terminal for row in matches)):
            raise TaskError('The resumed conversation has an unexpected native identity')
        if labels.get('native.session') != native:
            raise TaskError('Waiting for the resumed Codex conversation', waiting=True)
        if not any(terminal in tab_terminals(tab['root']) for space in layout['spaces'] for tab in space['tabs']):
            raise TaskError('Waiting for the native tab', waiting=True)
        actual = terminal_context(store, terminal, fresh)
        if not (actual['space'] == sid and actual['task'] == task['id'] and actual['tab'] == saved['tab']
                and actual['folder'] == folder and actual['checkout_matches'] and actual['labels_match']):
            raise TaskError('The resumed conversation is in the wrong destination')
        handoff_pin(terminal=terminal)
        saved['result'] = {'terminal': terminal, 'space': sid, 'tab': saved['tab'], 'folder': folder, 'native': native}
        write_json(record, saved)
        return saved['result']

    if old['state'] == 'live':
        if codex_conversation(old) != native or old.get('parent') is not None:
            raise TaskError('Handoff requires an independent native Codex terminal')
        state = old['status']['state']
        if state == 'working':
            raise TaskError('Waiting for the current Codex turn', waiting=True, wait_for=address)
        if state not in ('idle', 'done'):
            raise TaskError('The source Codex session needs attention before moving')
        if git_in_progress(claim):
            raise TaskError('The destination Git operation must finish before moving')
        source = terminal_context(store, address, old)
        if not source.get('task') or not source['checkout_matches'] or (lease is None and source.get('repo') != claim['repo']):
            raise TaskError('The source must be a verified task directory; a legacy destination requires the same repository')
        if source['space'] == sid and source['folder'] == folder:
            return {'terminal': address, 'space': sid, 'tab': source['tab'], 'folder': folder, 'native': native}
        tabs = [tab for space in layout['spaces'] for tab in space['tabs'] if tab['id'] == source['tab']]
        if len(tabs) != 1 or list(tab_terminals(tabs[0]['root'])) != [address]:
            raise TaskError('Move is supported for a single-terminal Codex tab')
        if [row['address'] for row in matches] != [address]:
            raise TaskError('The native conversation has multiple active terminals')
        screen = json.loads(command(['hc', 'read', address, '--lines', '0', '--json']))['text']
        if not any(line.strip() == '› Ask Codex to do anything' for line in screen.splitlines()[-8:]):
            raise TaskError('Codex input is not empty; the original terminal was left open')
        expected = (old.get('labels') or {}).get('session.title') or task['name']
        title = task['name'] if source['task'] != task['id'] else expected
        if not title or len(title) > 160 or any(ord(c) < 32 or ord(c) == 127 for c in title):
            raise TaskError('The session title is invalid; the original terminal was left open')
        launcher = Path.home()/'.local/bin/herdr-agent'
        if not os.access(launcher, os.X_OK):
            raise TaskError('The Herdr Codex launcher is unavailable; the original terminal was left open')
        sessions = Path(os.environ.get('CODEX_HOME') or Path.home()/'.codex')/'sessions'
        if not any(path.stat().st_size > 0 for path in sessions.glob(f'*/*/*/*{native}.jsonl')):
            raise TaskError('The saved Codex conversation could not be verified; the original terminal was left open')
        origin = json.loads(command(['hc', 'get', address, '--json']))
        if (any(origin.get(key) != old.get(key) for key in ('pid', 'created_ms', 'turn'))
                or (origin.get('labels') or {}).get('native.session') != native
                or (origin.get('status') or {}).get('state') not in ('idle', 'done')):
            raise TaskError('The original terminal changed; retry the same handoff')
        if not saved:
            carried = {k: v for k, v in (old.get('labels') or {}).items() if k.startswith('orchestration.')}
            saved = {'phase': 'stopping', 'task': task['id'], 'folder': folder, 'lease': lease,
                     'tab': 'tb-move-' + uuid.uuid4().hex, 'title': title,
                     'labels': carried if source['task'] == task['id'] else {}}
            write_json(record, saved)
        handoff_pin(create=True)
        command(['hc', 'keep', address, '--off', '--json'])
        command(['hc', 'kill', address, '--json'])
        raise TaskError('Waiting for the original terminal to stop', waiting=True)
    if not saved or saved['phase'] != 'stopping' or matches:
        raise TaskError('The original terminal ended before a verified handoff was saved')
    handoff_pin()

    labels = {**saved['labels'], 'herdr.space': sid, 'herdr.tab': saved['tab'],
              'session.title': saved['title'], 'orchestration.task': task['id']}
    argv = ['hc', 'run', '--bg', '--json', '--keep', '--no-parent', '--outlive-parent',
            '--name', name, '--cwd', folder]
    for key, value in labels.items():
        argv.extend(('--label', f'{key}={value}'))
    argv.extend(('--', str(Path.home()/'.local/bin/herdr-agent'), 'codex', '--herdr-title', saved['title'],
                 'resume', '-C', folder, native))
    saved['phase'] = 'starting'
    write_json(record, saved)
    command(argv)
    saved['phase'] = 'started'
    write_json(record, saved)
    raise TaskError('Waiting for the resumed Codex conversation', waiting=True)


def migration_path(store, task_id, folder):
    key = hashlib.sha256(json.dumps([task_id, folder]).encode()).hexdigest()
    return store.path.parent / 'placement-migrations' / (key + '.json')


def migration_checkout_conflict(row, key_path, folder, gitdir):
    if row.get('gitdir') == gitdir:
        return True
    # An old assignment can predate gitdir. Compare its registered paths
    # and probe existing roots read-only; never hydrate a row as a side effect.
    for path in {key_path, row.get('folder')}:
        if not path or not Path(path).is_absolute():
            continue
        with contextlib.suppress(OSError, RuntimeError, TaskError):
            canonical = Path(path).resolve()
            if str(canonical) == folder:
                return True
            if not row.get('gitdir') and canonical.is_dir():
                actual = checkout(str(canonical))
                if actual['folder'] == folder or actual['gitdir'] == gitdir:
                    return True
    return False


def legacy_migration_binding(store, task, claim):
    if claim['folder'] in protected_worktrees():
        raise TaskError('Protected worktree: legacy Space and ownership retained')
    if claim['space'] in store.data['tasks'] or store.main_owner(claim['space']):
        raise TaskError('The source Space is a task root or Main alias, not a legacy child')
    if not claim.get('gitdir'):
        raise TaskError('The selected legacy assignment has no saved Git identity; verify and repair it before migration')
    if (claim['task'] != task['id'] or claim.get('repo') != task.get('repo') or claim.get('main') is not False
            or claim.get('close_action') or claim.get('detach_to') or claim.get('pool_return_started')
            or (claim.get('launch') or {}).get('phase') not in (None, 'ready', 'migrating-flat')
            or [r for r in store.data['checkouts'].values() if r['space'] == claim['space']] != [claim]
            or not matches_checkout(claim['folder'], claim)):
        raise TaskError('The checkout is not a ready legacy assignment of this task')
    # Do not move a tab on behalf of an ambiguous checkout/lease owner, even temporarily.
    folder, gitdir = claim['folder'], claim['gitdir']
    flat = store.data.get('flat_leases', {})
    if (any(path != folder and migration_checkout_conflict(row, path, folder, gitdir)
            for path, row in store.data['checkouts'].items())
            or (claim.get('pool_lease') or {}).get('id') in flat
            or any(migration_checkout_conflict(row, None, folder, gitdir) for row in flat.values())
            or any(migration_checkout_conflict(row, path, folder, gitdir)
                   for path, row in store.data.get('flat_adoptions', {}).items())):
        raise TaskError('Conflicting checkout, flat lease or pending adoption; legacy assignment retained')
    if task.get('main') is True:
        target, anchor = task['id'], task['folder']
    else:
        alias = task.get('main_space') or {}
        if alias.get('phase') != 'ready':
            raise TaskError('Open this linked-root task’s registered Main Space before migration')
        target, anchor = alias['space'], alias['folder']
    main = checkout(anchor)
    if (target == claim['space'] or store.assignment(target) or not main['main']
            or main['folder'] != (task.get('checkout_root', anchor) if target == task['id'] else anchor)
            or main['repo'] != claim['repo']):
        raise TaskError('The destination is not a distinct main-backed Space of this task')
    return {'task': task['id'], 'source': claim['space'], 'target': target, 'anchor': anchor,
            'folder': claim['folder'], 'repo': claim['repo'], 'gitdir': claim['gitdir'], 'lease': claim.get('pool_lease')}


def verify_legacy_migration_lease(task, binding):
    if binding['lease']:
        slot = pool_slot(task, binding['folder'])
        if (not slot or slot.get('status') in ('damaged', 'quarantined', 'unverified', 'locked')
                or lease_identity(slot) != binding['lease']):
            raise TaskError('The legacy Treehouse lease changed or could not be verified; reservation retained')


def placement_identity(detail):
    return {**{key: detail.get(key) for key in ('address', 'pid', 'created_ms', 'parent')},
            'native': (detail.get('labels') or {}).get('native.session')}


def migrated_checkout(store, task, sid, tab, detail, cwd):
    # Match the exact journaled terminal and the still-owned Git checkout, not just a root label.
    with contextlib.suppress(TaskError, OSError, ValueError, KeyError, TypeError):
        physical = checkout(cwd)
        claim = store.data['checkouts'].get(physical['folder'])
        if claim and claim['task'] == task['id'] and claim['space'] != sid:
            path = migration_path(store, task['id'], claim['folder'])
            if path.exists():
                journal = json.loads(path.read_text())
                record = journal['tabs'].get(tab)
                if (record and record.get('done') and claim.get('placement_space', sid) == sid
                        and any(pane['terminal'] == placement_identity(detail) for pane in migration_panes(record))
                        and matches_checkout(detail.get('cwd'), claim)):
                    binding = legacy_migration_binding(store, task, claim)
                    if journal['binding'] == binding and binding['target'] == sid and matches_checkout(cwd, claim):
                        verify_legacy_migration_lease(task, binding)
                        return claim
    return None


def migration_panes(record):
    # v1/v2 migration journals stored a single pane directly on the record.
    return record.get('panes', [record])


def migration_tab(layout, binding, tid):
    placements = [(space, tab) for space in layout['spaces'] for tab in space['tabs'] if tab['id'] == tid]
    if len(placements) != 1 or placements[0][0]['id'] not in (binding['source'], binding['target']):
        raise TaskError('Tab is missing, ambiguous or in another Space')
    owner, tab = placements[0]
    def leaves(node):
        children, content = node.get('children', []), node.get('content') or {}
        if children and not content and node.get('type') in (None, 'row', 'column'):
            for child in children:
                yield from leaves(child)
        else:
            terminal = content.get('terminal')
            if (children or node.get('type') not in (None, 'block') or not isinstance(terminal, str)
                    or not re.fullmatch(r't[0-9a-z]+', terminal) or content.get('mod') or content.get('module')):
                raise TaskError('Tab has a nonterminal, remote, or unsupported pane')
            yield terminal

    terminals = list(leaves(tab['root']))
    placed = [address for space in layout['spaces'] for t in space['tabs'] for address in tab_terminals(t['root'])]
    for address in terminals:
        if placed.count(address) != 1:
            raise TaskError(f'Terminal {address} is not uniquely placed')
    return owner, tab, terminals


def migration_terminal(terminal, tid, claim, binding, allowed_spaces):
    detail = json.loads(command(['hc', 'get', terminal, '--json']))
    labels = detail.get('labels') or {}
    cwd, foreground = detail.get('cwd'), (detail.get('foreground') or {}).get('cwd')
    identity = placement_identity(detail)
    # Native user tabs need not have launcher labels. Use Core's observed
    # application/executable, never the (user-editable) title, to detect agents.
    status, fg = detail.get('status') or {}, detail.get('foreground') or {}
    argv = fg.get('argv') or []
    observed = (status.get('app') if isinstance(status, dict) else None, fg.get('name'), argv[0] if argv else None)
    agents = {'claude', 'claude-code', 'nclaude', 'codex', 'pi', 'opencode', 'cursor', 'cursor-agent',
              'gemini', 'grok', 'qwen', 'kimi', 'amp', 'droid', 'copilot', 'hermes', 'kiro', 'kiro-cli'}
    agent = labels.get('agent.tool') or labels.get('agent.launch') or any(
        isinstance(name, str) and Path(name).name.lower() in agents for name in observed)
    if agent and (not isinstance(identity['native'], str) or not identity['native'].strip()):
        raise TaskError(f'Cannot verify the native conversation for agent {terminal}')
    if (identity['address'] != terminal or detail.get('state') != 'live'
            or not identity['pid'] or not identity['created_ms']
            or not cwd or not Path(cwd).is_absolute() or not matches_checkout(cwd, claim)
            or (detail.get('foreground') and (not foreground or not Path(foreground).is_absolute()
                                              or not matches_checkout(foreground, claim)))
            or labels.get('herdr.space') not in (*allowed_spaces, None, '') or labels.get('herdr.tab') not in (None, '', tid)
            or labels.get('orchestration.task') not in (None, '', binding['task'])):
        raise TaskError(f'Cannot verify terminal {terminal}, its labels and both checkout directories')
    return {'terminal': identity, 'cwd': cwd, 'foreground': foreground}, labels


def migration_snapshot(tab, terminals, claim, binding, allowed, previous=None):
    snapshots = [migration_terminal(address, tab['id'], claim, binding, allowed) for address in terminals]
    panes = [pane for pane, _ in snapshots]
    if previous and 'panes' not in previous and len(panes) == 1:
        record = panes[0]  # Retry an intent from the single-pane writer.
    else:
        record = {'root': tab['root'], 'panes': panes}
    if previous and record != {k: v for k, v in previous.items() if k != 'done'}:
        raise TaskError(f'Tab {tab["id"]}: the journaled layout, identity or checkout directory changed')
    return record, [labels for _, labels in snapshots]


def migration_labels_ok(labels, tid, binding):
    return (labels.get('herdr.space') == binding['target'] and labels.get('herdr.tab') == tid
            and labels.get('orchestration.task') == binding['task'])


def verify_migrated_child(layout, records, claim, binding, *, preview=False):
    if not records or (not preview and not all(row.get('done') for row in records.values())):
        raise TaskError('No complete set of migrated tabs to verify')
    expected = set()
    for tid, entry in records.items():
        placed, tab, terminals = migration_tab(layout, binding, tid)
        allowed = (binding['source'], binding['target']) if preview and not entry.get('done') else (binding['target'],)
        if placed['id'] not in allowed:
            raise TaskError(f'Tab {tid} is no longer in the exact destination')
        _, labels = migration_snapshot(tab, terminals, claim, binding, allowed, entry)
        if entry.get('done') and not all(migration_labels_ok(row, tid, binding) for row in labels):
            raise TaskError(f'Tab {tid} ownership changed since placement')
        expected.update(terminals)
    inventory = [row['address'] for row in json.loads(command(['hc', 'ls', '--json']))['terminals']
                 if row.get('state') == 'live' and '/' not in row['address']]
    if not expected.issubset(inventory) or len(set(inventory)) != len(inventory):
        raise TaskError('Incomplete or ambiguous native terminal inventory; child retained')
    for address in inventory:
        if address in expected:
            continue
        if not re.fullmatch(r't[0-9a-z]+', address):
            raise TaskError('Unexpected host-local terminal address; child retained')
        detail = json.loads(command(['hc', 'get', address, '--json']))
        if detail.get('address') != address or detail.get('state') != 'live':
            raise TaskError('Native terminal inventory changed; retry before finalizing')
        labels = detail.get('labels') or {}
        cwd, foreground = detail.get('cwd'), (detail.get('foreground') or {}).get('cwd')
        if not Path(cwd or '').is_absolute() or (detail.get('foreground') and not Path(foreground or '').is_absolute()):
            raise TaskError(f'Cannot verify checkout directories for terminal {address}; child retained')
        if labels.get('herdr.space') == binding['source'] or labels.get('herdr.tab') in records or any(
                p and Path(p).is_absolute() and Path(p).resolve().is_relative_to(claim['folder'])
                for p in (cwd, foreground)):
            raise TaskError(f'Additional live terminal {address} still uses the child Space or checkout')


def migrated_flat_row(binding, records):
    return {**{k: binding[k] for k in ('task', 'folder', 'repo', 'gitdir')},
            'space': binding['target'], 'main': False, 'flat': True, 'pool_lease': binding['lease'],
            'launch': {'phase': 'ready'}, 'tab': None, 'terminal': None,
            **migration_metadata(records)}


def publish_migrated_flat(store, binding, records, request, awaiting_first_use=False):
    receipt = migrated_flat_row(binding, records)
    if awaiting_first_use:
        receipt['awaiting_first_use'] = True
    lease_id = binding['lease']['id']
    if request:
        receipt['request_id'] = request
        store.data.setdefault('flat_requests', {})[request] = {
            'released': True, 'intent': {'kind': 'migrated-legacy', 'task': binding['task'],
                                         'source': binding['source'], 'folder': binding['folder'],
                                         'lease_id': lease_id},
        }
    store.require_version(3)
    store.data.setdefault('flat_leases', {})[lease_id] = receipt
    del store.data['checkouts'][binding['folder']]


def migration_metadata(records):
    return {'migrated_tabs': list(records), 'migrated_terminals': [
        pane['terminal']['address'] for record in records.values() for pane in migration_panes(record)]}


def verified_imported_placement(store, task, claim):
    binding = legacy_migration_binding(store, task, claim)
    journal = json.loads(migration_path(store, task['id'], claim['folder']).read_text())
    records = journal['tabs']
    original = journal['original_claim']
    if (journal['binding'] != binding or not records or not all(row.get('done') for row in records.values())
            or claim != {**original, 'placement_space': binding['target'], **migration_metadata(records)}):
        raise TaskError('The retained assignment no longer matches its placement journal')
    _, layout = read_app_layout(require_initialized=True)
    spaces = layout['spaces']
    if any(space['id'] == binding['source'] for space in spaces):
        raise TaskError('The historical checkout Space still exists')
    target_exists = any(space['id'] == binding['target'] for space in spaces)
    if target_exists and not has_task_root(spaces, {'id': binding['target'], 'folder': binding['anchor']}):
        raise TaskError('The native task Space no longer has the registered base directory')
    current = {tab['id'] for space in spaces for tab in space.get('tabs', [])}
    for tid, record in records.items():
        if tid not in current:
            continue
        owner, tab, terminals = migration_tab(layout, binding, tid)
        if owner['id'] != binding['target']:
            raise TaskError('A previously migrated tab is outside the task Space')
        _, labels = migration_snapshot(tab, terminals, claim, binding, (binding['target'],), record)
        if not all(migration_labels_ok(row, tid, binding) for row in labels):
            raise TaskError('A migrated terminal no longer has the expected task ownership')
    if not target_exists:
        _, used = closure_activity()
        if any(path.is_relative_to(claim['folder']) for path in used):
            raise TaskError('This checkout is in use but its registered task Space is closed')
    return binding, records


def bind_imported_worktree(store, folder, reserve, apply):
    c = checkout(folder)
    path = c['folder']
    if (not Path(folder).is_absolute() or str(Path(folder).resolve()) != path or c['main']
            or repository_pool(repository_main(c['repo'])) != 'treehouse'):
        raise TaskError('Select the exact linked worktree of a Treehouse-enabled repository')
    if reserve and not re.fullmatch(r'[a-z0-9][a-z0-9-]*', reserve):
        raise TaskError('Use a short owner label for the dedicated checkout')
    if path in protected_worktrees() and not reserve:
        raise TaskError('Use --reserve to preserve this dedicated checkout')
    claim = store.data['checkouts'].get(path)
    leases = store.data.get('flat_leases', {})
    existing = [row for row in leases.values() if row['folder'] == path or row['gitdir'] == c['gitdir']]
    if existing:
        if claim or len(existing) != 1 or reserve:
            raise TaskError('Conflicting recorded checkout lease')
        row = verify_flat_lease(store, existing[0]['task'], path)
        return {'folder': path, 'kind': 'flat', 'holder': row['pool_lease']['holder'], 'bound': True}
    if any(other != path and migration_checkout_conflict(row, other, path, c['gitdir'])
           for other, row in store.data['checkouts'].items()):
        raise TaskError('Another task claim identifies this checkout')
    if any(migration_checkout_conflict(row, other, path, c['gitdir'])
           for other, row in store.data.get('flat_adoptions', {}).items()):
        raise TaskError('A Treehouse adoption is already pending')
    kind = 'reserved' if reserve else 'legacy' if claim else 'unassigned'
    holder = f'reserved:external:{reserve}' if reserve else f'herdr:imported:{claim["space"]}' if claim else 'treehouse:imported'
    report = {'folder': path, 'kind': kind, 'holder': holder, 'bound': False}
    if claim:
        if (any(claim.get(k) != c[k] for k in ('folder', 'gitdir', 'repo', 'main'))
                or claim.get('pool_return_started') or claim.get('close_action') or claim.get('detach_to')
                or (claim.get('launch') or {}).get('phase') not in (None, 'ready')):
            raise TaskError('The saved checkout claim is unresolved or identifies different Git data')
        task = store.task(claim['task'])
        if claim.get('placement_space'):
            if reserve or claim.get('pool_lease'):
                raise TaskError('A placed checkout needs an exact flat lease')
            binding, records = verified_imported_placement(store, task, claim)
            report['kind'] = 'flat'
            request = claim.get('request_id')
            if request and (any(row is not claim and row.get('request_id') == request
                                for table in ('tasks', 'checkouts', 'flat_leases')
                                for row in store.data.get(table, {}).values())
                            or any(request in store.data.get(table, {}) for table in ('pool_requests', 'flat_requests'))):
                raise TaskError('The legacy checkout request collides with another request')
    if not apply:
        return report
    slot = pool_slot(c, path)
    if not slot or slot.get('status') not in ('leased', "you're here") or slot.get('lease_holder') != holder:
        raise TaskError('Import the exact checkout into Treehouse with the planned lease holder before binding')
    lease = lease_identity(slot)
    if not claim:
        return report
    if claim.get('pool_lease', lease) != lease or lease['id'] in leases or any(
            row is not claim and (row.get('pool_lease') or {}).get('id') == lease['id']
            for row in store.data['checkouts'].values()):
        raise TaskError('Conflicting existing Treehouse lease; both assignments retained')
    if report['kind'] == 'flat':
        binding['lease'] = lease
        publish_migrated_flat(store, binding, records, request, awaiting_first_use=True)
    else:
        claim['pool_lease'] = lease
    store.save()
    return {**report, 'bound': True}


def migrate_placement(store, args):
    task = store.task(args.task)
    path = Path(args.folder).expanduser()
    if not path.is_absolute():
        raise TaskError('Use the absolute legacy checkout folder')
    folder = str(path.resolve())
    path = migration_path(store, task['id'], folder)
    journal = json.loads(path.read_text()) if path.exists() else None
    claim = store.data['checkouts'].get(folder)
    if not claim:
        if journal and journal.get('original_claim') and journal['binding']['lease']:
            binding = journal['binding']
            expected = migrated_flat_row(binding, journal['tabs'])
            current = store.data.get('flat_leases', {}).get(binding['lease']['id'])
            if current and all(current.get(k) == expected[k] for k in
                               ('task', 'folder', 'repo', 'gitdir', 'space', 'pool_lease', 'migrated_tabs', 'migrated_terminals')):
                return {'task': task['id'], 'folder': folder, 'source': binding['source'], 'target': binding['target'],
                        'finalized': True, 'eligible': [], 'migrated': [], 'retained': {}}
        raise TaskError('No exact legacy checkout assignment or completed managed transition for this folder')
    binding = legacy_migration_binding(store, task, claim)
    source, target = binding['source'], binding['target']
    journal = journal or {'binding': binding, 'tabs': {}}
    records = journal['tabs']
    if journal['binding'] != binding:
        raise TaskError('The saved migration binding changed; restore the exact assignment before retrying')
    pin = {'phase': 'migrating-flat'}
    pinned = claim.get('launch') == pin
    original = journal.get('original_claim')
    report = {'task': task['id'], 'folder': folder, 'source': source, 'target': target,
              'eligible': [], 'migrated': [], 'panes': {}, 'identities': {}, 'retained': {}, 'finalized': False}
    if claim.get('placement_space'):
        if (original and not binding['lease'] and claim == {**original, 'placement_space': target,
                                                            **migration_metadata(records)}):
            return {**report, 'finalized': True}
        raise TaskError('Conflicting migrated claim; original assignment retained')
    if (pinned and original is None) or (original is not None and claim != (dict(original, launch=pin) if pinned else original)):
        raise TaskError('The registry no longer matches the durable migration intent; reservation retained')

    def read_layout():
        version, layout = read_app_layout(require_initialized=True)
        child = has_task_root(layout['spaces'], {'id': source, 'folder': folder})
        if ((not pinned and not child) or
                not has_task_root(layout['spaces'], {'id': target, 'folder': binding['anchor']})):
            raise TaskError('The expected native Spaces are unavailable; no Space was recreated')
        return version, layout

    def save():
        path.parent.mkdir(mode=0o700, exist_ok=True)
        write_json(path, journal)

    with (store.worktree_lease(folder) if args.apply else contextlib.nullcontext()):
        verify_legacy_migration_lease(task, binding)
        if git_in_progress(claim):
            raise TaskError('The legacy checkout has an unfinished Git operation')
        _, initial = read_layout()
        source_tabs = next((space['tabs'] for space in initial['spaces'] if space['id'] == source), [])
        tabs = dict.fromkeys([tid for tid, row in records.items() if not row.get('done')] +
                             [tab['id'] for tab in source_tabs])
        projected = dict(records)
        for tid in tabs:
            version, layout = read_layout()
            pending = records.get(tid)
            try:
                owner, tab, terminals = migration_tab(layout, binding, tid)
                if pending and pending.get('done'):
                    raise TaskError('A previously completed tab is back in the legacy Space')
                if not pending and owner['id'] != source:
                    raise TaskError('Tab left the legacy Space without a migration intent')
                allowed = (source, target) if pending and owner['id'] == target else (source,)
                current, _ = migration_snapshot(tab, terminals, claim, binding, allowed, pending)
            except TaskError as exc:
                if pending and not pending.get('done'):
                    raise TaskError(f'Pending placement for {tid}: {exc}; legacy assignment retained') from exc
                report['retained'][tid] = str(exc)
                continue
            report['eligible'].append(tid)
            report['panes'][tid] = terminals
            report['identities'][tid] = migration_panes(current)
            projected[tid] = current
            if not args.apply:
                continue
            try:
                if store.data['version'] < 3:
                    store.data['version'] = 3
                    store.save()  # Fence v2 before publishing new-format intent or touching layout.
                if not pending:
                    records[tid] = current
                    save()  # Intent precedes the CAS, including a possibly lost reply.
                if owner['id'] == source:
                    verify_legacy_migration_lease(task, binding)
                    migration_snapshot(tab, terminals, claim, binding, (source,), current)
                    owner['tabs'].remove(tab)
                    next(space for space in layout['spaces'] if space['id'] == target)['tabs'].append(tab)
                    app_document('doc.set', value=layout, version=version)
                def at_destination():
                    _, fresh_layout = read_layout()
                    placed, placed_tab, addresses = migration_tab(fresh_layout, binding, tid)
                    if placed['id'] != target or addresses != terminals:
                        raise TaskError('The exact terminal tab is not uniquely in the destination')
                    return migration_snapshot(placed_tab, addresses, claim, binding, (source, target), current)[1]

                for i, terminal in enumerate(terminals):
                    if not migration_labels_ok(at_destination()[i], tid, binding):
                        verify_legacy_migration_lease(task, binding)
                        command(['hc', 'label', terminal, 'herdr.space=' + target, 'herdr.tab=' + tid,
                                 'orchestration.task=' + task['id'], '--json'])
                if not all(migration_labels_ok(labels, tid, binding) for labels in at_destination()):
                    raise TaskError('Placement verification failed')
                records[tid]['done'] = True
                save()
                report['migrated'].append(tid)
            except (TaskError, OSError, ValueError) as exc:
                raise TaskError(f'Placement of {tid} not confirmed: {exc}; retry the same task and checkout',
                                tab=tid, task=task['id'], folder=folder) from exc
        if target != task['id']:
            report['finalization_blocked'] = 'Linked-root alias: legacy assignment and Space retained'
            return report
        if (source in (task.get('launch_space'), task.get('detached_space'))
                or (task.get('launch') or {}).get('phase') not in (None, 'ready')):
            report['finalization_blocked'] = 'Task has a legacy launch/detach dependency; child Space retained'
            return report
        version, layout = read_layout()
        child = next((space for space in layout['spaces'] if space['id'] == source), None)
        if child is not None and any(args.apply or t['id'] not in report['eligible'] for t in child['tabs']):
            report['finalization_blocked'] = 'Child still has native tabs; legacy assignment and Space retained'
            return report
        try:
            verify_migrated_child(layout, records if args.apply else projected, claim, binding, preview=not args.apply)
        except TaskError as exc:
            if pinned:
                raise
            report['finalization_blocked'] = str(exc)
            return report
        lease_id = binding['lease']['id'] if binding['lease'] else None
        request_id = claim.get('request_id')
        if request_id:
            other_requests = [row for table in ('tasks', 'checkouts', 'flat_leases')
                              for row in store.data.get(table, {}).values() if row is not claim]
            if (any(row.get('request_id') == request_id for row in other_requests)
                    or any(request_id in store.data.get(table, {}) for table in ('pool_requests', 'flat_requests'))):
                message = 'The legacy request ID conflicts with another saved request; child retained'
                if pinned:
                    raise TaskError(message)
                report['finalization_blocked'] = message
                return report
        verify_legacy_migration_lease(task, binding)
        if not args.apply:
            report['would_finalize'] = 'promote-lease' if lease_id else 'retain-claim'
            return report
        if not pinned:
            journal['original_claim'] = dict(claim)
            save()
            claim['launch'] = pin
            store.data['version'] = 3
            store.save()  # Prevent observe/return from reclaiming after an uncertain CAS.
            pinned = True
        try:
            if child is not None:
                layout['spaces'].remove(child)
                app_document('doc.set', value=layout, version=version)
            _, layout = read_layout()
            if any(space['id'] == source for space in layout['spaces']):
                raise TaskError('Legacy Space still exists in the current document')
            verify_migrated_child(layout, records, claim, binding)
            verify_legacy_migration_lease(task, binding)
        except (TaskError, OSError, ValueError) as exc:
            raise TaskError(f'Finalization not confirmed: {exc}; the legacy lease is pinned, retry the same task and checkout',
                            task=task['id'], folder=folder) from exc
        if not lease_id:
            store.data['checkouts'][folder] = {**journal['original_claim'], 'placement_space': target,
                                               **migration_metadata(records)}
            store.data['version'] = 3
            store.save()
            return {**report, 'finalized': True}
        publish_migrated_flat(store, binding, records, request_id)
        store.save()  # Publish the receipt, request tombstone and removal together.
        report['finalized'] = True
    return report


def has_task_root(spaces, root):
    matches = [space for space in spaces if space['id'] == root['id']]
    if not matches:
        return False
    found = matches[0]
    folder = found.get('folder')
    if (len(matches) != 1 or not isinstance(found.get('tabs'), list)
            or not isinstance(folder, str) or not Path(folder).is_absolute()
            or Path(folder).resolve() != Path(root['folder']).resolve()):
        raise TaskError('Saved native Space does not match its default working directory')
    return True


def materialize_root(root, child, retry, guard_live=False):
    """Append an empty Space with CAS. A lost reply can be retried using the same ID."""
    try:
        version, value = read_app_layout()
        if has_task_root(value['spaces'], root):
            return
        if guard_live and any(live_space_details(root['id'])):
            raise TaskError('A live Main terminal still has this ID; inspect the native Space before retrying')
        space = {k: root[k] for k in ('id', 'name', 'folder')}
        app_document('doc.set', value={**value, 'spaces': [*value['spaces'], {**space, 'tabs': []}]}, version=version)
        _, confirmed = read_app_layout()
        if not has_task_root(confirmed['spaces'], root):
            raise TaskError('Saved native root is missing after the document write')
    except (TaskError, OSError, ValueError, KeyError, TypeError, AttributeError) as e:
        context = {'task': root['id'], 'space': child['space'], 'folder': child['folder']}
        if root.get('request_id'):
            context['request_id'] = root['request_id']
        raise TaskError(f'Could not confirm the native task root. {retry}: {e}', **context) from e


def start_shell(store, sid, folder, name, record):
    """Persist intent first. An uncertain launch remains reserved for recovery."""
    record['launch'] = {'phase': 'pending', 'at': int(time.time())}
    store.save()
    try:
        result = json.loads(command(['hc', 'run', '--bg', '--json', '--keep', '--no-parent', '--outlive-parent',
            '--name', 'task-' + uuid.uuid4().hex[:12], '--cwd', folder,
            '--label', 'herdr.space=' + sid, '--label', 'herdr.tab=tb-task-' + uuid.uuid4().hex,
            '--label', 'task.space=' + sid, '--label', 'session.title=' + name]))
        address = result.get('address')
        if not isinstance(address, str) or not address.startswith('t') or '/' in address:
            raise TaskError('hc run returned no local terminal address')
        detail = json.loads(command(['hc', 'get', address, '--json']))
        if (detail.get('labels') or {}).get('herdr.space') != sid or Path(detail.get('cwd') or '').resolve() != Path(folder).resolve():
            raise TaskError('Native launch identity does not match its saved intent')
        record['launch']['phase'] = 'ready'
        store.save()
        return address
    except (TaskError, ValueError, TypeError, AttributeError) as e:
        record['launch']['phase'] = 'unknown'
        store.save()
        raise TaskError('Launch outcome uncertain; run reconcile before retrying: ' + str(e), space=sid, folder=folder) from e


def request_record(store, request_id):
    if request_id:
        records = [*store.data['tasks'].values(), *store.data['checkouts'].values()]
        return next((r for r in records if r.get('request_id') == request_id), None)


def require_ready(row, space):
    if row.get('launch', {}).get('phase') != 'ready':
        raise TaskError('Existing request has an uncertain result; reconcile it, do not relaunch', space=space, folder=row['folder'])


def request_result(store, request_id, folder, task):
    row = request_record(store, request_id)
    if row:
        if row['folder'] != folder or row.get('task') != task:
            raise TaskError('Request ID was already used with another operation')
        require_ready(row, row['space'])
        return dict(row)


def task_result(root, child=None):
    if child:
        return {**root, 'space': child['space'], 'checkout': child}
    return {**root, 'space': root['id']}


def ensure_root(store, ident):
    """Restore only a registered main/plain task's exact root; never start a shell."""
    task = store.task(ident)
    if task.get('main') is False:
        raise TaskError('Legacy linked-root task requires its existing Space or ensure-main, not ensure-root')
    launch = task.get('launch')
    if launch is not None and (not isinstance(launch, dict) or launch.get('phase') not in (None, 'ready')):
        raise TaskError('Registered task launch is pending/unknown; reconcile it before restoring its root', space=ident)
    current = resolve_directory(task['folder'], exact=True)
    if any(current.get(key) != task.get(key) for key in ('folder', 'repo', 'gitdir', 'main', 'checkout_root')):
        raise TaskError('The registered task directory identity changed; inspect before restoring its root')
    materialize_root(task, {'space': ident, 'folder': task['folder']},
                     'Retry ensure-root with the same --task', guard_live=True)
    return {'task': ident, 'space': ident, 'folder': task['folder']}


def archive_task_space(store, task, space):
    ident = task['id']
    aliases = [row for row in store.data['tasks'].values()
               if (row.get('main_space') or {}).get('space') == space]
    if ((task.get('launch') or {}).get('phase') not in (None, 'ready')
            or any(row['space'] == space for row in store.data['checkouts'].values())):
        raise TaskError('The original task Space has an uncertain or conflicting assignment')
    if space == ident and not aliases:
        if task.get('main') is not False:
            return ensure_root(store, ident)
        if not matches_checkout(task['folder'], task):
            raise TaskError('The original task checkout identity changed')
        if task.get('pool_lease'):
            slot = pool_slot(task, task['folder'])
            if not slot or slot.get('status') not in ('leased', "you're here") or lease_identity(slot) != task['pool_lease']:
                raise TaskError('The original task checkout reservation changed')
        root = task
    elif aliases == [task] and space not in store.data['tasks']:
        alias = task['main_space']
        if (alias.get('phase') != 'ready' or task.get('main') is not False
                or not task.get('repo') or repository_main(task['repo'], [alias['folder']])['folder'] != alias['folder']):
            raise TaskError('The original Main Space binding changed')
        root = {'id': space, 'name': 'Main', 'folder': alias['folder']}
    else:
        raise TaskError('The original Space is not a unique destination of this task')
    destination = {'task': ident, 'space': space, 'folder': root['folder']}
    materialize_root(root, destination, 'Retry restoring the archived session', guard_live=True)
    return destination


def ensure_archive_space(store, task_id, space, cwd):
    """Reopen the original native Space without starting an agent or reserving a checkout."""
    task = store.task(task_id)
    matches = [row for row in store.data['checkouts'].values() if row.get('space') == space]
    path = Path(cwd)
    if not path.is_absolute() or {'..', '.'}.intersection(cwd.split('/')) or not path.is_dir():
        raise TaskError('The original working directory is unavailable')
    direct = space == task_id and task.get('main') is False and len(matches) == 1
    if not direct and (space == task_id or (task.get('main_space') or {}).get('space') == space):
        physical = path.resolve(strict=True)
        for table in ('checkouts', 'flat_leases', 'flat_adoptions'):
            for row in store.data.get(table, {}).values():
                if not physical.is_relative_to(Path(row['folder']).resolve()):
                    continue
                if (table != 'checkouts' or row.get('task') != task_id or row.get('placement_space') != space
                        or row.get('pool_lease') or row.get('pool_return_started')
                        or (row.get('launch') or {}).get('phase') not in (None, 'ready')
                        or not matches_checkout(physical, row)):
                    raise TaskError('The original directory has a different or unresolved checkout assignment')
        return archive_task_space(store, task, space)
    if (len(matches) != 1 or matches[0].get('task') != task_id
            or (space in store.data['tasks'] and not direct) or store.main_owner(space)):
        raise TaskError('The archived Space no longer has a unique linked checkout assignment')
    claim = matches[0]
    if (not claim.get('repo') or claim['repo'] != task.get('repo') or claim.get('main') is not False
            or (direct and any(claim.get(key) != task.get(key) for key in ('folder', 'gitdir')))
            or store.protected_legacy_placement(claim)
            or any(claim.get(key) for key in ('close_action', 'detach_to', 'pool_return_started'))
            or any((row.get('launch') or {}).get('phase') not in (None, 'ready') for row in (claim, task))):
        raise TaskError('The archived checkout assignment changed or is still being updated')
    folder = claim['folder']
    with store.worktree_lease(folder):
        if (not path.is_absolute() or not path.resolve(strict=True).is_relative_to(folder)
                or not matches_checkout(cwd, claim)):
            raise TaskError('The original working directory no longer matches the saved Git checkout')
        for table in ('checkouts', 'flat_leases', 'flat_adoptions'):
            if any(row is not claim and (row.get('folder') == folder or row.get('gitdir') == claim['gitdir']
                                         or row.get('space') == space) for row in store.data.get(table, {}).values()):
                raise TaskError('The archived checkout has a conflicting assignment')
        if claim.get('pool_lease'):
            slot = pool_slot(claim, folder)
            if (not slot or slot.get('status') not in ('leased', "you're here")
                    or lease_identity(slot) != claim['pool_lease']):
                raise TaskError('The archived checkout reservation changed')
        native = {'id': space, 'folder': folder, 'name': task['name'] if direct else Path(folder).name}
        materialize_root(native, claim, 'Retry restoring the archived session', guard_live=True)
    return {'task': task_id, 'space': space, 'folder': folder}


def suggest_worktree(store, repo, probe_slot=False):
    """Read-only next-slot suggestion, using the highest known slot number plus one."""
    selected = checkout(repo)
    main = repository_main(selected['repo'])
    if repository_pool(main) == 'treehouse':
        result = {'pool': 'treehouse', 'folder': '', 'branch': ''}
        if probe_slot:
            slot = pool_slot(main, selected['folder'])
            result['slot'] = ({'status': slot['status'], 'leased': bool(slot.get('lease_id')),
                               'reserved': reserved_treehouse_slot(slot)} if slot else None)
        return result
    root = Path(main['folder']); prefix = root.name
    names = [p.name for p in root.parent.iterdir()]
    listed = command(['git', '--git-dir', main['repo'], 'worktree', 'list', '--porcelain', '-z'])
    names.extend(Path(x[9:]).name for x in listed.split('\0') if x.startswith('worktree '))
    names.extend(Path(r['folder']).name for r in (*store.data['tasks'].values(), *store.data['checkouts'].values())
                 if r.get('repo') == main['repo'])
    refs = command(['git', '--git-dir', main['repo'], 'for-each-ref', '--format=%(refname)', 'refs/heads/'])
    branches = {r.removeprefix('refs/heads/') for r in refs.splitlines()}
    names.extend(branches)
    pattern = re.compile(re.escape(prefix) + r'(\d+)(?:-|$)')
    numbers = [int(match.group(1)) for name in names if (match := pattern.match(name))]
    number = max([1, *numbers]) + 1
    while True:
        name = prefix + str(number); folder = root.parent / name; branch = name + '-idle'
        if not folder.exists() and not folder.is_symlink() and branch not in branches:
            command(['git', 'check-ref-format', '--branch', branch])
            return {'folder': str(folder), 'branch': branch}
        number += 1


def create_empty_task(store, folder, name, request_id, directory=False):
    """Reserve/materialize exact empty Spaces, with no implicit terminal launch."""
    c = resolve_directory(folder, (*store.data['checkouts'].values(), *store.data.get('flat_leases', {}).values()), exact=True) if directory else checkout(folder)
    root = request_record(store, request_id)
    child = None
    if root:
        if not root.get('empty') or 'id' not in root:
            raise TaskError('Request ID was already used with another operation')
        if root.get('launch_space'):
            child = store.assignment(root['launch_space'])
            if not child or child['task'] != root['id']:
                raise TaskError('The original checkout assignment has changed; inspect the saved task')
        target = child or root
        if target['folder'] != c['folder'] or target['gitdir'] != c['gitdir']:
            raise TaskError('Request ID was already used with another directory')
        if target.get('launch', {}).get('phase') not in ('ready', 'creating-root'):
            raise TaskError('Unexpected empty task state; inspect its saved intent')
    else:
        if not directory:
            assert_available(c, store.native(c['repo']))
        anchor = repository_main(c['repo']) if c['main'] is False else c
        root = store.add_task('sp-task-' + uuid.uuid4().hex, name.strip() or 'Unsorted',
                              anchor['folder'], metadata=anchor if directory else None)
        root.update(empty=True, request_id=request_id or uuid.uuid4().hex,
                    launch={'phase': 'creating-root', 'at': int(time.time())})
        if c['main'] is False:
            child = store.claim(c['folder'], root['id'], 'sp-task-' + uuid.uuid4().hex)
            root['launch_space'] = child['space']
            child['launch'] = {'phase': 'creating-root', 'at': int(time.time())}
        store.save()
    retry = 'Retry create --empty with the same --request-id'
    target = child or {'space': root['id'], 'folder': root['folder']}
    materialize_root(root, target, retry)
    if child:
        materialize_root({'id': child['space'], 'name': Path(child['folder']).name,
                          'folder': child['folder']}, child, retry)
        child['launch']['phase'] = 'ready'
    root['launch']['phase'] = 'ready'
    store.save()
    return task_result(root, child)


def attach_empty(store, task, folder, request_id):
    parent = store.task(task)
    c = checkout(folder)
    if not parent.get('repo') or parent['repo'] != c['repo'] or c['main']:
        raise TaskError('Attach an existing linked checkout from the selected repository')
    row = request_record(store, request_id)
    if row:
        if ('id' in row or not row.get('empty') or row['task'] != task
                or row['folder'] != c['folder'] or row['gitdir'] != c['gitdir']):
            raise TaskError('Request ID was already used with another operation')
        if row.get('launch', {}).get('phase') == 'ready':
            return dict(row)
        if row.get('launch', {}).get('phase') != 'creating-root':
            raise TaskError('Unexpected empty checkout state; inspect the saved intent')
    else:
        assert_available(c, store.native(c['repo']))
        row = store.claim(c['folder'], task, 'sp-task-' + uuid.uuid4().hex)
        row.update(empty=True, request_id=request_id or uuid.uuid4().hex,
                   launch={'phase': 'creating-root', 'at': int(time.time())})
        store.save()
    retry = 'Retry attach --empty with the same --request-id'
    materialize_root(parent, row, retry)
    materialize_root({'id': row['space'], 'name': Path(c['folder']).name,
                      'folder': c['folder']}, row, retry)
    row['launch']['phase'] = 'ready'
    store.save()
    return dict(row)


def create_task(store, folder, name, request_id, directory=False, empty=False):
    if empty:
        return create_empty_task(store, folder, name, request_id, directory)
    c = resolve_directory(folder, (*store.data['checkouts'].values(), *store.data.get('flat_leases', {}).values()), exact=True) if directory else checkout(folder)
    root = request_record(store, request_id)
    child = None
    if root:
        if root.get('empty'):
            raise TaskError('Request ID belongs to an empty task; retry with --empty')
        if 'id' not in root:
            raise TaskError('Request ID was already used with another operation')
        if root.get('launch_space'):
            child = store.assignment(root['launch_space'])
            if not child or child['task'] != root['id']:
                raise TaskError('The original checkout assignment has changed; inspect the saved task')
        launch = child or root
        if launch['folder'] != c['folder'] or launch['gitdir'] != c['gitdir']:
            raise TaskError('Request ID was already used with another operation')
        if not child or child['launch']['phase'] != 'creating-root':
            require_ready(launch, launch.get('space') or root['id'])
            return task_result(root, child)
        assert_available(c, store.native(c['repo']))
    else:
        if not directory:
            assert_available(c, store.native(c['repo']))
        anchor = repository_main(c['repo']) if c['main'] is False else c
        root = store.add_task('sp-task-' + uuid.uuid4().hex, name.strip() or Path(c['folder']).name,
                              anchor['folder'], metadata=anchor if directory else None)
        root['request_id'] = request_id or uuid.uuid4().hex
        if c['main'] is False:
            child = store.claim(c['folder'], root['id'], 'sp-task-' + uuid.uuid4().hex)
            root['launch_space'] = child['space']
            child['launch'] = {'phase': 'creating-root', 'at': int(time.time())}
            store.save()

    if child:
        materialize_root(root, child, 'Retry create with the same --request-id')
    sid = child['space'] if child else root['id']
    title = Path(c['folder']).name if child else root['name']
    terminal = start_shell(store, sid, c['folder'], title, child or root)
    return {**task_result(root, child), 'terminal': terminal}


def inventory(store, repo):
    c = checkout(repo)
    protected = protected_worktrees()
    pool = repository_pool(c)
    slots = {str(Path(r['path']).resolve()): r for r in pool_command(c, ['status', '--json'])
             if r.get('lease_holder') not in pending_pool_holders(store)} if pool == 'treehouse' else {}
    activity = None
    with contextlib.suppress(TaskError, OSError, ValueError, KeyError, TypeError, AttributeError):
        activity = closure_activity()
    # Keep fresh terminal observations, even if they appeared after the core check.
    live = store.native(c['repo'], activity[0] if activity is not None else None)
    live_ids = {row['space'] for row in live}

    def status(folder, claim):
        state = None
        if claim:
            state = ('unverified' if activity is None else
                     'open' if claim['space'] in activity[0] or claim['space'] in live_ids else 'closed')
        return {'owner': claim, 'owner_state': state, 'protected': folder in protected,
                'verified': activity is not None,
                'in_use': activity is not None and any(path.is_relative_to(folder) for path in activity[1]),
                'spaces': [row for row in live if row['folder'] == folder]}

    raw = command(['git', '-C', c['folder'], 'worktree', 'list', '--porcelain', '-z'])
    rows = []
    for record in raw.split('\0\0'):
        fields = record.strip('\0').split('\0')
        path = next((s[9:] for s in fields if s.startswith('worktree ')), None)
        if not path:
            continue
        try:
            item = checkout(path)
        except (OSError, TaskError):
            continue
        folder = item['folder']
        claim = next((r for r in store.data.get('flat_leases', {}).values() if r['gitdir'] == item['gitdir']), None)
        claim = claim or store.data['checkouts'].get(folder) or next(
            (row for row in store.data['checkouts'].values() if row.get('gitdir') == item['gitdir']), None)
        operation = None if item['main'] else git_in_progress(item)
        facts = status(folder, claim)
        if (claim and not claim.get('flat') and claim['folder'] == folder and facts['owner_state'] == 'closed'
                and not (operation or facts['protected'] or facts['in_use'] or facts['spaces'])
                and store.reclaim_closed_checkout(claim, activity)):
            claim = None
            facts.update(owner=None, owner_state=None)
        rows.append({**item, **facts,
                     **({'moved_from': claim['folder']} if claim and claim['folder'] != folder else {}),
                     'branch': next((s[7:].removeprefix('refs/heads/') for s in fields if s.startswith('branch ')), ''),
                     **({'operation': operation} if operation else {}),
                     'available': item['main'] or (facts['verified'] and not
                         (claim or operation or facts['spaces'] or facts['protected'] or facts['in_use'])
                         and (pool != 'treehouse' or slots.get(folder, {}).get('status') == 'leased'))})
    present = {row['folder'] for row in rows} | {row['moved_from'] for row in rows if row.get('moved_from')}
    for path, row in store.data['checkouts'].items():
        if row['repo'] == c['repo'] and path not in present:
            rows.append({**row, **status(path, row), 'available': False,
                         'missing': not Path(path).exists(), 'branch': ''})
    return {'checkouts': rows, **({'pool': pool} if pool == 'treehouse' else {})}


def repository_default_ref(task):
    main = repository_main(task['repo'])
    try:
        return command(['git', '-C', main['folder'], 'symbolic-ref', 'refs/remotes/origin/HEAD']).strip()
    except TaskError:
        # A local-only repository may not have a cached origin default.
        return command(['git', '-C', main['folder'], 'rev-parse', 'HEAD']).strip()


def worktree_paths(repo):
    raw = command(['git', '--git-dir', repo, 'worktree', 'list', '--porcelain', '-z'])
    return {Path(entry[9:]).resolve() for entry in raw.split('\0') if entry.startswith('worktree ')}


def creation_record(row):
    return bool(row.get('creation') or row.get('start_point_commit')
                or (row.get('launch') or {}).get('phase') in ('creating-checkout', 'checkout-created'))


def repository_pool(repo):
    return command(['git', '-C', repo['folder'], 'config', '--local', '--get',
                    '--default', 'git', 'herdr.worktreePool']).strip()


def pool_command(repo, args, *, json_output=True):
    main = repository_main(repo['repo'])
    env = {key: value for key, value in os.environ.items()
           if key not in ('GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_PREFIX')}
    reply = command(['treehouse', *args], cwd=main['folder'], env=env, timeout=None)
    if json_output:
        try:
            return json.loads(reply)
        except ValueError as exc:
            raise TaskError('Treehouse returned invalid JSON; inspect the saved operation before retrying') from exc
    return reply


def pool_slot(repo, folder):
    return next((row for row in pool_command(repo, ['status', '--json'])
                 if Path(row['path']).resolve() == Path(folder).resolve()), None)


def pending_pool_holders(store):
    legacy = {'herdr:' + r['space'] for r in store.data.get('pool_requests', {}).values()}
    return (legacy | {r['holder'] for r in store.data.get('flat_requests', {}).values() if r.get('holder') and not r.get('released')}
            | {r['holder'] for r in store.data.get('flat_adoptions', {}).values()})


def lease_identity(slot):
    identity = {'id': slot.get('lease_id'), 'holder': slot.get('lease_holder', '')}
    if not identity['id']:
        raise TaskError('Treehouse did not return a durable lease identity')
    return identity


def new_treehouse_worktree(store, args, task):
    if args.folder:
        raise TaskError('Treehouse chooses the worktree directory; omit --folder')
    command(['git', '-C', task['folder'], 'check-ref-format', '--branch', args.branch])
    base = args.start_point
    if not base:
        main = repository_main(task['repo'])
        try:
            base = command(['git', '-C', main['folder'], 'symbolic-ref', 'refs/remotes/origin/HEAD']).strip()
        except TaskError:
            base = command(['git', '-C', main['folder'], 'symbolic-ref', 'HEAD']).strip()
    base = base.removeprefix('refs/remotes/origin/').removeprefix('origin/').removeprefix('refs/heads/')
    if args.branch.startswith('-') or base.startswith('-'):
        raise TaskError('Supply a valid new branch and Treehouse base branch')
    request = args.request_id or uuid.uuid4().hex
    intent = {'task': args.task, 'repo': task['repo'], 'branch': args.branch, 'base': base}
    if current := request_record(store, request):
        if current.get('pool_creation') != intent:
            raise TaskError('Request ID was already used with another operation')
        return resume_worktree(store, current['space'])
    pending = store.data.setdefault('pool_requests', {})
    if current := pending.get(request):
        if current['intent'] != intent:
            raise TaskError('Request ID was already used with another operation')
    else:
        current = {'intent': intent, 'space': 'sp-task-' + uuid.uuid4().hex}
        pending[request] = current
        store.save()
    return resume_pool_creation(store, request, current)


def resume_pool_creation(store, request, pending):
    intent, space = pending['intent'], pending['space']
    task = store.task(intent['task'])
    if task['repo'] != intent['repo'] or checkout(task['folder'])['repo'] != intent['repo']:
        raise TaskError('The task no longer points to the saved Treehouse repository')
    holder = 'herdr:' + space

    def recorded_lease():
        rows = [r for r in pool_command(task, ['status', '--json']) if r.get('lease_holder') == holder]
        if len(rows) > 1:
            raise TaskError('Multiple Treehouse slots have this request holder; inspect them before retrying')
        return rows[0] if rows else None

    with store.worktree_lease(holder):
        with store.without_lock():
            slot = recorded_lease()
            if not slot:
                try:
                    slot = pool_command(task, ['get', '--no-fetch', '--unique-leaf', '--base', intent['base'],
                                              '--branch', intent['branch'], '--lease', '--json', '--lease-holder', holder])
                except TaskError:
                    slot = recorded_lease()
                    if not slot:
                        raise
            actual = checkout(slot['path'])
            lease = lease_identity(slot)
            if (actual['main'] or actual['repo'] != intent['repo'] or lease['holder'] != holder
                    or close_git(actual, ['branch', '--show-current']).strip() != intent['branch']):
                raise TaskError('Treehouse slot identity or branch differs from the saved intent')
            start = close_git(actual, ['rev-parse', 'HEAD']).strip()
        if store.data.get('pool_requests', {}).get(request) != pending:
            raise TaskError('The saved Treehouse request changed during allocation')
        store.check_free(actual['folder'], actual['gitdir'])
        store.data['checkouts'][actual['folder']] = {**actual, 'task': intent['task'], 'space': space,
            'request_id': request, 'pool_creation': intent, 'pool_lease': lease, 'start_point_commit': start,
            'launch': {'phase': 'checkout-created', 'at': int(time.time())}}
        del store.data['pool_requests'][request]
        store.save()
    return resume_worktree(store, space)


def flat_root(store, ident, *, ensure_alias=False):
    """Resolve the logical task to its native destination, not a pool repository."""
    task = store.task(ident)
    if task.get('main') is not False:
        return {**task, 'space': ident}
    alias = task.get('main_space') or {}
    if ensure_alias and alias.get('phase') != 'ready':
        alias = store.ensure_main(ident)
    if (alias.get('phase') != 'ready' or not alias.get('space')
            or not Path(alias.get('folder') or '').is_absolute()):
        raise TaskError('The legacy task has no verified ready Main alias; retry its explicit allocation or ensure-main')
    return {**task, 'space': alias['space'], 'folder': alias['folder']}


def flat_space_open(anchor):
    return has_task_root(read_app_layout(require_initialized=True)[1]['spaces'],
                         {'id': anchor['space'], 'folder': anchor['folder']})


def reserved_treehouse_slot(slot):
    return slot.get('lease_holder', '').startswith('reserved:external:')


def flat_slot(repo, folder):
    slot = pool_slot(repo, folder)
    if not slot or slot.get('status') not in ('leased', 'available', 'in-use', "you're here"):
        raise TaskError('Treehouse slot missing or not verified; lease retained')
    if reserved_treehouse_slot(slot):
        raise TaskError('Treehouse checkout is reserved for an external owner')
    return slot


def verify_flat_lease(store, task_id, folder):
    task = flat_root(store, task_id)
    c = checkout(folder)
    if (not Path(folder).is_absolute() or c['folder'] != str(Path(folder).resolve())
            or c['main'] or c['folder'] in protected_worktrees()):
        raise TaskError('Not an exact, eligible linked checkout')
    leases = store.data.get('flat_leases', {})
    rows = [row for row in leases.values() if row['folder'] == c['folder'] or row['gitdir'] == c['gitdir']]
    if len(rows) != 1:
        raise TaskError('Missing or ambiguous Treehouse checkout receipt')
    row = rows[0]
    lease = row['pool_lease']
    if (leases.get(lease['id']) != row or row['task'] != task_id or row['space'] != task['space']
            or any(row[key] != c[key] for key in ('folder', 'gitdir', 'repo')) or row.get('pool_return_started')
            or lease_identity(flat_slot(row, c['folder'])) != lease):
        raise TaskError('The exact Treehouse lease changed, belongs to another task or is returning')
    return row


def flat_request(store, request, intent, version=2):
    requests = store.data.setdefault('flat_requests', {})
    if request_record(store, request) or request in store.data.get('pool_requests', {}):
        raise TaskError('Request ID was already used with another operation')
    if request not in requests:
        store.require_version(version)  # Fence older writers before saving unfamiliar state.
        requests[request] = {'intent': intent, 'tab': 'tb-task-' + uuid.uuid4().hex, 'phase': 'new'}
        store.save()
    saved = requests[request]
    if saved['intent'] != intent or saved.get('released'):
        raise TaskError('Request changed or its lease was already released; do not replay it')
    return saved


def flat_receipt(store, task, c, lease, tab=None):
    store.check_free(c['folder'], c['gitdir'])
    leases = store.data.setdefault('flat_leases', {})
    if lease['id'] in leases or any(r.get('pool_lease', {}).get('id') == lease['id']
                                    for r in store.data['checkouts'].values()):
        raise TaskError('Treehouse lease ID already recorded elsewhere; no ambiguous receipt was written')
    row = {**c, 'flat': True, 'task': task['id'], 'space': task['space'], 'pool_lease': lease, 'tab': tab,
           'terminal': None, 'launch': {'phase': 'pending' if tab else 'ready'}}
    store.require_version(3 if task.get('repo') != c['repo'] else 2)
    leases[lease['id']] = row
    return row


def launch_argv(encoded):
    try:
        argv = json.loads(encoded)
    except (ValueError, TypeError) as exc:
        raise TaskError('Supply an argv JSON array of strings') from exc
    if not isinstance(argv, list) or not all(isinstance(arg, str) and '\x00' not in arg for arg in argv) or (argv and not argv[0]):
        raise TaskError('Supply an argv JSON array of strings')
    return argv


def allocate_flat_worktree(store, args, task, repo):
    if args.folder:
        raise TaskError('Treehouse chooses the worktree directory; omit --folder')
    if args.branch is not None:
        command(['git', '-C', repo['folder'], 'check-ref-format', '--branch', args.branch])
    if (args.branch or '').startswith('-') or (args.start_point or '').startswith('-'):
        raise TaskError('Invalid branch or base')
    request = args.request_id
    intent = {'task': task['id'], 'repo': repo['repo'], 'branch': args.branch, 'base': args.start_point}
    title, encoded = getattr(args, 'title', None), getattr(args, 'argv_json', None)
    argv = launch_argv(encoded) if encoded is not None else []
    if title is not None or encoded is not None:
        if title is not None and (len(title) > 160 or any(ord(char) < 32 or ord(char) == 127 for char in title)):
            raise TaskError('Supply a session title of at most 160 characters without control characters')
        intent.update(title=title, argv_hash=hashlib.sha256(json.dumps(argv).encode()).hexdigest())
    with store.worktree_lease('flat-request:' + request):
        saved = flat_request(store, request, intent, version=3 if repo['repo'] != task.get('repo') else 2)
        task = flat_root(store, args.task, ensure_alias=saved['phase'] == 'new')
        if saved.setdefault('space', task['space']) != task['space']:
            raise TaskError('The saved native Main destination changed; no allocation attempted')
        if not saved.get('lease_id'):
            if not flat_space_open(task):
                if saved['phase'] == 'new':
                    saved['released'] = True
                    store.save()
                if saved['phase'] != 'get-issued':
                    raise TaskError('The task Space is no longer open')
            if not saved.get('holder'):
                saved['holder'] = 'herdr:flat:' + uuid.uuid4().hex
                # Match the prior allocator’s cached default, including repos whose main checkout is on a personal branch.
                base = args.start_point or repository_default_ref(repo)
                if not args.start_point and not base.startswith('refs/'):
                    base = command(['git', '-C', repo['folder'], 'symbolic-ref', '--short', 'HEAD']).strip()
                saved['base'] = base.removeprefix('refs/remotes/origin/').removeprefix('origin/').removeprefix('refs/heads/')
                store.save()
            holder = saved['holder']
            def find_slot():
                rows = [r for r in pool_command(repo, ['status', '--json']) if r.get('lease_holder') == holder]
                if len(rows) > 1:
                    raise TaskError('Multiple slots report the saved Treehouse holder; inspect before proceeding')
                return rows[0] if rows else None
            with store.without_lock():
                slot = find_slot()
            saved = flat_request(store, request, intent)
            if not slot:
                if saved['phase'] == 'get-issued':
                    raise TaskError('Uncertain Treehouse acquire; no verified lease for the issued holder', request_id=request)
                saved['phase'] = 'get-issued'; store.save()
                flags = ['--branch', args.branch] if args.branch is not None else []
                reply = None
                with store.without_lock():
                    try:
                        reply = pool_command(repo, ['get', '--no-fetch', '--unique-leaf', '--base', saved['base'], *flags,
                                                    '--lease', '--json', '--lease-holder', holder])
                    except TaskError:
                        slot = find_slot()
                        if not slot: raise
                    else:
                        slot = find_slot()
                saved = flat_request(store, request, intent)
                if not slot or (reply is not None and (reply['path'], lease_identity(reply)) != (slot['path'], lease_identity(slot))):
                    raise TaskError('Treehouse acquire reply does not match the recorded slot')
            task = flat_root(store, args.task)
            if task['space'] != saved['space']:
                raise TaskError('The native Main destination changed during allocation; lease retained')
            c = checkout(slot['path']); lease = lease_identity(slot)
            if (slot.get('status') != 'leased' or c['main'] or c['repo'] != intent['repo'] or c['folder'] != str(Path(slot['path']).resolve())
                    or c['folder'] in protected_worktrees() or close_git(c, ['branch', '--show-current']).strip() != (args.branch or '')):
                raise TaskError('Treehouse returned a different checkout, branch or unusable slot; inspect the saved lease')
            flat_receipt(store, task, c, lease, saved['tab']); saved['lease_id'] = lease['id']; saved['phase'] = 'reserved'; store.save()
        return launch_flat_tab(store, request, title, argv)


def open_worktree_tab(store, task_id, folder, request, title, argv, expected_lease=None, cwd=None, *, reopen_archive=False):
    if not request or not isinstance(argv, list) or not all(isinstance(arg, str) and '\x00' not in arg for arg in argv) or (argv and not argv[0]):
        raise TaskError('Supply a request ID and an argv JSON array of strings')
    if reopen_archive and not expected_lease:
        raise TaskError('Reopening an archived worktree requires its original lease ID')
    row = verify_flat_lease(store, task_id, folder)
    if expected_lease is not None and expected_lease != row['pool_lease']['id']:
        raise TaskError('Archived lease ID no longer owns this checkout')
    directory = Path(row['folder'] if cwd is None else cwd)
    if not directory.is_absolute() or not directory.is_dir() or not directory.resolve().is_relative_to(row['folder']) or not matches_checkout(directory, row):
        raise TaskError('Tab cwd must be an existing directory inside this exact Git checkout')
    with store.worktree_lease('flat-request:' + request):
        saved = flat_request(store, request, {'task': task_id, 'lease': row['pool_lease']['id'], 'folder': row['folder'], 'cwd': str(directory.resolve()),
                                              'title': title, 'argv_hash': hashlib.sha256(json.dumps(argv).encode()).hexdigest()})
        saved['lease_id'] = row['pool_lease']['id']; store.save()
        return launch_flat_tab(store, request, title, argv, reopen_archive=reopen_archive)


def launch_flat_tab(store, request, title, argv, *, reopen_archive=False):
    saved = store.data['flat_requests'][request]; lease_id = saved['lease_id']
    row = store.data['flat_leases'][lease_id]; sid, tab, folder = row['space'], saved['tab'], row['folder']
    cwd = saved['intent'].get('cwd', folder)
    with store.worktree_lease('flat-lease:' + lease_id):
        verify_flat_lease(store, row['task'], folder)
        if saved['phase'] == 'ready':
            return {**row, 'tab': tab, 'terminal': saved['terminal']}
        if saved['phase'] == 'cancelled' and (not reopen_archive or saved.get('terminal')):
            raise TaskError('Launch cancelled because the original task closed')
        if saved['phase'] != 'run-issued':
            if not matches_checkout(cwd, row) or not Path(cwd).resolve().is_relative_to(folder):
                raise TaskError('The requested cwd changed before launch; checkout retained')
            if not flat_space_open(flat_root(store, row['task'])):
                if reopen_archive:
                    archive_task_space(store, store.task(row['task']), sid)
                else:
                    saved['phase'] = 'cancelled'
                    if row['tab'] == tab: row['launch']['phase'] = 'ready'
                    store.save(); raise TaskError('The task closed before tab launch; lease retained for guarded return')
            saved['phase'] = 'run-issued'; store.save()
            with store.without_lock():
                reply = json.loads(command(['hc', 'run', '--bg', '--json', '--keep', '--no-parent', '--outlive-parent',
                                            '--name', 'tab-' + tab[-20:], '--cwd', cwd, '--label', 'herdr.space=' + sid,
                                            '--label', 'herdr.tab=' + tab, '--label', 'session.title=' + (title or Path(folder).name),
                                            *(['--', *argv] if argv else [])]))
            saved = store.data['flat_requests'][request]; row = store.data['flat_leases'][lease_id]
            saved['terminal'] = reply['address']; store.save()
        # A lost run reply can only resume this tab. Space labels alone are shared by every checkout.
        def matches(detail):
            labels = detail.get('labels') or {}
            return labels.get('herdr.tab') == tab and labels.get('herdr.space') == sid and Path(detail['cwd']).resolve() == Path(cwd)
        if saved.get('terminal'):
            addresses = [saved['terminal']]
        else:
            addresses = [t['address'] for t in json.loads(command(['hc', 'ls', '--all', '--json']))['terminals']
                         if '/' not in t['address'] and t.get('cwd') and Path(t['cwd']).resolve() == Path(cwd)]
        found = []; finished = set()
        for addr in addresses:
            if '/' in addr or not addr.startswith('t'): raise TaskError('Invalid host-local terminal address')
            detail = json.loads(command(['hc','get',addr,'--json']))
            if detail['address'] == addr and matches(detail):
                found.append(addr)
                if detail.get('state') == 'finished': finished.add(addr)
        if len(found) != 1:
            raise TaskError('Uncertain launch: no unique terminal matches the saved tab; never relaunch on retry')
        terminal = found[0]
        placements = [(s['id'], t['id']) for s in read_app_layout(require_initialized=True)[1]['spaces'] for t in s['tabs']
                      if terminal in tab_terminals(t['root'])]
        if not placements and terminal in finished:
            saved.update(phase='cancelled', terminal=terminal)
            if row['tab'] == tab: row['launch']['phase'] = 'ready'
            store.save(); raise TaskError('The original terminal finished before attachment; no replacement started')
        if placements != [(sid, tab)]:
            raise TaskError('Waiting for exact native tab placement', waiting=True, tab=tab)
        saved.update(phase='ready', terminal=terminal)
        if row['tab'] == tab: row.update(terminal=terminal, launch={'phase':'ready'})
        row.pop('awaiting_first_use', None)
        store.save()
        return {**row, 'tab': tab, 'terminal': terminal}


def use_worktree(store, task_id, folder):
    task = flat_root(store, task_id); c = checkout(folder); path = c['folder']
    entered_cwd = Path.cwd().resolve()
    if (not Path(folder).is_absolute() or Path(folder).resolve() != Path(path) or not entered_cwd.is_relative_to(path)
            or c['main'] or path in protected_worktrees() or not matches_checkout(entered_cwd, c) or git_in_progress(c)):
        raise TaskError('Use the exact entered, unprotected Treehouse checkout on this host')
    if not flat_space_open(task):
        if task['space'] != task_id:
            raise TaskError('The saved Main alias is not open; checkout not adopted')
        ensure_root(store, task_id)
    if any(row['folder'] == path or row['gitdir'] == c['gitdir'] for row in store.data.get('flat_leases', {}).values()):
        row = verify_flat_lease(store, task_id, path)
    else:
        if repository_pool(repository_main(c['repo'])) != 'treehouse':
            raise TaskError('The entered checkout is not from a configured Treehouse repository')
        store.check_free(path, c['gitdir'])
        slot = flat_slot(c, path)
        pending = store.data.setdefault('flat_adoptions', {})
        intent = pending.get(path)
        if intent and (intent['task'] != task_id or intent['gitdir'] != c['gitdir'] or intent['slot'] != slot['name']
                       or intent.get('repo', task.get('repo')) != c['repo'] or intent.get('space', task['space']) != task['space']):
            raise TaskError('An adoption is already pending for this slot')
        if not slot.get('lease_id'):
            entered = os.environ.get('TREEHOUSE_DIR')
            if (slot.get('status') != 'in-use' or not entered or Path(entered).resolve() != Path(path)
                    or not slot.get('name') or slot['name'].startswith('-')):
                raise TaskError('Only the active Treehouse subshell can lease its exact unleased checkout')
            if intent:
                raise TaskError('Previous in-place lease outcome uncertain. Verify the slot, do not lease it twice')
            intent = {'task': task_id, 'gitdir': c['gitdir'], 'slot': slot['name'], 'holder': 'herdr:flat:' + uuid.uuid4().hex}
            if c['repo'] != task.get('repo'):
                intent.update(repo=c['repo'], space=task['space'])
                store.require_version(3)
            else:
                store.require_version(2)
            pending[path] = intent; store.save()
            pool_command(c, ['lease', '--json', '--lease-holder', intent['holder'], slot['name']])
            slot = flat_slot(c, path)
        lease = lease_identity(slot)
        if ((intent and lease['holder'] != intent['holder']) or (not intent and lease['holder'].startswith('herdr:'))
                or slot.get('name') != (intent or {}).get('slot', slot.get('name'))):
            raise TaskError('Treehouse lease belongs to another or unfinished Herdr request')
        row = flat_receipt(store, task, c, lease); pending.pop(path, None); store.save()
    return dict(row)


def retire_flat_lease(store, lease_id):
    leases = store.data.get('flat_leases', {})
    if lease_id not in leases:
        return {'released': lease_id}
    with store.worktree_lease('flat-lease:' + lease_id):
        row = leases[lease_id]; path = row['folder']; task = flat_root(store, row['task']); lease = row['pool_lease']
        requests = [r for r in store.data.get('flat_requests', {}).values() if r.get('lease_id') == lease_id]
        if (row['space'] != task['space'] or lease['id'] != lease_id or path in protected_worktrees() or not matches_checkout(path, row) or git_in_progress(row)
                or any(r['phase'] not in ('ready', 'cancelled') for r in requests) or row['launch']['phase'] != 'ready'):
            raise TaskError('Checkout identity, pending launch or Git operation prevents returning this lease')
        slot = flat_slot(row, path)
        if slot.get('lease_id') == lease_id:
            if slot.get('lease_holder', '') != lease['holder']:
                raise TaskError('The Treehouse lease holder changed; no return attempted')
            tabs = {r['tab'] for r in requests if r['phase'] == 'ready'} | {row.get('tab')}
            tabs.discard(None)
            terminals = {r['terminal'] for r in requests if r.get('terminal')} | {row.get('terminal')}
            terminals.discard(None)
            for field, bound in (('migrated_tabs', tabs), ('migrated_terminals', terminals)):
                ids = row.get(field, [])
                if not isinstance(ids, list) or any(not isinstance(i, str) or not i or '/' in i for i in ids):
                    raise TaskError('Unverified native migration identities; Treehouse lease retained')
                bound.update(ids)
            _, paths = closure_activity(bound_tabs=tabs, bound_terminals=terminals, lease_folder=path)
            if any(p.is_relative_to(path) for p in paths):
                raise TaskError('A tab or terminal still uses this checkout; lease retained')
            row['pool_return_started'] = True; store.save()
            try:
                with store.without_lock():
                    pool_command(row, ['return', path, '--if-lease-id', lease_id, '--if-lease-holder', lease['holder'], '--if-clean'], json_output=False)
            except TaskError as exc:
                if exc.context.get('exit_code') == 4:
                    current = store.data['flat_leases'][lease_id]
                    current.pop('pool_return_started', None); current['return_blocker'] = str(exc); store.save()
                raise
        elif not row.get('pool_return_started'):
            raise TaskError('The Treehouse lease changed before return; no return attempted')
        elif not slot.get('lease_id') and slot['status'] != 'available':
            raise TaskError('The original lease is absent but the slot cannot be confirmed returned')
        if store.data['flat_leases'].get(lease_id) != row:
            raise TaskError('The saved receipt changed during return')
        for r in store.data.get('flat_requests', {}).values():
            if r.get('lease_id') == lease_id: r['released'] = True
        del store.data['flat_leases'][lease_id]; store.save()
        return {'released': lease_id, 'folder': path}


def new_worktree(store, args):
    task = store.task(args.task)
    selected = getattr(args, 'repo', None)
    existing = request_record(store, args.request_id)
    legacy_request = (existing or {}).get('pool_creation') or args.request_id in store.data.get('pool_requests', {})
    replay = store.data.get('flat_requests', {}).get(args.request_id)
    if selected is not None:
        if not Path(selected).is_absolute():
            raise TaskError('--repo requires the absolute canonical main checkout on this host')
        repo = checkout(selected)
        if not repo['main'] or selected != repo['folder']:
            raise TaskError('--repo requires the absolute canonical main checkout on this host')
        if (legacy_request or existing) and repo['repo'] != task.get('repo'):
            raise TaskError('An old worktree request cannot change its repository')
    elif replay and task.get('repo') == replay.get('intent', {}).get('repo') and task.get('repo'):
        repo = repository_main(replay['intent']['repo'])
    elif task.get('repo') and matches_checkout(task['folder'], task):
        repo = repository_main(task['repo'], [task.get('checkout_root', task['folder'])])
    else:
        raise TaskError('The task has no verified default Git repository; select its main checkout with --repo')
    if getattr(args, 'argv_json', None) is not None or getattr(args, 'title', None) is not None:
        if legacy_request or existing or repository_pool(repo) != 'treehouse':
            raise TaskError('Starting a session during allocation requires a new Treehouse checkout')
    # Resume pre-cutover requests with their original allocator.
    if legacy_request:
        return new_treehouse_worktree(store, args, task)
    if not existing and (replay or repository_pool(repo) == 'treehouse'):
        args.request_id = args.request_id or uuid.uuid4().hex
        try:
            return allocate_flat_worktree(store, args, task, repo)
        except TaskError as exc:
            exc.context.setdefault('request_id', args.request_id)
            raise
    if selected is not None and not existing:
        raise TaskError('--repo must select a Treehouse repository for a managed worktree')
    if not args.branch:
        raise TaskError('This repository requires --branch for a Git worktree')
    if not args.folder:
        raise TaskError('This repository requires --folder for a Git worktree')
    folder = Path(args.folder).expanduser().resolve()
    branch = args.branch
    row = request_record(store, args.request_id)
    if row:
        creation = row.get('creation')
        if (not creation_record(row) or row['folder'] != str(folder) or row.get('task') != args.task
                or (creation and (creation['branch'], creation['start_ref']) != (branch, args.start_point))):
            raise TaskError('Request ID was already used with another operation')
        return resume_worktree(store, row['space'], branch)

    if folder.exists() or Path(args.folder).expanduser().is_symlink() or branch.startswith('-'):
        raise TaskError('Use a new folder and a valid new branch name')
    command(['git', '-C', task['folder'], 'check-ref-format', '--branch', branch])
    if branch_commit(task, branch):
        raise TaskError('Branch already exists; choose a new branch or attach its existing worktree')
    if any(folder.is_relative_to(path) for path in worktree_paths(task['repo'])):
        raise TaskError('Create a worktree outside existing checkout directories')
    store.check_free(str(folder))
    ref = args.start_point or repository_default_ref(task)
    start = command(['git', '-C', task['folder'], 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}']).strip()
    row = {'folder': str(folder), 'repo': task['repo'], 'main': False, 'task': args.task,
           'space': 'sp-task-' + uuid.uuid4().hex, 'request_id': args.request_id or uuid.uuid4().hex,
           'creation': {'branch': branch, 'start': start, 'start_ref': args.start_point},
           'launch': {'phase': 'creating-checkout', 'at': int(time.time())}}
    store.data['checkouts'][str(folder)] = row
    store.save()
    return resume_worktree(store, row['space'])


def branch_commit(task, branch):
    ref = 'refs/heads/' + branch
    rows = command(['git', '-C', task['folder'], 'for-each-ref', '--format=%(refname) %(objectname)', ref])
    return next((oid for name, oid in (row.split(' ', 1) for row in rows.splitlines()) if name == ref), None)


def needs_git_checkout(row):
    return creation_record(row) and (
        (row.get('launch') or {}).get('phase') == 'creating-checkout' or not row.get('gitdir')
    )


def finish_initializing_checkout(actual, space):
    folder, admin = Path(actual['folder']), Path(actual['gitdir'])
    used_spaces, used_folders = closure_activity()
    if space in used_spaces or any(path.is_relative_to(folder) for path in used_folders):
        raise TaskError('A Space or terminal is already using this initializing checkout')
    if not (admin / 'index').exists():
        # Build the index only. Existing working files may contain local data.
        close_git(actual, ['read-tree', 'HEAD'])
    if close_git(actual, ['diff', '--cached', '--name-only', '-z', 'HEAD', '--']):
        raise TaskError('The initializing checkout has staged changes')
    missing = close_git(actual, ['ls-files', '--deleted', '-z'])
    if missing:
        close_git(actual, ['checkout-index', '--stdin', '-z'], input=missing,
                  timeout=None)


def complete_git_checkout(row, task, expected_branch):
    folder = Path(row['folder'])
    creation = row.get('creation')
    branch = creation['branch'] if creation else expected_branch
    start = creation['start'] if creation else None
    error = None
    paths = worktree_paths(task['repo'])
    already_registered = folder in paths
    if not folder.exists() and not folder.is_symlink() and not any(folder.is_relative_to(path) for path in paths):
        if not creation:
            raise TaskError('This older request did not save its branch or starting commit. Create a different worktree.')
        existing = branch_commit(task, branch)
        if existing and existing != start:
            raise TaskError('The reserved branch changed after creation started. Choose another worktree or inspect it.')
        git_args = [str(folder), branch] if existing else ['-b', branch, str(folder), start]
        try:
            command(['git', '-C', task['folder'], 'worktree', 'add', *git_args],
                    timeout=None)
        except TaskError as exc:
            error = exc
        paths = worktree_paths(task['repo'])
    try:
        actual = checkout(folder)
        if (folder not in paths or actual['folder'] != str(folder) or actual['main'] or actual['repo'] != row['repo']
                or (row.get('gitdir') and actual['gitdir'] != row['gitdir'])):
            raise TaskError('Git did not register this exact linked checkout')
        checked_branch = close_git(actual, ['symbolic-ref', '--short', 'HEAD']).strip()
        if branch and checked_branch != branch:
            raise TaskError('The checkout is on a different branch')
        if start and close_git(actual, ['rev-parse', 'HEAD']).strip() != start:
            raise TaskError('The checkout HEAD differs from the saved starting commit')
        admin = Path(actual['gitdir'])
        lock = admin / 'locked'
        initializing = lock.is_file() and lock.read_text().strip() == 'initializing'
        if (admin / 'index.lock').exists():
            raise TaskError('The checkout still has an active Git index lock')
        if initializing:
            if not already_registered or not branch or not start:
                raise TaskError('Git initialization did not complete')
            finish_initializing_checkout(actual, row['space'])
        if close_git(actual, ['status', '--porcelain=v1'], timeout=None):
            raise TaskError('The checkout is incomplete or has local changes')
        if initializing:
            if lock.read_text().strip() != 'initializing' or (admin / 'index.lock').exists():
                raise TaskError('The Git lock changed during recovery')
            close_git(task, ['worktree', 'unlock', '--', str(folder)])
    except (TaskError, OSError) as exc:
        raise TaskError(f'Worktree creation is unfinished: {error or exc}. Resume it from Add a worktree, or use a different path.') from exc
    if start:
        actual['start_point_commit'] = start
    return actual


def resume_worktree(store, space, expected_branch=None):
    row = store.assignment(space)
    if not row:
        for request, pending in store.data.get('pool_requests', {}).items():
            if pending['space'] == space:
                return resume_pool_creation(store, request, pending)
    if not row or not creation_record(row) or row.get('close_action') or row.get('detach_to'):
        raise TaskError('No matching worktree creation to resume')
    task = store.task(row['task'])
    if task['repo'] != row['repo'] or checkout(task['folder'])['repo'] != row['repo']:
        raise TaskError('The task no longer points to the saved worktree repository')
    if row.get('pool_return_started'):
        raise TaskError('Treehouse return is in progress; wait for its result')
    phase = row['launch']['phase']
    if needs_git_checkout(row):
        with store.worktree_lease(row['folder']):
            with store.without_lock():
                metadata = complete_git_checkout(row, task, expected_branch)
            if store.assignment(space) != row:
                raise TaskError('The saved assignment changed during Git setup')
            row = store.assignment(space)
            row.update(metadata)
            phase = row['launch']['phase'] = 'checkout-created'
            store.save()
    if phase == 'ready':
        if row.get('pool_lease'):
            slot = pool_slot(task, row['folder'])
            if not slot or row['pool_lease'] != lease_identity(slot):
                raise TaskError('The saved Treehouse lease is no longer active')
        return dict(row)
    if phase not in ('checkout-created', 'pending', 'unknown', 'not-found'):
        raise TaskError('Unexpected worktree creation state')

    folder = row['folder']
    try:
        if not matches_checkout(folder, row):
            raise TaskError('The saved linked checkout identity changed')
        if row.get('pool_lease'):
            slot = pool_slot(task, folder)
            if not slot or row['pool_lease'] != lease_identity(slot):
                raise TaskError('The saved Treehouse lease is no longer active')
        existing = store.native(row['repo'])
        assert_available(row, existing, space)
        _, document = read_app_layout()
        native = {'id': space, 'folder': folder, 'name': Path(folder).name}
        if not has_task_root(document['spaces'], native):
            if phase == 'checkout-created' and not any(r['space'] == space for r in existing):
                address = start_shell(store, space, folder, native['name'], row)
                return {**row, 'terminal': address}
            # A launch reply may have been lost. Publish the same Space without launching a second shell.
            for _, terminal in live_space_details(space):
                if not matches_checkout(terminal.get('cwd'), row):
                    raise TaskError('A live terminal uses the saved Space ID in a different checkout')
            materialize_root(native, row, 'Retry Resume worktree setup')
        row['launch']['phase'] = 'ready'
        store.save()
        return dict(row)
    except (TaskError, OSError) as exc:
        raise TaskError(str(exc), space=space, folder=folder, request_id=row.get('request_id')) from exc


def close_git(claim, args, *, input=None, timeout=30):
    return command(['git', '--no-optional-locks', '-C', claim['folder'], '-c', 'core.fsmonitor=false', *args],
                   input=input, timeout=timeout)


def git_in_progress(claim):
    gitdir = Path(claim['gitdir'])
    for marker in ('rebase-apply', 'rebase-merge', 'MERGE_HEAD', 'CHERRY_PICK_HEAD',
                   'REVERT_HEAD', 'sequencer', 'index.lock'):
        if (gitdir / marker).exists():
            return marker
    with contextlib.suppress(FileNotFoundError):
        if (gitdir / 'locked').read_text().strip() == 'initializing':
            return 'initializing'
    return None


def close_preflight(claim, action):
    if not matches_checkout(claim['folder'], claim) or claim.get('main') is not False:
        raise TaskError('The linked checkout identity changed')
    if claim.get('detach_to') or (claim.get('launch') or {}).get('phase') not in (None, 'ready'):
        raise TaskError('The worktree has an unresolved operation')
    if operation := git_in_progress(claim):
        raise TaskError(f'A Git operation is in progress ({operation}); it must finish before return or removal')
    status = ['status', '--porcelain=v1', '--untracked-files=all']
    if action == 'delete':
        status.append('--ignored=matching')
    if close_git(claim, status, timeout=None):
        raise TaskError('The worktree contains changes or untracked files. Close and keep it, or clean it first.')
    branch = close_git(claim, ['symbolic-ref', '--short', 'HEAD']).strip()
    head = close_git(claim, ['rev-parse', 'HEAD']).strip()
    return branch, head


def unchanged_close_claim(store, saved):
    current = store.assignment(saved['space'])
    if current != saved:
        raise TaskError('The saved worktree assignment changed during the Git operation')
    return current


def prepare_close(store, args):
    claim = store.assignment(args.space)
    if not claim or claim['folder'] != args.folder or store.protected_legacy_placement(claim):
        raise TaskError('The saved worktree assignment changed or no longer has a verified legacy placement')
    if claim.get('pool_lease'):
        raise TaskError('Close the Space normally to return a Treehouse checkout when clean')
    with store.worktree_lease(claim['folder']):
        with store.without_lock():
            branch, head = close_preflight(claim, args.action)
            intent = {'id': args.request_id, 'action': args.action, 'branch': branch, 'head': head}
            if args.action == 'return':
                target = args.branch.replace('{worktree}', Path(claim['folder']).name)
                close_git(claim, ['check-ref-format', '--branch', target])
                argv = shlex.split(args.command)
                if not argv:
                    close_git(claim, ['show-ref', '--verify', 'refs/heads/' + target])
                intent.update(target=target, argv=argv)
        current = unchanged_close_claim(store, claim)
        if current.get('close_action') and current['close_action'] != intent:
            raise TaskError('A different close action is already pending; use cancel-close-worktree first')
        current['close_action'] = intent
    return {'prepared': intent['id']}


def close_target_matches(intent, branch, head):
    if intent['action'] != 'return' or branch != intent['target']:
        return False
    return bool(intent.get('command_done') or
                (not intent['argv'] and intent.get('target_head') == head))


def finish_close(store, args):
    claim = store.assignment(args.space)
    intent = (claim or {}).get('close_action')
    completion_key = json.dumps([args.space, args.request_id])
    if not intent or intent['id'] != args.request_id:
        completed = store.data.get('finished_worktree_actions', {}).get(completion_key)
        if completed:
            return completed
        raise TaskError('No matching pending worktree action')

    folder = claim['folder']
    with store.worktree_lease(folder):
        with store.without_lock():
            already_removed = (intent['action'] == 'delete' and intent.get('started')
                               and not Path(folder).exists() and not Path(folder).is_symlink()
                               and Path(folder) not in worktree_paths(claim['repo']))
            if not store.retire_checkout(claim, closure_activity(), allow_missing=already_removed,
                                         check_only=True, finishing=True):
                raise TaskError('The Space or checkout is still in use; worktree action remains pending', waiting=True)
            if not already_removed:
                branch, head = close_preflight(claim, intent['action'])
        claim = unchanged_close_claim(store, claim)
        intent = claim['close_action']
        if not already_removed and not close_target_matches(intent, branch, head):
            if intent.get('started') and intent.get('argv'):
                raise TaskError('The custom return command was already attempted. Inspect its result before running it again.')
            if (branch, head) != (intent['branch'], intent['head']):
                raise TaskError('The worktree branch or HEAD changed after confirmation; reservation retained')
            if intent['action'] == 'return' and not intent['argv']:
                target_head = close_git(claim, ['rev-parse', '--verify', 'refs/heads/' + intent['target']]).strip()
                if intent.get('target_head', target_head) != target_head:
                    raise TaskError('The pool branch changed during return; reservation retained')
                intent['target_head'] = target_head
            intent['started'] = True
            store.save()
            with store.without_lock():
                if intent['action'] == 'return':
                    if intent['argv']:
                        command(intent['argv'], cwd=folder, timeout=None)
                    else:
                        close_git(claim, ['switch', '--no-guess', intent['target']], timeout=None)
                else:
                    main = repository_main(claim['repo'])
                    command(['git', '-C', main['folder'], 'worktree', 'remove', '--', folder], timeout=None)
            claim = unchanged_close_claim(store, claim)
            intent = claim['close_action']
            if intent['action'] == 'return':
                if intent['argv']:
                    intent['command_done'] = True
                    store.save()
                with store.without_lock():
                    branch, head = close_preflight(claim, 'return')
                    if not close_target_matches(intent, branch, head):
                        raise TaskError('Return did not finish on the configured branch; reservation retained')
                claim = unchanged_close_claim(store, claim)
                intent = claim['close_action']
        result = {'action': intent['action'], 'folder': folder, 'branch': intent.get('target')}
        completed = store.data.setdefault('finished_worktree_actions', {})
        completed[completion_key] = result
        for key in list(completed)[:-128]:
            del completed[key]
        del store.data['checkouts'][folder]
        if claim['task'] == claim['space']:
            del store.data['tasks'][claim['task']]
        return result


def cancel_close(store, args):
    claim = store.assignment(args.space)
    intent = (claim or {}).get('close_action')
    if not intent or intent['id'] != args.request_id:
        raise TaskError('No matching pending worktree action')
    with store.worktree_lease(claim['folder']):
        if intent.get('started'):
            with store.without_lock():
                close_preflight(claim, intent['action'])
            claim = unchanged_close_claim(store, claim)
        del claim['close_action']
    return {'cancelled': args.request_id}


def retire_treehouse_worktree(store, space):
    claim = store.assignment(space)
    if not claim:
        return {'released': space}
    lease = claim.get('pool_lease')
    if not lease:
        raise TaskError('This Space has no Treehouse lease')
    if lease['holder'].startswith('reserved:external:'):
        raise TaskError('Treehouse checkout is reserved for an external owner')
    folder = claim['folder']
    with store.worktree_lease(folder):
        activity = closure_activity()
        if not store.retire_checkout(claim, activity, check_only=True):
            raise TaskError('The Space or checkout is still in use; the Treehouse lease is retained', waiting=True)
        if git_in_progress(claim):
            raise TaskError('Git is still operating in this checkout; the Treehouse lease is retained')
        was_started = claim.get('pool_return_started', False)
        with store.without_lock():
            slot = pool_slot(claim, folder)
        claim = unchanged_close_claim(store, claim)
        if not slot or slot.get('status') in ('damaged', 'quarantined', 'unverified', 'locked'):
            raise TaskError('The Treehouse slot could not be verified; the assignment is retained')
        if slot.get('lease_id') == lease['id']:
            if slot.get('lease_holder', '') != lease['holder']:
                raise TaskError('The Treehouse lease holder changed; the assignment is retained')
            claim['pool_return_started'] = True
            store.save()
            try:
                with store.without_lock():
                    pool_command(claim, ['return', '--if-clean', '--if-lease-id', lease['id'],
                                         '--if-lease-holder', lease['holder'], folder], json_output=False)
            except TaskError as exc:
                current = unchanged_close_claim(store, claim)
                if exc.context.get('exit_code') == 4:
                    del current['pool_return_started']
                    store.save()
                raise
            claim = unchanged_close_claim(store, claim)
        elif not was_started:
            raise TaskError('The Treehouse lease changed before return; the assignment is retained')
        if not store.retire_checkout(claim, activity):
            raise TaskError('The saved assignment changed during return')
    return {'released': space, 'folder': folder}


def worktree_job_directory():
    path = Registry().path.parent / 'worktree-jobs'
    path.mkdir(parents=True, mode=0o700, exist_ok=True)
    return path


def worktree_job(argv, retry):
    if (not isinstance(argv, list) or not argv or not all(isinstance(arg, str) for arg in argv)
            or argv[0] not in WORKTREE_JOBS):
        raise TaskError('Unsupported background worktree operation')
    key = hashlib.sha256(json.dumps(argv).encode()).hexdigest()
    directory = worktree_job_directory()
    record = directory / (key + '.json')
    with (directory / (key + '.submit')).open('a') as submission:
        try:
            fcntl.flock(submission, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {'working': True}
        with (directory / (key + '.lock')).open('a') as lease:
            try:
                fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return {'working': True}
            if record.is_file():
                saved = json.loads(record.read_text())
                argv = saved['args']  # Retain the original generated ID even on error/retry.
                result = saved.get('result')
                if result is not None and not (retry and result.get('error')):
                    return result
                if result is None and time.time() - saved.get('submitted_at', 0) < 20:
                    return {'working': True}
            if argv[0] == 'new-worktree' and not any(arg == '--request-id' or arg.startswith('--request-id=') for arg in argv):
                argv = [*argv, '--request-id', uuid.uuid4().hex]
            write_json(record, {'args': argv, 'submitted_at': time.time()})
        # The owning Core starts the worker outside the short exec request.
        # It has no Space, parent conversation, or kept shell.
        try:
            command(['hc', 'run', '--bg', '--json', '--no-parent', '--outlive-parent',
                     '--rm', '--name', 'worktree-' + key[:16], '--cwd', str(directory), '--',
                     'env', 'HERDR_TASK_STATE=' + str(Registry().path.resolve()), 'PATH=' + os.environ.get('PATH', os.defpath),
                     sys.executable, '-B', str(Path(__file__).resolve()), '_worktree-worker', key],
                    timeout=15)
        except TaskError as exc:
            if exc.context.get('definite'):
                write_json(record, {'args': argv, 'result': {'error': str(exc)}})
                raise
        return {'working': True}


def worktree_worker(key):
    if not re.fullmatch(r'[a-f0-9]{64}', key):
        raise TaskError('Invalid worktree job ID')
    directory = worktree_job_directory()
    record = directory / (key + '.json')
    with (directory / (key + '.lock')).open('a') as lease:
        try:
            fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 0
        saved = json.loads(record.read_text())
        if saved.get('result') is not None:
            return 0
        argv = saved['args']
        deadline = time.monotonic() + (5400 if argv[0] == '_move-session' else 120)
        try:
            while True:
                output = io.StringIO()
                with contextlib.redirect_stdout(output):
                    main(argv)
                result = json.loads(output.getvalue())
                if not result.pop('waiting', False) or time.monotonic() >= deadline:
                    break
                if address := result.pop('wait_for', None):
                    command(['hc', 'wait', address, '--timeout', '48', '--json'], timeout=53)
                else:
                    time.sleep(1)
        except (Exception, SystemExit):
            result = {'error': 'The background worktree operation ended unexpectedly. Retry to verify its state.'}
        write_json(record, {'args': argv, 'result': result})
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='verb', required=True)
    sub.add_parser('snapshot', help='Read persistent assignments; never infer release from live status')
    p = sub.add_parser('context', help='Verify a live terminal’s task, native tab and Git checkout')
    p.add_argument('--terminal', default=os.environ.get('HC_TERMINAL_ID'))
    p = sub.add_parser('migrate-placement', help='Reparent supported native tabs of one legacy checkout without restarting them')
    p.add_argument('--task', required=True)
    p.add_argument('--folder', required=True)
    mode = p.add_mutually_exclusive_group(required=True)
    mode.add_argument('--dry-run', action='store_true')
    mode.add_argument('--apply', action='store_true')
    for verb in ('move-session', '_move-session'):
        move = sub.add_parser(verb, help='Resume an exact Codex conversation in an assigned worktree after the current turn')
        move.add_argument('--terminal', required=True)
        move.add_argument('--space', required=True)
        move.add_argument('--native', required=True)
        move.add_argument('--folder', help='Exact flat linked checkout; --space is its task root')
        if verb == '_move-session':
            move.add_argument('--lease-id')
        if verb == 'move-session':
            move.add_argument('--retry', action='store_true')
    p = sub.add_parser('observe', help='Sync visible host-local Spaces and verify closed linked assignments')
    p.add_argument('--json', required=True)
    p.add_argument('--complete',action='store_true',help='Replace observations only from a fully ready host document; default merges')
    p = sub.add_parser('inventory', help='List checkouts, assignment and native occupancy on this host')
    p.add_argument('--repo', required=True)
    p = sub.add_parser('resolve-directory', help='Resolve a plain directory or main checkout on this host')
    path = p.add_mutually_exclusive_group(required=True)
    path.add_argument('--folder')
    path.add_argument('--repo', help='Resolve main using its registered Git common directory')
    p = sub.add_parser('ensure-root', help='Restore the exact registered main/plain task root without a shell')
    p.add_argument('--task', required=True)
    p = sub.add_parser('ensure-archive-space', help='Reopen the original registered Space without starting a terminal')
    p.add_argument('--task', required=True)
    p.add_argument('--space', required=True)
    p.add_argument('--cwd', required=True)
    p = sub.add_parser('suggest-worktree', help='Suggest a new sibling/idle branch, without reserving or creating')
    p.add_argument('--repo', required=True)
    p.add_argument('--probe-slot', action='store_true', help='Include the exact checkout’s Treehouse membership')
    p = sub.add_parser('bind-imported-worktree', help='Bind an in-place Treehouse import to its existing task')
    p.add_argument('--folder', required=True)
    p.add_argument('--reserve', help='Dedicated owner of a checkout excluded from reuse')
    mode = p.add_mutually_exclusive_group(required=True)
    mode.add_argument('--dry-run', action='store_true')
    mode.add_argument('--apply', action='store_true')
    p = sub.add_parser('ensure-main', help='Open an empty Main destination for an existing linked-root task')
    p.add_argument('--task', required=True)
    for verb in ['create', 'register']:
        p = sub.add_parser(verb, help='Create a task shell' if verb == 'create' else 'Adopt an exact existing native Space as a task')
        p.add_argument('--folder', required=True)
        p.add_argument('--name', required=True)
        if verb == 'create':
            p.add_argument('--request-id', help='Stable caller operation ID; prevents duplicate launches on retry')
            p.add_argument('--empty', action='store_true', help='Materialize empty task/child Spaces without a shell')
            p.add_argument('--new-task', action='store_true', help='Explicitly create a separate task from an existing task context')
            p.add_argument('--directory', action='store_true', help='Create in an existing plain directory or Git main checkout')
        if verb == 'register': p.add_argument('--space', required=True)
    p = sub.add_parser('attach', help='Attach a free checkout, or explicitly adopt its existing native Space')
    p.add_argument('--task', required=True); p.add_argument('--folder', required=True); p.add_argument('--space'); p.add_argument('--request-id')
    p.add_argument('--empty', action='store_true', help='Assign/materialize the checkout without a shell')
    placement = p.add_mutually_exclusive_group()
    placement.add_argument('--handoff', action='store_true', help='Continue this Codex conversation in the linked checkout')
    placement.add_argument('--stay', action='store_true', help='Keep this terminal in place when coordinating another worker')
    p = sub.add_parser('transfer', help='Transfer an assigned checkout Space, preserving all native sessions')
    p.add_argument('--space', required=True); p.add_argument('--to', required=True)
    p = sub.add_parser('detach', help='Turn attached checkout into a standalone task; it stays reserved')
    p.add_argument('--space', required=True)
    p = sub.add_parser('release', help='Forget a closed task with no live terminals or attached worktrees')
    p.add_argument('--task', required=True)
    p = sub.add_parser('new-worktree', help='Create a new Git worktree and attach it; does not fetch/reset')
    p.add_argument('--task', required=True); p.add_argument('--folder'); p.add_argument('--branch')
    p.add_argument('--repo', help='Select the absolute canonical Treehouse main checkout on this host')
    p.add_argument('--start-point'); p.add_argument('--request-id')
    p.add_argument('--title'); p.add_argument('--argv-json', help='Start this argv in the first Treehouse tab')
    placement = p.add_mutually_exclusive_group()
    placement.add_argument('--handoff', action='store_true', help='Continue this Codex conversation in the linked checkout')
    placement.add_argument('--stay', action='store_true', help='Keep this terminal in place when coordinating another worker')
    p = sub.add_parser('use-worktree', help='Bind the current externally leased checkout to this task without a shell')
    p.add_argument('--task', required=True); p.add_argument('--folder', required=True)
    p = sub.add_parser('open-worktree-tab', help='Start another native tab in an exact task lease')
    p.add_argument('--task', required=True); p.add_argument('--folder', required=True); p.add_argument('--request-id', required=True)
    p.add_argument('--title'); p.add_argument('--argv-json', default='[]'); p.add_argument('--if-lease-id'); p.add_argument('--cwd')
    p.add_argument('--reopen-archived-space', action='store_true')
    p = sub.add_parser('resume-worktree', help='Finish a saved creation on the original checkout and Space')
    p.add_argument('--space', required=True)
    p = sub.add_parser('reconcile', help='Resolve a saved launch intent without starting another process')
    p.add_argument('--space', required=True)
    p = sub.add_parser('release-checkout', help='Explicitly forget a missing/closed child assignment after checking native identity')
    p.add_argument('--space', required=True)
    p = sub.add_parser('prepare-close-worktree', help='Record an explicitly selected close action before closing the Space')
    p.add_argument('--space', required=True); p.add_argument('--folder', required=True); p.add_argument('--request-id', required=True)
    p.add_argument('--action', required=True, choices=['return', 'delete'])
    p.add_argument('--branch', default='{worktree}-idle'); p.add_argument('--command', default='')
    for verb in ('finish-close-worktree', 'cancel-close-worktree'):
        p = sub.add_parser(verb)
        p.add_argument('--space', required=True); p.add_argument('--request-id', required=True)
    p = sub.add_parser('return-treehouse-worktree', help='Return an unused exact lease if clean')
    target = p.add_mutually_exclusive_group(required=True)
    target.add_argument('--space'); target.add_argument('--lease-id')
    p = sub.add_parser('worktree-job', help='Start or inspect a durable worktree operation')
    p.add_argument('--args', required=True)
    p.add_argument('--retry', action='store_true')
    p = sub.add_parser('_worktree-worker')
    p.add_argument('key')
    args = parser.parse_args(argv)
    try:
        if args.verb == '_worktree-worker':
            return worktree_worker(args.key)
        if args.verb == 'worktree-job':
            print(json.dumps(worktree_job(json.loads(args.args), args.retry), ensure_ascii=False))
            return 0
        if args.verb == 'resolve-directory':
            if args.repo:
                resolved = repository_main(str(Path(args.repo).resolve()))
            else:
                resolved = resolve_directory(args.folder, exact=True)
                resolved['cwd'] = resolved['folder']
                resolved['folder'] = resolved.pop('checkout_root', resolved['folder'])
            print(json.dumps(resolved, ensure_ascii=False))
            return 0
        if args.verb == 'move-session':
            folder, lease_id = None, None
            if args.folder is not None:
                with Registry() as s:
                    _, claim = flat_handoff_destination(s, args.space, args.folder)
                    folder, lease_id = claim['folder'], claim['pool_lease']['id']
            print(json.dumps(worktree_job(handoff_arguments(args.terminal, args.space, args.native, folder, lease_id), args.retry)))
            return 0
        with Registry() as s:
            request_id = getattr(args, 'request_id', None)
            if request_id and args.verb in ('create', 'attach', 'new-worktree'):
                marker = s.data.get('flat_requests', {}).get(request_id, {})
                if marker.get('released') and marker.get('intent', {}).get('kind') == 'migrated-legacy':
                    raise TaskError('Request belongs to a migrated legacy checkout; it cannot be relaunched',
                                    request_id=request_id, folder=marker['intent']['folder'])
            if (args.verb == 'new-worktree' and (args.argv_json is not None or args.title is not None)
                    and not args.stay):
                raise TaskError('Use --stay to start a new session in the allocated checkout')
            handoff = allocation_handoff(s, args)
            if args.verb == '_move-session':
                result = session_move(s, args)
            elif args.verb == 'return-treehouse-worktree':
                result = retire_flat_lease(s, args.lease_id) if args.lease_id else retire_treehouse_worktree(s, args.space)
            elif args.verb == 'use-worktree':
                result = use_worktree(s, args.task, args.folder)
            elif args.verb == 'open-worktree-tab':
                result = open_worktree_tab(s, args.task, args.folder, args.request_id, args.title, json.loads(args.argv_json), args.if_lease_id, args.cwd,
                                           reopen_archive=args.reopen_archived_space)
            elif args.verb == 'prepare-close-worktree':
                result = prepare_close(s, args)
            elif args.verb == 'finish-close-worktree':
                result = finish_close(s, args)
            elif args.verb == 'cancel-close-worktree':
                result = cancel_close(s, args)
            elif args.verb == 'context':
                result = terminal_context(s, args.terminal)
            elif args.verb == 'migrate-placement':
                result = migrate_placement(s, args)
            elif args.verb == 'snapshot':
                result = s.data
            elif args.verb == 'observe':
                rows = json.loads(args.json)
                if not isinstance(rows, list):
                    raise TaskError('Expected a JSON list of {space,folder}')
                s.observe(rows,complete=args.complete)
                result = s.data
            elif args.verb == 'inventory':
                result = inventory(s, args.repo)
            elif args.verb == 'create':
                guard_create_context(s, args)
                result = create_task(s, args.folder, args.name, args.request_id, directory=args.directory, empty=args.empty)
            elif args.verb == 'ensure-root':
                result = ensure_root(s, args.task)
            elif args.verb == 'ensure-archive-space':
                result = ensure_archive_space(s, args.task, args.space, args.cwd)
            elif args.verb == 'suggest-worktree':
                result = suggest_worktree(s, args.repo, args.probe_slot)
            elif args.verb == 'bind-imported-worktree':
                result = bind_imported_worktree(s, args.folder, args.reserve, args.apply)
            elif args.verb == 'ensure-main':
                result = s.ensure_main(args.task)
            elif args.verb == 'register':
                c = checkout(args.folder)
                sid = args.space
                row = s.add_task(sid, args.name.strip() or Path(c['folder']).name, c['folder'])
                current = s.native(c['repo'])
                if not any(r['space'] == sid and r['folder'] == c['folder'] for r in current):
                    raise TaskError('Existing native Space does not match this checkout')
                assert_available(c, current, sid)
                result = dict(row)
            elif args.verb == 'new-worktree':
                result = new_worktree(s, args)
            elif args.verb == 'resume-worktree':
                result = resume_worktree(s, args.space)
            elif args.verb == 'attach' and (args.empty or args.handoff) and not args.space:
                result = attach_empty(s, args.task, args.folder, args.request_id)
            elif args.verb == 'attach':
                if args.empty or args.handoff:
                    raise TaskError('Adopt the existing Space first, then use move-session to continue there')
                task = s.task(args.task)
                if not task.get('repo'):
                    raise TaskError('This task has a directory instead of a Git repository')
                intended = checkout(args.folder)['folder']
                repeated = request_result(s, args.request_id, intended, args.task)
                if repeated:
                    print(json.dumps(repeated));return 0
                sid = getattr(args, 'space', None) or 'sp-task-' + uuid.uuid4().hex
                c = checkout(args.folder)
                current = s.native(c['repo'])
                existing_sid = getattr(args, 'space', None)
                if existing_sid and not any(r['space'] == existing_sid and r['folder'] == c['folder'] for r in current):
                    raise TaskError('Exact native Space does not match this checkout')
                assert_available(c, current, existing_sid)
                row = s.claim(c['folder'], args.task, sid)
                if not existing_sid:
                    row['request_id'] = args.request_id or row.get('request_id') or uuid.uuid4().hex
                    terminal = start_shell(s, sid, c['folder'], Path(c['folder']).name, row)
                    result = {**row, 'terminal': terminal}
                else: result=dict(row)
            elif args.verb == 'transfer':
                result=dict(s.transfer(args.space, args.to))
            elif args.verb == 'detach':
                result = s.detach(args.space)
            elif args.verb == 'release':
                task = s.task(args.task)
                direct = s.assignment(args.task)
                s.protect_main_binding(task)
                if any(r['task'] == args.task and r['space'] != args.task for r in s.data['checkouts'].values()):
                    raise TaskError('Detach/transfer attached worktrees before release')
                if task['repo'] is None:
                    visible = any(r['space'] == args.task for r in s.data.get('observed', {}).values())
                    occupied = visible or any(live_space_details(args.task))
                else:
                    occupied = any(r['space'] == args.task for r in s.native(task['repo']))
                if occupied:
                    raise TaskError('The task Space still exists; close it before release')
                if direct and direct['task'] == args.task:
                    if not s.retire_checkout(direct, closure_activity(), allow_missing=True):
                        raise TaskError('The linked task closure could not be confirmed; reservation retained')
                else:
                    s.data['tasks'].pop(args.task)
                result = {'released': args.task}
            elif args.verb == 'release-checkout' and (s.assignment(args.space) or {}).get('pool_lease'):
                result = retire_treehouse_worktree(s, args.space)
            elif args.verb in ['reconcile', 'release-checkout']:
                row=s.data['tasks'].get(args.space) or s.assignment(args.space)
                if not row:raise TaskError('Unknown saved Space')
                claim = s.assignment(args.space)
                if claim and claim.get('placement_space'):
                    raise TaskError('The checkout is retained after migration; the old native Space is no longer its placement',
                                    space=claim['placement_space'], folder=claim['folder'])
                if s.protected_legacy_placement(claim):
                    raise TaskError('Placement migration pending; retry migrate-placement with the same task and folder',
                                    task=claim['task'], folder=claim['folder'])
                if row.get('close_action'):
                    raise TaskError('Finish or cancel the pending worktree close action first')
                if row.get('detach_to'):
                    raise TaskError('Unfinished detach; retry detach with the same --space', space=args.space, folder=row['folder'])
                if (row.get('launch') or {}).get('phase') == 'migrating-flat':
                    raise TaskError('Placement migration pending; retry migrate-placement with the same task and folder',
                                    task=row['task'], folder=row['folder'])
                if args.verb == 'reconcile':
                    if row.get('task') and (needs_git_checkout(row) or
                                            (row.get('launch') or {}).get('phase') == 'checkout-created'):
                        raise TaskError('Git checkout setup is unfinished. Use Resume worktree setup or resume-worktree.',
                                        space=args.space, folder=row['folder'])
                    if row.get('launch_space') or row.get('detached_space'):
                        raise TaskError('This task root has no saved shell launch; use its checkout Space to reconcile',
                                        space=args.space, folder=row['folder'])
                    if row.get('launch', {}).get('phase') == 'creating-root':
                        raise TaskError('Native shell launch has not started; retry create with the original --request-id',
                                        space=args.space, folder=row['folder'])
                if args.verb=='reconcile' and row.get('gitdir'):
                    raw=command(['git','--git-dir',row['repo'],'worktree','list','--porcelain','-z'])
                    for entry in raw.split('\0'):
                        if not entry.startswith('worktree '):continue
                        try:c=checkout(entry[9:])
                        except (TaskError,OSError):continue
                        if c['gitdir']==row['gitdir'] and c['folder']!=row['folder']:
                            old=row['folder']
                            if old in s.data['checkouts']:
                                claim=s.data['checkouts'].pop(old);claim.update(c);s.data['checkouts'][c['folder']]=claim
                            row.update(c)
                            break
                # Release guards on the exact label even if its recorded cwd disappeared.
                matches = []
                wrong_cwd = False
                owner = s.data['tasks'].get(row.get('task'), {})
                check_cwd = args.verb == 'reconcile' and owner.get('launch_space') == args.space
                for address, detail in live_space_details(args.space):
                    cwd = detail.get('cwd')
                    plain_mismatch = (args.verb == 'reconcile' and row.get('repo') is None
                                      and not (cwd and Path(cwd).resolve().is_relative_to(row['folder'])))
                    if plain_mismatch or (check_cwd and not matches_checkout(cwd, row)):
                        wrong_cwd = True
                    else:
                        matches.append(address)
                if args.verb=='reconcile':
                    if wrong_cwd and not matches:
                        raise TaskError('The native Space is live in a different checkout; reservation retained',
                                        space=args.space, folder=row['folder'])
                    row['launch']={'phase':'ready' if matches else 'not-found','at':int(time.time())}
                    result={**row,'terminals':matches}
                else:
                    if matches or any(r['space']==args.space for r in s.data.get('observed',{}).values()):raise TaskError('Native Space still exists; close it or transfer it')
                    if args.space in s.data['tasks']:raise TaskError('Use release for a task root')
                    with s.worktree_lease(row['folder']):
                        result=s.data['checkouts'].pop(row['folder'])
        if handoff:
            folder = result['folder'] if result.get('flat') else None
            lease_id = result['pool_lease']['id'] if result.get('flat') else None
            result['handoff'] = worktree_job(handoff_arguments(handoff[0], result['space'], handoff[1], folder, lease_id), False)
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except (TaskError, OSError, ValueError, KeyError, TypeError, AttributeError) as e:
        print(json.dumps({'error': str(e), **getattr(e,'context',{})}, ensure_ascii=False))
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
