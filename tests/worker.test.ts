import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CO, OTHER, PROJ, agent, boot, comment, issue } from "./helpers.js";

const MIN = 60_000;
const messages = (h: { activity: { message: string }[] }) => h.activity.map((a) => a.message);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
  vi.setSystemTime(new Date("2026-06-01T12:00:00Z"));
});
afterEach(() => vi.useRealTimers());

describe("new tasks", () => {
  it("does nothing in a project without a limit", async () => {
    const t = await boot();
    const a = issue();
    t.h.seed({ agents: [agent("a1")], issues: [a] });
    await t.created((a as any).id);
    expect((await t.get((a as any).id)).status).toBe("todo");
    expect(t.queue()).toEqual([]);
  });

  it("holds a new task and hands it straight back when a slot is free", async () => {
    const t = await boot();
    const a = issue();
    t.h.seed({ agents: [agent("a1")], issues: [a] });
    await t.setLimit(1);
    await t.created((a as any).id);
    const after = await t.get((a as any).id);
    expect(after.status).toBe("todo");
    expect(after.assigneeAgentId).toBe("a1");
    expect(t.queue()).toEqual([]);
    expect(messages(t.h)).toContain("Run queue: started T-" + (a as any).identifier.slice(2) + " (slot free)");
  });

  it("queues a new task while the project is full, then starts it when the running task ends", async () => {
    const t = await boot();
    const busy = issue({ status: "in_progress", executionRunId: "run-1" });
    t.h.seed({ agents: [agent("a1")], issues: [busy] });
    await t.setLimit(1);
    const next = issue();
    t.h.seed({ issues: [next] });
    await t.created((next as any).id);
    expect((await t.get((next as any).id)).status).toBe("backlog");
    expect((await t.get((next as any).id)).assigneeAgentId).toBeNull();
    expect(t.queue()).toHaveLength(1);
    expect(messages(t.h).some((m) => m.endsWith("queued"))).toBe(true);

    await t.h.ctx.issues.update((busy as any).id, { status: "done" }, CO);
    await t.run("agent.run.started", (busy as any).id); // started events only record activity
    await t.run("agent.run.finished", (busy as any).id);
    await vi.advanceTimersByTimeAsync(3 * MIN + 6_000);
    const released = await t.get((next as any).id);
    expect(released.status).toBe("todo");
    expect(released.assigneeAgentId).toBe("a1");
    expect(t.queue()).toEqual([]);
  });

  it("does not queue a task whose run already started, nor one without an agent", async () => {
    const t = await boot();
    const busy = issue({ status: "in_progress", executionRunId: "run-1" });
    const late = issue({ executionRunId: "run-2" });
    const nobody = issue({ assigneeAgentId: null });
    t.h.seed({ agents: [agent("a1")], issues: [busy, late, nobody] });
    await t.setLimit(1);
    await t.created((late as any).id);
    await t.created((nobody as any).id);
    expect(t.queue()).toEqual([]);
    expect(t.h.logs.some((l) => l.message.includes("too late to queue"))).toBe(true);
  });

  it("ignores its own updates and events without a task or project", async () => {
    const t = await boot();
    const loose = issue({ projectId: null });
    t.h.seed({ agents: [agent("a1")], issues: [loose] });
    await t.h.emit("issue.created", {}, { companyId: CO, entityId: (loose as any).id, actorType: "plugin" as never });
    await t.h.emit("issue.created", {}, { companyId: CO, actorType: "agent" as never });
    await t.created((loose as any).id);
    await t.created("missing");
    expect(t.queue()).toEqual([]);
  });

  it("keeps at most 50 debug events", async () => {
    const t = await boot();
    const a = issue();
    t.h.seed({ agents: [agent("a1")], issues: [a] });
    for (let i = 0; i < 55; i++) await t.updated((a as any).id, "agent");
    const dbg = await t.h.getData<{ events: unknown[]; pumps: unknown }>("debug");
    expect(dbg.events).toHaveLength(50);
  });
});

