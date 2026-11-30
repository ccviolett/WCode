import type { ServiceCollection } from "@wcode/services";
import type {
  ServerRemoteWorkspaceInfo,
  WebRemoteControlAuthStateChange,
  WebRemoteControlContext,
  WebRemoteControlStartOperationResult,
  WebRemoteControlStatus,
  WebRemoteControlWorkspaceTarget,
} from "@wcode/shared";
import type { WebSocket as WsWebSocket } from "ws";

export type ServerWebRemoteControlWireKey = "zcode_type" | "wcode_type";

export interface ServerWebRemoteControlEndpointConfig {
  origin: string;
  relayWsUrl: string;
  mobileRemoteControlUrl: string;
}

export interface ServerWebRemoteControlLogin {
  userId: string;
  jwt: string;
}

export interface ServerWebRemoteControlLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface ServerWebRemoteControlManagerOptions {
  services: ServiceCollection;
  defaultWorkspaces: () => ServerRemoteWorkspaceInfo[];
  deviceMid?: string;
  deviceName?: string;
  appVersion?: string;
  getEndpointConfig?: () => Promise<ServerWebRemoteControlEndpointConfig>;
  getLogin?: () => Promise<ServerWebRemoteControlLogin | null>;
  getClientLanguage?: () => Promise<string | undefined>;
  fetcher?: typeof fetch;
  createWebSocket?: (url: URL) => WsWebSocket;
  defaultWireKey?: ServerWebRemoteControlWireKey;
  disconnectGraceMs?: number;
  startWaitTimeoutMs?: number;
  now?: () => number;
  logger?: ServerWebRemoteControlLogger;
}

export interface ServerWebRemoteControlManager {
  start(context: WebRemoteControlContext): Promise<WebRemoteControlStartOperationResult>;
  stop(): Promise<void>;
  getStatus(): WebRemoteControlStatus;
  notifyAuthStateChanged(change: WebRemoteControlAuthStateChange): void;
  syncWorkspaces(workspaces: WebRemoteControlWorkspaceTarget[]): void;
  dispose(): void;
}
