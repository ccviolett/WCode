import { randomUUID } from "node:crypto";
import { hostname, platform as osPlatform } from "node:os";
import { ICredentialService, IOAuthService, ISettingService } from "@wcode/services";
import {
  createTelemetryAuthorizationLoader,
  createTelemetryUserIdLoader,
  ensureTelemetryDeviceMid,
} from "@wcode/services/node";
import {
  WCODE_VERSION,
  buildWebRemoteControlExternalQrUrl,
  resolveUpstreamWCodeVersion,
  resolveWebRemoteControlRelayWsUrl,
  type WebRemoteControlAuthStateChange,
  type WebRemoteControlContext,
  type WebRemoteControlFailure,
  type WebRemoteControlStartOperationResult,
  type WebRemoteControlStartResult,
  type WebRemoteControlStatus,
  type WebRemoteControlWorkspaceTarget,
} from "@wcode/shared";
import {
  DEFAULT_WCODE_ENDPOINT_ORIGIN,
  buildWCodeEndpointUrls,
  resolveRuntimeWCodeEndpointOrigin,
} from "@wcode/shared/wcodeEndpoint";
import { WebRemoteControlV2ConnectionError } from "@wcode/shared/web-remote-relay";
import type {
  ServerWebRemoteControlEndpointConfig,
  ServerWebRemoteControlLogger,
  ServerWebRemoteControlLogin,
  ServerWebRemoteControlManager,
  ServerWebRemoteControlManagerOptions,
  ServerWebRemoteControlWireKey,
} from "./contract.js";
import { createServerTerminalOwnerRegistry } from "./bridgeChannelServer.js";
import { buildAvailableLocalWorkspaces } from "./mobileRequestHandlers.js";
import { createRelayV2HttpClient } from "./relayV2Http.js";
import { RelayV2DeviceTransport } from "./relayV2Transport.js";
import { createRuntimeBridgeController, type ActiveRuntime } from "./runtimeBridge.js";

const DEFAULT_DISCONNECT_GRACE_MS = 3_000;
const DEFAULT_START_WAIT_TIMEOUT_MS = 30_000;

function defaultLogger(): ServerWebRemoteControlLogger {
  return {
    info: (message, meta) => console.log(message, ...(meta ? [meta] : [])),
    warn: (message, meta) => console.warn(message, ...(meta ? [meta] : [])),
    error: (message, meta) => console.error(message, ...(meta ? [meta] : [])),
  };
}

function stripBearerPrefix(authorization: string): string {
  return authorization.replace(/^Bearer\s+/i, "").trim();
}

function mapFailureFromReason(
  reason: "auth-required" | "relay-unavailable" | "session-conflict",
): WebRemoteControlFailure {
  switch (reason) {
    case "auth-required":
      return { reason: "auth-required", message: "Sign in required" };
    case "session-conflict":
      return { reason: "session-conflict", message: "Device session replaced" };
    case "relay-unavailable":
      return { reason: "relay-unavailable", message: "Relay service unavailable" };
  }
}

/**
 * 修复原因：官方 `zcode.z.ai/remote/v4` 边缘网关按 `app_version` 精确查找官方静态资源目录，
 * 且手机端收到 `bootstrap-response.result.desktopAppVersion` 后会据此校验/回写 URL；
 * 若透传本仓库派生版本号（如 `4.0.0-wcode.1`）或超前版本号会直接返回 404 Not Found。
 * 支持通过 `WCODE_WEB_REMOTE_CONTROL_APP_VERSION` 显式覆盖（`none`/`latest` 表示省略参数、由官方网关回落最新稳定页），
 * 默认剥离 `-wcode.<N>` 后缀对齐官方基准版本（`4.0.0-wcode.1` -> `4.0.0`）。
 */
function resolveRemoteControlUpstreamAppVersion(rawAppVersion: string): string | undefined {
  const override = process.env["WCODE_WEB_REMOTE_CONTROL_APP_VERSION"]?.trim();
  if (override) {
    const normalizedOverride = override.toLowerCase();
    if (normalizedOverride === "none" || normalizedOverride === "latest") {
      return undefined;
    }
    return override;
  }
  return resolveUpstreamWCodeVersion(rawAppVersion);
}

/**
 * 独立 Server 侧唯一手机远控生命周期所有者：
 * 管理 Relay V2 设备注册、WS2 连接/心跳/退避、账号变更撤销恢复及工作区快照同步。
 */
