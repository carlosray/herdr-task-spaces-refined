"""Render the real Herdr desktop with a disposable core, workspace, and app home."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

from preview_scenarios import SCREENS


LAYOUT = 'task-spaces-refined'
PANELS = { 'merge-requests', 'automations'}
MULTI = {'workspace-multirepo', 'workspace-islands', 'agents', 'destination-picker'}
SIDEBAR_APPEARANCE = 'better-sidebar.appearance'
DIALOGS = {'picker':'session-hub-refined', 'new-task': 'task-spaces-refined', 'destination-picker': 'task-spaces-refined',
           'launcher': 'agent-launcher-refined',
           'recent': 'session-recent-refined', 'settings': 'better-config-refined',
           'worktree-settings': 'worktree-close-refined', 'worktree-resume': 'task-spaces-refined',
           'worktree-return': 'worktree-close-refined'}
FROZEN_SERVICES = {'task-spaces-service', 'merge-requests-service'}
CONTROL = """
import { View, div } from 'gpui-kit';
import { appHome, closeOverlay, openOverlay, props, readTextFile, setShared } from 'herdr';
export default class Preview extends View {
  init(_, cx) {
    const id = props().overlay;
    cx.spawn(async () => {
      const step = JSON.parse(await readTextFile(appHome() + '/mods/preview-control/step.json'));
      for (const [key, value] of Object.entries(step.shared ?? {})) setShared(key, value);
      closeOverlay(id);
      if (step.overlay) {
        const size = window.viewport_size();
        if (step.overlay.props?.mode === 'progress')
          step.overlay.at = { x: size.width - 402, y: size.height - 178 };
        openOverlay(step.overlay);
      }
    });
  }
  render() { return div().size(0); }
}
"""


def write_json(path, data):
    path.write_text(json.dumps(data))


def fixture_layout(node):
    if isinstance(node, dict):
        if 'children' in node:
            node['children'] = [child for child in node['children'] if child.get('id') not in FROZEN_SERVICES]
        for value in node.values():
            fixture_layout(value)
    elif isinstance(node, list):
        for value in node:
            fixture_layout(value)


def wait_for(predicate, timeout=25):
    end = time.monotonic() + timeout
    last_error = None
    while time.monotonic() < end:
        try:
            if result := predicate():
                return result
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            last_error = error
        time.sleep(0.15)
    raise RuntimeError('Herdr did not reach the expected fixture state') from last_error


def isolated_env(scratch, session):
    # Allowlist display settings but never inherit the caller's Core or credentials.
    home, app = scratch / 'demo', scratch / 'app'
    (home / '.local/bin').mkdir(parents=True)
    (scratch / 'runtime').mkdir(mode=0o700)
    sock = scratch / 'runtime/hc.sock'
    if len(os.fsencode(sock)) >= 100:
        raise RuntimeError('Use a short scratch path for the isolated Core socket')
    env = {key: os.environ[key] for key in ('PATH', 'DISPLAY', 'XAUTHORITY',
           'VK_DRIVER_FILES', 'VK_ICD_FILENAMES', 'LIBGL_ALWAYS_SOFTWARE') if key in os.environ}
    env.update(HOME=str(home), SHELL='/bin/sh', USER='demo', LANG='C.UTF-8', TZ='UTC',
               HERDR_APP_HOME=str(app), HC_SESSION=session, HC_SOCKET=str(sock), HERDR_TELEMETRY='0',
               HERDR_APP_NO_SOUND='1', GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null',
               XDG_RUNTIME_DIR=str(scratch / 'runtime'), HERDR_TASK_STATE=str(scratch / 'registry.json'),
               **{f'XDG_{key}_HOME': str(scratch / key.lower()) for key in ('CONFIG', 'STATE', 'DATA', 'CACHE')})
    env['PATH'] = str(home / '.local/bin') + os.pathsep + env['PATH']
    return env


def core_doc(call, hc):
    req = {'jsonrpc': '2.0', 'id': 1, 'method': 'doc.get', 'params': {'name': 'herdr-app'}}
    for line in call(hc, 'connect', input=json.dumps(req) + '\n').stdout.splitlines():
        reply = json.loads(line)
        if reply.get('id') == 1:
            return reply['result']
    raise RuntimeError('Isolated Core returned no matching doc.get response')


def start_isolated_core(call, hc, env):
    sock = Path(env['HC_SOCKET'])
    if sock.exists():
        raise RuntimeError('Core socket was already present before fixture startup')
    server = json.loads(call(hc, 'server', '--json', 'status').stdout)
    if not sock.is_socket() or server['live'] or server['finished'] or core_doc(call, hc)['value'] is not None:
        raise RuntimeError('Refusing to use Core without a new socket and an empty document')


def capture(source, output, names, scratch, session):
    env = isolated_env(scratch, session)
    home, app = (Path(env[key]) for key in ('HOME', 'HERDR_APP_HOME'))
    repo, checkout, index, empty = (home / f'Projects/{name}' for name in
                                   ('orbit', 'orbit-recovery', 'orbit-index', 'orbit-notes'))
    multirepo = bool(MULTI.intersection(names))
    atlas, plain = (home / f'Projects/{name}' for name in ('atlas', 'field-notes'))
    study_checkouts = [home / f'Projects/{project}-worktrees/study' for project in ('orbit', 'atlas')]
    control = app / 'mods/preview-control'
    for path in (app / 'layouts', repo):
        path.mkdir(parents=True)
    output.mkdir(parents=True, exist_ok=True)
    herdr, hc = (shutil.which(tool) for tool in ('herdr-app', 'hc'))
    if not herdr or not hc:
        raise RuntimeError('herdr-app and hc are required on PATH')

    def call(*args, check=True, input=None):
        return subprocess.run(args, env=env, cwd=home, capture_output=True, text=True,
                              timeout=12, check=check, input=input)

    def get(*args):
        return json.loads(call(*args).stdout)

    def action(command, **kwargs):
        call(herdr, 'do', command, json.dumps(kwargs))

    def status():
        return get(herdr, 'status')

    def close_overlays():
        for _ in status()['overlays']:
            action('overlay.close')
        wait_for(lambda: not status()['overlays'])

    def fixture_control(**step):
        write_json(control / 'step.json', step)
        action('mod.open', name='preview-control')

    for tree in ('mods', 'icons','themes'):
        if not (source/tree).exists(): continue
        shutil.copytree(source / tree, app / tree)
    shutil.copy2(source / 'keys.json', app / 'keys.json')
    if 'recent' in names:
        keys = json.loads((app / 'keys.json').read_text())
        if keys.get(f'layout:{LAYOUT}', {}).get('cmd-e') != f'mod.open:{DIALOGS["recent"]}':
            raise RuntimeError('Recent preview must dispatch the action bound to Cmd+E')
    layout = json.loads((source / f'layouts/{LAYOUT}.json').read_text())
    fixture_layout(layout)
    if layout.get('preview') and (source/layout['preview']).is_file():
        shutil.copy2(source/layout['preview'],app/layout['preview'])
    write_json(app / f'layouts/{LAYOUT}.json', layout)
    # Treat this as a settled workspace rather than showing a first-launch update pill.
    write_json(app / 'update-notes.json', {'last_run': call(herdr, '--version').stdout.split()[-1]})
    write_json(app / 'settings.json', {'appearance': 'dark', 'zoom': 1, 'telemetry': False})
    write_json(app / 'window.json', {'state': 'normal', 'bounds': [30, 45, 1280, 800]})
    write_json(app / 'shared.json', {'frame.welcomed': 'skipped'})
    write_json(app / 'seen.json', ['frame-welcome', 'frame-whatsnew'])
    control.mkdir()
    write_json(control / 'mod.json', {'place': 'none', 'title': 'Preview control',
                                    'overlay': {'kind': 'popup', 'width': 120, 'height': 50}})
    (control / 'main.js').write_text(CONTROL)

    def git(*args):
        return call('git', '-C', str(repo), *args).stdout.strip()

    git('init', '-q', '-b', 'main')
    (repo / 'README.md').write_text('# Orbit\n\nA notebook for field research.\n')
    (repo / 'sessions.py').write_text('def restore(store, session_id):\n    return store.get(session_id)\n')
    git('add', 'README.md', 'sessions.py')
    git('-c', 'user.name=Demo', '-c', 'user.email=demo@example.test', 'commit', '-qm', 'Fixture baseline')
    git('worktree', 'add', '-q', '-b', 'feature/session-recovery', str(checkout))
    git('worktree', 'add', '-q', '-b', 'feature/search-index', str(index))
    git('worktree', 'add', '-q', '-b', 'feature/notes', str(empty))
    (repo / 'sessions.py').write_text('def restore(store, session_id):\n    return store.resume(session_id)\n')
    (checkout / 'recovery-checkout.txt').write_text('Recovery fixture only.\n')
    (index / 'index-checkout.txt').write_text('Index fixture only.\n')
    if multirepo:
        atlas.mkdir()
        plain.mkdir()
        (plain / 'README.md').write_text('# Field notes\n\nOrdinary directory, not a Git repository.\n')
        if call('git', '-C', str(plain), 'rev-parse', '--git-dir', check=False).returncode == 0:
            raise RuntimeError('The multi-repo task anchor must be an ordinary directory')
        call('git', '-C', str(atlas), 'init', '-q', '-b', 'main')
        (atlas / 'README.md').write_text('# Atlas\n\nA catalog for field research.\n')
        call('git', '-C', str(atlas), 'add', 'README.md')
        call('git', '-C', str(atlas), '-c', 'user.name=Demo', '-c', 'user.email=demo@example.test',
             'commit', '-qm', 'Fixture baseline')
        for project, linked in zip((repo, atlas), study_checkouts):
            linked.parent.mkdir()
            call('git', '-C', str(project), 'worktree', 'add', '-q', '-b', 'feature/field-study', str(linked))
            if call('git', '-C', str(linked), 'branch', '--show-current').stdout.strip() != 'feature/field-study':
                raise RuntimeError('Both repositories must have the same fixture branch name')
    for tool in ('codex', 'claude', 'pi', 'opencode'):
        stub = home / '.local/bin' / tool
        stub.write_text('#!/bin/sh\nprintf "%s\\n" "Fixture agent"\n')
        stub.chmod(0o755)
    # Synthetic agents have no private history to recover or search.
    probe = home / '.local/bin/herdr-session-probe'
    probe.write_text('#!/bin/sh\nexit 1\n')
    probe.chmod(0o755)
    automation_rows = {'automations': [{'name': 'Check notebooks', 'manual': True, 'agent': 'codex',
                                        'prompt': 'Run the fixture checks'}], 'scheduler': True}
    stub = home / '.local/bin/herdr-automations'
    stub.write_text("#!/bin/sh\ncase \"$1\" in\n"
                    f"ls) printf '%s\\n' '{json.dumps(automation_rows)}';;\n"
                    "history) printf '%s\\n' '[]';;\n*) exit 1;;\nesac\n")
    stub.chmod(0o755)
    task_files = home / '.local/bin'
    task_stub = task_files / 'herdr-task'
    task_stub.write_text("""#!/bin/sh
