# Task Spaces Refined

One Space holds a task across repositories and worktrees. Spaces groups sessions by working directory. Agents shows each session with its task and checkout. Merge requests and Automations share the right sidebar.

![Task Spaces Refined in Glass](preview.png)

Open Settings with **⌘,**. The Herdr section links to native preferences, including themes. Layout contains Spaces, Agents, Notifications, Experimental and Layout updates. Choose an agent, open its icon list or import a local PNG or plain SVG, then save.

In **Layout → Spaces → Workspace style**, choose Classic (the original layout), Glass (floating controls and a bottom pane header), or Islands (a navigation rail and tabs with directory labels). The switch uses Herdr's native layouts. Each has its own theme and panel sizes. Sessions, host icons and task order are shared. Restore an expanded session before switching. Select a host to browse icons with the wheel or arrow keys, press Enter to choose or Escape to cancel.

Archive shows the most recently closed sessions first. Search by task, directory or tag. Open a row for details and restore availability.

| Shortcut | Action |
| --- | --- |
| ⌘P | Find a session by task, repository, directory, branch or title |
| ⌘E | Return to recent sessions |
| ⌘[ / ⌘] | Previous / next tab in the current Space |
| ⇧⌘[ / ⇧⌘] | Previous / next Space in sidebar order |
| ⌘N | Start a task |
| ⇧⌘B | Toggle the right sidebar |
| ⌥⌘Z | Expand the session or restore the workspace |

The existing ⌥⌘[ / ⌥⌘] shortcuts also switch Spaces. Space navigation wraps at either end of the list and keeps worktrees under their task. The same shortcuts work when the sidebar or session tabs are hidden.

Use a horizontal gesture to scroll the tab strip. The overflow menu lists every tab. In the rail, task initials distinguish tasks on the same host.

## UI components

Edit tokens and panel surfaces in `design/ui-kit.js` and dialog controls in `design/controls.js`. Use the current Herdr theme for foreground, muted text, hover, selection and status. Edit session rows in `mods/session-hub-refined/row.js` and the host catalogue in `mods/better-sidebar-refined/host-icons.js`. Run `python3 design/sync.py` before testing. It bundles local copies for each mod sandbox. New mods with a manifest receive the kit automatically. Run `python3 design/sync.py --check` to detect drift.

## Install

