import { useState } from "react";
import {
  usePluginAction,
  usePluginData,
  useHostNavigation,
  type PluginDetailTabProps,
  type PluginProjectSidebarItemProps,
} from "@paperclipai/plugin-sdk/ui";

const PLUGIN_ID = "coderunship.run-queue";

type Row = { id: string; identifier?: string | null; title: string; priority: string; status: string; agent: string | null };
type QueueData = {
  limit: number | null;
  running: (Row & { live: boolean })[];
  queue: (Row & { position: number; queuedAt: string })[];
  lastActivityAt: string | null;
  stopped?: (Row & { kind: "review" | "run" })[];
};

const box: React.CSSProperties = { border: "1px solid var(--border, #e2e8f0)", borderRadius: 8, padding: 12, marginBottom: 12 };
const muted: React.CSSProperties = { color: "var(--muted-foreground, #64748b)", fontSize: 12 };
const ago = (iso: string) => {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  return m < 60 ? `${m} min` : `${Math.round(m / 60)} h`;
};

export function QueueSidebarItem({ context }: PluginProjectSidebarItemProps) {
  const nav = useHostNavigation();
  const data = usePluginData<QueueData | null>("project-queue", { companyId: context.companyId, projectId: context.entityId });
  const q = data.data;
  const label = q?.limit ? `Run queue · ${q.running.length}/${q.limit} running${q.queue.length ? ` · ${q.queue.length} queued` : ""}` : "Run queue";
  return (
    <a {...nav.linkProps(`/projects/${context.entityId}?tab=plugin:${PLUGIN_ID}:queue-tab`)} style={{ fontSize: 12, textDecoration: "none" }}>
      {label}
    </a>
  );
}

export function QueueTab({ context }: PluginDetailTabProps) {
  const params = { companyId: context.companyId, projectId: context.entityId };
  const data = usePluginData<QueueData | null>("project-queue", params);
  const setLimit = usePluginAction("set-limit");
  const release = usePluginAction("release");
  const releaseAll = usePluginAction("release-all");
  const requeue = usePluginAction("requeue");
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const q = data.data;

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try { await fn(); data.refresh?.(); } finally { setBusy(false); }
  };

  if (data.loading && !q) return <div style={muted}>Loading…</div>;
  if (data.error) return <div style={{ color: "#b91c1c" }}>Run queue: {String(data.error.message ?? data.error)}</div>;

  const limitValue = draft ?? (q?.limit ? String(q.limit) : "");
  return (
    <div style={{ padding: 8, maxWidth: 820 }}>
      <div style={box}>
        <strong>Tasks running at once</strong>
        <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8 }}>
          <input
            type="number" min={1} value={limitValue} placeholder="No limit"
            onChange={(e) => setDraft(e.target.value)} style={{ width: 90, padding: 4 }}
          />
          <button disabled={busy} onClick={() => run(async () => { await setLimit({ ...params, limit: limitValue === "" ? null : Number(limitValue) }); setDraft(null); })}>
            Save
          </button>
          <span style={muted}>
            Empty means no limit. New tasks beyond the limit wait here and start by priority as running tasks finish.
            Tasks that open work is blocked by, and subtasks of a running task, go to the front. Nothing starts for a paused
            agent. Moving a queued task to To do yourself skips the queue.
          </span>
        </div>
      </div>

      <div style={box}>
        <strong>Running ({q?.running.length ?? 0}{q?.limit ? ` of ${q.limit}` : ""})</strong>
        {q?.running.length ? (
          <ul style={{ margin: "8px 0 0", paddingLeft: 18 }}>
            {q.running.map((r) => (
              <li key={r.id}>
                <b>{r.identifier}</b> {r.title} <span style={muted}>· {r.agent ?? "unassigned"} · {r.live ? "run in progress" : "between runs"}</span>
              </li>
            ))}
          </ul>
        ) : <div style={muted}>Nothing running.</div>}
      </div>

      <div style={box}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <strong>Queued ({q?.queue.length ?? 0})</strong>
          {q?.queue.length ? (
            <button disabled={busy} onClick={() => run(() => releaseAll(params))} title="Start every queued task now (use before uninstalling)">
              Release all
            </button>
          ) : null}
        </div>
        {q?.queue.length ? (
          <table style={{ width: "100%", marginTop: 8, fontSize: 13, borderCollapse: "collapse" }}>
            <thead>
              <tr style={{ textAlign: "left", ...muted }}>
                <th>#</th><th>Task</th><th>Priority</th><th>Agent</th><th>Waiting</th><th />
              </tr>
            </thead>
            <tbody>
              {q.queue.map((r) => (
                <tr key={r.id} style={{ borderTop: "1px solid var(--border, #e2e8f0)" }}>
                  <td>{r.position}</td>
                  <td><b>{r.identifier}</b> {r.title}</td>
                  <td>{r.priority}</td>
                  <td>{r.agent ?? "—"}</td>
                  <td>{ago(r.queuedAt)}</td>
                  <td><button disabled={busy} onClick={() => run(() => release({ ...params, issueId: r.id }))}>Start now</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : <div style={muted}>Nothing queued.</div>}
      </div>

      {q?.stopped?.length ? (
        <div style={box}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <strong>Stopped by Paperclip ({q.stopped.length})</strong>
            <button disabled={busy} onClick={() => run(() => requeue(params))} title="Put all of these back in the queue">
              Requeue all
            </button>
          </div>
          <div style={{ ...muted, marginTop: 4 }}>
            Paperclip moved these to Blocked when it could not start them, for example during an outage or a usage
            limit. Nothing else blocks them. Requeued tasks start one at a time; a review-stage task wakes its reviewer.
          </div>
          <ul style={{ margin: "8px 0 0", paddingLeft: 18 }}>
            {q.stopped.map((r) => (
              <li key={r.id} style={{ marginBottom: 4 }}>
                <b>{r.identifier}</b> {r.title}{" "}
                <span style={muted}>· {r.agent ?? "unassigned"} · {r.kind === "review" ? "review stage" : "run"}</span>{" "}
                <button disabled={busy} onClick={() => run(() => requeue({ ...params, issueIds: [r.id] }))}>Requeue</button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