describe("the board overrides the queue", () => {
  it("starts a task the board moves to To do, without queueing it", async () => {
    const t = await boot();
    const busy = issue({ status: "in_progress", executionRunId: "run-1" });
    t.h.seed({ agents: [agent("a1")], issues: [busy] });
    await t.setLimit(1);
    const a = issue();
    t.h.seed({ issues: [a] });
    await t.updated((a as any).id, "user");
    expect((await t.get((a as any).id)).status).toBe("todo");
    expect(t.queue()).toEqual([]);
  });

  it("takes a queued task out when the board moves it, and gives it its agent back", async () => {
    const t = await boot();
    const busy = issue({ status: "in_progress", executionRunId: "run-1" });
    const a = issue();
    t.h.seed({ agents: [agent("a1")], issues: [busy, a] });
    await t.setLimit(1);
    await t.created((a as any).id);
    expect(t.queue()).toHaveLength(1);
    await t.h.ctx.issues.update((a as any).id, { status: "in_progress" }, CO);
    await t.updated((a as any).id, "user");
    expect(t.queue()).toEqual([]);
    expect((await t.get((a as any).id)).assigneeAgentId).toBe("a1");
    expect(messages(t.h).some((m) => m.includes("taken out of the queue by the board"))).toBe(true);
  });

  it("drops a queued task an agent finished, without a board message", async () => {
    const t = await boot();
    const busy = issue({ status: "in_progress", executionRunId: "run-1" });
    const a = issue();
    t.h.seed({ agents: [agent("a1")], issues: [busy, a] });
    await t.setLimit(1);
    await t.created((a as any).id);
    await t.h.ctx.issues.update((a as any).id, { status: "cancelled" }, CO);
    await t.updated((a as any).id, "agent");
    expect(t.queue()).toEqual([]);
    expect(messages(t.h).some((m) => m.includes("by the board"))).toBe(false);
  });

  it("does not hand the agent back to a finished task", async () => {
    const t = await boot();
    const busy = issue({ status: "in_progress", executionRunId: "run-1" });
    const a = issue();
    t.h.seed({ agents: [agent("a1")], issues: [busy, a] });
    await t.setLimit(1);
    await t.created((a as any).id);
    await t.h.ctx.issues.update((a as any).id, { status: "done" }, CO);
    await t.updated((a as any).id, "user");
    expect((await t.get((a as any).id)).assigneeAgentId).toBeNull();
  });
});

describe("queue order", () => {
  async function full() {
    const t = await boot();
    const busy = issue({ status: "in_progress", executionRunId: "run-1" });
    t.h.seed({ agents: [agent("a1"), agent("a2", "paused")], issues: [busy] });
    await t.setLimit(1);
    return { t, busy };
  }

  it("orders by priority, then by when the task was queued", async () => {
    const { t, busy } = await full();
    const low = issue({ priority: "low" });
    const high = issue({ priority: "high" });
    const odd = issue({ priority: "unknown" });
    t.h.seed({ issues: [busy, low, high, odd] });
    for (const x of [low, high, odd]) { await t.created((x as any).id); vi.advanceTimersByTime(1000); }
    const v = await t.view();
    expect(v.queue.map((r: any) => r.identifier)).toEqual([(high as any).identifier, (low as any).identifier, (odd as any).identifier]);
    expect(v.running.map((r: any) => r.identifier)).toEqual([(busy as any).identifier]);
  });

  it("puts blockers of open work and subtasks of a running task first", async () => {
    const { t, busy } = await full();
    const plain = issue({ priority: "critical" });
    const child = issue({ priority: "low", parentId: (busy as any).id });
    const blocker = issue({ priority: "low" });
    const waiting = issue({ status: "backlog", assigneeAgentId: null, blockedBy: [{ id: (blocker as any).id }] });
    t.h.seed({ issues: [busy, plain, child, blocker, waiting] });
    for (const x of [plain, child, blocker]) await t.created((x as any).id);
    await t.h.ctx.issues.update((busy as any).id, { status: "done", executionRunId: null } as never, CO);
    await t.h.runJob("pump");
    // Two urgent tasks; the earlier one wins. The parent is no longer running, so only the blocker is urgent.
    const started = messages(t.h).filter((m) => m.startsWith("Run queue: started"));
    expect(started.at(-1)).toContain((blocker as any).identifier);
  });

  it("skips tasks whose blockers are open and tasks of paused agents", async () => {
    const { t, busy } = await full();
    const gate = issue({ status: "in_progress", projectId: OTHER });
    const blocked = issue({ priority: "critical", blockedBy: [{ id: (gate as any).id }] });
    const paused = issue({ priority: "high", assigneeAgentId: "a2" });
    t.h.seed({ issues: [busy, gate, blocked, paused] });
    await t.created((blocked as any).id);
    await t.created((paused as any).id);
    await t.h.ctx.issues.update((busy as any).id, { status: "done", executionRunId: null } as never, CO);
    await t.h.runJob("pump");
    expect(t.queue()).toHaveLength(2);
    const dbg = await t.h.getData<{ pumps: Record<string, { skips: string[] }> }>("debug");
    expect(dbg.pumps[PROJ].skips.join(" ")).toMatch(/blockers open.*agent paused|agent paused.*blockers open/);
  });

  it("re-pumps when relations change", async () => {
    const { t, busy } = await full();
    const a = issue();
    t.h.seed({ issues: [busy, a] });
    await t.created((a as any).id);
    await t.h.ctx.issues.update((busy as any).id, { status: "done", executionRunId: null } as never, CO);
    await t.h.emit("issue.relations.updated", {}, { companyId: CO, entityId: (a as any).id });
    await t.h.emit("issue.relations.updated", {}, { companyId: CO });
    expect(t.queue()).toEqual([]);
  });
});

