import { randomUUID } from "node:crypto";
import {
  createAcknowledgedWebRemoteControlRelayProtocol,
  type AcknowledgedWebRemoteControlRelayProtocolAdapter,
} from "@wcode/client";
import type { ServiceCollection } from "@wcode/services";
import {
  measureWebRemoteControlRpcRelayEnvelopeBytes,
  resolveWebRemoteControlWorkspaceKey,
  type WebRemoteControlAppPayload,
  type WebRemoteControlExternalWorkspaceBridge,
  type WebRemoteControlFailure,
  type WebRemoteControlFailureReason,
  type WebRemoteControlMobileDeviceInfo,
  type WebRemoteControlMobileTaskView,
  type WebRemoteControlMobileViewState,
  type WebRemoteControlStatusKind,
  type WebRemoteControlWorkspaceBridgeOpenPayload,
  type WebRemoteControlWorkspaceListResult,
  type WebRemoteControlWorkspaceTarget,
} from "@wcode/shared";
import type {
  ServerWebRemoteControlEndpointConfig,
  ServerWebRemoteControlLogger,
} from "./contract.js";
import {
  attachRemoteControlBridgeChannelServer,
  type BridgeChannelServerHandle,
  type ServerTerminalOwnerRegistry,
} from "./bridgeChannelServer.js";
import {
  executeMobileActionRequest,
  executeMobilePlatformRequest,
  resolveBridgeLocalWorkspacePath,
} from "./mobileRequestHandlers.js";
import type { RelayV2DeviceTransport, RelayV2DeviceTransportState } from "./relayV2Transport.js";

const OUTBOUND_BUFFER_LIMIT = 50;

export interface BridgeRuntime {
  bridgeSessionId: string;
  bridgeGeneration?: number;
  recoveryId?: string;
  terminalOwnerId?: string;
  workspaceKey: string;
  workspacePath: string;
  initialTaskId?: string;
  readyAnnounced: boolean;
  degraded: boolean;
  relayProtocol: AcknowledgedWebRemoteControlRelayProtocolAdapter;
  channelServer: BridgeChannelServerHandle;
  disposeDegraded: { dispose(): void };
}

export interface PendingInvalidation {
  bridgeSessionId: string;
  bridgeGeneration?: number;
  recoveryId?: string;
  reason: "rpc-transport-fault" | "terminal-owner-ended";
}

export interface ActiveRuntime {
  identity: { userId: string; endpointOrigin: string };
  endpoint: ServerWebRemoteControlEndpointConfig;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  initialTaskId?: string;
  deviceSid?: string;
  deviceMid: string;
  qrUrl?: string;
  connectUrl?: string;
  status: WebRemoteControlStatusKind;
  transportState: RelayV2DeviceTransportState;
  mobileConnected: boolean;
  mobileViewState?: WebRemoteControlMobileViewState;
  mobileTaskView?: (WebRemoteControlMobileTaskView & { remoteSessionId?: string }) | null;
  mobileTaskViewEpoch?: string;
  mobileTaskViewSeq?: number;
  mobileDeviceInfo?: WebRemoteControlMobileDeviceInfo;
  terminalOwner?: { id: string; clientSessionId?: string };
  currentBridge?: BridgeRuntime;
  pendingInvalidation?: PendingInvalidation;
  disconnectGraceTimer?: ReturnType<typeof setTimeout>;
  outboundBuffer: WebRemoteControlAppPayload[];
  error?: string;
  failure?: WebRemoteControlFailure;
  transport: RelayV2DeviceTransport;
}

export interface RuntimeBridgeControllerDeps {
  services: ServiceCollection;
  appVersion?: string;
  disconnectGraceMs: number;
  terminalOwners: ServerTerminalOwnerRegistry;
  logger: ServerWebRemoteControlLogger;
  now: () => number;
  isCurrentRuntime: (target: ActiveRuntime) => boolean;
  getAvailableWorkspaces: (target: ActiveRuntime) => Promise<WebRemoteControlWorkspaceTarget[]>;
}

/**
 * 单活手机远控 runtime 的 bridge 生命周期、断连宽限、invalidation latch 与 app payload 派发器。
 */
