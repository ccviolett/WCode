import { randomUUID } from "node:crypto";
import { Emitter } from "@wcode/rpc";
import type {
  IProjectService,
  IWCodeTaskService,
  IWindowControllerService,
  ProjectDisplayOrderKey,
  ServiceCollection,
  WindowHostControllerFrame,
  WindowHostControllerTaskListItem,
  WindowHostControllerTaskListResult,
  WindowHostTaskUnreadSignal,
  WindowHostTasksRemovedSignal,
} from "@wcode/services";
import {
  IProjectService as ProjectServiceId,
  IWCodeTaskService as WCodeTaskServiceId,
} from "@wcode/services";
import type { WCodeTaskMeta, WebRemoteControlWorkspaceTarget } from "@wcode/shared";
import {
  CONTROLLER_TASKS_INDEX_TOPIC,
  CONTROLLER_WORKSPACES_TOPIC,
  type ControllerResyncParams,
  type ControllerResyncResult,
  type ControllerSubscribeParams,
  type ControllerSubscribeResult,
  type ControllerUnsubscribeParams,
  type WindowHostControllerTaskRow,
  type WindowHostControllerWorkspaceFact,
} from "@wcode/shared/wcode-protocol-v4";

function liveStatusFromMeta(meta: WCodeTaskMeta): WindowHostControllerTaskRow["liveStatus"] {
  if (meta.status === "completed") return "completed";
  if (meta.status === "error") return "error";
  return "idle";
}

function toTaskListItem(
  item: Awaited<ReturnType<IWCodeTaskService["listTaskList"]>>["items"][number],
): WindowHostControllerTaskListItem {
  return {
    ...item,
    sourceAvailability: "online",
    liveStatus: liveStatusFromMeta(item),
  };
}

function toTaskRow(
  item: Awaited<ReturnType<IWCodeTaskService["listTaskList"]>>["items"][number],
  membership: { pinned: boolean; archived: boolean },
): WindowHostControllerTaskRow {
  return {
    address: {
      workspacePath: item.workspacePath,
      ...(item.workspaceIdentity ? { workspaceIdentity: item.workspaceIdentity } : {}),
      taskId: item.taskId,
    },
    meta: item,
    membership: {
      pinned: membership.pinned,
      archived: membership.archived,
      active: !membership.archived,
    },
    sourceAvailability: "online",
    liveStatus: liveStatusFromMeta(item),
  };
}

export interface ServerWindowControllerHandle {
  service: IWindowControllerService;
  dispose(): void;
}

/**
 * 独立 Server 单机版 `IWindowControllerService`：
 * 官方 `https://zcode.z.ai/remote/v4` 前端无条件代理 `window-controller` 频道，
 * 这里将列表查询、任务变更与 V4 订阅直接委托至本机 `IWCodeTaskService` / `IProjectService`，
 * 不复制任何持久任务缓存。
 */
