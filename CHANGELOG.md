# Changelog

## 0.2.0

- **Requeue tasks Paperclip stopped.** A new "Stopped by Paperclip" list in the Run queue tab shows tasks
  Paperclip's recovery moved to Blocked during an outage or a usage limit. Requeue restarts them one at a time; a
  review-stage task goes back to review and wakes its reviewer. Needs the new `issue.comments.read` capability, so
  upgrading asks the board to approve it.
- Fix: a failed queue operation no longer leaves an unhandled promise rejection that could stop the worker.
- Unit tests (95%+ coverage) and CI with CodeQL, dependency review and `npm audit` on every pull request.

## 0.1.0

- First release: per-project limit on tasks running at once, queue panel, Start now and Release all.