case "$1" in
snapshot) cat "$HOME/.local/bin/fixture-task-state.json" ;;
inventory) cat "$HOME/.local/bin/fixture-task-inventory.json" ;;
prepare-close-worktree) printf '{}\n' ;;
finish-close-worktree) sleep 8; printf '{"waiting":true}\n' ;;
worktree-job)
  python3 -c 'import json,sys; op=json.loads(sys.argv[1])[0]; print(json.dumps({"working":True} if op in ("prepare-close-worktree", "finish-close-worktree") else {}))' "$3"
  ;;

*) exit 1 ;;
esac
""")
    task_stub.chmod(0o755)

    def demo_argv(tool, state):
        program = 'claude-code' if tool == 'claude' else tool
        text = (f'\x1b]7501;state={state}:app={program}\x1b\\'
                '\x1b[1;36mOrbit\x1b[0m  /  Engineering workspace\n\n'
                'Session recovery\n\n'
                '  ✓ Preserve the session ID and working directory\n'
                '  ✓ Reuse the checkout when it is still open\n\n'
                '$ python -m unittest\n  Ran 8 tests · OK\n\n'
                '› Review the recovery path with a fresh session.\n')
        return ['python3', '-I', '-c', 'import sys,time; print(sys.argv[1],flush=True); time.sleep(240)', text]

    def find_tab(space_name, tab_name):
        return next(((space['id'], tab) for space in get(herdr, 'ls')['spaces'] if space['name'] == space_name
                     for tab in space['tabs'] if tab['name'] == tab_name and tab['terminals']), None)

    def register(space_name, tab_name, tool):
        space, tab = wait_for(lambda: find_tab(space_name, tab_name))
        call(hc, 'label', tab['terminals'][0]['terminal'], f'agent.tool={tool}', f'session.title={tab_name}')
        return space, tab['id']

    def terminal_ids(space):
        return [[t['terminal'] for t in tab['terminals']] for tab in space['tabs']]

    def assert_native_space(name, space, folders_and_titles):
        root = next(row for row in get(herdr, 'ls')['spaces'] if row['id'] == space)
        folders, titles = zip(*folders_and_titles)
        if root['name'] != name or [tab['name'] for tab in root['tabs']] != list(titles):
            raise RuntimeError(f'{name}: native tab order or task Space changed')
        for tab, folder in zip(root['tabs'], folders):
            address = tab['terminals'][0]['terminal']
            terminal = get(hc, 'get', address, '--json')
            if terminal['state'] != 'live' or Path(terminal['cwd']).resolve() != folder.resolve():
                raise RuntimeError(f'{tab["name"]}: native terminal not live in the expected cwd')
        return root

    def stop_window():
        if window and window.poll() is None:
            window.terminate()
            try:
                window.wait(timeout=8)
            except subprocess.TimeoutExpired:
                window.kill()
                window.wait(timeout=3)

    def start_window(stream):
        return subprocess.Popen([herdr], env=env, cwd=home, stdin=subprocess.DEVNULL, stdout=stream, stderr=stream)

    def set_sidebar_tab(tab, stream):
        nonlocal window
        # App localStorage is scoped per mod. Seed the verified sidebar store only
        # while its disposable App is stopped, then reopen against the same Core.
        # Baseline rejects the unknown Agents tab and renders Spaces on the same data.
        stores = wait_for(lambda: list((app / 'data/better-sidebar-refined').glob('store-*.json')))
        if len(stores) != 1:
            raise RuntimeError('Expected one synthetic sidebar store for the Agents scenario')
        stop_window()
        store = stores[0]
        storage = json.loads(store.read_text())
        write_json(store, {**storage, 'lists.tab': tab})
        window = start_window(stream)
        wait_for(status)
        if status()['layout'] != LAYOUT:
            action('layout.switch', name=LAYOUT)
            wait_for(lambda: status()['layout'] == LAYOUT)
        close_overlays()
        action('layout.resize', id='sidebar', px=296)
        action('layout.resize', id='panel', px=364)

    log = scratch / 'window.log'
    if call(herdr, 'status', check=False).returncode == 0:
        raise RuntimeError('Fixture app unexpectedly found an existing window before startup')
    start_isolated_core(call, hc, env)
    window = None
    try:
        with log.open('w') as stream:
            window = start_window(stream)
            wait_for(status)
            action('layout.switch', name=LAYOUT)
            wait_for(lambda: status()['layout'] == LAYOUT)
            close_overlays()
            nav_title = 'Session recovery'
            action('space.new', name=nav_title, folder=str(repo), tab='Coordinator', argv=demo_argv('codex', 'idle'))
            main_space, _ = register(nav_title, 'Coordinator', 'codex')
            fixture_tabs = [(repo, 'Coordinator')]
            for folder, title, tool, state in (
                (checkout, 'Review recovery', 'claude', 'done'),
                (index, 'Search index', 'pi', 'blocked'),
                (repo, 'Recovery tests', 'codex', 'working'),
            ):
                action('tab.new', space=main_space, folder=str(folder), name=title, argv=demo_argv(tool, state))
                _, tests_tab = register(nav_title, title, tool)
                fixture_tabs.append((folder, title))
            root = assert_native_space(nav_title, main_space, fixture_tabs)
            terminals = [tab['terminals'][0]['terminal'] for tab in root['tabs']]
            native_roots = [(root, fixture_tabs)]
            wait_for(lambda: any(s['id'] == main_space for s in (core_doc(call, hc)['value'] or {}).get('spaces', [])))

            common = str((repo / '.git').resolve())
            tasks = {main_space: {'id': main_space, 'name': nav_title, 'repo': common, 'folder': str(repo.resolve()),
                                  'gitdir': common, 'main': True}}
            flat_leases = {}
            observed = {}
            for ordinal, (folder, tab) in enumerate(zip((checkout, index, empty), (*root['tabs'][1:3], None)), 1):
                lease = f'fixture-lease-{ordinal}'
                folder = str(folder.resolve())
                checkout_row = {'space': main_space, 'folder': folder, 'repo': common, 'main': False,
                                'gitdir': call('git', '-C', folder, 'rev-parse', '--absolute-git-dir').stdout.strip()}
                flat_leases[lease] = {**checkout_row, 'flat': True, 'task': main_space, 'launch': {'phase': 'ready'},
                                      'pool_lease': {'id': lease, 'holder': f'fixture-holder-{ordinal}'}}
                if tab:
                    terminal = tab['terminals'][0]['terminal']
                    flat_leases[lease].update(tab=tab['id'], terminal=terminal)
                    observed[f'{main_space}|{folder}'] = {**checkout_row, 'terminals': [terminal]}
            if multirepo:
                title = 'Field study'
                action('space.new', name=title, folder=str(plain), tab='Notes', argv=demo_argv('codex', 'idle'))
                study_space, study_tab = register(title, 'Notes', 'codex')
                action('tab.new', space=study_space, folder=str(atlas), name='Atlas catalog', argv=demo_argv('codex', 'idle'))
                register(title, 'Atlas catalog', 'codex')
                study_tabs = [(plain, 'Notes'), (atlas, 'Atlas catalog')]
                tasks[study_space] = {'id': study_space, 'name': title, 'folder': str(plain.resolve()),
                                      'repo': None, 'gitdir': None, 'main': None}
                repos = set()
                for ordinal, (linked, project, name, tool) in enumerate(zip(
                        study_checkouts, (repo, atlas), ('Analyze notebooks', 'Index field sites'), ('claude', 'pi')), 1):
                    action('tab.new', space=study_space, folder=str(linked), name=name, argv=demo_argv(tool, 'idle'))
                    register(title, name, tool)
                    study_tabs.append((linked, name))
                    folder = str(linked.resolve())
                    gitdir = call('git', '-C', folder, 'rev-parse', '--absolute-git-dir').stdout.strip()
                    repo_dir = call('git', '-C', folder, 'rev-parse', '--path-format=absolute', '--git-common-dir').stdout.strip()
                    if Path(repo_dir).resolve() != (project / '.git').resolve():
                        raise RuntimeError('Study tab did not use its expected Git repository')
                    repos.add(repo_dir)
                    _, tab = wait_for(lambda: find_tab(title, name))
                    terminal = tab['terminals'][0]['terminal']
                    lease = f'fixture-study-{ordinal}'
                    row = {'space': study_space, 'folder': folder, 'repo': repo_dir, 'main': False, 'gitdir': gitdir}
                    flat_leases[lease] = {**row, 'flat': True, 'task': study_space, 'launch': {'phase': 'ready'},
                                          'tab': tab['id'], 'terminal': terminal,
                                          'pool_lease': {'id': lease, 'holder': f'fixture-holder-study-{ordinal}'}}
                    observed[f'{study_space}|{folder}'] = {**row, 'terminals': [terminal]}
                if len(repos) != 2:
                    raise RuntimeError('Multi-repo scenario must use two different Git common directories')
                study = assert_native_space(title, study_space, study_tabs)
                observed[f'{study_space}|{plain.resolve()}'] = {
                    'space': study_space, 'folder': str(plain.resolve()), 'repo': None, 'main': None,
                    'terminals': [study['tabs'][0]['terminals'][0]['terminal']],
                }
                observed[f'{study_space}|{atlas.resolve()}'] = {
                    'space': study_space, 'folder': str(atlas.resolve()), 'repo': str((atlas / '.git').resolve()),
                    'main': True, 'terminals': [study['tabs'][1]['terminals'][0]['terminal']],
                }
                native_roots.append((study, study_tabs))
            native_space_ids = {row['id'] for row in get(herdr, 'ls')['spaces']}
            pending_folder = str(home / 'Projects/orbit-pending')
            pending = {'task': main_space, 'space': 'fixture-pending', 'folder': pending_folder,
                       'repo': common, 'main': False, 'launch': {'phase': 'creating-checkout'}}
            # The Manage dialog reads inventory from the owning host. Supply an
            # interrupted creation under a distinct path from the live fixture.
            snapshot = {'version': 1, 'tasks': tasks, 'flat_leases': flat_leases, 'observed': observed,
                        'checkouts': {pending_folder: pending}}
            write_json(task_files / 'fixture-task-state.json', snapshot)
            write_json(task_files / 'fixture-task-inventory.json', {
                'checkouts': [{**pending, 'owner': pending, 'branch': 'orbit5-idle', 'spaces': [], 'available': False}],
            })
            request_space = {'id': main_space, 'name': nav_title, 'machine': None, 'folder': str(repo.resolve())}
            # Match the sidebar's host/Space/folder presentation identity, never a native Space ID.
            groups = [{'id': json.dumps(['checkout', None, main_space, str(folder.resolve())], separators=(',', ':')),
                       'space': main_space, 'machine': None, 'folder': str(folder.resolve()),
                       'name': folder.name, 'worktree': True} for folder in (checkout, index, empty)]
            requests = [{'number': number, 'id': f'preview-{number}', 'title': title,
                         'repository': 'demo/orbit', 'provider': 'github', 'state': 'OPEN',
                         'url': f'https://github.com/demo/orbit/pull/{number}', 'headRefName': branch,
                         'baseRefName': 'main', 'spaces': [request_space], 'places': [group], 'isDraft': False}
                        for number, title, branch, group in zip(
                            (42, 43), ('Keep the saved session ID', 'Update the notebook index'),
                            ('feature/session-recovery', 'feature/search-index'), groups)]
            fixture_shared = {
                'task-spaces.hosts': {'local': snapshot},
                'better-sidebar.merge-requests': {'requests': requests, 'spaces': [request_space], 'checkoutGroups': groups,
                                                 'loading': [], 'unavailable': [],
                                                 'open': {main_space: 2, groups[0]['id']: 1, groups[1]['id']: 1}},
            }
            fixture_control(shared=fixture_shared)
            action('tab.select', id=tests_tab)
            wait_for(lambda: not status()['overlays'] and status()['tab'] == tests_tab)
            time.sleep(1.3)
            action('layout.resize', id='sidebar', px=296)
            action('layout.resize', id='panel', px=364)
            late = {'agents': 1, 'archive': 1, 'workspace-reveal': 2, 'worktree-return': 3}
            ordered = sorted(names, key=lambda name: late.get(name, 0))
            for name in ordered:
                active_tab = {'files': root['tabs'][1]['id'], 'changes': root['tabs'][2]['id'],
                              'workspace-reveal': root['tabs'][1]['id']}.get(name, tests_tab)
                if name in MULTI:
                    # Agents should highlight Atlas's actual tab, not the ordinary task base.
                    active_tab = study['tabs'][-1]['id'] if name in ('agents','archive') else study_tab
                if name in ('agents','archive'):
                    set_sidebar_tab(name, stream)
                    fixture_control(shared=fixture_shared)
                    wait_for(lambda: not status()['overlays'])
                initial_tab = tests_tab if name == 'changes' else active_tab
                action('tab.select', id=initial_tab)
                wait_for(lambda: status()['tab'] == initial_tab)
                panel = 'merge-requests' if name == 'merge-requests-checkout' else name
                if panel in PANELS:
                    action('layout.select', stack='panel-body', child=panel)
                    action('layout.show', id='panel')
                else:
                    action('layout.hide', id='panel')
                if name == 'changes':
                    # Warm the Main diff, then change the active pane without reopening Changes.
                    time.sleep(1.1)
                    action('tab.select', id=active_tab)
                    action('pane.focus', terminal=terminals[2])
                    wait_for(lambda: status()['tab'] == active_tab and status()['focused_pane'])
                scenario_state = {
                    'workspace-folded': {'better-sidebar.tree': {'folded': {groups[0]['id']: True}}},
                    'workspace-islands': {SIDEBAR_APPEARANCE: 'islands'},
                    'workspace-rail': {'sidebar.collapsed': True},
                    'merge-requests-checkout': {'better-sidebar.merge-request-space': groups[0]['id']},
                }.get(name)
                if scenario_state:
                    fixture_control(shared=scenario_state)
                    wait_for(lambda: not status()['overlays'])
                if name == 'workspace-rail':
                    action('layout.resize', id='sidebar', px=58)
                if name == 'workspace-reveal':
                    fixture_control(shared={'better-sidebar.tree': {'folded': {groups[0]['id']: True}}})
                    wait_for(lambda: not status()['overlays'])
                    fixture_control(shared={'better-sidebar.reveal-current': {'space': main_space, 'tab': active_tab,
                                                                              'terminal': terminals[1], 'at': 1}})
                    wait_for(lambda: not status()['overlays'])
                if name in DIALOGS:
                    mod = DIALOGS[name]
                    if name in ('launcher', 'worktree-settings'):
                        args = ({'space': main_space, 'folder': str(checkout.resolve()),
                                 'strictSpace': True, 'fixedSpace': True}
                                if name == 'launcher' else
                                {'mode': 'settings', 'folder': str(repo), 'repo': str(repo / '.git')})
                        fixture_control(overlay={'mod': mod, 'kind': 'dialog', 'width': 500, 'height': 370, 'props': args})
                    elif name == 'worktree-resume':
                        fixture_control(overlay={'mod': mod, 'kind': 'dialog', 'width': 530, 'height': 400,
                                                 'props': {'space': main_space, 'action': 'manage'}})
                    elif name == 'worktree-return':
                        args = {'space': main_space, 'folder': str(checkout.resolve()), 'repo': common}
                        if 'continueClose(cx)' in (source / f'mods/{mod}/main.js').read_text():
                            args.update(mode='progress', choice='return', request='preview-return',
                                        branch='orbit-recovery-idle', command='')
                            fixture_control(overlay={'mod': mod, 'kind': 'window', 'frame': 'none', 'width': 390,
                                                     'props': args})
                        else:
                            fixture_control(overlay={'mod': mod, 'kind': 'dialog', 'width': 530, 'height': 340,
                                                     'props': args})
                    else:
                        # Recent uses the real Cmd+E overlay command, not a substitute view.
                        action('mod.open', name=mod)
                    wait_for(lambda: len(status()['overlays']) == 1 and mod in status()['overlays'])
                time.sleep(11 if name == 'changes' else 1.1)
                errors = status()['errors']
                if errors:
                    raise RuntimeError(f'{name}: {errors}')
                native = {space['id']: [tab['id'] for tab in space['tabs']]
                          for space in core_doc(call, hc)['value']['spaces']}
                if native.keys() != native_space_ids:
                    raise RuntimeError(f'{name}: presentation changed the number or identity of native Spaces')
                for root_space, tabs in native_roots:
                    if native.get(root_space['id']) != [tab['id'] for tab in root_space['tabs']]:
                        raise RuntimeError(f'{name}: presentation changed the shared native tab order')
                    if name in ('workspace-multirepo', 'workspace-islands', 'recent'):
                        current = assert_native_space(root_space['name'], root_space['id'], tabs)
                        if terminal_ids(current) != terminal_ids(root_space):
                            raise RuntimeError(f'{name}: presentation changed the native terminal placement')
                call(herdr, 'shot', str(output / f'{name}.png'))
                if scenario_state:
                    fixture_control(shared={key: None for key in scenario_state})
                    wait_for(lambda: not status()['overlays'])
                if name == 'workspace-rail':
                    action('layout.resize', id='sidebar', px=296)
                if name in DIALOGS and name != 'worktree-return':
                    close_overlays()
                if name in ('agents','archive') and name != ordered[-1]:
                    set_sidebar_tab('spaces', stream)
                    fixture_control(shared=fixture_shared)
                    wait_for(lambda: not status()['overlays'])
                    time.sleep(1.3)
                print(f'Captured {name}: {output / f"{name}.png"}', flush=True)
    except Exception:
        if log.exists():
            print(log.read_text(errors='replace')[-5000:])
        if window and window.poll() is None:
            print(call(herdr, 'status', check=False).stdout)
        raise
    finally:
        stop_window()
        # Stop all synthetic processes, including any opened immediately before a fixture failure.
        for terminal in json.loads(call(hc, 'ls', '--json').stdout)['terminals']:
            if terminal['state'] == 'live' and '/' not in terminal['address']:
                call(hc, 'kill', terminal['address'], check=False)
        call(hc, 'server', 'stop', check=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('before', type=Path)
    parser.add_argument('after', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('screens', choices=tuple(SCREENS), nargs='+')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='herdr-preview-', dir='/tmp') as temp:
        fixture = Path(temp) / 'fixture'
        for side, source in (('before', args.before), ('after', args.after)):
            capture(source.resolve(), (args.output / side).resolve(), args.screens, fixture,
                    f'{Path(temp).name[-8:]}-{side[0]}')
            shutil.rmtree(fixture)