export function createServerWindowControllerService(options: {
  services: ServiceCollection;
  getWorkspaces: () => Promise<WebRemoteControlWorkspaceTarget[]>;
}): ServerWindowControllerHandle {
  const logEpoch = randomUUID();
  const frameEmitter = new Emitter<WindowHostControllerFrame>();
  const unreadEmitter = new Emitter<WindowHostTaskUnreadSignal>();
  const removedEmitter = new Emitter<WindowHostTasksRemovedSignal>();
  const subscriptions = new Map<string, ControllerSubscribeParams["topic"]>();
  let disposed = false;

  function requireTaskService(): IWCodeTaskService {
    const taskService = options.services.getOptional(WCodeTaskServiceId);
    if (!taskService) {
      throw new Error("WCode task service is not available on standalone server");
    }
    return taskService;
  }

  async function buildWorkspaceFacts(): Promise<WindowHostControllerWorkspaceFact[]> {
    const workspaces = await options.getWorkspaces();
    return workspaces
      .filter((workspace) => workspace.kind === "local")
      .map((workspace) => ({
        workspacePath: workspace.workspacePath,
        ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
        sourceAvailability: "online" as const,
        connectionState: "online" as const,
      }));
  }

  async function buildTaskRows(): Promise<WindowHostControllerTaskRow[]> {
    const taskService = options.services.getOptional(WCodeTaskServiceId);
    if (!taskService) return [];
    const workspaces = await options.getWorkspaces();
    const projectService = options.services.getOptional(ProjectServiceId) as
      | IProjectService
      | undefined;
    const scopeMap = new Map<string, { workspacePath: string; workspaceIdentity?: string }>();
    for (const workspace of workspaces) {
      if (workspace.kind !== "local") continue;
      const key = workspace.workspaceIdentity?.trim() || workspace.workspacePath;
      scopeMap.set(key, {
        workspacePath: workspace.workspacePath,
        ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
      });
    }
    if (projectService) {
      const projects = await projectService.readProjects().catch(() => []);
      for (const project of projects) {
        for (const root of project.roots) {
          if (root.rootPath && !scopeMap.has(root.rootPath)) {
            scopeMap.set(root.rootPath, { workspacePath: root.rootPath });
          }
        }
      }
    }
    if (scopeMap.size === 0) return [];
    const workspaceScopes = [...scopeMap.values()];
    const [allResult, pinnedResult, archivedResult] = await Promise.all([
      taskService
        .listTaskList({ kind: "all", workspaceScopes, sortBy: "updated" })
        .catch(() => ({ items: [], total: 0, hasMore: false })),
      taskService
        .listTaskList({ kind: "pinned", workspaceScopes, sortBy: "updated" })
        .catch(() => ({ items: [], total: 0, hasMore: false })),
      taskService
        .listTaskList({ kind: "archived", workspaceScopes, sortBy: "updated" })
        .catch(() => ({ items: [], total: 0, hasMore: false })),
    ]);
    const itemKey = (item: { workspacePath: string; workspaceIdentity?: string; taskId: string }) =>
      `${item.workspaceIdentity?.trim() || item.workspacePath}\0${item.taskId}`;
    const pinnedKeys = new Set(pinnedResult.items.map(itemKey));
    const archivedKeys = new Set(archivedResult.items.map(itemKey));
    return allResult.items.map((item) => {
      const key = itemKey(item);
      return toTaskRow(item, {
        pinned: pinnedKeys.has(key),
        archived: archivedKeys.has(key),
      });
    });
  }

  function scheduleSnapshot(
    subscriptionId: string,
    topic: ControllerSubscribeParams["topic"],
  ): void {
    queueMicrotask(() => {
      if (disposed || !subscriptions.has(subscriptionId)) return;
      if (topic === CONTROLLER_WORKSPACES_TOPIC) {
        void buildWorkspaceFacts().then((workspaces) => {
          if (disposed || !subscriptions.has(subscriptionId)) return;
          frameEmitter.fire({
            topic: CONTROLLER_WORKSPACES_TOPIC,
            subscriptionId,
            logEpoch,
            fromSeq: 0,
            toSeq: 0,
            sentAt: Date.now(),
            payload: {
              kind: "snapshot",
              snapshot: {
                protocolVersion: 1,
                logEpoch,
                workspaces,
              },
            },
          });
        });
        return;
      }
      void buildTaskRows().then((tasks) => {
        if (disposed || !subscriptions.has(subscriptionId)) return;
        frameEmitter.fire({
          topic: CONTROLLER_TASKS_INDEX_TOPIC,
          subscriptionId,
          logEpoch,
          fromSeq: 0,
          toSeq: 0,
          sentAt: Date.now(),
          payload: {
            kind: "snapshot",
            snapshot: {
              protocolVersion: 1,
              logEpoch,
              tasks,
            },
          },
        });
      });
    });
  }

  const service: IWindowControllerService = {
    previewArchivedTaskDeletion({ address }) {
      return requireTaskService().previewArchivedTaskDeletion({
        taskId: address.taskId,
        workspacePath: address.workspacePath,
        ...(address.workspaceIdentity ? { workspaceIdentity: address.workspaceIdentity } : {}),
      });
    },
    previewArchivedTaskDeletions({ addresses }) {
      return requireTaskService().previewArchivedTaskDeletions({
        tasks: addresses.map((address) => ({
          taskId: address.taskId,
          workspacePath: address.workspacePath,
          ...(address.workspaceIdentity ? { workspaceIdentity: address.workspaceIdentity } : {}),
        })),
      });
    },
    permanentlyDeleteArchivedTask({ address, revision, operationId }) {
      return requireTaskService().permanentlyDeleteArchivedTask({
        taskId: address.taskId,
        workspacePath: address.workspacePath,
        ...(address.workspaceIdentity ? { workspaceIdentity: address.workspaceIdentity } : {}),
        revision,
        operationId,
      });
    },
    async deleteArchivedTask({ address }) {
      const deleted = await requireTaskService().deleteArchivedTask({
        taskId: address.taskId,
        workspacePath: address.workspacePath,
        ...(address.workspaceIdentity ? { workspaceIdentity: address.workspaceIdentity } : {}),
      });
      if (deleted) {
        removedEmitter.fire({
          workspacePath: address.workspacePath,
          ...(address.workspaceIdentity ? { workspaceIdentity: address.workspaceIdentity } : {}),
          taskIds: [address.taskId],
          permanentlyDeleted: true,
        });
      }
      return deleted;
    },
    async deleteArchivedTasks({ address, taskIds }) {
      const result = await requireTaskService().deleteArchivedTasks({
        workspacePath: address.workspacePath,
        ...(address.workspaceIdentity ? { workspaceIdentity: address.workspaceIdentity } : {}),
        taskIds,
      });
      if (result.deletedTaskIds.length > 0) {
        removedEmitter.fire({
          workspacePath: address.workspacePath,
          ...(address.workspaceIdentity ? { workspaceIdentity: address.workspaceIdentity } : {}),
          taskIds: result.deletedTaskIds,
          permanentlyDeleted: true,
        });
      }
      return result;
    },
    async listTaskList(params): Promise<WindowHostControllerTaskListResult> {
      const result = await requireTaskService().listTaskList(params);
      return {
        ...result,
        items: result.items.map(toTaskListItem),
      };
    },
    getTaskMeta({ address }) {
      return requireTaskService().getTaskMeta({
        taskId: address.taskId,
        workspacePath: address.workspacePath,
        ...(address.workspaceIdentity ? { workspaceIdentity: address.workspaceIdentity } : {}),
      });
    },
    async mutateTask({ address, mutation }) {
      const taskService = requireTaskService();
      const target = {
        taskId: address.taskId,
        workspacePath: address.workspacePath,
        ...(address.workspaceIdentity ? { workspaceIdentity: address.workspaceIdentity } : {}),
      };
      switch (mutation.kind) {
        case "rename":
          return taskService.renameTask({ ...target, title: mutation.title });
        case "pin":
          return taskService.setTaskPinned({ ...target, pinned: mutation.pinned });
        case "archive": {
          const meta = mutation.archived
            ? await taskService.archiveTask(target)
            : await taskService.unarchiveTask(target);
          if (mutation.archived) {
            removedEmitter.fire({
              workspacePath: address.workspacePath,
              ...(address.workspaceIdentity
                ? { workspaceIdentity: address.workspaceIdentity }
                : {}),
              taskIds: [address.taskId],
            });
          }
          return meta;
        }
        case "delete": {
          await taskService.deleteTask(target);
          removedEmitter.fire({
            workspacePath: address.workspacePath,
            ...(address.workspaceIdentity ? { workspaceIdentity: address.workspaceIdentity } : {}),
            taskIds: [address.taskId],
            permanentlyDeleted: true,
          });
          return null;
        }
        case "delete-archived": {
          const deleted = await taskService.deleteArchivedTask(target);
          if (deleted) {
            removedEmitter.fire({
              workspacePath: address.workspacePath,
              ...(address.workspaceIdentity
                ? { workspaceIdentity: address.workspaceIdentity }
                : {}),
              taskIds: [address.taskId],
              permanentlyDeleted: true,
            });
          }
          return null;
        }
        case "mark-read":
          return taskService.setTaskUnread({
            ...target,
            unread: false,
            ...(mutation.expectedUnreadAt !== undefined
              ? { expectedUnreadAt: mutation.expectedUnreadAt }
              : {}),
          });
        case "mark-unread":
          return taskService.setTaskUnread({ ...target, unread: true });
        case "open":
        case "resume":
          await taskService.resumeTask(target);
          return taskService.getTaskMeta(target);
      }
    },
    async subscribeControllerV4(
      params: ControllerSubscribeParams,
    ): Promise<ControllerSubscribeResult> {
      const subscriptionId = randomUUID();
      subscriptions.set(subscriptionId, params.topic);
      scheduleSnapshot(subscriptionId, params.topic);
      return {
        ack: {
          subscriptionId,
          mode: "snapshot",
          logEpoch,
        },
      };
    },
    async resyncControllerV4(params: ControllerResyncParams): Promise<ControllerResyncResult> {
      const topic = subscriptions.get(params.subscriptionId) ?? CONTROLLER_TASKS_INDEX_TOPIC;
      subscriptions.set(params.subscriptionId, topic);
      scheduleSnapshot(params.subscriptionId, topic);
      return {
        ack: {
          subscriptionId: params.subscriptionId,
          mode: "snapshot",
          logEpoch,
        },
      };
    },
    async unsubscribeControllerV4(params: ControllerUnsubscribeParams): Promise<void> {
      subscriptions.delete(params.subscriptionId);
    },
    onDynamicControllerFrame() {
      return frameEmitter.event;
    },
    onDynamicTaskUnreadSignal() {
      return unreadEmitter.event;
    },
    onDynamicTasksRemovedSignal() {
      return removedEmitter.event;
    },
    async setProjectDisplayOrder(_params: { order: ProjectDisplayOrderKey[] }): Promise<void> {
      // 手机 attachment 调用为空操作，不修改 Host 项目顺序。
    },
  };

  return {
    service,
    dispose() {
      disposed = true;
      subscriptions.clear();
      frameEmitter.dispose();
      unreadEmitter.dispose();
      removedEmitter.dispose();
    },
  };
}
