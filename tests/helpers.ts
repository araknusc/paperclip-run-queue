import { vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";

export const CO = "co-1";
export const PROJ = "proj-1";
export const OTHER = "proj-2";

export type Seed = Record<string, unknown>;
let n = 0;

export function agent(id: string, status = "idle") {
  return { id, companyId: CO, name: id.toUpperCase(), status } as never;
}

export function issue(over: Seed = {}) {
  n++;
  return {
    id: `i-${n}`, companyId: CO, projectId: PROJ, identifier: `T-${n}`, title: `Task ${n}`, status: "todo",
    priority: "medium", parentId: null, assigneeAgentId: "a1", assigneeUserId: null, executionRunId: null,
    executionState: null, createdAt: new Date(), updatedAt: new Date("2026-01-01T00:00:00Z"), ...over,
  } as never;
}

export function comment(issueId: string, body: string, over: Seed = {}) {
  n++;
  return { id: `c-${n}`, companyId: CO, issueId, body, authorAgentId: null, authorUserId: null,
    createdAt: new Date(Date.now() + n), ...over } as never;
}

/** A fresh worker (module state reset) wired to a fresh harness. */
export async function boot() {
  vi.resetModules();
  const { default: plugin } = await import("../src/worker.js");
  const h = createTestHarness({ manifest });
  await plugin.definition.setup(h.ctx);
  const get = async (id: string) => (await h.ctx.issues.get(id, CO)) as unknown as Record<string, unknown>;
  const queue = (projectId = PROJ) => (h.getState({ scopeKind: "project", scopeId: projectId, stateKey: "queue" }) ?? []) as Record<string, unknown>[];
  const setLimit = (limit: number | null | string, projectId = PROJ) => h.performAction("set-limit", { companyId: CO, projectId, limit });
  const created = (id: string, actorType = "agent") => h.emit("issue.created", {}, { companyId: CO, entityId: id, actorType: actorType as never });
  const updated = (id: string, actorType = "agent") => h.emit("issue.updated", {}, { companyId: CO, entityId: id, actorType: actorType as never });
  const run = (type: string, issueId: string | null) => h.emit(type as never, { issueId }, { companyId: CO });
  const view = (projectId = PROJ) => h.getData<Record<string, any>>("project-queue", { companyId: CO, projectId });
  return { h, plugin, get, queue, setLimit, created, updated, run, view };
}
