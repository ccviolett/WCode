import type { ServerWebRemoteControlManager } from "./contract.js";

/**
 * 契约示例：由 packages/server HTTP 层挂载 `/api/web-remote-control/*` 路由调用。
 */
export async function exampleStartRemoteControl(manager: ServerWebRemoteControlManager) {
  const result = await manager.start({ workspacePath: "/srv/workspace" });
  return {
    started: result.status,
    current: manager.getStatus(),
  };
}
