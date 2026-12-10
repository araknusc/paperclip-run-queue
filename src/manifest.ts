import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

const manifest: PaperclipPluginManifestV1 = {
  id: "coderunship.run-queue",
  apiVersion: 1,
  version: "0.3.0-beta.2",
  displayName: "Run queue",
  description:
    "Limit how many tasks run at once in a project. New tasks beyond the limit wait in a queue and start, highest priority first, as running tasks finish.",
  author: "CodeRunShip",
  categories: ["automation", "ui"],
  capabilities: [
    "events.subscribe",
    "jobs.schedule",
    "projects.read",
    "agents.read",
    "issues.read",
    "issue.comments.read",
    "issues.update",
    "issues.wakeup",
    "issue.relations.read",
    "plugin.state.read",
    "plugin.state.write",
    "activity.log.write",
    "ui.sidebar.register",
    "ui.detailTab.register",
  ],
  entrypoints: {
    worker: "./dist/worker.js",
    ui: "./dist/ui",
  },
  jobs: [
    {
      jobKey: "pump",
      displayName: "Start queued tasks",
      description: "Every minute: start queued tasks where a project is below its limit, and release a task if a project has been idle for 30 minutes.",
      schedule: "* * * * *",
    },
  ],
  ui: {
    slots: [
      {
        type: "projectSidebarItem",
        id: "queue-link",
        displayName: "Run queue",
        exportName: "QueueSidebarItem",
        entityTypes: ["project"],
      },
      {
        type: "detailTab",
        id: "queue-tab",
        displayName: "Run queue",
        exportName: "QueueTab",
        entityTypes: ["project"],
      },
    ],
  },
};

export default manifest;
