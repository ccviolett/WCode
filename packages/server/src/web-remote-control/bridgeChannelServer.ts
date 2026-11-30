import { randomUUID } from "node:crypto";
import { ChannelServer, LoggingChannelServer, ProxyChannel, type IDisposable } from "@wcode/rpc";
import type { AcknowledgedWebRemoteControlRelayProtocolAdapter } from "@wcode/client";
import {
  IConversationShareService,
  IGenUiService,
  IHighspeedCardService,
  IMcpSyncService,
  ITerminalService,
  IWCodeAgentService,
  IWCodeSessionService,
  IWCodeTaskService,
  IWindowControllerService,
  ServiceCollection,
  createWCodeAgentConnectionScope,
  type ServiceExposurePolicy,
} from "@wcode/services";
import { scopeConversationShareServiceForAttachment } from "@wcode/services/node";
import { ServiceChannels, type WebRemoteControlWorkspaceTarget } from "@wcode/shared";
import type { ServerWebRemoteControlLogger } from "./contract.js";
import { createServerWindowControllerService } from "./serverWindowController.js";

/**
 * 手机 `web-remote-replayable` 显式允许频道白名单（fail-closed，与上游 windowHostAttachmentRpcPolicy 一致）。
 * 高权限频道（ProviderProvisioningTarget / SkillSync / PluginSync / UserConfigSync / Extensions / SourceServerManagement）
 * 一律禁止进入此列表。
 */
const WEB_REMOTE_REPLAYABLE_ALLOWED_CHANNELS = new Set<string>([
  ServiceChannels.File,
  ServiceChannels.MediaPreview,
  ServiceChannels.System,
  ServiceChannels.Terminal,
  ServiceChannels.Git,
  ServiceChannels.GitCheckpoint,
  ServiceChannels.Setting,
  ServiceChannels.OnboardingRecord,
  ServiceChannels.Credential,
  ServiceChannels.CuaPermission,
  ServiceChannels.CuaPipSession,
  ServiceChannels.Broadcast,
  ServiceChannels.WCodeTask,
  ServiceChannels.WindowController,
  ServiceChannels.WCodeAgent,
  ServiceChannels.WCodeSession,
  ServiceChannels.Project,
  ServiceChannels.TaskGroups,
  ServiceChannels.RemoteProjects,
  ServiceChannels.ConversationShare,
  ServiceChannels.FileWatcher,
  ServiceChannels.OAuth,
  ServiceChannels.ProviderSettings,
  ServiceChannels.ModelSelection,
  ServiceChannels.SourceServerWorkspace,
  ServiceChannels.UsageStats,
  ServiceChannels.CodingPlanSubscription,
  ServiceChannels.ClientScenes,
  ServiceChannels.ClientConfig,
  ServiceChannels.Skills,
  ServiceChannels.McpSync,
  ServiceChannels.Plugins,
  ServiceChannels.PluginManagement,
  ServiceChannels.Subagents,
  ServiceChannels.Commands,
  ServiceChannels.Hooks,
  ServiceChannels.Memory,
  ServiceChannels.OutputStyle,
  ServiceChannels.SettingsSync,
  ServiceChannels.Bots,
  ServiceChannels.Feedback,
  ServiceChannels.PromptAttachmentTransfer,
  ServiceChannels.OffPeakTask,
]);

/**
 * 官方 `https://zcode.z.ai/remote/v4` 编译产物调用的上游 RPC 频道别名（仅外部协议兼容边界）。
 * WCode 内部保持 `wcode-*` 频道名，远控专用 ChannelServer 同时挂载上游别名指向同一受控实例。
 */
const UPSTREAM_COMPAT_CHANNEL_ALIASES = {
  agent: "zcode-agent",
  task: "zcode-task",
  session: "zcode-session",
} as const;

const MOBILE_MCP_SYNC_ALLOWED_METHODS = new Set<string>([
  "loadMcpFromUserDirectory",
  "saveMcpToUserDirectory",
  "listWorkspaceMcpServerStatuses",
  "setWorkspaceMcpTrust",
] satisfies ReadonlyArray<keyof IMcpSyncService>);

function scopeMcpSyncServiceForMobile(service: IMcpSyncService): IMcpSyncService {
  const rejectMobileSync = async (): Promise<never> => {
    throw Object.assign(new Error("Remote sync is only available from Desktop"), {
      kind: "feature_disabled" as const,
    });
  };
  return new Proxy({} as IMcpSyncService, {
    get: (_target, key) => {
      if (typeof key !== "string" || key === "then" || /^on[A-Z]/.test(key)) return undefined;
      if (!MOBILE_MCP_SYNC_ALLOWED_METHODS.has(key)) return rejectMobileSync;
      const method = service[key as keyof IMcpSyncService] as (...args: unknown[]) => unknown;
      return (...args: unknown[]) => method.apply(service, args);
    },
  });
}

