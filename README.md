# Run queue: a Paperclip plugin

[![CI](https://github.com/araknusc/paperclip-run-queue/actions/workflows/ci.yml/badge.svg)](https://github.com/araknusc/paperclip-run-queue/actions/workflows/ci.yml)
[![CodeQL](https://github.com/araknusc/paperclip-run-queue/actions/workflows/codeql.yml/badge.svg)](https://github.com/araknusc/paperclip-run-queue/actions/workflows/codeql.yml)
[![npm version](https://img.shields.io/npm/v/@coderunship/paperclip-run-queue.svg)](https://www.npmjs.com/package/@coderunship/paperclip-run-queue)
[![GitHub release](https://img.shields.io/github/v/release/araknusc/paperclip-run-queue.svg)](https://github.com/araknusc/paperclip-run-queue/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Paperclip](https://img.shields.io/badge/Paperclip-2026.1117.0%2B-6f42c1.svg)](https://www.npmjs.com/package/paperclipai)

Limits how many tasks run at once in a Paperclip project. New tasks beyond the limit wait in a queue and start
automatically, highest priority first, as running tasks finish.

Why: agents on a subscription plan share one usage window. When many tasks start together, for example after a
gate is approved, every agent runs at once and the window is spent in an hour. A per-project limit keeps work
flowing steadily instead.

Paperclip has a per-project `maxConcurrentTasks` setting in its database (since v2026.11), but in v2026.1117.0
nothing enforces it yet. When it does, set it there and uninstall this plugin (see "Uninstall").

## What it does

- **Limit per project.** Set it in the project's **Run queue** tab. Projects without a limit are not touched.
- **New tasks queue.** In a limited project, every new task in To do is taken off its agent and moved to
  Backlog straight away, then handed back at once if a slot is free. A queued task shows as Backlog and
  unassigned; the queue remembers its agent.
- **Running** means a task has a live run, or had one in the last 3 minutes (so the hand-over from one review
  stage to the next does not let another task in). A task waiting for the board or for another task has no runs
  and does not hold a slot.
- **No deadlocks.** A task waiting on another task, or on the board, has no runs and so frees its slot. Tasks
  that open work is blocked by, and subtasks of a running task, go to the front of the queue.
- **Tasks a finished task unblocks queue too.** When a task finishes, Paperclip wakes every task that was waiting
  only on it, all at once. In a limited project the plugin takes those tasks off their agents straight away and
  queues them, so a gate that unblocks five tasks starts them one at a time.
- **Paused agents.** Nothing is released to a paused agent; its tasks wait until it is resumed.
- **Order.** Priority (critical, high, medium, low), then the time it was queued. A queued task whose own
  blockers are unfinished waits for them.
- **Safety net.** If tasks are queued but the project has had no runs for 30 minutes, the next one starts. While a
  task has a live run, the plugin waits 2 hours without any run event before treating that run as stuck, so a long
  run (an hour of timing runs, say) does not let a second task in.
- **The board overrides.** Moving a queued task to To do yourself starts it now and gives it back its agent.
  "Start now" in the panel does the same.
- **Restart what Paperclip stopped.** During an outage or a usage limit, Paperclip's recovery gives up on some
  tasks and moves them to Blocked ("the review stage has no live reviewer run", "the bounded retry budget is
  spent"). The **Stopped by Paperclip** list in the Run queue tab shows these tasks, but only when nothing else
  blocks them and the last comment is Paperclip's own. **Requeue** puts them back in the queue, so they restart one
  at a time instead of all at once. A task at a review stage goes back to review and wakes its reviewer. Tasks an
  agent or the board blocked on purpose are never listed.
- **Audit.** Every queue, release and override is written to the activity log as `Run queue: …`.

## How it works

Paperclip queues a task's first run in the same transaction that creates the task, about a second before the
run starts. The plugin receives `issue.created` within milliseconds and removes the assignee, which makes
Paperclip cancel that pending run ("Cancelled because issue assignee changed before the queued run could
start"). Releasing a task restores the assignee; Paperclip then re-runs the cancelled first run itself as a
scheduled retry (about 30 seconds later), so its own admission, budget and blocker checks still apply. If
nothing has run 2 minutes after a release, the plugin requests a wakeup through the host. One consequence: in a
limited project, a new task starts about 30 seconds later than it otherwise would, even when a slot is free.

The same applies when a task finishes: Paperclip wakes the tasks it unblocked ("issue_blockers_resolved") in the
same transaction, and the plugin removes their assignees on the `issue.updated` event before those runs start.

Events used: `issue.created`, `issue.updated`, `issue.relations.updated`, `agent.run.*`. A job runs every minute
to fill free slots and apply the safety net.

## Install

Requires Paperclip 2026.1117.0 or later.

**1. Install the plugin** from npm:

```bash
paperclipai plugin install @coderunship/paperclip-run-queue
```

or through the API:

```bash
curl -X POST http://127.0.0.1:3100/api/plugins/install   -H "content-type: application/json"   -d '{"packageName":"@coderunship/paperclip-run-queue"}'
```

**2. Save the plugin's settings once for each company that uses it**: Settings → Plugins → Run queue → Save, or

```bash
curl -X POST http://127.0.0.1:3100/api/plugins/<plugin id>/config   -H "content-type: application/json"   -d '{"companyId":"<company id>","configJson":{}}'
```

This authorises the plugin's minute job to act for that company. Without it the job fails with "company context
is required".

**3. Set a limit**: open a project, choose the **Run queue** tab, and enter the limit. Setting a limit also queues
work that is already open in the project: tasks in To do or In progress (they get their status back when released)
and tasks waiting at an agent's review stage (left as they are; releasing one wakes its reviewer).

### Upgrade

Upgrade in place: the queue, the limits and the settings are kept.

```bash
curl -X POST http://127.0.0.1:3100/api/plugins/<plugin id>/upgrade   -H "content-type: application/json" -d '{}'
```

This installs the latest version; add `"version":"0.2.0"` to the body to pin one. If a new version asks for
more capabilities, Paperclip holds it for board approval before it runs.

## Develop

Requires Node 24.11 or later.

```bash
git clone https://github.com/araknusc/paperclip-run-queue.git
cd paperclip-run-queue
npm install
npm run build
paperclipai plugin install /absolute/path/to/paperclip-run-queue   # local, trusted install
```

Tests use the SDK's test harness (`@paperclipai/plugin-sdk/testing`) and Vitest:

```bash
npm test            # unit tests
npm run coverage    # with coverage; fails below 95% lines, branches, functions or statements
```

Every pull request runs typecheck, build, the tests with the 95% coverage gate, `npm audit`, dependency review
and CodeQL security analysis.

After changing the code, run `npm run build`, then disable and enable the plugin (Settings → Plugins, or
`POST /api/plugins/<id>/disable` and `/enable`) so the worker loads the new build. `npm run typecheck` checks the
types.

## Release (maintainers)

1. In a pull request, set the new version in `package.json` and `src/manifest.ts`, and add it to `CHANGELOG.md`.
2. Merge it, then publish a GitHub release with the tag `vX.Y.Z` (for example `v0.2.0`).
3. The **Release** workflow checks that the tag matches both versions, runs typecheck, build and the tests with the
   95% coverage gate, and stages that commit on npm with provenance.
4. Approve the staged version with 2FA on npmjs.com (or `npm stage approve <stage-id>`). Only then does it go live. A tag with a suffix, such as
   `v0.3.0-beta.1`, publishes under the `next` dist-tag instead of `latest`.

Publishing uses npm trusted publishing (permission: stage publish), so there is no npm token to store or rotate,
and no version goes live without a maintainer's 2FA approval. Only maintainers can create
`v*` tags.

## Uninstall

1. In each limited project's **Run queue** tab, click **Release all** (or call the `release-all` action with no
   project to release every project). Queued tasks go back to To do with their agents.
2. `paperclipai plugin uninstall coderunship.run-queue`

Uninstalling without releasing leaves queued tasks in Backlog without an assignee.

## Limits

- The limit is soft: a task already running when another needs to start for it (a subtask or a blocker) can
  briefly mean two runs in a project.
- Reviewer wakes are not queued: when a task moves to review, Paperclip wakes its reviewer outside the queue.
- A run that has already started is never stopped. If the plugin is disabled when tasks are created, they are
  not queued.
- Tested on Paperclip 2026.1117.0 (Windows, local_trusted mode).

## Licence

MIT. See [LICENSE](LICENSE). Issues and pull requests are welcome.
