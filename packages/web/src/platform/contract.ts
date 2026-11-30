import type {
  RendererTelemetryEventPayload,
  WebRemoteControlAuthStateChange,
  WebRemoteControlContext,
  WebRemoteControlPlatformMethod,
  WebRemoteControlPlatformMethodArgsMap,
  WebRemoteControlPlatformMethodResultMap,
  WebRemoteControlStartOperationResult,
  WebRemoteControlStatus,
  WebRemoteControlWorkspaceTarget,
} from "@wcode/shared";

export interface WebRemoteControlPlatformProxy {
  reportTelemetryEvent?: (event: RendererTelemetryEventPayload) => void;
  requestPlatformMethod<K extends WebRemoteControlPlatformMethod>(
    method: K,
    args?: WebRemoteControlPlatformMethodArgsMap[K],
  ): Promise<WebRemoteControlPlatformMethodResultMap[K]>;
}

/** 独立 Web Server 宿主的手机远控控制面代理（经同源 `/api/web-remote-control/*` 鉴权通信）。 */
export interface WebRemoteControlHostClient {
  start(context: WebRemoteControlContext): Promise<WebRemoteControlStartOperationResult>;
  stop(): Promise<void>;
  getStatus(): Promise<WebRemoteControlStatus>;
  notifyAuthStateChanged(change: WebRemoteControlAuthStateChange): void;
  syncWorkspaces(workspaces: WebRemoteControlWorkspaceTarget[]): void;
}