function createTerminalScope(base: ITerminalService, onCleanupError: (error: unknown) => void) {
  let active = true;
  const terminals = new Map<string, IDisposable>();
  const assertActive = (id?: string) => {
    if (!active || (id !== undefined && !terminals.has(id))) {
      throw new Error("Terminal owner has ended or does not own this terminal");
    }
  };
  const release = async (id: string) => {
    await base.dispose({ id });
    terminals.get(id)?.dispose();
    terminals.delete(id);
  };
  const service: ITerminalService = {
    async create(params) {
      assertActive();
      const result = await base.create(params);
      if (!active) {
        await base.dispose({ id: result.id });
        throw new Error("Terminal owner has ended");
      }
      const subscription = base.onDynamicExit(result.id)(() => {
        terminals.get(result.id)?.dispose();
        terminals.delete(result.id);
      });
      terminals.set(result.id, subscription);
      return result;
    },
    async write(params) {
      assertActive(params.id);
      await base.write(params);
    },
    async resize(params) {
      assertActive(params.id);
      await base.resize(params);
    },
    async dispose({ id }) {
      if (!active || !terminals.has(id)) return;
      await release(id);
    },
    async listTerminalIdsUnderPath(params) {
      assertActive();
      return (await base.listTerminalIdsUnderPath(params)).filter((id) => terminals.has(id));
    },
    onDynamicData(id) {
      assertActive(id);
      return base.onDynamicData(id);
    },
    onDynamicExit(id) {
      assertActive(id);
      return base.onDynamicExit(id);
    },
  };
  return {
    service,
    dispose(): void {
      if (!active) return;
      active = false;
      for (const [id, subscription] of terminals) {
        subscription.dispose();
        void release(id).catch(onCleanupError);
      }
    },
  };
}

export interface ServerTerminalOwnerRegistry {
  setOwner(ownerId: string | null): void;
  bind(ownerId: string, base: ITerminalService): ITerminalService;
  dispose(): void;
}

/** 手机端 PTY 生命周期归属页面 owner，断连宽限过期或停止远控时统一回收。 */
export function createServerTerminalOwnerRegistry(
  onCleanupError: (error: unknown) => void,
): ServerTerminalOwnerRegistry {
  let current: { id: string; scope?: ReturnType<typeof createTerminalScope> } | undefined;
  return {
    setOwner(ownerId: string | null) {
      if (current?.id === ownerId) return;
      const previous = current;
      current = ownerId === null ? undefined : { id: ownerId };
      previous?.scope?.dispose();
    },
    bind(ownerId: string, base: ITerminalService) {
      if (current?.id !== ownerId) {
        throw new Error("Terminal owner has ended");
      }
      current.scope ??= createTerminalScope(base, onCleanupError);
      return current.scope.service;
    },
    dispose() {
      const previous = current;
      current = undefined;
      previous?.scope?.dispose();
    },
  };
}

export interface BridgeChannelServerHandle {
  dispose(): void;
}

/**
 * 将手机 Relay V2 acknowledged protocol 直接接入进程内 Server ServiceCollection。
 * 强制使用 `clientMode: "web-remote-replayable"` 与 fail-closed 频道白名单，
 * 并把流控背压串行转发给 CLI runtime connectionScope。
 */