describe("tasks a finished task unblocks", () => {
  it("queues every task the gate unblocked and starts them one at a time", async () => {
    const t = await boot();
    const gate = issue({ status: "in_progress", executionRunId: "run-g" });
    const other = issue({ status: "in_progress", projectId: OTHER });
    const deps = [1, 2, 3].map(() => issue({ status: "blocked" }));
    for (const d of deps) (d as any).blockedBy = [{ id: (gate as any).id }];
    const stillBlocked = issue({ status: "blocked", blockedBy: [{ id: (gate as any).id }, { id: (other as any).id }] });
    const unlimited = issue({ status: "blocked", projectId: OTHER, blockedBy: [{ id: (gate as any).id }] });
    const started = issue({ status: "in_progress", executionRunId: "run-s", blockedBy: [{ id: (gate as any).id }] });
    t.h.seed({ agents: [agent("a1")], issues: [gate, other, ...deps, stillBlocked, unlimited, started] });
    await t.setLimit(1);

    await t.h.ctx.issues.update((gate as any).id, { status: "done", executionRunId: null } as never, CO);
    await t.updated((gate as any).id);

    // The dependent that had already started holds the one slot, so all three wait.
    const held = await Promise.all(deps.map((d) => t.get((d as any).id)));
    expect(held.every((d) => d.status === "backlog" && d.assigneeAgentId === null)).toBe(true);
    expect(t.queue()).toHaveLength(3);
    // Left alone: a task with another open blocker, one in a project without a limit, one already running.
    expect((await t.get((stillBlocked as any).id))).toMatchObject({ status: "blocked", assigneeAgentId: "a1" });
    expect((await t.get((unlimited as any).id))).toMatchObject({ status: "blocked", assigneeAgentId: "a1" });
    expect((await t.get((started as any).id))).toMatchObject({ status: "in_progress", assigneeAgentId: "a1" });
    expect(t.h.logs.some((l) => l.message.includes("too late to queue an unblocked task"))).toBe(true);
    expect(messages(t.h).some((m) => m.includes(`${(gate as any).identifier} finished; queued the tasks it unblocked`))).toBe(true);

    // Updates to the finished gate later do not queue anything twice.
    await t.updated((gate as any).id);
    expect(t.queue()).toHaveLength(3);

    // When the running task ends, exactly one of them starts, back in To do with its agent.
    await t.h.ctx.issues.update((started as any).id, { status: "done", executionRunId: null } as never, CO);
    await t.run("agent.run.finished", (started as any).id);
    await vi.advanceTimersByTimeAsync(3 * MIN + 6_000);
    const after = await Promise.all(deps.map((d) => t.get((d as any).id)));
    expect(after.filter((d) => d.status === "todo" && d.assigneeAgentId === "a1")).toHaveLength(1);
    expect(t.queue()).toHaveLength(2);
  });

  it("does nothing when the finished task blocks nothing", async () => {
    const t = await boot();
    const gate = issue({ status: "done" });
    t.h.seed({ agents: [agent("a1")], issues: [gate] });
    await t.setLimit(1);
    await t.updated((gate as any).id);
    expect(t.queue()).toEqual([]);
  });
});

