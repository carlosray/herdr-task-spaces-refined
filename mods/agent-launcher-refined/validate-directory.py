"""Read-only destination validation for the standalone Herdr launcher."""

import json
import os
from pathlib import Path
import subprocess
import sys


LINKED = 'This directory is inside a linked Git worktree. Use Task to assign it or open its existing Space.'
VERIFY_GIT = 'Could not verify Git checkout ownership. Use Task or open an existing Space.'
VERIFY_REGISTRY = 'Could not read Task Spaces checkout assignments. Retry or open an existing Space.'


class InvalidDirectory(Exception):
    pass


def check_git(folder):
    env = {key: value for key, value in os.environ.items() if not key.startswith('GIT_')}
    # A nested standalone repository can hide a linked checkout from ordinary Git discovery.
    for ancestor in (folder, *folder.parents):
        try:
            (ancestor / '.git').lstat()
        except FileNotFoundError:
            continue
        except OSError as error:
            raise InvalidDirectory(VERIFY_GIT) from error

        try:
            output = subprocess.run(
                ['git', '--no-optional-locks', '-C', str(ancestor), '-c', 'core.fsmonitor=false',
                 'rev-parse', '--path-format=absolute', '--absolute-git-dir', '--git-common-dir'],
                env=env, capture_output=True, text=True, check=True, timeout=4,
            )
            gitdir, common = (Path(line).resolve(strict=True) for line in output.stdout.splitlines())
        except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
            raise InvalidDirectory(VERIFY_GIT) from error
        if gitdir != common:
            raise InvalidDirectory(LINKED)


def check_reservations(folder):
    registry = Path(os.environ.get('HERDR_TASK_STATE') or Path.home() / '.local/state/herdr-tasks/state.json')
    try:
        try:
            content = registry.read_text()
        except FileNotFoundError:
            return
        state = json.loads(content)
        if state.get('version') not in (1, 2, 3) or not isinstance(state.get('checkouts'), dict):
            raise ValueError('Unexpected registry shape')
        paths = [claim.get('folder', key) for key, claim in state['checkouts'].items()]
        paths.extend(claim.get('folder') for claim in state.get('flat_leases', {}).values())
        for reserved in paths:
            path = Path(reserved)
            if not path.is_absolute():
                raise ValueError('Invalid checkout path')
            if folder.is_relative_to(path.resolve()):
                raise InvalidDirectory('This directory is reserved by a task. Use Task or open its existing Space.')
    except (OSError, RuntimeError, TypeError, ValueError, AttributeError) as error:
        raise InvalidDirectory(VERIFY_REGISTRY) from error


def validate_retained(folder, repo, gitdir, cwd, task=None, space=None):
    """Verify a registered unmanaged checkout instead of allowing arbitrary linked directories."""
    error = 'Could not verify the saved Git identity of the retained checkout.'
    try:
        expected = tuple(Path(path) for path in (folder, gitdir, repo))
        workdir = Path(cwd)
        if not workdir.is_absolute() or not all(path.is_absolute() for path in expected):
            raise ValueError('Relative path')
        workdir = workdir.resolve(strict=True)
        if not workdir.is_dir() or not workdir.is_relative_to(expected[0]):
            raise ValueError('Directory left the retained checkout')
        env = {key: value for key, value in os.environ.items() if not key.startswith('GIT_')}
        output = subprocess.run(
            ['git', '--no-optional-locks', '-C', str(workdir), '-c', 'core.fsmonitor=false', 'rev-parse',
             '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'],
            env=env, capture_output=True, text=True, check=True, timeout=4,
        )
        actual = tuple(Path(value).resolve(strict=True) for value in output.stdout.splitlines())
        if actual != expected:
            raise ValueError('Git storage or checkout path changed')
        if task is not None:
            registry = Path(os.environ.get('HERDR_TASK_STATE') or Path.home() / '.local/state/herdr-tasks/state.json')
            state = json.loads(registry.read_text())
            claim = state.get('checkouts', {}).get(folder, {})
            if (state.get('version') not in (1, 2, 3) or claim.get('task') != task
                    or claim.get('placement_space', claim.get('space')) != space
                    or any(claim.get(key) != value for key, value in (('folder', folder), ('repo', repo), ('gitdir', gitdir)))
                    or claim.get('pool_return_started') or claim.get('close_action') or claim.get('detach_to')
                    or (claim.get('launch') or {}).get('phase') not in (None, 'ready')
                    or any(row.get('folder') == folder or row.get('gitdir') == gitdir
                           for row in state.get('flat_leases', {}).values())):
                raise ValueError('Checkout ownership changed')
    except (OSError, RuntimeError, TypeError, AttributeError, ValueError, subprocess.SubprocessError) as exc:
        raise InvalidDirectory(error) from exc
    return {'ok': True, 'folder': folder, 'repo': repo, 'gitdir': gitdir, 'cwd': str(workdir)}


def validate(path):
    folder = Path(path)
    if not folder.is_absolute():
        raise InvalidDirectory('Choose an absolute directory for the new Space.')
    try:
        folder = folder.resolve(strict=True)
        valid = folder.is_dir() and os.access(folder, os.X_OK)
    except (OSError, RuntimeError, ValueError):
        valid = False
    if not valid:
        raise InvalidDirectory('Choose an existing, accessible directory on the selected host.')
    check_git(folder)
    check_reservations(folder)
    return {'ok': True, 'folder': str(folder)}


if __name__ == '__main__':
    try:
        if len(sys.argv) in (6, 8) and sys.argv[1] == '--retained':
            result = validate_retained(*sys.argv[2:])
        else:
            result = validate(sys.argv[1] if len(sys.argv) == 2 else '')
    except InvalidDirectory as error:
        result = {'error': str(error)}
    print(json.dumps(result))
