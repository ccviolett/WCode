import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  IMcpSyncService,
  IProjectService,
  IWCodeTaskService,
  type ServiceCollection,
} from "@wcode/services";
import {
  isWebRemoteControlBridgeableWorkspaceTarget,
  resolveWebRemoteControlWorkspaceKey,
  type ServerRemoteWorkspaceInfo,
  type WebRemoteControlAppPayload,
  type WebRemoteControlPlatformRequestPayload,
  type WebRemoteControlPlatformResponsePayload,
  type WebRemoteControlWorkspaceBridgeOpenPayload,
  type WebRemoteControlWorkspaceTarget,
} from "@wcode/shared";
import {
  WEB_REMOTE_CONTROL_LOCAL_PROJECT_ROOT_DIR,
  type WebRemoteControlTaskArchiveRequestPayload,
  type WebRemoteControlTaskPinRequestPayload,
  type WebRemoteControlWorkspaceCreateRequestPayload,
} from "@wcode/shared/web-remote-relay";

export type ServerWebRemoteControlActionRequestPayload =
  | WebRemoteControlTaskPinRequestPayload
  | WebRemoteControlTaskArchiveRequestPayload
  | WebRemoteControlWorkspaceCreateRequestPayload;

export function getPathLabel(workspacePath: string): string {
  return basename(workspacePath) || workspacePath;
}