describe("minute job", () => {
  it("wakes a released task that has not run after 2 minutes", async () => {
    const t = await boot();
    const busy = issue({ status: "in_progress", executionRunId: "run-1" });
    t.h.seed({ agents: [agent("a1")], issues: [busy] });
    await t.setLimit(1);
    const a = issue();
    t.h.seed({ issues: [a] });
    await t.created((a as any).id);
    await t.h.ctx.issues.update((busy as any).id, { status: "done", executionRunId: null } as never, CO);
    await t.h.runJob("pump"); // releases: back to todo, waiting for Paperclip's retry
    await t.h.runJob("pump"); // under 2 minutes: nothing yet
    vi.advanceTimersByTime(2 * MIN + 1000);
    await t.h.runJob("pump");
    expect(messages(t.h).some((m) => m.includes("no run 2 minutes after release"))).toBe(true);
  });

  it("forgets a released task that started or moved on", async () => {
    const t = await boot();
    const busy = issue({ status: "in_progress", executionRunId: "run-1" });
    const a = issue();
    const b = issue();
    t.h.seed({ agents: [agent("a1")], issues: [busy, a, b] });
    await t.setLimit(2);
    await t.created((a as any).id);
    await t.created((b as any).id);
    await t.run("agent.run.started", (a as any).id);
    await t.h.ctx.issues.update((b as any).id, { status: "in_progress" }, CO);
    vi.advanceTimersByTime(2 * MIN + 1000);
    await t.h.runJob("pump");
    expect(messages(t.h).some((m) => m.includes("no run 2 minutes"))).toBe(false);
  });

  it("does not start a second task while a long run is live; starts one if that run looks stuck after 2 hours", async () => {
    const t = await boot();
    const long = issue({ status: "in_progress", executionRunId: "run-1" });
    const a = issue();
    t.h.seed({ agents: [agent("a1")], issues: [long, a] });
    await t.setLimit(1);
    await t.created((a as any).id);
    vi.advanceTimersByTime(61 * MIN); // a QA gate's timing run: no run events for an hour
    await t.h.runJob("pump");
    expect(messages(t.h).some((m) => /started /.test(m))).toBe(false);
    vi.advanceTimersByTime(60 * MIN);
    await t.h.runJob("pump");
    expect(messages(t.h).some((m) => /started .* \(no run event for 121 min; the running task may be stuck\)/.test(m))).toBe(true);
  });
});

describe("set-limit", () => {
  it("queues open work when a limit is set", async () => {
    const t = await boot();
    const busy = issue({ status: "in_progress", executionRunId: "run-1" });
    const todo = issue();
    const doing = issue({ status: "in_progress" });
    const review = issue({ status: "in_review", executionState: { status: "pending", currentStageType: "review" } });
    const humanReview = issue({ status: "in_review", assigneeAgentId: null });
    const otherReview = issue({ status: "in_review", executionState: { status: "pending", currentStageType: "other" } });
    const unassigned = issue({ assigneeAgentId: null });
    t.h.seed({ agents: [agent("a1")], issues: [busy, todo, doing, review, humanReview, otherReview, unassigned] });
    const res = await t.setLimit("1") as { adopted: string[] };
    expect(res.adopted).toHaveLength(3);
    expect((await t.get((todo as any).id)).status).toBe("backlog");
    expect(t.queue().find((e) => e.issueId === (review as any).id)?.mode).toBe("wake");
    // Running again later: each comes back with its old status
    await t.h.ctx.issues.update((busy as any).id, { status: "done", executionRunId: null } as never, CO);
    await t.h.performAction("release-all", { companyId: CO, projectId: PROJ });
    expect((await t.get((doing as any).id)).status).toBe("in_progress");
    expect((await t.get((todo as any).id)).status).toBe("todo");
  });

  it("removes a limit and rejects a bad one", async () => {
    const t = await boot();
    t.h.seed({ agents: [agent("a1")], issues: [] });
    await t.setLimit(2);
    const res = await t.setLimit(null) as { limit: null };
    expect(res.limit).toBeNull();
    await expect(t.setLimit("lots")).rejects.toThrow(/limit of 1 or more/);
    await expect(t.h.performAction("set-limit", { companyId: CO, limit: 1 })).rejects.toThrow();
    expect(messages(t.h)).toContain("Run queue: limit removed");
  });

  it("does not adopt a task twice", async () => {
    const t = await boot();
    const busy = issue({ status: "in_progress", executionRunId: "run-1" });
    const a = issue();
    t.h.seed({ agents: [agent("a1")], issues: [busy, a] });
    await t.setLimit(1);
    const res = await t.setLimit(1) as { adopted: string[] };
    expect(res.adopted).toEqual([]);
    expect(t.queue()).toHaveLength(1);
  });
});