export function attachRemoteControlBridgeChannelServer(options: {
  relayProtocol: AcknowledgedWebRemoteControlRelayProtocolAdapter;
  services: ServiceCollection;
  terminalOwners: ServerTerminalOwnerRegistry;
  terminalOwnerId?: string;
  getWorkspaces: () => Promise<WebRemoteControlWorkspaceTarget[]>;
  logger: ServerWebRemoteControlLogger;
}): BridgeChannelServerHandle {
  const { relayProtocol, services, logger } = options;
  const rawServer = new ChannelServer(relayProtocol.protocol, "server");
  const server = new LoggingChannelServer(rawServer, (...args: unknown[]) => {
    logger.info("[web-remote-control:rpc]", { detail: args.map(String).join(" ") });
  });

  const agentService = services.getOptional(IWCodeAgentService);
  const connectionContext = {
    connectionId: `server-remote-relay-${randomUUID()}`,
    clientMode: "web-remote-replayable" as const,
    role: "terminal-client" as const,
  };
  const connectionScope = agentService
    ? createWCodeAgentConnectionScope(agentService, connectionContext)
    : undefined;

  const terminalService = services.getOptional(ITerminalService);
  const legacyTerminalScope =
    terminalService && !options.terminalOwnerId
      ? createTerminalScope(terminalService, (error) =>
          logger.warn("[web-remote-control] failed to dispose mobile terminal", {
            error: error instanceof Error ? error.message : String(error),
          }),
        )
      : undefined;
  const scopedTerminal = terminalService
    ? options.terminalOwnerId
      ? options.terminalOwners.bind(options.terminalOwnerId, terminalService)
      : legacyTerminalScope?.service
    : undefined;

  const windowController = createServerWindowControllerService({
    services,
    getWorkspaces: options.getWorkspaces,
  });

  const overrides = new Map<string, unknown>();
  if (connectionScope) {
    overrides.set(IWCodeAgentService.channelName, connectionScope.service);
  }
  if (scopedTerminal) {
    overrides.set(ITerminalService.channelName, scopedTerminal);
  }
  const conversationShare = services.getOptional(IConversationShareService);
  if (conversationShare) {
    overrides.set(
      IConversationShareService.channelName,
      scopeConversationShareServiceForAttachment(
        conversationShare,
        "web-remote-replayable",
        connectionScope?.service,
        connectionContext,
      ),
    );
  }
  const mcpSync = services.getOptional(IMcpSyncService);
  if (mcpSync) {
    overrides.set(IMcpSyncService.channelName, scopeMcpSyncServiceForMobile(mcpSync));
  }

  const exposurePolicy: ServiceExposurePolicy = {
    allowedChannels: WEB_REMOTE_REPLAYABLE_ALLOWED_CHANNELS,
  };
  services.exposeOnChannelServer(server, overrides, exposurePolicy);

  server.registerChannel(
    IWindowControllerService.channelName,
    ProxyChannel.fromService(windowController.service as unknown as Record<string, unknown>),
  );

  // 为官方 `https://zcode.z.ai/remote/v4` 手机端注册上游频道别名，指向同一受控实例。
  if (connectionScope) {
    server.registerChannel(
      UPSTREAM_COMPAT_CHANNEL_ALIASES.agent,
      ProxyChannel.fromService(connectionScope.service as unknown as Record<string, unknown>),
    );
  }
  const taskService = services.getOptional(IWCodeTaskService);
  if (taskService) {
    server.registerChannel(
      UPSTREAM_COMPAT_CHANNEL_ALIASES.task,
      ProxyChannel.fromService(taskService as unknown as Record<string, unknown>),
    );
  }
  const sessionService = services.getOptional(IWCodeSessionService);
  if (sessionService) {
    server.registerChannel(
      UPSTREAM_COMPAT_CHANNEL_ALIASES.session,
      ProxyChannel.fromService(sessionService as unknown as Record<string, unknown>),
    );
  }

  const highspeed = services.getOptional(IHighspeedCardService);
  if (highspeed) {
    server.registerChannel(
      IHighspeedCardService.channelName,
      ProxyChannel.fromService({
        getSnapshot: highspeed.getSnapshot.bind(highspeed),
        prepareTurn: highspeed.prepareTurn.bind(highspeed),
        invalidateCard: highspeed.invalidateCard.bind(highspeed),
        getCurrentOwnerKey: highspeed.getCurrentOwnerKey.bind(highspeed),
        healthy: highspeed.healthy.bind(highspeed),
      } satisfies IHighspeedCardService as unknown as Record<string, unknown>),
    );
  }

  const genUi = services.getOptional(IGenUiService);
  if (genUi) {
    server.registerChannel(
      IGenUiService.channelName,
      ProxyChannel.fromService({
        listState: genUi.listState.bind(genUi),
      } as Record<string, unknown>),
    );
  }

  let disposed = false;
  let flowUpdateChain = Promise.resolve();
  const forwardFlowState = (state: "saturated" | "drained" | "closed") => {
    if (!connectionScope) return Promise.resolve();
    const update = flowUpdateChain.then(() => connectionScope.setTransportFlowState(state));
    flowUpdateChain = update.catch((error: unknown) => {
      logger.warn("[web-remote-control] failed to forward bridge flow state", {
        state,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return update;
  };

  const disposeSaturated = relayProtocol.onSaturated(() => {
    if (!disposed) void forwardFlowState("saturated");
  });
  const disposeDrained = relayProtocol.onDrained(() => {
    if (!disposed) void forwardFlowState("drained");
  });

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      disposeSaturated.dispose();
      disposeDrained.dispose();
      legacyTerminalScope?.dispose();
      windowController.dispose();
      void forwardFlowState("closed")
        .catch(() => {})
        .then(() => connectionScope?.dispose());
      rawServer.dispose();
    },
  };
}