function sanitizeWorkspaceName(rawName: string): string | null {
  const trimmed = rawName.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || /[\\/]/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * 聚合手机端可见的本机工作区列表：浏览器同步工作区 ∪ 当前会话工作区 ∪ Server 默认工作区 ∪ 已登记项目根。
 * 这样即使电脑端关闭浏览器标签页，只要 Server 仍在运行，手机仍可访问全部本地项目。
 */
export async function buildAvailableLocalWorkspaces(params: {
  services: ServiceCollection;
  syncedWorkspaces: readonly WebRemoteControlWorkspaceTarget[];
  defaultWorkspaces: () => ServerRemoteWorkspaceInfo[];
  activeWorkspacePath?: string;
  activeWorkspaceIdentity?: string;
}): Promise<WebRemoteControlWorkspaceTarget[]> {
  const byKey = new Map<string, WebRemoteControlWorkspaceTarget>();
  for (const workspace of params.syncedWorkspaces) {
    if (workspace.kind !== "local") continue;
    byKey.set(resolveWebRemoteControlWorkspaceKey(workspace), workspace);
  }
  if (params.activeWorkspacePath && !params.activeWorkspaceIdentity) {
    const target: WebRemoteControlWorkspaceTarget = {
      workspacePath: params.activeWorkspacePath,
      label: getPathLabel(params.activeWorkspacePath),
      kind: "local",
    };
    const key = resolveWebRemoteControlWorkspaceKey(target);
    if (!byKey.has(key)) byKey.set(key, target);
  }
  for (const workspace of params.defaultWorkspaces()) {
    if (!workspace.path || workspace.workspaceIdentity) continue;
    const target: WebRemoteControlWorkspaceTarget = {
      workspacePath: workspace.path,
      label: workspace.label || getPathLabel(workspace.path),
      kind: "local",
    };
    const key = resolveWebRemoteControlWorkspaceKey(target);
    if (!byKey.has(key)) byKey.set(key, target);
  }
  const projectService = params.services.getOptional(IProjectService);
  if (projectService) {
    const projects = await projectService.readProjects().catch(() => []);
    for (const project of projects) {
      const rootPath = project.roots[0]?.rootPath;
      if (!rootPath || byKey.has(rootPath)) continue;
      byKey.set(rootPath, {
        workspacePath: rootPath,
        label: project.name?.trim() || getPathLabel(rootPath),
        kind: "local",
      });
    }
  }
  return [...byKey.values()];
}

export async function resolveBridgeLocalWorkspacePath(params: {
  services: ServiceCollection;
  request: WebRemoteControlWorkspaceBridgeOpenPayload;
  availableWorkspaces: () => Promise<WebRemoteControlWorkspaceTarget[]>;
}): Promise<string> {
  const { services, request } = params;
  const projectService = services.getOptional(IProjectService);
  if (request.project && projectService) {
    const prepared = await projectService.prepareSession({
      ...(request.project.projectId ? { projectId: request.project.projectId } : {}),
      ...(request.project.hostId ? { hostId: request.project.hostId } : {}),
      ...(request.project.draftId ? { draftId: request.project.draftId } : {}),
      ...(request.project.reuseDraft !== undefined
        ? { reuseDraft: request.project.reuseDraft }
        : {}),
    });
    if (prepared.cwd) return prepared.cwd;
  }
  const targetTaskId = request.fileTreeTaskId ?? request.taskId;
  if (targetTaskId && projectService) {
    const resolved = await projectService
      .resolveSessionDirectories(
        { workspacePath: request.workspaceKey, taskId: targetTaskId },
        request.taskHostId,
      )
      .catch(() => null);
    if (resolved?.cwd) return resolved.cwd;
  }
  const workspaces = await params.availableWorkspaces();
  const matched = workspaces.find(
    (candidate) =>
      isWebRemoteControlBridgeableWorkspaceTarget(candidate) &&
      resolveWebRemoteControlWorkspaceKey(candidate) === request.workspaceKey,
  );
  if (matched) return matched.workspacePath;
  if (request.workspaceKey.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(request.workspaceKey)) {
    return request.workspaceKey;
  }
  throw new Error(`Workspace not found: ${request.workspaceKey}`);
}

export async function executeMobilePlatformRequest(
  services: ServiceCollection,
  request: WebRemoteControlPlatformRequestPayload,
): Promise<WebRemoteControlPlatformResponsePayload> {
  try {
    const mcpSync = services.getOptional(IMcpSyncService);
    switch (request.method) {
      case "isDockerAvailable":
        return {
          wcode_type: "platform-response",
          requestId: request.requestId,
          method: request.method,
          success: true,
          result: false,
        };
      case "listWSLDistros":
      case "listDockerContainers":
      case "listSSHConfigAliases":
        return {
          wcode_type: "platform-response",
          requestId: request.requestId,
          method: request.method,
          success: true,
          result: [],
        };
      case "createTempTextAttachment": {
        const dir = join(tmpdir(), "wcode-remote-attachments");
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const rawName = request.args?.filename?.trim() || "pasted-text.txt";
        const safeFilename =
          basename(rawName).replace(/[^a-zA-Z0-9._-]/g, "_") || "pasted-text.txt";
        const filePath = join(dir, `${randomUUID()}-${safeFilename}`);
        const text = request.args?.text ?? "";
        await writeFile(filePath, text, { encoding: "utf8", mode: 0o600 });
        return {
          wcode_type: "platform-response",
          requestId: request.requestId,
          method: request.method,
          success: true,
          result: {
            filename: safeFilename,
            localPath: filePath,
            mimeType: "text/plain",
            sizeBytes: Buffer.byteLength(text, "utf8"),
          },
        };
      }
      case "loadMcpFromUserDirectory":
        return {
          wcode_type: "platform-response",
          requestId: request.requestId,
          method: request.method,
          success: true,
          result: mcpSync ? await mcpSync.loadMcpFromUserDirectory(request.args) : { servers: [] },
        };
      case "saveMcpToUserDirectory": {
        let result: { success: boolean; error?: string };
        if (mcpSync && request.args) {
          await mcpSync.saveMcpToUserDirectory(request.args);
          result = { success: true };
        } else {
          result = { success: false, error: "MCP directory service is unavailable" };
        }
        return {
          wcode_type: "platform-response",
          requestId: request.requestId,
          method: request.method,
          success: true,
          result,
        };
      }
      case "migrateLegacyCommonMcp":
        return {
          wcode_type: "platform-response",
          requestId: request.requestId,
          method: request.method,
          success: true,
          result: { servers: {}, totalCount: 0, importedCount: 0, skippedCount: 0 },
        };
    }
  } catch (error) {
    return {
      wcode_type: "platform-response",
      requestId: request.requestId,
      method: request.method,
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function executeMobileActionRequest(
  services: ServiceCollection,
  request: ServerWebRemoteControlActionRequestPayload,
): Promise<{ response: WebRemoteControlAppPayload; workspaceListChanged: boolean }> {
  const taskService = services.getOptional(IWCodeTaskService);
  const projectService = services.getOptional(IProjectService);
  try {
    if (request.wcode_type === "task-pin-request") {
      if (!taskService) throw new Error("Task service is unavailable");
      await taskService.setTaskPinned({
        taskId: request.taskId,
        workspacePath: request.workspacePath,
        ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
        pinned: request.pinned,
      });
      return {
        response: {
          wcode_type: "task-pin-response",
          requestId: request.requestId,
          success: true,
          taskId: request.taskId,
          pinned: request.pinned,
        },
        workspaceListChanged: false,
      };
    }
    if (request.wcode_type === "task-archive-request") {
      if (!taskService) throw new Error("Task service is unavailable");
      const archived = request.archived ?? true;
      if (archived) {
        await taskService.archiveTask({
          taskId: request.taskId,
          workspacePath: request.workspacePath,
          ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
        });
      } else {
        await taskService.unarchiveTask({
          taskId: request.taskId,
          workspacePath: request.workspacePath,
          ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
        });
      }
      return {
        response: {
          wcode_type: "task-archive-response",
          requestId: request.requestId,
          success: true,
          taskId: request.taskId,
          archived,
        },
        workspaceListChanged: false,
      };
    }
    const safeName = sanitizeWorkspaceName(request.name);
    if (!safeName) {
      return {
        response: {
          wcode_type: "workspace-create-response",
          requestId: request.requestId,
          success: false,
          error: "Invalid workspace name",
        },
        workspaceListChanged: false,
      };
    }
    const rootDir = resolve(homedir(), WEB_REMOTE_CONTROL_LOCAL_PROJECT_ROOT_DIR);
    const workspacePath = resolve(rootDir, safeName);
    await mkdir(workspacePath, { recursive: true });
    let savedProjectId: string | undefined;
    if (projectService) {
      const saved = await projectService
        .saveProject({ name: safeName, roots: [workspacePath] })
        .catch(() => null);
      savedProjectId = saved?.id;
    }
    return {
      response: {
        wcode_type: "workspace-create-response",
        requestId: request.requestId,
        success: true,
        workspacePath,
        workspaceKey: workspacePath,
        ...(savedProjectId ? { projectId: savedProjectId, hostId: "local" } : {}),
      },
      workspaceListChanged: true,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (request.wcode_type === "task-pin-request") {
      return {
        response: {
          wcode_type: "task-pin-response",
          requestId: request.requestId,
          taskId: request.taskId,
          success: false,
          error: message,
        },
        workspaceListChanged: false,
      };
    }
    if (request.wcode_type === "task-archive-request") {
      return {
        response: {
          wcode_type: "task-archive-response",
          requestId: request.requestId,
          taskId: request.taskId,
          success: false,
          error: message,
        },
        workspaceListChanged: false,
      };
    }
    return {
      response: {
        wcode_type: "workspace-create-response",
        requestId: request.requestId,
        success: false,
        error: message,
      },
      workspaceListChanged: false,
    };
  }
}
