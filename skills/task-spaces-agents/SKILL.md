---
name: task-spaces-agents
description: Select, launch, message, resume, or supervise agents on local and remote Herdr hosts.
---

# Coordinate through Herdr

Read `hc --skill` on the destination host. Use `hc` for all agent launches, messages and session
management. Use `herdr-app` for the presentation layer. Verify the exact host, terminal, native
conversation, task, Space and checkout before acting.

Run `herdr-task context` in the active terminal before assigning writable work. On another host,
run `hc exec --on HOST -- herdr-task context --terminal LOCAL_ID` with the verified host-local
terminal ID. Reuse the returned logical task and the actual native Space. A ticket or worktree
request does not ask for a separate task Space. Use `create --new-task` only for an explicitly
requested separate task.

For a Treehouse-enabled task, **Add a worktree** or
`herdr-task new-worktree --task ID --request-id REQUEST_ID --stay` acquires a checkout and opens
its first native tab. For a different repository on the same host, pass
`--repo MAIN_CHECKOUT`. An optional `--branch` names a new branch. Treehouse chooses and
leases the path. Save and reuse the request ID if the result is uncertain. `git wt` enters the same host's
pool. Launching through `herdr-agent` there registers the exact current lease with Herdr.

All managed checkout tabs share the task's native Space. Open another tab in a managed checkout
through the normal agent launcher or `herdr-task open-worktree-tab --task ID --folder ROOT
--if-lease-id LEASE --request-id REQUEST_ID --title TITLE --argv-json ARGV`. Use the recorded
lease, verify the returned tab/terminal, and apply logical manager/agent labels to that terminal
with `hc label`. Use `--cwd` for an existing subdirectory of the same checkout. Native tab close
queues a guarded return after the final user of the checkout closes. Existing legacy assignments
retain their ownership, paths and Space IDs until an explicit supported migration.

Queue a handoff before editing from a different worktree. For a Treehouse checkout use
`herdr-task move-session --terminal LOCAL_ID --space SPACE --folder ROOT --native NATIVE_ID`.
Use `new-worktree --handoff` instead when allocating a new worktree for that Codex conversation.
For an already-assigned legacy child Space use `move-session` with its exact Space ID and omit
`--folder`. Continue only after verifying the same native conversation, actual cwd, native tab
and both `labels_match` and `checkout_matches` in `herdr-task context`. A changed display label
or per-command cwd does not move a live session. Do not duplicate a pending handoff.

Use the configured CLI and model defaults unless the user asks for something different. If the
optional wrapper is available, use `herdr-agent TOOL`. Otherwise use the installed agent command
as argv to `hc run`. For example, a same-host launch in Main or an existing legacy Space uses:

```sh
hc run --bg --json --keep --no-parent --outlive-parent --cwd "$folder" \
  --label "herdr.space=$space" --label "herdr.tab=$fresh_tab" \
  --label "session.title=$title" --label "orchestration.task=$task" \
  --label "orchestration.parent=$manager_address" \
  --label "orchestration.parent-session=$manager_native_session" -- codex
```

Use verified values and omit an unavailable optional native ID. Logical manager labels link the
worker in the sidebar. They do not grant message access. On another host, use `hc run --on HOST`
from the actual live launcher and omit both parent flags if its worker needs a return grant.
Verify the exact reachable parent address. If access is denied, let the authorized manager pull
results through `hc read` or use the actual launcher as a relay.

Deliver the brief through `hc send` after readiness and supervise with `hc get`, `hc read`, and
bounded `hc wait`. A brief states the deliverable, files and checkout, handoff destination,
validation, and any approvals. Verify the artifact before calling work done. Preserve existing
human gates for publish, merge, deployment, and task/worktree cleanup. After an uncertain reply,
reconcile the saved address or operation ID before attempting another launch.