describe("release actions", () => {
  async function queued() {
    const t = await boot();
    const busy = issue({ status: "in_progress", executionRunId: "run-1" });
    const a = issue();
    const b = issue();
    t.h.seed({ agents: [agent("a1")], issues: [busy, a, b] });
    await t.setLimit(1);
    await t.created((a as any).id);
    await t.created((b as any).id);
    return { t, a, b };
  }

  it("starts one queued task now", async () => {
    const { t, a } = await queued();
    expect(await t.h.performAction("release", { companyId: CO, projectId: PROJ, issueId: "nope" })).toEqual({ ok: false, reason: "not queued" });
    expect(await t.h.performAction("release", { companyId: CO, projectId: PROJ, issueId: (a as any).id })).toEqual({ ok: true });
    expect((await t.get((a as any).id)).status).toBe("todo");
    expect(t.queue()).toHaveLength(1);
  });

  it("does not restart a queued task that was finished meanwhile", async () => {
    const { t, a } = await queued();
    await t.h.ctx.issues.update((a as any).id, { status: "done" }, CO);
    await t.h.performAction("release", { companyId: CO, projectId: PROJ, issueId: (a as any).id });
    expect((await t.get((a as any).id)).status).toBe("done");
  });

  it("releases everything, in every project, before uninstalling", async () => {
    const { t, a, b } = await queued();
    const res = await t.h.performAction("release-all", {}) as { released: number };
    expect(res.released).toBe(2);
    expect((await t.get((a as any).id)).status).toBe("todo");
    expect((await t.get((b as any).id)).status).toBe("todo");
    expect(t.queue()).toEqual([]);
  });

  it("frees the slot and says so when Paperclip declines a wake", async () => {
    const t = await boot();
    const busy = issue({ status: "in_progress", executionRunId: "run-1" });
    const doing = issue({ status: "in_progress" });
    const next = issue({ priority: "low" });
    t.h.seed({ agents: [agent("a1")], issues: [busy, doing, next] });
    await t.setLimit(1);
    await t.created((next as any).id);
    vi.spyOn(t.h.ctx.issues, "requestWakeup").mockResolvedValueOnce({ queued: false, runId: null } as never);
    await t.h.ctx.issues.update((busy as any).id, { status: "done", executionRunId: null } as never, CO);
    await t.h.runJob("pump");
    expect(messages(t.h).some((m) => m.includes("Paperclip declined the wake"))).toBe(true);
    expect((await t.get((next as any).id)).status).toBe("todo"); // the slot went to the next task
  });

  it("wakes a task left in To do with its agent", async () => {
    const t = await boot();
    const busy = issue({ status: "in_progress", executionRunId: "run-1" });
    const a = issue();
    t.h.seed({ agents: [agent("a1")], issues: [busy, a] });
    await t.setLimit(1);
    await t.created((a as any).id);
    // The board gives the task its agent back while leaving it queued in backlog.
    await t.h.ctx.issues.update((a as any).id, { assigneeAgentId: "a1" }, CO);
    const wake = vi.spyOn(t.h.ctx.issues, "requestWakeup");
    await t.h.performAction("release", { companyId: CO, projectId: PROJ, issueId: (a as any).id });
    expect(wake).toHaveBeenCalled();
  });

  it("releases an unassigned queued task without waking anyone", async () => {
    const t = await boot();
    const busy = issue({ status: "in_progress", executionRunId: "run-1" });
    const a = issue();
    t.h.seed({ agents: [agent("a1")], issues: [busy, a] });
    await t.setLimit(1);
    await t.created((a as any).id);
    const st = t.queue();
    st[0].assigneeAgentId = null;
    await t.h.ctx.state.set({ scopeKind: "project", scopeId: PROJ, stateKey: "queue" }, st);
    const wake = vi.spyOn(t.h.ctx.issues, "requestWakeup");
    await t.h.performAction("release", { companyId: CO, projectId: PROJ, issueId: (a as any).id });
    expect(wake).not.toHaveBeenCalled();
    expect((await t.get((a as any).id)).status).toBe("todo");
  });
});