Install and start [Herdr Desktop and Core](https://herdr.dev/guide/) first. This layout was developed against Herdr App 0.1.16 and Core 0.1.21 on macOS, with Linux Core hosts.

Ask your agent to install it:

> Read `~/.config/herdr-app/AGENTS.md`, then install Task Spaces Refined from https://github.com/carlosray/herdr-task-spaces-refined. Follow its root AGENTS.md and README.

Or install from a terminal:

```sh
git clone https://github.com/carlosray/herdr-task-spaces-refined.git
cd herdr-task-spaces-refined
python3 install.py
```

Choose **task-spaces-glass** for the look in the gallery, **task-spaces-islands** for the navigation rail, or **task-spaces-refined** for Classic. Installation adds all three beside your existing layouts. It merges their layout-specific shortcuts and backs up replaced files. The installer doesn't carry over any machines, agents, projects, sessions, credentials, or tasks from another installation.

| Feature | Requirements |
| --- | --- |
| Layout and Task Spaces | Herdr Desktop, `hc`, Git, Python 3.10+ |
| Console picker | Bash, `jq`, `fzf` 0.70+, and the agent CLI you want to run |
| GitHub pull requests | `gh` on the desktop host, with `gh auth login` |
| GitLab merge requests | `glab` on the desktop host, with `glab auth login`. Supported remotes use `gitlab.com` or a hostname starting with `gitlab.` |
| Automations | Go 1.26+ or Go with toolchain auto-download. Start the scheduler from the Automations panel when you want scheduled jobs to run |

Put `~/.local/bin` on the PATH of Herdr Core on each execution host. Sign in to agent CLIs and Git forges on the hosts where you use them.

The default installation includes the wrapper, agent instructions, session metadata hooks, and Automations. Use `--no-wrapper`, `--no-instructions`, `--no-hooks`, and `--no-automations` to omit components. The first three apply to remote setups launched from this desktop as well. To use the console picker, call `herdr-agent codex` (or `claude`, `nclaude`, `opencode`, `pi`). To also use plain agent command names, source `~/.config/agent-dev/herdr-shell.sh` from your Bash/Zsh configuration. The layout can launch agents through stock Herdr even when the shell wrapper is omitted.

## Console sessions

Run an agent without arguments to open the full-screen browser on this host. In an interactive Bash or Zsh terminal with the shell integration loaded, bare `hc` opens the same browser for shells. All commands with arguments, scripts and redirected input or output go directly to Core. Use `command hc` to bypass the shell function.

The left column groups Spaces by their connection to your current directory. Moving the selection previews sessions by directory and worktree on the right. Narrow windows show one column at a time. The browser uses Python curses and restores the terminal when it closes. The fzf picker remains available when curses or the alternate screen is unavailable.

- Use the arrow keys to navigate, Tab from a quick action to browse live sessions, and Ctrl-C to quit. Esc clears a filter or goes back.
- Press Enter on the first row for a quick session. Outside a task this reuses the checkout's Unsorted Space. An assigned worktree opens at its owner with the current subdirectory selected.
- Search for a Space, session title, tool or path. Enter a Space to see sessions across its repositories, or select a live result directly to attach. Agent arguments disable attachment so a prompt or model choice cannot be discarded.
- Ctrl-N names a new Space on the start screen or a new session inside a task. Alt-U starts the default quick session.
- Ctrl-D inside a Space lists the base directory, worktrees and other folders. Choose a directory to filter sessions or start there. The **Enter a path** action accepts an existing absolute, relative or home-relative path. Selecting a directory never allocates a checkout.

New console sessions appear first within their directory. Managed sessions stay under their manager. Opening a new or closed task moves it to the top. Starting another session in an open task keeps the task in place.

## Themes

The installer adds Catppuccin Mocha, Tokyo Night, Dracula and One Dark Pro to Herdr's theme picker.
See [native themes](themes/README.md) for palette details and how to select them.

## Layout updates

After installing with `install.py`, open **Settings → Layout → Layout updates → Update layout**.
The updater downloads the latest stable [GitHub Release](https://github.com/carlosray/herdr-task-spaces-refined/releases),
checks the ZIP against its published SHA-256 and runs its installer with the original options.
It refreshes the layout, packaged mods, and the local host components selected at installation.
Existing mod settings, shortcuts, and sections of agent instructions outside the managed block are retained.
The installer keeps backups. Check `data/task-spaces-refined-update.log` in the Herdr app home if an update fails.

Older or manually assembled copies need a one-time install from an extracted release to enroll.
Pass the release tag and the install options you want to retain, for example
`python3 install.py --release-tag v0.1.1 --no-instructions --no-hooks`.
For a customized setup, add `--keep-local-code` on the first managed install. It keeps
existing local mod code and host wrappers. Later updates merge independent changes
against the previous release and stop before installing if the changes conflict.
The original release sources and the local edits stay on your machine.

Use **Setup** for each remote host whose helpers should be upgraded. The desktop update does not restart
agents or update the Herdr application itself.

## Tasks and Working Directories

The Spaces tab groups tasks by host. A task has one native Space and a default working
directory, which can be a regular folder. Open a session from the task or a checkout group to
use its directory. Change the launch destination to work in another repository in the same
Space. Right-click a checkout in Spaces for its worktree close settings.

## Treehouse## Treehouse worktrees

Install a Treehouse build with `return --if-clean` on each execution host. In the repository's main checkout, set `git config --local herdr.worktreePool treehouse`. **Add a worktree** requests a slot and opens a tab in the current task Space. Treehouse chooses the host-local path and uses the cached default ref. The direct action starts detached HEAD. Pass `--branch` to `herdr-task new-worktree` to create a named branch.
Use **Add worktree from another repository** or pass `--repo MAIN_CHECKOUT` to allocate
from another Treehouse-enabled repository on the same host.

In **Settings → Layout → Spaces → Session tabs**, tabs are visible and independently ordered by default. Turn on **Sync order with Spaces** to reorder agent sessions from either view within each directory of the active Space. Shells, split tabs and settled tabs keep their slots during sync. Turning sync off leaves the current order in place. Turn off **Show session tabs** to pause sync and replace the strip with a title menu that also lists shells and tools. The plus button still opens the launcher.

Right-click a session in Spaces or Agents and choose **Close session**. In a split tab only the selected pane closes. The usual last-tab and worktree protections still apply.

All task tabs share one native tab bar. The Spaces sidebar groups sessions by their current checkout. A checkout's plus button opens the normal agent launcher in that checkout. A group's disclosure changes only the sidebar presentation.

Closing the last user of a checkout queues return of its exact lease. Live processes, local changes, unpublished work and unresolved launches keep the lease for a later retry. The task Space and its other tabs can stay open. Archives retain the original lease identity to guard against path reuse.

Existing legacy Spaces keep their sessions and ownership. On the owning host, `herdr-task migrate-placement --task ID --folder PATH --dry-run` reports eligible legacy tabs. The `--apply` form moves verified tabs into the same task's native Space while preserving their terminal, cwd and conversation identities. The command can reconcile the same move after an uncertain reply. A migrated checkout without a Treehouse lease keeps its path and assignment.

## Worktree close policy

In **Spaces**, open the checkout menu and choose **Worktree close settings**. The policy belongs to that repository on that host. Enable return options, set the target branch, and optionally set a custom command if your repository uses one. The default target is `{worktree}-idle`. When the command is empty, Git switches to the target local branch, which must already exist. The policy is off by default.

Close the assigned worktree from its context menu or close its last tab or pane using this layout's controls. The same confirmation offers **Keep worktree**, **Return to pool**, and **Delete worktree**. Keep is selected initially. Return and Delete check cleanliness before closing and again after all Herdr users of that checkout have exited. Delete uses `git worktree remove` and keeps the branch. Existing terminal exits that leave a shell open do not count as closing its tab.

After confirmation, the progress card follows a background operation on the checkout’s host. The operation keeps running if the card closes or the desktop loses its connection. Retries look up the same saved request.

A failed return or delete retains the assignment for retry or cancellation. For recovery after closing the dialog, inspect `herdr-task snapshot` on the owning host and use the saved `close_action.id` with `finish-close-worktree` or `cancel-close-worktree`. A custom command runs with the user's permissions on the chosen host. Use a command you trust. Treat a timeout or partial custom command failure as uncertain and inspect the branch before retrying.

If creating a worktree is interrupted, open **Add a worktree → Resume setup** in its task. The host verifies the saved checkout before reusing its Space. You can also run `herdr-task resume-worktree --space SPACE` on the owning host. For a checkout interrupted during Git initialization, recovery fills in missing files and preserves the ones already on disk. A checkout with local changes or an unfinished Git operation stays out of the free pool. Other task and worktree operations can continue while Git runs.

## Agent coordination and remote hosts

The installer adds a managed reference in `~/.codex/AGENTS.md` and `~/.claude/CLAUDE.md` and installs the shared skill for both tools. The skill describes exact destinations, native `hc` messaging, and logical manager metadata. Actual message permissions come from Herdr Core. Existing agents may need to read the installed skill before using it.

Add a remote machine through Herdr as usual. The first time a new host becomes ready, Herdr offers to install the host tools. For an existing host, click **Setup** in its header. The same operation is available from the installer as `python3 install.py --host NAME`. It sends only the host tools and public instructions over `hc exec`. Host credentials and configuration stay on that host. Python, Git and Herdr Core must already be available there.

## Agent notifications
In **Settings → Layout → Notifications**, enable notifications from managed agents if you want to see their unread and input indicators and receive their alerts. They are quiet by default. In **Spaces** or **Agents**, right-click a session and choose **Silence notifications** or **Unsilence notifications** to override the default for that session.

Refined plays the sound after applying these preferences. Its installer turns off Herdr's app-wide native alert sound, preserves your previous choice under **Notification sounds**, and keeps your custom sound files. Other layouts use the native sound switch in **Herdr Settings → Alerts**. Enabling that switch bypasses Refined's session-level sound preferences.

## Pull request screenshots and review

The PR author embeds the first before/after pair under **Screenshots → Before** and **Screenshots → After** in the PR description. The required CI check validates separate images when the PR is ready for review. Use GitHub attachments or raw GitHub PNG URLs pinned to a full commit SHA. Use synthetic data at the same window size and theme. For changes with no visible effect, show the workspace and state the expected result.

With `herdr-app` and `hc` on PATH, run the fixture against two unpacked source revisions. Choose the affected screens or use `workspace` for a non-visual change.

```sh
python3 -B .github/ci/preview_capture.py /path/to/before /path/to/after /tmp/herdr-previews workspace merge-requests
```

On headless Linux, run that command under `xvfb-run -a -s "-screen 0 1440x960x24"`. The `Herdr UI previews` workflow contains the display dependencies and verifies the pinned App and Core downloads. Full scenario names and their path mappings are in `.github/ci/preview_scenarios.py`.

Add the `ui-preview` label in the PR to request a fresh Linux run. It captures the base and the proposed merge for the affected screens, uploads both sets of PNGs, and posts the artifact link in the PR. After updating the PR, remove and re-add the label to compare the new revision.

Token Factory uses the Actions secret `NEBIUS_API_KEY` and the Actions variable `NEBIUS_BASE_URL`. Set `NEBIUS_MODEL` to `moonshotai/Kimi-K3.1-Pro` for code review and `NEBIUS_VISUAL_MODEL` to `deepseek-ai/DeepSeek-V4.1-Flash-1017` for the on-demand image comparison. The visual report flags visible layout issues and links the raw captures. The fixture run uses GitHub's PR sandbox with read-only repository access. The review jobs read the diff and screenshot data from the base branch workflow.

## License

See [LICENSE](LICENSE), [NOTICE](NOTICE), and the notices supplied with the vendored mods and icon assets. The Automations backend retains its upstream license.