export function createServerWebRemoteControlManager(
  options: ServerWebRemoteControlManagerOptions,
): ServerWebRemoteControlManager {
  const logger = options.logger ?? defaultLogger();
  const appVersion = options.appVersion ?? WCODE_VERSION;
  const upstreamAppVersion = resolveRemoteControlUpstreamAppVersion(appVersion);
  const deviceName = options.deviceName?.trim() || hostname() || "wcode-server";
  const disconnectGraceMs = options.disconnectGraceMs ?? DEFAULT_DISCONNECT_GRACE_MS;
  const startWaitTimeoutMs = options.startWaitTimeoutMs ?? DEFAULT_START_WAIT_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());
  const terminalOwners = createServerTerminalOwnerRegistry((error) => {
    logger.warn("[web-remote-control] failed to dispose mobile terminal owner", {
      error: error instanceof Error ? error.message : String(error),
    });
  });

  const credentialService = options.services.getOptional(ICredentialService);
  const settingService = options.services.getOptional(ISettingService);
  const oauthService = options.services.getOptional(IOAuthService);
  const userIdLoader = credentialService ? createTelemetryUserIdLoader(credentialService) : null;
  const authLoader = credentialService
    ? createTelemetryAuthorizationLoader(credentialService)
    : null;

  let runtime: ActiveRuntime | undefined;
  let authStatus: WebRemoteControlStatus | undefined;
  let enabledIntent: WebRemoteControlContext | undefined;
  let syncedWorkspaces: WebRemoteControlWorkspaceTarget[] = [];
  let cachedDeviceMidPromise: Promise<string> | undefined;
  let authNotificationRevision = 0;
  let disposed = false;

  const getAvailableWorkspaces = (targetRuntime?: ActiveRuntime) =>
    buildAvailableLocalWorkspaces({
      services: options.services,
      syncedWorkspaces,
      defaultWorkspaces: options.defaultWorkspaces,
      activeWorkspacePath: targetRuntime?.workspacePath,
      activeWorkspaceIdentity: targetRuntime?.workspaceIdentity,
    });

  const bridgeController = createRuntimeBridgeController({
    services: options.services,
    appVersion: upstreamAppVersion,
    disconnectGraceMs,
    terminalOwners,
    logger,
    now,
    isCurrentRuntime: (target) => runtime === target,
    getAvailableWorkspaces,
  });

  const resolveDeviceMid = (): Promise<string> => {
    if (options.deviceMid?.trim()) return Promise.resolve(options.deviceMid.trim());
    cachedDeviceMidPromise ??= ensureTelemetryDeviceMid().catch(() => randomUUID());
    return cachedDeviceMidPromise;
  };

  const resolveEndpointConfig = async (): Promise<ServerWebRemoteControlEndpointConfig> => {
    if (options.getEndpointConfig) return options.getEndpointConfig();
    const settings = settingService ? await settingService.get().catch(() => null) : null;
    const origin =
      settings?.wcodeEndpointOrigin?.trim() ||
      resolveRuntimeWCodeEndpointOrigin(process.env) ||
      DEFAULT_WCODE_ENDPOINT_ORIGIN;
    const derived = buildWCodeEndpointUrls(origin, {
      appVersion: upstreamAppVersion ?? appVersion,
    });
    return {
      origin: derived.origin,
      relayWsUrl: resolveWebRemoteControlRelayWsUrl({
        endpointOrigin: derived.origin,
        overrideUrl: process.env["WCODE_WEB_REMOTE_CONTROL_RELAY_WS_URL"]?.trim(),
      }),
      mobileRemoteControlUrl:
        process.env["WCODE_WEB_REMOTE_CONTROL_URL"]?.trim() || derived.remoteUrl,
    };
  };

  const resolveLogin = async (): Promise<ServerWebRemoteControlLogin | null> => {
    if (options.getLogin) return options.getLogin();
    if (!userIdLoader || !authLoader) return null;
    const userId = (await userIdLoader()).trim();
    if (!userId) return null;
    const authorization = await authLoader(userId);
    if (!authorization) return null;
    const jwt = stripBearerPrefix(authorization);
    return jwt ? { userId, jwt } : null;
  };

  const resolveClientLanguage = async (): Promise<string | undefined> => {
    if (options.getClientLanguage) return options.getClientLanguage();
    return (await settingService?.get().catch(() => null))?.locale;
  };

  const resolveDefaultWireKey = (): ServerWebRemoteControlWireKey =>
    options.defaultWireKey ?? "zcode_type";

  const teardownRuntime = (nextAuthStatus?: WebRemoteControlStatus): void => {
    const previous = runtime;
    runtime = undefined;
    bridgeController.resetSignature();
    authStatus = nextAuthStatus;
    terminalOwners.setOwner(null);
    if (!previous) return;
    clearTimeout(previous.disconnectGraceTimer);
    previous.disconnectGraceTimer = undefined;
    bridgeController.disposeBridge(previous);
    previous.transport.dispose();
  };

  const startInternal = async (
    context: WebRemoteControlContext,
  ): Promise<WebRemoteControlStartOperationResult> => {
    if (disposed) throw new Error("Server web remote control manager is disposed");
    enabledIntent = { ...context };

    const endpoint = await resolveEndpointConfig();
    const login = await resolveLogin();
    if (!login) {
      teardownRuntime({ status: "auth-required", failure: mapFailureFromReason("auth-required") });
      throw new WebRemoteControlV2ConnectionError("auth-required", false);
    }

    if (
      runtime &&
      runtime.identity.userId === login.userId &&
      runtime.identity.endpointOrigin === endpoint.origin &&
      (runtime.status === "running" ||
        runtime.status === "connecting" ||
        runtime.status === "active") &&
      runtime.deviceSid &&
      runtime.qrUrl &&
      runtime.connectUrl
    ) {
      return {
        status: runtime.status,
        sessionId: runtime.deviceSid,
        windowControlSessionId: runtime.deviceSid,
        qrUrl: runtime.qrUrl,
        connectUrl: runtime.connectUrl,
        workspacePath: runtime.workspacePath,
        ...(runtime.workspaceIdentity ? { workspaceIdentity: runtime.workspaceIdentity } : {}),
        ...(runtime.remoteSessionId ? { remoteSessionId: runtime.remoteSessionId } : {}),
        ...(runtime.initialTaskId ? { initialTaskId: runtime.initialTaskId } : {}),
      };
    }

    teardownRuntime(undefined);
    const deviceMid = await resolveDeviceMid();
    const http = createRelayV2HttpClient({
      endpointOrigin: endpoint.origin,
      fetcher: options.fetcher,
      getClientLanguage: resolveClientLanguage,
    });

    const loadCurrentLogin = async (): Promise<ServerWebRemoteControlLogin> => {
      const current = await resolveLogin();
      if (!current || current.userId !== login.userId) {
        throw new WebRemoteControlV2ConnectionError("auth-required", false);
      }
      return current;
    };

    const retryIfJwtReplaced = async <T>(
      used: ServerWebRemoteControlLogin,
      run: () => Promise<T>,
    ): Promise<T> => {
      try {
        return await run();
      } catch (error) {
        if (
          error instanceof WebRemoteControlV2ConnectionError &&
          error.reason === "auth-required"
        ) {
          const latest = await resolveLogin().catch(() => null);
          if (latest && latest.userId === used.userId && latest.jwt !== used.jwt) {
            throw new WebRemoteControlV2ConnectionError("relay-unavailable", true);
          }
        }
        throw error;
      }
    };

    const resolveDeviceSid = async (
      signal: AbortSignal,
      forceReregister: boolean,
    ): Promise<string> => {
      const current = await loadCurrentLogin();
      const stored = settingService
        ? (await settingService.get().catch(() => null))?.webRemoteControlRelayV2Device
        : undefined;
      if (
        !forceReregister &&
        stored?.deviceSid &&
        stored.userId === current.userId &&
        stored.endpointOrigin === endpoint.origin
      ) {
        return stored.deviceSid;
      }
      if (stored?.deviceSid && stored.endpointOrigin === endpoint.origin) {
        await http.delete(stored.deviceSid, current.jwt, signal).catch(() => {});
      }
      const registered = await retryIfJwtReplaced(current, () =>
        http.register(deviceMid, current.jwt, signal),
      );
      if (settingService) {
        try {
          await settingService.update({
            webRemoteControlRelayV2Device: {
              deviceSid: registered.device_sid,
              userId: current.userId,
              endpointOrigin: endpoint.origin,
            },
          });
        } catch (saveError) {
          await http.delete(registered.device_sid, current.jwt, signal).catch(() => {});
          logger.error("[web-remote-control] failed to persist V2 device identity", {
            error: saveError instanceof Error ? saveError.message : String(saveError),
          });
          throw new WebRemoteControlV2ConnectionError("relay-unavailable", false);
        }
      }
      return registered.device_sid;
    };

    let resolveInitialStart!: (result: WebRemoteControlStartResult) => void;
    let rejectInitialStart!: (error: Error) => void;
    let initialStartSettled = false;
    const initialStartPromise = new Promise<WebRemoteControlStartResult>((res, rej) => {
      resolveInitialStart = res;
      rejectInitialStart = rej;
    });
    const initialTimer = setTimeout(() => {
      if (initialStartSettled) return;
      initialStartSettled = true;
      rejectInitialStart(new Error("Timed out waiting for Relay V2 connection"));
    }, startWaitTimeoutMs);

    const settleInitialSuccess = (active: ActiveRuntime) => {
      if (initialStartSettled || !active.deviceSid || !active.qrUrl || !active.connectUrl) return;
      initialStartSettled = true;
      clearTimeout(initialTimer);
      resolveInitialStart({
        status: active.status === "active" ? "active" : "running",
        sessionId: active.deviceSid,
        windowControlSessionId: active.deviceSid,
        qrUrl: active.qrUrl,
        connectUrl: active.connectUrl,
        workspacePath: active.workspacePath,
        ...(active.workspaceIdentity ? { workspaceIdentity: active.workspaceIdentity } : {}),
        ...(active.remoteSessionId ? { remoteSessionId: active.remoteSessionId } : {}),
        ...(active.initialTaskId ? { initialTaskId: active.initialTaskId } : {}),
      });
    };

    const settleInitialFailure = (error: Error) => {
      if (initialStartSettled) return;
      initialStartSettled = true;
      clearTimeout(initialTimer);
      rejectInitialStart(error);
    };

    const activeRuntime: ActiveRuntime = {
      identity: { userId: login.userId, endpointOrigin: endpoint.origin },
      endpoint,
      workspacePath: context.workspacePath,
      workspaceIdentity: context.workspaceIdentity,
      remoteSessionId: context.remoteSessionId,
      initialTaskId: context.initialTaskId,
      deviceMid,
      status: "starting",
      transportState: "idle",
      mobileConnected: false,
      outboundBuffer: [],
      transport: undefined as never,
    };

    const transport = new RelayV2DeviceTransport({
      relayWsUrl: endpoint.relayWsUrl,
      deviceMid,
      meta: {
        name: deviceName,
        platform: osPlatform(),
        version: upstreamAppVersion ?? appVersion,
      },
      defaultWireKey: resolveDefaultWireKey(),
      resolveDeviceSid,
      getToken: async (signal) => {
        const current = await loadCurrentLogin();
        const issued = await retryIfJwtReplaced(current, () => http.token(current.jwt, signal));
        return issued.token;
      },
      createWebSocket: options.createWebSocket,
      now,
      logger,
      onSendReady: () => bridgeController.flushPendingInvalidationAndBuffer(activeRuntime),
      onAppPayload: (payload) => bridgeController.handleIncomingAppPayload(activeRuntime, payload),
      onRawTransportFault: () => {
        if (activeRuntime.currentBridge) {
          bridgeController.degradeBridge(
            activeRuntime,
            activeRuntime.currentBridge,
            "rpc-transport-fault",
          );
        }
      },
      onStateChange: (nextState, detail) => {
        if (runtime !== activeRuntime) return;
        const previousState = activeRuntime.transportState;
        activeRuntime.transportState = nextState;

        if (detail?.deviceSid) {
          activeRuntime.deviceSid = detail.deviceSid;
          const url = buildWebRemoteControlExternalQrUrl({
            baseUrl: endpoint.mobileRemoteControlUrl,
            deviceSid: detail.deviceSid,
            deviceMid,
            deviceName,
            ...(upstreamAppVersion ? { appVersion: upstreamAppVersion } : {}),
          });
          activeRuntime.qrUrl = url;
          activeRuntime.connectUrl = url;
        }

        if (nextState === "paired") {
          clearTimeout(activeRuntime.disconnectGraceTimer);
          activeRuntime.disconnectGraceTimer = undefined;
          activeRuntime.mobileConnected = true;
          activeRuntime.status = "active";
          activeRuntime.error = undefined;
          activeRuntime.failure = undefined;
          if (previousState !== "paired") {
            activeRuntime.mobileTaskViewEpoch = randomUUID();
            activeRuntime.mobileTaskViewSeq = -1;
            activeRuntime.mobileTaskView = null;
          }
          settleInitialSuccess(activeRuntime);
          return;
        }

        if (nextState === "waiting_terminal") {
          activeRuntime.error = undefined;
          activeRuntime.failure = undefined;
          if (activeRuntime.mobileConnected) {
            bridgeController.scheduleDisconnectGrace(activeRuntime);
          } else {
            activeRuntime.status = "running";
          }
          settleInitialSuccess(activeRuntime);
          return;
        }

        if (nextState === "connecting" || nextState === "authenticating") {
          if (activeRuntime.mobileConnected) {
            activeRuntime.status = "active";
            bridgeController.scheduleDisconnectGrace(activeRuntime);
          } else {
            activeRuntime.status = "starting";
          }
          return;
        }

        if (nextState === "error" || nextState === "kicked") {
          clearTimeout(activeRuntime.disconnectGraceTimer);
          activeRuntime.disconnectGraceTimer = undefined;
          activeRuntime.mobileConnected = false;
          activeRuntime.terminalOwner = undefined;
          terminalOwners.setOwner(null);
          bridgeController.disposeBridge(activeRuntime);
          const reason = detail?.reason ?? "relay-unavailable";
          const failure = mapFailureFromReason(reason);
          if (reason === "auth-required") {
            activeRuntime.status = "auth-required";
            activeRuntime.failure = failure;
            activeRuntime.error = failure.message;
            authStatus = { status: "auth-required", failure };
            settleInitialFailure(new WebRemoteControlV2ConnectionError("auth-required", false));
          } else {
            activeRuntime.status = "error";
            activeRuntime.failure = failure;
            activeRuntime.error = failure.message;
            settleInitialFailure(new Error(failure.message ?? reason));
          }
        }
      },
    });

    activeRuntime.transport = transport;
    runtime = activeRuntime;
    transport.start();
    return initialStartPromise;
  };

  const handleAuthStateChange = async (change: WebRemoteControlAuthStateChange): Promise<void> => {
    const revision = ++authNotificationRevision;
    if (disposed) return;

    if (change.state === "signed-out") {
      teardownRuntime(
        enabledIntent
          ? { status: "auth-required", failure: mapFailureFromReason("auth-required") }
          : undefined,
      );
      return;
    }

    const [endpoint, login] = await Promise.all([resolveEndpointConfig(), resolveLogin()]);
    if (disposed || revision !== authNotificationRevision) return;

    if (!login) {
      teardownRuntime(
        enabledIntent
          ? { status: "auth-required", failure: mapFailureFromReason("auth-required") }
          : undefined,
      );
      return;
    }

    if (
      runtime &&
      (runtime.identity.userId !== login.userId ||
        runtime.identity.endpointOrigin !== endpoint.origin)
    ) {
      teardownRuntime(undefined);
    }

    if (
      enabledIntent &&
      (!runtime || runtime.status === "auth-required" || runtime.status === "error")
    ) {
      void startInternal(enabledIntent).catch((error: unknown) => {
        logger.warn("[web-remote-control] auto-recover after sign-in failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
  };

  const oauthSubscription = oauthService?.onDidChangeSession((state) => {
    void handleAuthStateChange({ state });
  });

  return {
    start: startInternal,
    async stop() {
      enabledIntent = undefined;
      teardownRuntime(undefined);
    },
    getStatus(): WebRemoteControlStatus {
      if (runtime) {
        return {
          status: runtime.status,
          ...(runtime.deviceSid ? { sessionId: runtime.deviceSid } : {}),
          ...(runtime.deviceSid ? { windowControlSessionId: runtime.deviceSid } : {}),
          mobileConnected: runtime.mobileConnected,
          ...(runtime.mobileViewState ? { mobileViewState: runtime.mobileViewState } : {}),
          ...(runtime.mobileTaskView !== undefined
            ? { mobileTaskView: runtime.mobileTaskView }
            : {}),
          ...(runtime.mobileDeviceInfo ? { mobileDeviceInfo: runtime.mobileDeviceInfo } : {}),
          ...(runtime.qrUrl ? { qrUrl: runtime.qrUrl } : {}),
          ...(runtime.connectUrl ? { connectUrl: runtime.connectUrl } : {}),
          workspacePath: runtime.workspacePath,
          ...(runtime.workspaceIdentity ? { workspaceIdentity: runtime.workspaceIdentity } : {}),
          ...(runtime.remoteSessionId ? { remoteSessionId: runtime.remoteSessionId } : {}),
          ...(runtime.initialTaskId ? { initialTaskId: runtime.initialTaskId } : {}),
          ...(runtime.error ? { error: runtime.error } : {}),
          ...(runtime.failure ? { failure: runtime.failure } : {}),
        };
      }
      return authStatus ?? { status: "idle" };
    },
    notifyAuthStateChanged(change) {
      void handleAuthStateChange(change);
    },
    syncWorkspaces(workspaces) {
      syncedWorkspaces = workspaces.filter((workspace) => workspace.kind === "local");
      if (runtime) void bridgeController.pushWorkspaceListIfChanged(runtime);
    },
    dispose() {
      disposed = true;
      enabledIntent = undefined;
      oauthSubscription?.dispose();
      teardownRuntime(undefined);
      terminalOwners.dispose();
    },
  };
}