describe("tasks Paperclip stopped", () => {
  const stuckReview = "Paperclip cannot continue the pending execution-review participant because the participant is not invokable.";
  const retried = "Paperclip retried this issue's run after it ended without finishing, but the bounded retry budget is spent.";

  async function scene() {
    const t = await boot();
    const busy = issue({ status: "in_progress", executionRunId: "run-1" });
    const review = issue({ status: "blocked", priority: "high", executionState: { status: "pending", currentStageType: "review", currentParticipant: { type: "agent", agentId: "a1" } } });
    const run = issue({ status: "blocked" });
    const byAgent = issue({ status: "blocked" });
    const byHuman = issue({ status: "blocked" });
    const silent = issue({ status: "blocked" });
    const gate = issue({ status: "in_progress", projectId: OTHER });
    const blockedOn = issue({ status: "blocked", blockedBy: [{ id: (gate as any).id }] });
    t.h.seed({
      agents: [agent("a1")],
      issues: [busy, review, run, byAgent, byHuman, silent, blockedOn, gate],
      issueComments: [
        comment((review as any).id, stuckReview),
        comment((review as any).id, "## Workspace Ready - Strategy: git_worktree"),
        comment((run as any).id, retried),
        comment((byAgent as any).id, retried, { authorAgentId: "a1" }),
        comment((byHuman as any).id, retried, { authorUserId: "u1" }),
        comment((blockedOn as any).id, retried),
      ],
    });
    await t.setLimit(1);
    return { t, busy, review, run };
  }

  it("lists only tasks Paperclip's recovery stopped, with nothing blocking them", async () => {
    const { t, review, run } = await scene();
    const v = await t.view();
    expect(v.stopped.map((s: any) => [s.identifier, s.kind])).toEqual([
      [(review as any).identifier, "review"], [(run as any).identifier, "run"],
    ]);
    // Second read uses the cache (nothing changed)
    expect((await t.view()).stopped).toHaveLength(2);
  });

  it("requeues them; a review-stage task goes back to review and wakes its reviewer", async () => {
    const { t, busy, review, run } = await scene();
    const res = await t.h.performAction("requeue", { companyId: CO, projectId: PROJ }) as { requeued: string[] };
    expect(res.requeued).toHaveLength(2);
    expect((await t.get((review as any).id)).status).toBe("blocked"); // waits, unchanged
    expect((await t.get((run as any).id)).status).toBe("backlog");
    expect((await t.view()).stopped).toEqual([]);

    await t.h.ctx.issues.update((busy as any).id, { status: "done", executionRunId: null } as never, CO);
    const wake = vi.spyOn(t.h.ctx.issues, "requestWakeup");
    await t.h.runJob("pump");
    expect((await t.get((review as any).id)).status).toBe("in_review"); // high priority goes first
    expect(wake).toHaveBeenCalledWith((review as any).id, CO, expect.anything());
    expect(messages(t.h).some((m) => m.startsWith("Run queue: requeued tasks Paperclip had stopped"))).toBe(true);
  });

  it("requeues only the tasks asked for, and needs a project", async () => {
    const { t, run } = await scene();
    const res = await t.h.performAction("requeue", { companyId: CO, projectId: PROJ, issueIds: [(run as any).id] }) as { requeued: string[] };
    expect(res.requeued).toEqual([`${(run as any).identifier} (run)`]);
    await expect(t.h.performAction("requeue", { companyId: CO })).rejects.toThrow(/projectId/);
    const none = await t.h.performAction("requeue", { companyId: CO, projectId: OTHER }) as { requeued: string[] };
    expect(none.requeued).toEqual([]);
  });

  it("drops a requeued review task that someone resumed by hand", async () => {
    const { t, busy, review } = await scene();
    await t.h.performAction("requeue", { companyId: CO, projectId: PROJ });
    await t.h.ctx.issues.update((review as any).id, { status: "in_review" }, CO);
    await t.h.ctx.issues.update((busy as any).id, { status: "done", executionRunId: null } as never, CO);
    await t.h.runJob("pump");
    expect(t.queue().some((e) => e.issueId === (review as any).id)).toBe(false);
  });
});

