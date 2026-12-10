# Changelog

## 0.3.0-beta.2

- Fix: the 30-minute safety net started a second task while a long run was still going. It measured the time since
  the last run event, so any run longer than 30 minutes (a QA gate running timing benchmarks) let the next task in.
  While a task has a live run, the safety net now waits 2 hours without a run event before treating it as stuck.

## 0.3.0-beta.1

- **Queue the tasks a finished task unblocks.** When a task finishes, Paperclip wakes every task that was waiting
  only on it, at once, so a gate that several tasks depend on could start them all together and break the limit.
  In a limited project the plugin now takes those tasks off their agents as soon as the blocker finishes and queues
  them; they start one at a time like any queued task. A dependent whose run has already started is left running.

## 0.2.0

- **Requeue tasks Paperclip stopped.** A new "Stopped by Paperclip" list in the Run queue tab shows tasks
  Paperclip's recovery moved to Blocked during an outage or a usage limit. Requeue restarts them one at a time; a
  review-stage task goes back to review and wakes its reviewer. Needs the new `issue.comments.read` capability, so
  upgrading asks the board to approve it.
- Fix: a failed queue operation no longer leaves an unhandled promise rejection that could stop the worker.
- Unit tests (95%+ coverage) and CI with CodeQL, dependency review and `npm audit` on every pull request.

## 0.1.0

- First release: per-project limit on tasks running at once, queue panel, Start now and Release all.
