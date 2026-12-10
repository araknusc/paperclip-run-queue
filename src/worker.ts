// Run queue: limits how many tasks run at once in a project.
//
// How a task is held: it is moved to `backlog` and unassigned, and its assignee is kept in this plugin's queue.
// Paperclip queues an assignment run in the same transaction that creates a task, so a status change alone is
// too late; changing the assignee cancels that pending run ("Cancelled before issue reassignment").
// How it is released: back to `todo` with its assignee restored, which wakes the agent the normal way, so
// Paperclip's own admission, budget and blocker checks still apply.
//
// A task counts as running while it has a live run, and for RECENT_MS after its last run ends (so the gap
// between one review stage and the next does not let another task in). A task waiting on the board, or on
// another task, has no runs and so does not hold a slot.
//
// No deadlocks: a task waiting for another task, or for the board, has no runs and so frees its slot. Tasks that
// open work is blocked by, and subtasks of a running task, go to the front of the queue (they never skip it:
// in a project where every task is a subtask of one epic, skipping would mean no limit at all).
// Anything the board (a human) moves to `todo` itself is not queued.
//
// Existing work: when a limit is set, open tasks already in To do or In progress are queued the same way (and
// get their old status back on release), and tasks waiting at an agent's review stage are queued without being
// changed: releasing one wakes its reviewer. Nothing is released to a paused agent.
import { AsyncResource } from "node:async_hooks";
import { definePlugin, runWorker, type PluginContext, type PluginEvent } from "@paperclipai/plugin-sdk";

/**
 * Runs `fn` outside any host invocation. Scheduled jobs (and timers started inside an event handler) run in an
 * invocation with no company, or one that has expired, and Paperclip refuses company calls made from it. Calls
 * made outside an invocation are treated as background calls for the company they name, which is allowed.
 * Bound here, at module load, so it carries no invocation.
 */
const outsideInvocation = AsyncResource.bind(<T>(fn: () => Promise<T>): Promise<T> => fn());

const RECENT_MS = 3 * 60_000;
const IDLE_RELEASE_MS = 30 * 60_000;
// A run can legitimately take an hour (a QA gate's timing runs). Only after this long with no run event is a task
// that still shows a live run treated as stuck.
const STUCK_RUN_MS = 2 * 60 * 60_000;
const TERMINAL = new Set(["done", "cancelled"]);
const PRIORITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

type Settings = { limit: number | null; companyId: string };
type QueueEntry = {
  issueId: string;
  queuedAt: string;
  assigneeAgentId: string | null;
  // hold: task parked in backlog, unassigned. wake: task left as it is (agent review stage).
  // resume: a review-stage task Paperclip moved to blocked during an outage; left blocked until released.
  mode?: "hold" | "wake" | "resume";
  prevStatus?: string; // for tasks that were already open when the limit was set
};
type IssueLike = {
  id: string;
  identifier?: string | null;
  title: string;
  status: string;
  priority: string;
  projectId: string | null;
  parentId: string | null;
  assigneeAgentId: string | null;
  executionRunId: string | null;
  executionState?: {
    status?: string | null;
    currentStageType?: string | null;
    currentParticipant?: { type?: string | null; agentId?: string | null } | null;
  } | null;
  updatedAt?: string | Date;
  createdAt?: string | Date;
};

const recentRunEnd = new Map<string, number>(); // issueId -> last run end (ms)
const lastActivity = new Map<string, number>(); // projectId -> last run start/end (ms)
const issueProject = new Map<string, string>(); // issueId -> projectId (cache for run events)
const locks = new Map<string, Promise<unknown>>();
const awaitingRun = new Map<string, { at: number; companyId: string }>(); // released tasks not yet seen running
const WAKE_FALLBACK_MS = 2 * 60_000;
const startedAt = Date.now();
const debug: Record<string, unknown>[] = [];
const lastPump = new Map<string, unknown>(); // projectId -> last pump decision, for the "debug" data key
const stoppedCache = new Map<string, { updatedAt: string; stopped: boolean }>(); // issueId -> last verdict

