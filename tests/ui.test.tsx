// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const state: { data: unknown; loading: boolean; error: unknown } = { data: null, loading: false, error: null };
const refresh = vi.fn();
const calls: [string, unknown][] = [];

vi.mock("@paperclipai/plugin-sdk/ui", () => ({
  usePluginData: () => ({ data: state.data, loading: state.loading, error: state.error, refresh }),
  usePluginAction: (key: string) => async (params: unknown) => { calls.push([key, params]); return { ok: true }; },
  useHostNavigation: () => ({ linkProps: (to: string) => ({ href: to }) }),
}));

const { QueueSidebarItem, QueueTab } = await import("../src/ui/index.js");
const context = { companyId: "co", entityId: "p1", entityType: "project" } as never;
const row = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, identifier: id.toUpperCase(), title: `Title ${id}`, priority: "high", status: "todo", agent: "Kai", ...extra });

beforeEach(() => {
  state.data = null; state.loading = false; state.error = null;
  calls.length = 0; refresh.mockClear();
});
afterEach(cleanup);

describe("sidebar link", () => {
  it("shows the plain name without a limit", () => {
    state.data = { limit: null, running: [], queue: [] };
    render(<QueueSidebarItem context={context} />);
    expect(screen.getByText("Run queue").getAttribute("href")).toBe("/projects/p1?tab=plugin:coderunship.run-queue:queue-tab");
  });

  it("shows running and queued counts", () => {
    state.data = { limit: 1, running: [row("a")], queue: [row("b")] };
    render(<QueueSidebarItem context={context} />);
    expect(screen.getByText("Run queue · 1/1 running · 1 queued")).toBeTruthy();
  });

  it("leaves out the queued count when nothing waits", () => {
    state.data = { limit: 2, running: [], queue: [] };
    render(<QueueSidebarItem context={context} />);
    expect(screen.getByText("Run queue · 0/2 running")).toBeTruthy();
  });
});

describe("Run queue tab", () => {
  it("shows loading and errors", () => {
    state.loading = true;
    const { unmount } = render(<QueueTab context={context} />);
    expect(screen.getByText("Loading…")).toBeTruthy();
    unmount();
    state.loading = false;
    state.error = { message: "no access" };
    render(<QueueTab context={context} />);
    expect(screen.getByText(/no access/)).toBeTruthy();
  });

  it("shows an error without a message", () => {
    state.error = "plain";
    render(<QueueTab context={context} />);
    expect(screen.getByText(/plain/)).toBeTruthy();
  });

  it("shows an empty project and saves a limit", async () => {
    state.data = null;
    render(<QueueTab context={context} />);
    expect(screen.getByText("Nothing running.")).toBeTruthy();
    expect(screen.getByText("Nothing queued.")).toBeTruthy();
    expect(screen.queryByText(/Stopped by Paperclip/)).toBeNull();
    fireEvent.change(screen.getByPlaceholderText("No limit"), { target: { value: "2" } });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => expect(calls).toContainEqual(["set-limit", { companyId: "co", projectId: "p1", limit: 2 }]));
    expect(refresh).toHaveBeenCalled();
  });

  it("clears a limit when the box is emptied", async () => {
    state.data = { limit: 3, running: [], queue: [], stopped: [] };
    render(<QueueTab context={context} />);
    const box = screen.getByPlaceholderText("No limit") as HTMLInputElement;
    expect(box.value).toBe("3");
    fireEvent.change(box, { target: { value: "" } });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => expect(calls).toContainEqual(["set-limit", { companyId: "co", projectId: "p1", limit: null }]));
  });

  it("lists running and queued tasks and starts them", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-01T12:00:00Z"));
    state.data = {
      limit: 1,
      running: [row("a", { live: true }), row("b", { live: false, agent: null })],
      queue: [
        row("c", { position: 1, queuedAt: "2026-06-01T11:55:00Z" }),
        row("d", { position: 2, queuedAt: "2026-06-01T09:00:00Z", agent: null }),
      ],
    };
    render(<QueueTab context={context} />);
    vi.useRealTimers();
    expect(screen.getByText("Running (2 of 1)")).toBeTruthy();
    expect(screen.getByText(/run in progress/)).toBeTruthy();
    expect(screen.getByText(/unassigned · between runs/)).toBeTruthy();
    expect(screen.getByText("5 min")).toBeTruthy();
    expect(screen.getByText("3 h")).toBeTruthy();
    expect(screen.getByText("—")).toBeTruthy();
    fireEvent.click(screen.getAllByText("Start now")[0]);
    await waitFor(() => expect(calls).toContainEqual(["release", { companyId: "co", projectId: "p1", issueId: "c" }]));
    fireEvent.click(screen.getByText("Release all"));
    await waitFor(() => expect(calls).toContainEqual(["release-all", { companyId: "co", projectId: "p1" }]));
  });

  it("lists tasks Paperclip stopped and requeues them", async () => {
    state.data = {
      limit: 1, running: [], queue: [],
      stopped: [row("e", { kind: "review" }), row("f", { kind: "run", agent: null })],
    };
    render(<QueueTab context={context} />);
    expect(screen.getByText("Stopped by Paperclip (2)")).toBeTruthy();
    expect(screen.getByText(/Kai · review stage/)).toBeTruthy();
    expect(screen.getByText(/unassigned · run/)).toBeTruthy();
    fireEvent.click(screen.getAllByText("Requeue")[1]);
    await waitFor(() => expect(calls).toContainEqual(["requeue", { companyId: "co", projectId: "p1", issueIds: ["f"] }]));
    fireEvent.click(screen.getByText("Requeue all"));
    await waitFor(() => expect(calls).toContainEqual(["requeue", { companyId: "co", projectId: "p1" }]));
  });
});