export function createRuntimeBridgeController(deps: RuntimeBridgeControllerDeps) {
  let lastPushedWorkspaceSignature = "";

  const resetSignature = () => {
    lastPushedWorkspaceSignature = "";
  };

  const disposeBridge = (targetRuntime: ActiveRuntime): void => {
    const bridge = targetRuntime.currentBridge;
    targetRuntime.currentBridge = undefined;
    if (!bridge) return;
    bridge.degraded = true;
    bridge.disposeDegraded.dispose();
    bridge.channelServer.dispose();
    bridge.relayProtocol.dispose();
  };

  const sendAppPayload = (
    targetRuntime: ActiveRuntime,
    payload: WebRemoteControlAppPayload,
  ): boolean => {
    if (!deps.isCurrentRuntime(targetRuntime)) return false;
    const result = targetRuntime.transport.sendPayloadResult(payload);
    if (result.kind === "sent") return true;
    if (result.kind === "oversize") {
      deps.logger.warn("[web-remote-control] dropped oversize app payload", {
        wcodeType: payload.wcode_type,
        bytes: result.bytes,
      });
      return false;
    }
    if (payload.wcode_type !== "rpc-frame" && payload.wcode_type !== "rpc-frame-ack") {
      if (targetRuntime.outboundBuffer.length >= OUTBOUND_BUFFER_LIMIT) {
        targetRuntime.outboundBuffer.shift();
      }
      targetRuntime.outboundBuffer.push(payload);
    }
    return false;
  };

  const flushPendingInvalidationAndBuffer = (targetRuntime: ActiveRuntime): void => {
    if (!deps.isCurrentRuntime(targetRuntime)) return;
    const invalidation = targetRuntime.pendingInvalidation;
    if (invalidation) {
      targetRuntime.transport.sendPayloadResult({
        wcode_type: "bridge-degraded",
        bridgeSessionId: invalidation.bridgeSessionId,
        ...(invalidation.bridgeGeneration !== undefined
          ? { bridgeGeneration: invalidation.bridgeGeneration }
          : {}),
        ...(invalidation.recoveryId ? { recoveryId: invalidation.recoveryId } : {}),
        reason: invalidation.reason,
      });
    }
    if (targetRuntime.outboundBuffer.length > 0) {
      const queued = targetRuntime.outboundBuffer.splice(0);
      for (const item of queued) {
        if (targetRuntime.transport.sendPayloadResult(item).kind === "unavailable") {
          targetRuntime.outboundBuffer.unshift(item);
          break;
        }
      }
    }
    const bridge = targetRuntime.currentBridge;
    if (bridge && bridge.readyAnnounced && !bridge.degraded) {
      bridge.relayProtocol.replayUnacknowledged();
    }
  };

  const degradeBridge = (
    targetRuntime: ActiveRuntime,
    bridge: BridgeRuntime,
    reason: "rpc-transport-fault" | "terminal-owner-ended",
  ): void => {
    if (!deps.isCurrentRuntime(targetRuntime) || targetRuntime.currentBridge !== bridge) return;
    targetRuntime.pendingInvalidation = {
      bridgeSessionId: bridge.bridgeSessionId,
      bridgeGeneration: bridge.bridgeGeneration,
      recoveryId: bridge.recoveryId,
      reason,
    };
    disposeBridge(targetRuntime);
    targetRuntime.transport.sendPayloadResult({
      wcode_type: "bridge-degraded",
      bridgeSessionId: bridge.bridgeSessionId,
      ...(bridge.bridgeGeneration !== undefined
        ? { bridgeGeneration: bridge.bridgeGeneration }
        : {}),
      ...(bridge.recoveryId ? { recoveryId: bridge.recoveryId } : {}),
      reason,
    });
  };

  const scheduleDisconnectGrace = (targetRuntime: ActiveRuntime): void => {
    if (targetRuntime.disconnectGraceTimer) return;
    targetRuntime.disconnectGraceTimer = setTimeout(() => {
      targetRuntime.disconnectGraceTimer = undefined;
      if (!deps.isCurrentRuntime(targetRuntime) || targetRuntime.transportState === "paired") {
        return;
      }
      targetRuntime.mobileConnected = false;
      targetRuntime.terminalOwner = undefined;
      deps.terminalOwners.setOwner(null);
      if (targetRuntime.currentBridge) {
        degradeBridge(targetRuntime, targetRuntime.currentBridge, "terminal-owner-ended");
      }
      if (targetRuntime.transportState === "waiting_terminal") {
        targetRuntime.status = "running";
      } else if (
        targetRuntime.transportState === "connecting" ||
        targetRuntime.transportState === "authenticating"
      ) {
        targetRuntime.status = "starting";
      }
    }, deps.disconnectGraceMs);
  };

  const buildWorkspaceListResult = async (
    targetRuntime: ActiveRuntime,
  ): Promise<WebRemoteControlWorkspaceListResult> => {
    const workspaces = await deps.getAvailableWorkspaces(targetRuntime);
    const activeWorkspaceKey =
      targetRuntime.currentBridge?.workspaceKey ??
      targetRuntime.mobileViewState?.activeWorkspaceKey ??
      (workspaces[0] ? resolveWebRemoteControlWorkspaceKey(workspaces[0]) : undefined);
    const activeTaskId = targetRuntime.mobileViewState?.activeTaskId ?? targetRuntime.initialTaskId;
    return {
      workspaces,
      ...(activeWorkspaceKey ? { activeWorkspaceKey } : {}),
      ...(activeTaskId ? { activeTaskId } : {}),
    };
  };

  const pushWorkspaceListIfChanged = async (targetRuntime: ActiveRuntime): Promise<void> => {
    if (!deps.isCurrentRuntime(targetRuntime) || !targetRuntime.mobileConnected) return;
    const result = await buildWorkspaceListResult(targetRuntime);
    const signature = JSON.stringify(result);
    if (signature === lastPushedWorkspaceSignature) return;
    lastPushedWorkspaceSignature = signature;
    sendAppPayload(targetRuntime, { wcode_type: "workspace-list-updated", result });
  };

  const handleBootstrapRequest = async (
    targetRuntime: ActiveRuntime,
    requestId: string,
    terminalClientSessionId?: string,
  ): Promise<void> => {
    if (!deps.isCurrentRuntime(targetRuntime) || !targetRuntime.deviceSid) return;
    const nextOwnerId = randomUUID();
    targetRuntime.terminalOwner = {
      id: nextOwnerId,
      ...(terminalClientSessionId ? { clientSessionId: terminalClientSessionId } : {}),
    };
    deps.terminalOwners.setOwner(nextOwnerId);

    const workspaces = await deps.getAvailableWorkspaces(targetRuntime);
    const defaultWorkspace = workspaces[0];
    const initialViewState =
      targetRuntime.initialTaskId && defaultWorkspace
        ? {
            activeWorkspaceKey: resolveWebRemoteControlWorkspaceKey(defaultWorkspace),
            activeTaskId: targetRuntime.initialTaskId,
            updatedAt: deps.now(),
          }
        : undefined;

    sendAppPayload(targetRuntime, {
      wcode_type: "bootstrap-response",
      requestId,
      success: true,
      result: {
        windowControlSessionId: targetRuntime.deviceSid,
        ...(deps.appVersion ? { desktopAppVersion: deps.appVersion } : {}),
        workspaces,
        ...(initialViewState ? { initialViewState } : {}),
        ...(targetRuntime.mobileViewState
          ? { mobileViewState: targetRuntime.mobileViewState }
          : {}),
        ...(targetRuntime.mobileTaskViewEpoch
          ? { mobileTaskViewEpoch: targetRuntime.mobileTaskViewEpoch }
          : {}),
      },
    });
  };

  const handleWorkspaceBridgeOpen = async (
    targetRuntime: ActiveRuntime,
    request: WebRemoteControlWorkspaceBridgeOpenPayload,
  ): Promise<void> => {
    if (!deps.isCurrentRuntime(targetRuntime)) return;
    try {
      if (
        request.terminalClientSessionId &&
        targetRuntime.terminalOwner?.clientSessionId &&
        targetRuntime.terminalOwner.clientSessionId !== request.terminalClientSessionId
      ) {
        throw new Error("Terminal page session has ended; bootstrap is required.");
      }
      const invalidation = targetRuntime.pendingInvalidation;
      if (
        invalidation &&
        invalidation.bridgeSessionId === request.bridgeSessionId &&
        invalidation.bridgeGeneration === request.bridgeGeneration
      ) {
        throw new Error("Degraded workspace bridge requires a new transport identity.");
      }
      targetRuntime.pendingInvalidation = undefined;

      const workspacePath = await resolveBridgeLocalWorkspacePath({
        services: deps.services,
        request,
        availableWorkspaces: () => deps.getAvailableWorkspaces(targetRuntime),
      });
      if (!deps.isCurrentRuntime(targetRuntime)) return;

      disposeBridge(targetRuntime);
      targetRuntime.status = "connecting";

      const bridgeRuntime: BridgeRuntime = {
        bridgeSessionId: request.bridgeSessionId,
        bridgeGeneration: request.bridgeGeneration,
        recoveryId: request.recoveryId,
        terminalOwnerId: request.terminalClientSessionId
          ? targetRuntime.terminalOwner?.id
          : undefined,
        workspaceKey: workspacePath,
        workspacePath,
        initialTaskId: request.taskId,
        readyAnnounced: false,
        degraded: false,
        relayProtocol: undefined as never,
        channelServer: undefined as never,
        disposeDegraded: { dispose() {} },
      };

      const relayProtocol = createAcknowledgedWebRemoteControlRelayProtocol({
        bridgeSessionId: bridgeRuntime.bridgeSessionId,
        bridgeGeneration: bridgeRuntime.bridgeGeneration,
        recoveryId: bridgeRuntime.recoveryId,
        measureFrameBytes: (frame) =>
          targetRuntime.transport.measurePayloadBytes(frame) ??
          measureWebRemoteControlRpcRelayEnvelopeBytes(frame),
        sendFrame: (payload) => {
          if (!bridgeRuntime.readyAnnounced || bridgeRuntime.degraded) return false;
          const result = targetRuntime.transport.sendPayloadResult(payload);
          if (result.kind === "oversize") throw new Error("remote.rpcFrame.envelopeTooLarge");
          return result.kind === "sent";
        },
      });

      const channelServer = attachRemoteControlBridgeChannelServer({
        relayProtocol,
        services: deps.services,
        terminalOwners: deps.terminalOwners,
        terminalOwnerId: bridgeRuntime.terminalOwnerId,
        getWorkspaces: () => deps.getAvailableWorkspaces(targetRuntime),
        logger: deps.logger,
      });

      bridgeRuntime.relayProtocol = relayProtocol;
      bridgeRuntime.channelServer = channelServer;
      bridgeRuntime.disposeDegraded = relayProtocol.onDegraded(() => {
        degradeBridge(targetRuntime, bridgeRuntime, "rpc-transport-fault");
      });

      targetRuntime.currentBridge = bridgeRuntime;
      targetRuntime.status = "active";
      targetRuntime.error = undefined;
      targetRuntime.failure = undefined;

      const externalBridge: WebRemoteControlExternalWorkspaceBridge = {
        ...(bridgeRuntime.terminalOwnerId
          ? { terminalOwnerId: bridgeRuntime.terminalOwnerId }
          : {}),
        bridgeSessionId: bridgeRuntime.bridgeSessionId,
        ...(bridgeRuntime.bridgeGeneration !== undefined
          ? { bridgeGeneration: bridgeRuntime.bridgeGeneration }
          : {}),
        ...(bridgeRuntime.recoveryId ? { recoveryId: bridgeRuntime.recoveryId } : {}),
        kind: "local",
        workspaceKey: bridgeRuntime.workspaceKey,
        workspacePath: bridgeRuntime.workspacePath,
        ...(bridgeRuntime.initialTaskId ? { initialTaskId: bridgeRuntime.initialTaskId } : {}),
      };

      sendAppPayload(targetRuntime, {
        wcode_type: "workspace-bridge-ready",
        requestId: request.requestId,
        bridgeSessionId: request.bridgeSessionId,
        ...(request.bridgeGeneration !== undefined
          ? { bridgeGeneration: request.bridgeGeneration }
          : {}),
        ...(request.recoveryId ? { recoveryId: request.recoveryId } : {}),
        bridge: externalBridge,
      });

      if (targetRuntime.currentBridge === bridgeRuntime && !bridgeRuntime.degraded) {
        bridgeRuntime.readyAnnounced = true;
        bridgeRuntime.relayProtocol.flushPendingFrames();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      deps.logger.warn("[web-remote-control] workspace bridge open failed", {
        workspaceKey: request.workspaceKey,
        error: message,
      });
      sendAppPayload(targetRuntime, {
        wcode_type: "workspace-bridge-error",
        requestId: request.requestId,
        bridgeSessionId: request.bridgeSessionId,
        ...(request.bridgeGeneration !== undefined
          ? { bridgeGeneration: request.bridgeGeneration }
          : {}),
        ...(request.recoveryId ? { recoveryId: request.recoveryId } : {}),
        reason: "unexpected-error" as WebRemoteControlFailureReason,
        error: message,
      });
    }
  };

  const handleIncomingAppPayload = (
    targetRuntime: ActiveRuntime,
    payload: WebRemoteControlAppPayload,
  ): void => {
    if (!deps.isCurrentRuntime(targetRuntime)) return;
    switch (payload.wcode_type) {
      case "bootstrap-request":
        void handleBootstrapRequest(
          targetRuntime,
          payload.requestId,
          payload.terminalClientSessionId,
        );
        return;
      case "workspace-list-request":
        void buildWorkspaceListResult(targetRuntime).then((result) => {
          sendAppPayload(targetRuntime, {
            wcode_type: "workspace-list-response",
            requestId: payload.requestId,
            success: true,
            result,
          });
        });
        return;
      case "workspace-bridge-open":
        void handleWorkspaceBridgeOpen(targetRuntime, payload);
        return;
      case "rpc-frame":
      case "rpc-frame-ack": {
        const bridge = targetRuntime.currentBridge;
        if (
          bridge &&
          !bridge.degraded &&
          bridge.bridgeSessionId === payload.bridgeSessionId &&
          bridge.bridgeGeneration === payload.bridgeGeneration
        ) {
          bridge.relayProtocol.acceptPayload(payload);
        }
        return;
      }
      case "platform-request":
        void executeMobilePlatformRequest(deps.services, payload).then((response) => {
          sendAppPayload(targetRuntime, response);
        });
        return;
      case "mobile-view-state-update":
        targetRuntime.mobileViewState = payload.viewState;
        if (payload.deviceInfo) targetRuntime.mobileDeviceInfo = payload.deviceInfo;
        return;
      case "mobile-task-view-update":
        if (
          targetRuntime.mobileTaskViewEpoch &&
          payload.epoch === targetRuntime.mobileTaskViewEpoch &&
          (targetRuntime.mobileTaskViewSeq === undefined ||
            payload.seq > targetRuntime.mobileTaskViewSeq)
        ) {
          targetRuntime.mobileTaskViewSeq = payload.seq;
          targetRuntime.mobileTaskView = payload.view;
        }
        return;
      case "workspace-reconnect-request":
        sendAppPayload(targetRuntime, {
          wcode_type: "workspace-reconnect-response",
          requestId: payload.requestId,
          workspaceKey: payload.workspaceKey,
          success: false,
          error: "Remote workspace reconnect is not supported on standalone server",
        });
        return;
      case "task-pin-request":
      case "task-archive-request":
      case "workspace-create-request":
        void executeMobileActionRequest(deps.services, payload).then(
          ({ response, workspaceListChanged }) => {
            sendAppPayload(targetRuntime, response);
            if (workspaceListChanged) void pushWorkspaceListIfChanged(targetRuntime);
          },
        );
        return;
      case "mobile-diagnostic":
      case "telemetry-report":
      case "mobile-log":
        return;
      default:
        if ("requestId" in payload && typeof payload.requestId === "string") {
          sendAppPayload(targetRuntime, {
            wcode_type: "app-error",
            requestId: payload.requestId,
            reason: "unsupported-action",
            error: `Unsupported action: ${payload.wcode_type}`,
          });
        }
    }
  };

  return {
    resetSignature,
    disposeBridge,
    degradeBridge,
    flushPendingInvalidationAndBuffer,
    scheduleDisconnectGrace,
    pushWorkspaceListIfChanged,
    handleIncomingAppPayload,
  };
}