describe("runs and housekeeping", () => {
  it("learns a task's project from a run event and ignores runs without a task", async () => {
    const t = await boot();
    const a = issue();
    const loose = issue({ projectId: null });
    t.h.seed({ agents: [agent("a1")], issues: [a, loose] });
    await t.run("agent.run.failed", null);
    await t.run("agent.run.cancelled", (loose as any).id);
    await t.run("agent.run.finished", (a as any).id);
    await t.run("agent.run.finished", (a as any).id); // cached project
    await vi.advanceTimersByTimeAsync(3 * MIN + 6_000);
    expect(t.h.logs.filter((l) => l.level === "error")).toEqual([]);
  });

  it("reports a failed pump after a run", async () => {
    const t = await boot();
    const a = issue();
    t.h.seed({ agents: [agent("a1")], issues: [a] });
    await t.setLimit(1);
    await t.h.ctx.state.set({ scopeKind: "project", scopeId: PROJ, stateKey: "queue" }, [{ issueId: (a as any).id, queuedAt: "x" }]);
    vi.spyOn(t.h.ctx.issues, "list").mockRejectedValue(new Error("boom"));
    await t.run("agent.run.finished", (a as any).id);
    await vi.advanceTimersByTimeAsync(3 * MIN + 6_000);
    expect(t.h.logs.some((l) => l.level === "error" && l.message === "pump failed")).toBe(true);
  });

  it("logs handler errors instead of throwing", async () => {
    const t = await boot();
    const a = issue();
    t.h.seed({ agents: [agent("a1")], issues: [a] });
    const spy = vi.spyOn(t.h.ctx.issues, "get").mockRejectedValue(new Error("down"));
    await t.created((a as any).id);
    await t.updated((a as any).id);
    await t.run("agent.run.finished", (a as any).id);
    spy.mockRestore();
    expect(t.h.logs.filter((l) => l.level === "error").map((l) => l.message)).toEqual(["issue.created", "issue.updated", "agent.run.finished"]);
  });

  it("survives a failing activity log", async () => {
    const t = await boot();
    t.h.seed({ agents: [agent("a1")], issues: [] });
    vi.spyOn(t.h.ctx.activity, "log").mockRejectedValue(new Error("nope"));
    await t.setLimit(1);
    await Promise.resolve();
    expect(t.h.logs.some((l) => l.message === "activity log failed")).toBe(true);
  });

  it("returns no view without a project, and reports health", async () => {
    const t = await boot();
    expect(await t.h.getData("project-queue", { companyId: CO })).toBeNull();
    const health = await t.plugin.definition.onHealth!();
    expect(health.status).toBe("ok");
  });

  it("shows a queued task's waiting agent by name, and unknown agents as empty", async () => {
    const t = await boot();
    const busy = issue({ status: "in_progress", executionRunId: "run-1", assigneeAgentId: "ghost" });
    const a = issue();
    t.h.seed({ agents: [agent("a1")], issues: [busy, a] });
    await t.setLimit(1);
    await t.created((a as any).id);
    const v = await t.view();
    expect(v.queue[0].agent).toBe("A1");
    expect(v.running[0].agent).toBeNull();
    expect(v.lastActivityAt).toBeNull();
  });
});

