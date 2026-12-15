"""Bundle canonical UI sources for Herdr's per-mod import boundary."""
from pathlib import Path
import sys

design = Path(__file__).resolve().parent
mods = design.parent/'mods'
sidebar = mods/'better-sidebar-refined'
hub = mods/'session-hub-refined'
recent = mods/'session-recent-refined'
archive = sidebar/'views/session-hub'


def emit(dest, source, replace=None):
    text = source.read_text()
    if replace:
        text = text.replace(*replace)
    if '--check' in sys.argv:
        if not dest.exists() or dest.read_text() != text:
            sys.exit(f'Run python3 design/sync.py to refresh {dest}')
    elif not dest.exists() or dest.read_text() != text:
        dest.write_text(text)


for manifest in mods.glob('*/mod.json'):
    if manifest.parent.name in {'linked-files-refined', 'linked-changes-refined'}:
        continue
    emit(manifest.parent/'ui-kit.js', design/'ui-kit.js')
for target in [sidebar, mods/'better-tabs-refined']:
    emit(target/'zen.js', design/'zen.js')
for target in [mods/'better-config-refined', mods/'task-spaces-refined']:
    emit(target/'host-icons.js', sidebar/'host-icons.js')
for target, spinner in [(archive,'better-sidebar-refined/icons'),(recent,recent.name)]:
    emit(target/('main.js' if target==archive else 'hub.js'),hub/'main.js',
         ('mods/session-hub-refined/spinner.svg',f'mods/{spinner}/spinner.svg'))
    if target == archive:
        emit(target/'ui-kit.js', design/'ui-kit.js')
    for part in ('model.js','row.js'):
        emit(target/part,hub/part)

for target in [hub,recent,archive,sidebar/'views',mods/'linked-pane-refined']:
    emit(target/'close-route.js',mods/'better-tabs-refined/views/close-route.js')
for name in ['agent-launcher-refined','task-spaces-refined','agent-settings-refined','worktree-close-refined','automations-refined/launcher']:
    assets = 'task-spaces-refined' if name=='worktree-close-refined' else name
    emit(mods/name/'ui.js', design/'controls.js',('mods/agent-launcher-refined/',f'mods/{assets}/'))
emit(mods/'automations-refined/launcher/ui-kit.js', design/'ui-kit.js')

for target in [hub,recent,archive,sidebar/'views',mods/'better-tabs-refined/views',mods/'linked-pane-refined']:
    emit(target/'session-title.js', design/'session-title.js')

for part in ('session-order.js', 'tree-model.js'):
    emit(mods/'better-tabs-refined/views'/part, sidebar/'views'/part)