/**
 * Comments Paperclip's recovery service posts when it gives up on a task and moves it to blocked: the reviewer could
 * not be started, or the retry budget ran out. These tasks need nothing from the board except a restart.
 */
export const RECOVERY_COMMENT = /^Paperclip (cannot (safely )?continue|retried (the pending execution-review participant|this issue's run))/;

/** Serialise work per project so events and the minute job never interleave on one queue. */
function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  // The stored tail must never reject: nothing awaits it once the queue is idle, and an unhandled rejection
  // would bring the worker down. Callers still get `next`, which does reject.
  const tail = next.then(() => undefined, () => undefined);
  locks.set(key, tail);
  void tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return next;
}

const plugin = definePlugin({
  async setup(ctx) {
    const st = {
      settings: (projectId: string) => ({ scopeKind: "project" as const, scopeId: projectId, stateKey: "settings" }),
      queue: (projectId: string) => ({ scopeKind: "project" as const, scopeId: projectId, stateKey: "queue" }),
      index: { scopeKind: "instance" as const, stateKey: "limited-projects" },
    };
    const getSettings = async (projectId: string) => ((await ctx.state.get(st.settings(projectId))) as Settings | null) ?? null;
    const getQueue = async (projectId: string) => ((await ctx.state.get(st.queue(projectId))) as QueueEntry[] | null) ?? [];
    const setQueue = (projectId: string, q: QueueEntry[]) => ctx.state.set(st.queue(projectId), q);
    const getIndex = async () => ((await ctx.state.get(st.index)) as Record<string, string> | null) ?? {};

    const log = (companyId: string, message: string, issueId?: string, metadata?: Record<string, unknown>) =>
      ctx.activity.log({ companyId, message, entityType: issueId ? "issue" : undefined, entityId: issueId, metadata })
        .catch((e) => ctx.logger.warn("activity log failed", { error: String(e) }));

    const projectIssues = async (companyId: string, projectId: string) =>
      ((await ctx.issues.list({ companyId, projectId, limit: 1000 })) as unknown as IssueLike[])
        .filter((i) => !TERMINAL.has(i.status));

    const isRunning = (i: IssueLike, now = Date.now()) =>
      Boolean(i.executionRunId) || now - (recentRunEnd.get(i.id) ?? 0) < RECENT_MS;

    /** Goes to the front of the queue: open work is blocked by it, or it is a subtask of a running task. */
    async function isUrgent(issue: IssueLike, companyId: string, byId: Map<string, IssueLike>, queued: Set<string>) {
      const parent = issue.parentId ? byId.get(issue.parentId) : undefined;
      if (parent && !queued.has(parent.id) && isRunning(parent)) return true;
      const rel = await ctx.issues.relations.get(issue.id, companyId);
      return rel.blocks.some((b) => byId.has(b.id) && !queued.has(b.id));
    }

    /** Still waiting in the queue (not finished, moved by someone, or started by Paperclip itself). */
    const stillQueued = (e: QueueEntry, i: IssueLike | undefined) =>
      !!i && (e.mode === "wake" ? i.status === "in_review" && !i.executionRunId
        : e.mode === "resume" ? i.status === "blocked" && !i.executionRunId
        : i.status === "backlog");

    const wake = (issueId: string, companyId: string): Promise<{ queued: boolean }> => ctx.issues.requestWakeup(issueId, companyId, {
      reason: "run_queue_release",
      contextSource: "plugin:coderunship.run-queue",
      idempotencyKey: `run-queue:${issueId}:${Date.now()}`,
    });

    async function blockersDone(issueId: string, companyId: string) {
      const rel = await ctx.issues.relations.get(issueId, companyId);
      return rel.blockedBy.every((b) => TERMINAL.has(String((b as { status?: string }).status)));
    }

    /** Returns false when Paperclip would not start the task (the slot stays free and the board is told why). */
    async function release(companyId: string, projectId: string, issue: IssueLike, why: string, entry?: QueueEntry): Promise<boolean> {
      const assignee = entry?.assigneeAgentId ?? issue.assigneeAgentId;
      let woke: { queued: boolean } | null = null;
      if (entry?.mode === "wake") {
        woke = await wake(issue.id, companyId); // agent review stage: the task itself was never changed
      } else if (entry?.mode === "resume") {
        // Review stage stopped by Paperclip: back to review, then wake the reviewer (the assignee at that stage).
        await ctx.issues.update(issue.id, { status: "in_review" }, companyId);
        woke = await wake(issue.id, companyId);
      } else if (entry?.prevStatus) {
        // Was already open when the limit was set: no cancelled first run to retry, so wake it now.
        await ctx.issues.update(issue.id, { status: entry.prevStatus as "todo" | "in_progress", assigneeAgentId: assignee }, companyId);
        if (assignee) woke = await wake(issue.id, companyId);
      } else if (assignee && issue.assigneeAgentId !== assignee) {
        // Give the task back to its agent. Paperclip then re-runs the first run it cancelled when the task was
        // queued (a scheduled retry, about 30 s later). Waking it here as well would mean two runs; the minute
        // job wakes it only if nothing has run 2 minutes after release.
        await ctx.issues.update(issue.id, { status: "todo", assigneeAgentId: assignee }, companyId);
        awaitingRun.set(issue.id, { at: Date.now(), companyId });
      } else {
        await ctx.issues.update(issue.id, { status: "todo" }, companyId);
        if (assignee) await wake(issue.id, companyId);
      }
      if (woke && !woke.queued) {
        // Paperclip refused the wake, e.g. "execution_reconciliation_required" after a failed run: only the board
        // can restart it (retry). Leave the slot free.
        await log(companyId, `Run queue: ${issue.identifier ?? issue.id} was not started: Paperclip declined the wake (the task needs the board, for example a retry)`, issue.id, { why });
        return false;
      }
      recentRunEnd.set(issue.id, Date.now()); // holds the slot until its run starts
      lastActivity.set(projectId, Date.now());
      await log(companyId, `Run queue: started ${issue.identifier ?? issue.id} (${why})`, issue.id, { why });
      return true;
    }

    /** Start queued tasks while the project is below its limit. */
    async function pump(companyId: string, projectId: string, reason: string) {
      const settings = await getSettings(projectId);
      let queue = await getQueue(projectId);
      if (!queue.length) return;
      const open = await projectIssues(companyId, projectId);
      const byId = new Map(open.map((i) => [i.id, i]));
      queue = queue.filter((e) => stillQueued(e, byId.get(e.issueId)));
      const queued = new Set(queue.map((e) => e.issueId));
      const paused = new Set((await ctx.agents.list({ companyId })).filter((a) => ["paused", "terminated", "pending_approval", "error"].includes(String(a.status))).map((a) => a.id));

      const limit = settings?.limit ?? Infinity;
      const urgent = new Set<string>();
      for (const e of queue) if (await isUrgent(byId.get(e.issueId)!, companyId, byId, queued)) urgent.add(e.issueId);
      const key = (e: QueueEntry) => [urgent.has(e.issueId) ? 0 : 1, PRIORITY_RANK[byId.get(e.issueId)!.priority] ?? 9, Date.parse(e.queuedAt)];
      const candidates = [...queue].sort((a, b) => { const x = key(a), y = key(b); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; });
      let running = open.filter((i) => !queued.has(i.id) && isRunning(i)).length;
      const idleFor = Date.now() - Math.max(lastActivity.get(projectId) ?? startedAt, startedAt);
      // Safety net. With a live run in the project, its silence means a long run, not an idle project: wait much longer.
      const live = open.some((i) => !queued.has(i.id) && Boolean(i.executionRunId));
      let idleRelease = reason === "job" && idleFor > (live ? STUCK_RUN_MS : IDLE_RELEASE_MS);
      const skips: string[] = [];

      for (const e of candidates) {
        if (running >= limit && !idleRelease) break;
        const issue = byId.get(e.issueId)!;
        if (e.assigneeAgentId && paused.has(e.assigneeAgentId)) { skips.push(`${issue.identifier}: agent paused`); continue; }
        if (!(await blockersDone(issue.id, companyId))) { skips.push(`${issue.identifier}: blockers open`); continue; }
        const started = await release(companyId, projectId, issue, idleRelease ? (live ? `no run event for ${Math.round(idleFor / 60000)} min; the running task may be stuck` : `project idle for ${Math.round(idleFor / 60000)} min`) : "slot free", e);
        queue = queue.filter((x) => x.issueId !== e.issueId);
        if (!started) { skips.push(`${issue.identifier}: wake declined`); continue; }
        running++;
        idleRelease = false;
      }
      lastPump.set(projectId, { at: new Date().toISOString(), reason, limit, running, paused: [...paused].length, skips,
        order: candidates.map((e) => byId.get(e.issueId)?.identifier) });
      await setQueue(projectId, queue);
    }

    /** In review, waiting at a stage whose participant is an agent (the task list leaves out executionState). */
    async function atAgentStage(i: IssueLike, companyId: string) {
      const full = (await ctx.issues.get(i.id, companyId)) as unknown as IssueLike | null;
      const es = full?.executionState;
      return Boolean(full?.assigneeAgentId) && es?.status === "pending" && ["review", "approval"].includes(String(es?.currentStageType));
    }

    /** Bring tasks that were already open when the limit was set under the queue. */
    async function adopt(companyId: string, projectId: string) {
      const open = await projectIssues(companyId, projectId);
      const queue = await getQueue(projectId);
      const queued = new Set(queue.map((e) => e.issueId));
      const now = new Date().toISOString();
      const names: string[] = [];
      for (const i of open) {
        if (queued.has(i.id) || !i.assigneeAgentId || isRunning(i)) continue;
        if (i.status === "todo" || i.status === "in_progress") {
          await ctx.issues.update(i.id, { status: "backlog", assigneeAgentId: null }, companyId);
          queue.push({ issueId: i.id, queuedAt: now, assigneeAgentId: i.assigneeAgentId, mode: "hold", prevStatus: i.status });
          names.push(`${i.identifier} (${i.status})`);
        } else if (i.status === "in_review" && await atAgentStage(i, companyId)) {
          queue.push({ issueId: i.id, queuedAt: now, assigneeAgentId: i.assigneeAgentId, mode: "wake" });
          names.push(`${i.identifier} (review stage)`);
        }
      }
      await setQueue(projectId, queue);
      if (names.length) await log(companyId, `Run queue: queued existing work: ${names.join(", ")}`, undefined, { projectId });
      return names;
    }

    const isReviewStage = (i: IssueLike) => {
      const es = i.executionState;
      return es?.status === "pending" && ["review", "approval"].includes(String(es.currentStageType))
        && es.currentParticipant?.type === "agent" && es.currentParticipant.agentId === i.assigneeAgentId;
    };

    /** Blocked tasks that Paperclip's recovery stopped (not an agent or the board), with nothing left blocking them. */
    async function stoppedTasks(companyId: string, projectId: string): Promise<(IssueLike & { kind: "review" | "run" })[]> {
      const open = await projectIssues(companyId, projectId);
      const queued = new Set((await getQueue(projectId)).map((e) => e.issueId));
      const out: (IssueLike & { kind: "review" | "run" })[] = [];
      for (const i of open) {
        if (i.status !== "blocked" || !i.assigneeAgentId || i.executionRunId || queued.has(i.id)) continue;
        const stamp = String(i.updatedAt ?? "");
        let verdict = stoppedCache.get(i.id);
        if (!verdict || verdict.updatedAt !== stamp) {
          const comments = (await ctx.issues.listComments(i.id, companyId)) as unknown as
            { body?: string | null; authorAgentId?: string | null; authorUserId?: string | null; createdAt?: string | Date }[];
          const last = [...comments]
            .filter((c) => !/^## Workspace Ready/.test(c.body ?? ""))
            .sort((a, b) => Date.parse(String(b.createdAt)) - Date.parse(String(a.createdAt)))[0];
          const stopped = Boolean(last && !last.authorAgentId && !last.authorUserId && RECOVERY_COMMENT.test(last.body ?? ""));
          verdict = { updatedAt: stamp, stopped };
          stoppedCache.set(i.id, verdict);
        }
        if (!verdict.stopped || !(await blockersDone(i.id, companyId))) continue;
        const full = ((await ctx.issues.get(i.id, companyId)) as unknown as IssueLike | null) ?? i;
        out.push({ ...full, kind: isReviewStage(full) ? "review" : "run" });
      }
      return out;
    }

    /** Put tasks Paperclip stopped back in the queue; they then start one at a time like any queued task. */
    async function requeue(companyId: string, projectId: string, only?: Set<string>) {
      const stopped = (await stoppedTasks(companyId, projectId)).filter((i) => !only || only.has(i.id));
      const queue = await getQueue(projectId);
      const now = new Date().toISOString();
      for (const i of stopped) {
        if (i.kind === "review") {
          queue.push({ issueId: i.id, queuedAt: now, assigneeAgentId: i.assigneeAgentId, mode: "resume" });
        } else {
          await ctx.issues.update(i.id, { status: "backlog", assigneeAgentId: null }, companyId);
          queue.push({ issueId: i.id, queuedAt: now, assigneeAgentId: i.assigneeAgentId, mode: "hold", prevStatus: "todo" });
        }
      }
      await setQueue(projectId, queue);
      const names = stopped.map((i) => `${i.identifier ?? i.id} (${i.kind === "review" ? "review stage" : "run"})`);
      if (names.length) await log(companyId, `Run queue: requeued tasks Paperclip had stopped: ${names.join(", ")}`, undefined, { projectId });
      return names;
    }

    /**
     * A task was created or changed. In a project with a limit, every new `todo` task is taken off its agent at
     * once (one call, before Paperclip starts the assignment run, which it queues in the same transaction that
     * creates the task) and put in the queue; `pump` then hands it straight back if a slot is free. Deciding first would be too slow: the run starts about a second after the task is created.
     */
    async function onIssue(event: PluginEvent) {
      if (event.actorType === "plugin" || !event.entityId) return;
      const companyId = event.companyId;
      const issue = (await ctx.issues.get(event.entityId, companyId)) as unknown as IssueLike | null;
      debug.push({ at: new Date().toISOString(), type: event.eventType, actor: event.actorType ?? null, issue: issue?.identifier ?? null,
        status: issue?.status ?? null, run: issue?.executionRunId ?? null, lagMs: Date.now() - Date.parse(event.occurredAt) });
      if (debug.length > 50) debug.shift();
      if (!issue) return;
      if (TERMINAL.has(issue.status)) await holdUnblocked(issue, companyId);
      if (!issue.projectId) return;
      issueProject.set(issue.id, issue.projectId);
      const projectId = issue.projectId;
      const settings = await getSettings(projectId);

      // A human moving an existing task to todo starts it now (override). New tasks always queue, whoever made them.
      const humanStart = event.actorType === "user" && event.eventType === "issue.updated";
      const holdNow = Boolean(settings?.limit) && issue.status === "todo" && !humanStart && Boolean(issue.assigneeAgentId);
      if (holdNow && !issue.executionRunId) {
        await ctx.issues.update(issue.id, { status: "backlog", assigneeAgentId: null }, companyId);
      }

      await withLock(projectId, async () => {
        let queue = await getQueue(projectId);
        const entry = queue.find((e) => e.issueId === issue.id);

        if (entry && !holdNow && !stillQueued(entry, issue)) {
          // Someone moved a queued task. The board's choice stands (and gets its agent back).
          queue = queue.filter((e) => e.issueId !== issue.id);
          await setQueue(projectId, queue);
          if (event.actorType === "user" && entry.mode !== "wake" && !TERMINAL.has(issue.status) && !issue.assigneeAgentId && entry.assigneeAgentId) {
            await ctx.issues.update(issue.id, { assigneeAgentId: entry.assigneeAgentId }, companyId);
          }
          if (event.actorType === "user") await log(companyId, `Run queue: ${issue.identifier} taken out of the queue by the board`, issue.id);
          return;
        }
        if (!holdNow) return;
        if (issue.executionRunId) {
          ctx.logger.warn("too late to queue: run already started", { issue: issue.identifier });
          return;
        }
        if (!entry) queue.push({ issueId: issue.id, queuedAt: new Date().toISOString(), assigneeAgentId: issue.assigneeAgentId, mode: "hold" });
        await setQueue(projectId, queue);
        await pump(companyId, projectId, "new task");
        if ((await getQueue(projectId)).some((e) => e.issueId === issue.id)) {
          await log(companyId, `Run queue: ${issue.identifier} queued`, issue.id);
        }
      });
    }

    /**
     * A task just finished. Paperclip wakes every task it was blocking whose blockers are now all done, in the same
     * transaction ("issue_blockers_resolved"), so one gate closing can start many tasks at once. Take each such task
     * off its agent straight away (cancelling that pending run, as for a new task) and queue it; `pump` then starts
     * them one at a time. All dependents are handled in parallel: the runs start about a second after the event.
     */
    async function holdUnblocked(done: IssueLike, companyId: string) {
      const rel = await ctx.issues.relations.get(done.id, companyId);
      if (!rel.blocks.length) return;
      const held = await Promise.all(rel.blocks.map(async (b) => {
        const dep = (await ctx.issues.get(b.id, companyId)) as unknown as IssueLike | null;
        if (!dep?.projectId || TERMINAL.has(dep.status) || !dep.assigneeAgentId) return null;
        if (!(await getSettings(dep.projectId))?.limit) return null;
        if (!(await blockersDone(dep.id, companyId))) return null;
        if (dep.executionRunId) {
          ctx.logger.warn("too late to queue an unblocked task: run already started", { issue: dep.identifier });
          return null;
        }
        await ctx.issues.update(dep.id, { status: "backlog", assigneeAgentId: null }, companyId);
        return dep;
      }));
      const byProject = new Map<string, IssueLike[]>();
      for (const dep of held) if (dep) byProject.set(dep.projectId!, [...(byProject.get(dep.projectId!) ?? []), dep]);
      for (const [projectId, deps] of byProject) {
        await withLock(projectId, async () => {
          const queue = await getQueue(projectId);
          const now = new Date().toISOString();
          for (const dep of deps) {
            if (queue.some((e) => e.issueId === dep.id)) continue;
            // prevStatus "todo": on release the task goes back to its agent in To do and is woken (its first run was cancelled).
            queue.push({ issueId: dep.id, queuedAt: now, assigneeAgentId: dep.assigneeAgentId, mode: "hold", prevStatus: "todo" });
          }
          await setQueue(projectId, queue);
          await log(companyId, `Run queue: ${done.identifier ?? done.id} finished; queued the tasks it unblocked: ${deps.map((d) => d.identifier ?? d.id).join(", ")}`, undefined, { projectId });
          await pump(companyId, projectId, "unblocked");
        });
      }
    }

    async function onRun(event: PluginEvent<{ issueId?: string | null }>) {
      const issueId = event.payload?.issueId;
      if (!issueId) return;
      let projectId = issueProject.get(issueId);
      if (!projectId) {
        const issue = (await ctx.issues.get(issueId, event.companyId)) as unknown as IssueLike | null;
        if (!issue?.projectId) return;
        projectId = issue.projectId;
        issueProject.set(issueId, projectId);
      }
      lastActivity.set(projectId, Date.now());
      awaitingRun.delete(issueId);
      if (event.eventType === "agent.run.started") return;
      recentRunEnd.set(issueId, Date.now());
      // Let the next stage's run start first; then fill any free slot.
      setTimeout(() => {
        void outsideInvocation(() => withLock(projectId!, () => pump(event.companyId, projectId!, "run ended")))
          .catch((e) => ctx.logger.error("pump failed", { error: String(e) }));
      }, RECENT_MS + 5_000);
    }

    ctx.events.on("issue.created", (e) => onIssue(e).catch((err) => ctx.logger.error("issue.created", { error: String(err) })));
    ctx.events.on("issue.updated", (e) => onIssue(e).catch((err) => ctx.logger.error("issue.updated", { error: String(err) })));
    ctx.events.on("issue.relations.updated", async (e) => {
      const issue = e.entityId ? ((await ctx.issues.get(e.entityId, e.companyId)) as unknown as IssueLike | null) : null;
      if (issue?.projectId) await withLock(issue.projectId, () => pump(e.companyId, issue.projectId!, "relations"));
    });
    for (const t of ["agent.run.started", "agent.run.finished", "agent.run.failed", "agent.run.cancelled"] as const) {
      ctx.events.on(t, (e) => onRun(e as PluginEvent<{ issueId?: string | null }>).catch((err) => ctx.logger.error(t, { error: String(err) })));
    }

    ctx.jobs.register("pump", () => outsideInvocation(minuteJob));

    async function minuteJob() {
      // Fallback: a released task that has not run within 2 minutes gets an explicit wakeup.
      for (const [issueId, w] of [...awaitingRun]) {
        if (Date.now() - w.at < WAKE_FALLBACK_MS) continue;
        awaitingRun.delete(issueId);
        const issue = (await ctx.issues.get(issueId, w.companyId)) as unknown as IssueLike | null;
        if (issue && issue.status === "todo" && issue.assigneeAgentId && !issue.executionRunId) {
          await ctx.issues.requestWakeup(issueId, w.companyId, {
            reason: "run_queue_release",
            contextSource: "plugin:coderunship.run-queue",
            idempotencyKey: `run-queue:${issueId}:${w.at}`,
          });
          await log(w.companyId, `Run queue: woke ${issue.identifier} (no run 2 minutes after release)`, issueId);
        }
      }
      for (const [projectId, companyId] of Object.entries(await getIndex())) {
        await withLock(projectId, () => pump(companyId, projectId, "job"));
      }
    }

    ctx.data.register("debug", async () => ({ startedAt: new Date(startedAt).toISOString(), events: debug, pumps: Object.fromEntries(lastPump) }));

    // ---------- UI data and actions ----------
    ctx.data.register("project-queue", async (params) => {
      const companyId = String(params.companyId ?? "");
      const projectId = String(params.projectId ?? "");
      if (!companyId || !projectId) return null;
      const [settings, queue, open, agents] = await Promise.all([
        getSettings(projectId), getQueue(projectId), projectIssues(companyId, projectId), ctx.agents.list({ companyId }),
      ]);
      const agentName = new Map(agents.map((a) => [a.id, a.name]));
      const byId = new Map(open.map((i) => [i.id, i]));
      const queued = new Set(queue.map((e) => e.issueId));
      const view = (i: IssueLike) => ({ id: i.id, identifier: i.identifier, title: i.title, priority: i.priority, status: i.status,
        agent: i.assigneeAgentId ? agentName.get(i.assigneeAgentId) ?? null : null });
      const order = (e: QueueEntry) => [PRIORITY_RANK[byId.get(e.issueId)?.priority ?? "low"] ?? 9, Date.parse(e.queuedAt)] as const;
      return {
        limit: settings?.limit ?? null,
        running: open.filter((i) => !queued.has(i.id) && isRunning(i)).map((i) => ({ ...view(i), live: Boolean(i.executionRunId) })),
        queue: [...queue].filter((e) => byId.has(e.issueId))
          .sort((a, b) => order(a)[0] - order(b)[0] || order(a)[1] - order(b)[1])
          .map((e, n) => ({ ...view(byId.get(e.issueId)!), agent: e.assigneeAgentId ? agentName.get(e.assigneeAgentId) ?? null : null, position: n + 1, queuedAt: e.queuedAt })),
        lastActivityAt: lastActivity.has(projectId) ? new Date(lastActivity.get(projectId)!).toISOString() : null,
        stopped: (await stoppedTasks(companyId, projectId)).map((i) => ({ ...view(i), kind: i.kind })),
      };
    });

    ctx.actions.register("set-limit", async (params) => {
      const companyId = String(params.companyId ?? "");
      const projectId = String(params.projectId ?? "");
      const raw = params.limit;
      const limit = raw === null || raw === "" || raw === undefined ? null : Math.max(1, Math.floor(Number(raw)));
      if (!companyId || !projectId || (limit !== null && !Number.isFinite(limit))) throw new Error("companyId, projectId and a limit of 1 or more (or empty for none) are required");
      await ctx.state.set(st.settings(projectId), { limit, companyId } satisfies Settings);
      const index = await getIndex();
      if (limit === null) delete index[projectId]; else index[projectId] = companyId;
      await ctx.state.set(st.index, index);
      await log(companyId, limit === null ? "Run queue: limit removed" : `Run queue: limit set to ${limit}`, undefined, { projectId });
      // Setting a limit queues work that is already open; removing it releases everything queued. Lowering it never
      // stops running work.
      const adopted = limit === null ? [] : await withLock(projectId, () => adopt(companyId, projectId));
      await withLock(projectId, () => pump(companyId, projectId, "limit changed"));
      return { ok: true, limit, adopted };
    });

    ctx.actions.register("release", async (params) => {
      const companyId = String(params.companyId ?? "");
      const projectId = String(params.projectId ?? "");
      const issueId = String(params.issueId ?? "");
      return withLock(projectId, async () => {
        const queue = await getQueue(projectId);
        if (!queue.some((e) => e.issueId === issueId)) return { ok: false, reason: "not queued" };
        const issue = (await ctx.issues.get(issueId, companyId)) as unknown as IssueLike | null;
        const entry = queue.find((e) => e.issueId === issueId);
        if (issue && !TERMINAL.has(issue.status)) await release(companyId, projectId, issue, "started by the board", entry);
        await setQueue(projectId, queue.filter((e) => e.issueId !== issueId));
        return { ok: true };
      });
    });

    ctx.actions.register("requeue", async (params) => {
      const companyId = String(params.companyId ?? "");
      const projectId = String(params.projectId ?? "");
      if (!companyId || !projectId) throw new Error("companyId and projectId are required");
      const ids = Array.isArray(params.issueIds) ? new Set((params.issueIds as unknown[]).map(String)) : undefined;
      const requeued = await withLock(projectId, () => requeue(companyId, projectId, ids));
      await withLock(projectId, () => pump(companyId, projectId, "requeue"));
      return { ok: true, requeued };
    });

    // Before uninstalling: put every queued task back to todo, in every project (or one project).
    ctx.actions.register("release-all", async (params) => {
      const only = params.projectId ? String(params.projectId) : null;
      const index = await getIndex();
      let released = 0;
      const projects = only ? [[only, String(params.companyId ?? index[only] ?? "")]] : Object.entries(index);
      for (const [projectId, companyId] of projects) {
        await withLock(projectId, async () => {
          for (const e of await getQueue(projectId)) {
            const issue = (await ctx.issues.get(e.issueId, companyId)) as unknown as IssueLike | null;
            if (stillQueued(e, issue ?? undefined)) { await release(companyId, projectId, issue!, "release all", e); released++; }
          }
          await setQueue(projectId, []);
        });
      }
      return { ok: true, released };
    });
  },

  async onHealth() {
    return { status: "ok", details: { trackedIssues: issueProject.size } };
  },
});

export default plugin;
runWorker(plugin, import.meta.url);

export type { PluginContext };