describe("edge cases", () => {
  it("handles missing parameters", async () => {
    const t = await boot();
    t.h.seed({ agents: [agent("a1")], issues: [] });
    expect(await t.h.getData("project-queue", {})).toBeNull();
    await expect(t.h.performAction("set-limit", {})).rejects.toThrow();
    expect(await t.h.performAction("release", {})).toEqual({ ok: false, reason: "not queued" });
    await expect(t.h.performAction("requeue", {})).rejects.toThrow(/companyId/);
    expect(await t.h.performAction("release-all", { projectId: PROJ })).toEqual({ ok: true, released: 0 });
  });

  it("names tasks without an identifier by id, and shows the last run time", async () => {
    const t = await boot();
    const busy = issue({ status: "in_progress", executionRunId: "run-1" });
    t.h.seed({ agents: [agent("a1")], issues: [busy] });
    await t.setLimit(1);
    const a = issue({ identifier: null, priority: "medium" });
    const b = issue({ identifier: null, priority: "medium", assigneeAgentId: "ghost" });
    const stopped = issue({ identifier: null, status: "blocked", updatedAt: undefined });
    t.h.seed({ issues: [a, b, stopped], issueComments: [comment((stopped as any).id, "Paperclip retried this issue's run after it ended")] });
    await t.created((a as any).id);
    await t.created((b as any).id);
    const res = await t.h.performAction("requeue", { companyId: CO, projectId: PROJ }) as { requeued: string[] };
    expect(res.requeued).toEqual([`${(stopped as any).id} (run)`]);
    await t.run("agent.run.started", (busy as any).id);
    const v = await t.view();
    expect(v.queue.map((r: any) => r.agent)).toEqual(["A1", null, "A1"]);
    expect(v.lastActivityAt).not.toBeNull();
    await t.h.ctx.issues.update((busy as any).id, { status: "done", executionRunId: null } as never, CO);
    vi.advanceTimersByTime(4 * MIN);
    await t.h.runJob("pump");
    expect(messages(t.h).some((m) => m === `Run queue: started ${(a as any).id} (slot free)`)).toBe(true);
  });

  it("treats a comment without text or a blank list as not stopped", async () => {
    const t = await boot();
    const x = issue({ status: "blocked" });
    const y = issue({ status: "blocked" });
    t.h.seed({ agents: [agent("a1")], issues: [x, y], issueComments: [comment((x as any).id, null as never)] });
    expect((await t.view()).stopped).toEqual([]);
  });

  it("names a declined task by id when it has no identifier", async () => {
    const t = await boot();
    const doing = issue({ identifier: null, status: "in_progress" });
    t.h.seed({ agents: [agent("a1")], issues: [doing] });
    vi.spyOn(t.h.ctx.issues, "requestWakeup").mockResolvedValueOnce({ queued: false, runId: null } as never);
    await t.setLimit(1);
    expect(messages(t.h).some((m) => m.startsWith(`Run queue: ${(doing as any).id} was not started`))).toBe(true);
  });

  it("releases everything requeued in a project with no limit", async () => {
    const t = await boot();
    const x = issue({ status: "blocked" });
    const y = issue({ status: "blocked" });
    t.h.seed({ agents: [agent("a1")], issues: [x, y], issueComments: [
      comment((x as any).id, "Paperclip retried this issue's run after it ended"),
      comment((y as any).id, "Paperclip cannot safely continue automatic recovery"),
    ] });
    await t.h.performAction("requeue", { companyId: CO, projectId: PROJ });
    expect((await t.get((x as any).id)).status).toBe("todo");
    expect((await t.get((y as any).id)).status).toBe("todo");
  });

  it("forgets a released task that has lost its agent or already runs", async () => {
    const t = await boot();
    const busy = issue({ status: "in_progress", executionRunId: "run-1" });
    t.h.seed({ agents: [agent("a1")], issues: [busy] });
    await t.setLimit(3);
    const a = issue();
    const b = issue();
    t.h.seed({ issues: [a, b] });
    await t.created((a as any).id);
    await t.created((b as any).id);
    await t.h.ctx.issues.update((a as any).id, { assigneeAgentId: null }, CO);
    await t.h.ctx.issues.update((b as any).id, { executionRunId: "run-9" } as never, CO);
    vi.advanceTimersByTime(2 * MIN + 1000);
    await t.h.runJob("pump");
    expect(messages(t.h).some((m) => m.includes("no run 2 minutes"))).toBe(false);
  });
});
