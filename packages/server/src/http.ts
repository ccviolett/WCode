/* eslint-disable max-lines -- HTTP、WebSocket 与静态资源路由集中注册，保持同一鉴权顺序。 */
import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { resolveServerOsUser } from "@wcode/shared/node";
import * as nodePath from "node:path";
import { basename, extname, resolve } from "node:path";
import { Hono, type Context } from "hono";
import { serve } from "@hono/node-server";
import { createNodeWebSocket } from "@hono/node-ws";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { WebSocket } from "ws";
import {
  Emitter,
  VSBuffer,
  SocketProtocol,
  ChannelServer,
  ChannelClient,
  LoggingChannelServer,
  type ISocket,
} from "@wcode/rpc";
import type { TopicResourcePeers } from "@wcode/services/node";
import { TOPIC_RESOURCE_RELAY_CHANNEL } from "@wcode/shared";
import {
  ServiceCollection,
  IWCodeAgentService,
  createWCodeAgentConnectionScope,
  IBotsService,
  IProviderProvisioningTargetService,
} from "@wcode/services";
import {
  botProviders,
  formatLogPrefix,
  serverRemoteInfoOutputSchema,
  SERVER_REMOTE_PROTOCOL_VERSION,
  WCODE_RPC_HOST_CAPABILITY_HEADER,
  WCODE_COMPATIBILITY_MANIFEST,
  WCODE_VERSION,
  webRemoteControlAuthStateChangeSchema,
  type BotProvider,
  type ServerRemoteInfo,
  type ServerRemoteWorkspaceInfo,
  type WebRemoteControlContext,
  type WebRemoteControlWorkspaceTarget,
} from "@wcode/shared";
import { WebRemoteControlV2ConnectionError } from "@wcode/shared/web-remote-relay";
import {
  SourceServerWorkspaceIdentityChannelServer,
  type SourceServerWorkspaceIdentityMapper,
} from "@wcode/services/node";
import { createHostCapabilityStore } from "./hostCapability.js";
import {
  createServerWebRemoteControlManager,
  type ServerWebRemoteControlManager,
} from "./web-remote-control/index.js";

// Bugfix(Spec 001 / AC-017)：/ws 发送缓冲缺少背压信号，100 并发慢客户端会导致 ws.bufferedAmount 无界堆积
// 并引发 wcode-server OOM。设置 1 MiB / 256 KiB 滞回高低水位接线 connectionScope.setTransportFlowState。
const WS_BACKPRESSURE_HIGH_WATERMARK_BYTES = 1024 * 1024;
const WS_BACKPRESSURE_LOW_WATERMARK_BYTES = 256 * 1024;
const WS_BACKPRESSURE_DRAIN_POLL_MS = 50;

function wrapWebSocket(ws: WebSocket, onAfterWrite?: () => void): ISocket {
  const onData = new Emitter<VSBuffer>();
  const onClose = new Emitter<void>();
  const onEnd = new Emitter<void>();

  ws.on("message", (raw: Buffer | ArrayBuffer | Buffer[]) => {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
    onData.fire(VSBuffer.wrap(new Uint8Array(buf)));
  });
  ws.on("close", () => {
    onClose.fire();
    onEnd.fire();
  });
  ws.on("error", () => {
    onClose.fire();
    onEnd.fire();
  });

  return {
    onData: onData.event,
    onClose: onClose.event,
    onEnd: onEnd.event,
    write(buffer: VSBuffer) {
      if (ws.readyState === ws.OPEN) {
        ws.send(buffer.buffer, onAfterWrite ? () => onAfterWrite() : undefined);
        onAfterWrite?.();
      }
    },
    end() {
      ws.close();
    },
    drain() {
      return Promise.resolve();
    },
    dispose() {
      ws.close();
    },
  };
}

const log = (...args: unknown[]) =>
  console.log(formatLogPrefix("wcode-server:http", process.pid), ...args);
const logWarn = (...args: unknown[]) =>
  console.warn(formatLogPrefix("wcode-server:http", process.pid), ...args);

function setupChannelServer(
  ws: WebSocket,
  services: ServiceCollection,
  clientMode: "desktop-continuous" | "web-remote-replayable",
  workspaceIdentityMapper?: SourceServerWorkspaceIdentityMapper,
  resourcePeers?: TopicResourcePeers,
) {
  let closed = false;
  let saturated = false;
  let drainPollTimer: ReturnType<typeof setInterval> | null = null;
  let flowUpdateChain = Promise.resolve();

  const stopDrainPoll = (): void => {
    if (drainPollTimer !== null) {
      clearInterval(drainPollTimer);
      drainPollTimer = null;
    }
  };

  let connectionScope: ReturnType<typeof createWCodeAgentConnectionScope> | undefined;
  const forwardFlowState = (state: "saturated" | "drained"): Promise<void> => {
    if (!connectionScope || closed) return Promise.resolve();
    const targetScope = connectionScope;
    const update = flowUpdateChain.then(() => {
      if (closed) return;
      return targetScope.setTransportFlowState(state);
    });
    flowUpdateChain = update.catch((error: unknown) => {
      logWarn("[ws:backpressure] failed to forward transport flow state", {
        state,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return update;
  };

  const syncBackpressureState = (): void => {
    if (closed || !connectionScope) {
      stopDrainPoll();
      return;
    }
    const bufferedBytes = ws.bufferedAmount;
    if (!saturated && bufferedBytes >= WS_BACKPRESSURE_HIGH_WATERMARK_BYTES) {
      saturated = true;
      if (drainPollTimer === null) {
        drainPollTimer = setInterval(syncBackpressureState, WS_BACKPRESSURE_DRAIN_POLL_MS);
        drainPollTimer.unref?.();
      }
      void forwardFlowState("saturated");
      return;
    }
    if (saturated && bufferedBytes <= WS_BACKPRESSURE_LOW_WATERMARK_BYTES) {
      saturated = false;
      stopDrainPoll();
      void forwardFlowState("drained");
    }
  };

  const socket = wrapWebSocket(ws, syncBackpressureState);
  const protocol = new SocketProtocol(socket);
  const rawServer = new ChannelServer(protocol, "server");
  // Bugfix(Spec 001 / AC-017)：LoggingChannelServer 默认仅记录失败与慢 RPC（>= 500ms），
  // 常规快速 OK 调用不再同步阻塞 stdout（设 WCODE_RPC_LOG_ALL=1 可显式开启全量日志）。
  const loggedServer = new LoggingChannelServer(rawServer, logWarn);
  const server = workspaceIdentityMapper
    ? new SourceServerWorkspaceIdentityChannelServer(loggedServer, workspaceIdentityMapper)
    : loggedServer;
  const agentService = services.getOptional(IWCodeAgentService);
  const reverseClient =
    clientMode === "desktop-continuous" && resourcePeers ? new ChannelClient(protocol) : undefined;
  const peer = reverseClient
    ? resourcePeers?.attach(reverseClient.getChannel(TOPIC_RESOURCE_RELAY_CHANNEL))
    : undefined;
  connectionScope = agentService
    ? createWCodeAgentConnectionScope(peer ? peer.wrapAgent(agentService) : agentService, {
        connectionId: `server-ws-${randomUUID()}`,
        clientMode,
        role: clientMode === "desktop-continuous" ? "trusted-host-relay" : "terminal-client",
      })
    : undefined;
  const overrides = new Map<string, unknown>();
  if (connectionScope) {
    overrides.set(IWCodeAgentService.channelName, connectionScope.service);
  }
  // Provisioning 携带跨 Environment 凭据，只允许 Desktop trusted host 使用；普通 Web
  // remote/replayable 客户端即使知道频道名，也不能获得 target 写入接口。
  if (
    clientMode !== "desktop-continuous" &&
    services.getOptional(IProviderProvisioningTargetService)
  ) {
    overrides.set(IProviderProvisioningTargetService.channelName, {
      apply: async () => {
        throw new Error("Provider Provisioning 仅支持受信 Desktop Host");
      },
    });
  }
  services.exposeOnChannelServer(server, overrides);
  socket.onClose(() => {
    if (closed) return;
    closed = true;
    stopDrainPoll();
    peer?.dispose();
    reverseClient?.dispose();
    const scopeToDispose = connectionScope;
    void flowUpdateChain.finally(() => scopeToDispose?.dispose());
    rawServer.dispose();
  });
}

export interface HttpServerOptions {
  topicResourcePeers?: TopicResourcePeers;
  serverId?: string;
  virtualProjects?: boolean;
  migrationFailedPathCount?: number;
  workspaceIdentityMapper?: SourceServerWorkspaceIdentityMapper;
  name?: string;
  host?: string;
  authRequired?: boolean;
  authToken?: string;
  spaFallback?: boolean;
  staticRoot?: string;
  workspaces?: ServerRemoteWorkspaceInfo[];
  webRemoteControlManager?: ServerWebRemoteControlManager;
}

function readTrimmedEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

export function resolveHttpServerId(options: HttpServerOptions = {}): string {
  return (
    options.serverId?.trim() || readTrimmedEnv("WCODE_SERVER_ID") || hostname() || "wcode-server"
  );
}

function resolveServerWorkspaces(options: HttpServerOptions): ServerRemoteWorkspaceInfo[] {
  if (options.workspaces) {
    return options.workspaces;
  }
  const workspacePath = readTrimmedEnv("WCODE_SERVER_WORKSPACE") || process.cwd();
  return [
    {
      path: workspacePath,
      label: basename(workspacePath) || workspacePath,
    },
  ];
}

/**
 * 判定本次请求来自本机还是远端。
 *
 * 只有「浏览器与服务在同一台机器」时，在文件管理器中定位、用默认应用打开这类操作才有意义；
 * 远端访问时它们会在服务器上执行，用户看不到结果。判定取保守策略：
 * - 显式配置优先（WCODE_DEPLOYMENT_MODE）；
 * - 出现代理转发头视为远端（反向代理会让所有请求看起来都来自回环，不能据此判本机）；
 * - 其余按对端地址是否为回环判断。
 */
function detectDeployment(c: Context): { mode: "local" | "server"; reason: string } {
  const override = readTrimmedEnv("WCODE_DEPLOYMENT_MODE")?.toLowerCase();
  if (override === "local" || override === "server") {
    return { mode: override, reason: "由 WCODE_DEPLOYMENT_MODE 指定" };
  }
  const forwarded = c.req.header("x-forwarded-for") ?? c.req.header("forwarded");
  if (forwarded?.trim()) {
    return { mode: "server", reason: "检测到代理转发头，按远端访问处理" };
  }
  let address: string | undefined;
  try {
    address = getConnInfo(c).remote?.address;
  } catch {
    address = undefined;
  }
  if (isLoopbackAddress(address)) {
    return { mode: "local", reason: `客户端来自本机回环地址 ${address}` };
  }
  return { mode: "server", reason: `客户端来自 ${address ?? "未知地址"}` };
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = address.toLowerCase();
  return (
    normalized === "::1" ||
    normalized === "localhost" ||
    normalized.startsWith("127.") ||
    normalized.startsWith("::ffff:127.") ||
    normalized === "::ffff:7f00:1"
  );
}

function createServerInfo(
  options: HttpServerOptions,
  deployment?: { mode: "local" | "server"; reason: string },
): ServerRemoteInfo {
  return serverRemoteInfoOutputSchema.parse({
    serverId: resolveHttpServerId(options),
    ...(options.name?.trim() || readTrimmedEnv("WCODE_SERVER_NAME")
      ? { name: options.name?.trim() || readTrimmedEnv("WCODE_SERVER_NAME") }
      : {}),
    version: WCODE_VERSION,
    protocolVersion: SERVER_REMOTE_PROTOCOL_VERSION,
    authRequired: options.authRequired ?? Boolean(readTrimmedEnv("WCODE_SERVER_TOKEN")),
    workspaces: resolveServerWorkspaces(options),
    compatibility: WCODE_COMPATIBILITY_MANIFEST,
    migration: { failedPathCount: options.migrationFailedPathCount ?? 0 },
    identity: { osUser: resolveServerOsUser(), hostname: hostname() },
    capabilities: {
      desktopContinuous: true,
      websocketRpc: true,
      ...(options.virtualProjects ? { virtualProjects: true } : {}),
      processResourceTelemetry: true,
      remoteConversationTelemetry: true,
    },
    ...(deployment ? { deployment } : {}),
  });
}

const wcodeLiteTokenCookieName = "wcode_lite_token";

const staticMimeTypes: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function parseCookieHeader(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) {
    return cookies;
  }
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) {
      continue;
    }
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (name) {
      cookies.set(name, value);
    }
  }
  return cookies;
}

/** 浏览器文档导航：只有这类请求适合用 302 换掉 URL 里的 token。 */
function isDocumentNavigation(c: Context): boolean {
  if (c.req.method !== "GET") return false;
  return (c.req.header("accept") ?? "").includes("text/html");
}

/** 反向代理终止 TLS 时同样要写 Secure 标记，避免 Cookie 走明文回传。 */
function isSecureRequest(c: Context): boolean {
  if (new URL(c.req.url).protocol === "https:") return true;
  return (c.req.header("x-forwarded-proto") ?? "").toLowerCase().startsWith("https");
}

function buildSessionCookie(c: Context, token: string): string {
  const secure = isSecureRequest(c) ? "; Secure" : "";
  return `${wcodeLiteTokenCookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax${secure}`;
}

/**
 * 一次性令牌换会话：
 * - `?token=` 命中时写入 HttpOnly Cookie；文档导航再 302 到去掉 token 的同一 URL，
 *   使令牌不留在浏览器历史与 Referer 里。
 * - WS/API 无法跟随重定向，命中查询串令牌时直接放行本次请求（后续请求靠 Cookie）。
 */
function takeQueryToken(c: Context, token: string): "redirect" | "accepted" | null {
  const url = new URL(c.req.url);
  const candidate = url.searchParams.get("token");
  if (candidate !== token) return null;
  c.header("Set-Cookie", buildSessionCookie(c, token));
  if (!isDocumentNavigation(c)) return "accepted";
  url.searchParams.delete("token");
  return "redirect";
}

function hasValidLiteToken(c: Context, token: string): boolean {
  const authorization = c.req.header("authorization");
  if (
    authorization?.startsWith("Bearer ") &&
    authorization.slice("Bearer ".length).trim() === token
  ) {
    return true;
  }
  return parseCookieHeader(c.req.header("cookie")).get(wcodeLiteTokenCookieName) === token;
}

function isTokenProtectedPath(pathname: string): boolean {
  return pathname === "/ws" || pathname.startsWith("/ws/") || pathname.startsWith("/api/");
}

function isStaticFallbackAllowed(pathname: string): boolean {
  return !isTokenProtectedPath(pathname);
}

// 盘符路径（"Z:/x"、"Z:\x"、"Z:x"）在 Windows 的 path.resolve 下会被当作绝对/盘符相对
// 路径解析到另一块盘（含 subst 虚拟盘与映射的网络盘），一律拒绝，不做静态资源解析。
const DRIVE_QUALIFIED_PATH_PATTERN = /^[a-zA-Z]:/;

export function isPathDriveQualified(pathname: string): boolean {
  return DRIVE_QUALIFIED_PATH_PATTERN.test(pathname);
}

// pathApi 可注入便于跨平台测试。Windows 跨盘时 path.relative 返回的是绝对路径（如
// "Z:\marker.txt"），不以 ".." 开头，曾因此被误判为「在静态根内」导致越盘读取；
// relative 结果为绝对路径的一律视为越界，posix 语义不受影响。
export function isInsideDirectory(
  root: string,
  candidate: string,
  pathApi: Pick<typeof nodePath, "relative" | "isAbsolute" | "sep"> = nodePath,
): boolean {
  const diff = pathApi.relative(root, candidate);
  if (pathApi.isAbsolute(diff)) return false;
  return diff === "" || (!diff.startsWith("..") && !diff.includes(`..${pathApi.sep}`));
}

async function resolveStaticFile(
  staticRoot: string,
  pathname: string,
  spaFallback: boolean,
): Promise<string | null> {
  const root = resolve(staticRoot);
  const normalizedPathname = pathname === "/" ? "/index.html" : pathname;
  const relativePath = decodeURIComponent(normalizedPathname).replace(/^\/+/, "");
  // 盘符路径必须在 resolve 之前拦截（含 %3A 解码后的形式），否则 Windows 上会解析到
  // 静态根所在盘之外的路径；直接 404，也不进入 SPA fallback。
  if (isPathDriveQualified(relativePath)) {
    return null;
  }
  let candidate = resolve(root, relativePath);
  if (!isInsideDirectory(root, candidate)) {
    return null;
  }

  try {
    const candidateStat = await stat(candidate);
    if (candidateStat.isDirectory()) {
      candidate = resolve(candidate, "index.html");
      if (!isInsideDirectory(root, candidate)) {
        return null;
      }
      const indexStat = await stat(candidate);
      return indexStat.isFile() ? candidate : null;
    }
    if (candidateStat.isFile()) {
      return candidate;
    }
  } catch {
    // 静态资源未命中时再进入 SPA fallback，保留真实文件错误的 404 语义。
  }

  if (!spaFallback || !isStaticFallbackAllowed(pathname)) {
    return null;
  }
  const indexFile = resolve(root, "index.html");
  try {
    const indexStat = await stat(indexFile);
    return indexStat.isFile() ? indexFile : null;
  } catch {
    return null;
  }
}

function staticContentType(filePath: string): string {
  return staticMimeTypes[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

export function createHttpServer(
  services: ServiceCollection,
  port = 3030,
  options: HttpServerOptions = {},
) {
  const app = new Hono();
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  const hostCapabilities = createHostCapabilityStore();
  const ownsRemoteControlManager = !options.webRemoteControlManager;
  const webRemoteControlManager =
    options.webRemoteControlManager ??
    createServerWebRemoteControlManager({
      services,
      defaultWorkspaces: () => resolveServerWorkspaces(options),
      deviceName: options.name?.trim() || readTrimmedEnv("WCODE_SERVER_NAME") || hostname(),
    });

  const authToken = options.authToken?.trim();
  if (authToken) {
    app.use("*", async (c, next) => {
      // 先处理 ?token=：它对静态页同样生效，否则用户带着令牌打开首页时
      // 会在未受保护路径上被直接放行，Cookie 永远写不进去。
      const exchanged = takeQueryToken(c, authToken);
      if (exchanged === "redirect") {
        const url = new URL(c.req.url);
        url.searchParams.delete("token");
        return c.redirect(url.toString(), 302);
      }

      const pathname = new URL(c.req.url).pathname;
      const validToken = exchanged === "accepted" || hasValidLiteToken(c, authToken);
      if (!isTokenProtectedPath(pathname) || validToken) {
        await next();
        return;
      }
      return c.json({ error: "Unauthorized" }, 401);
    });
  }

  app.get("/api/server-info", (c) => c.json(createServerInfo(options, detectDeployment(c))));
  app.post("/api/rpc-host-capability", (c) => c.json(hostCapabilities.issue()));

  // 独立 Server 手机 Web 远控控制面：复用 /api/* 现有鉴权中间件，唯一状态归 ServerWebRemoteControlManager。
  app.get("/api/web-remote-control/status", (c) => c.json(webRemoteControlManager.getStatus()));
  app.post("/api/web-remote-control/start", async (c) => {
    const rawBody = (await c.req
      .json()
      .catch(() => null)) as Partial<WebRemoteControlContext> | null;
    const defaultWorkspacePath = resolveServerWorkspaces(options)[0]?.path ?? process.cwd();
    const workspacePath =
      typeof rawBody?.workspacePath === "string" && rawBody.workspacePath.trim()
        ? rawBody.workspacePath.trim()
        : defaultWorkspacePath;
    const context: WebRemoteControlContext = {
      workspacePath,
      ...(typeof rawBody?.workspaceIdentity === "string" && rawBody.workspaceIdentity.trim()
        ? { workspaceIdentity: rawBody.workspaceIdentity.trim() }
        : {}),
      ...(typeof rawBody?.remoteSessionId === "string" && rawBody.remoteSessionId.trim()
        ? { remoteSessionId: rawBody.remoteSessionId.trim() }
        : {}),
      ...(typeof rawBody?.initialTaskId === "string" && rawBody.initialTaskId.trim()
        ? { initialTaskId: rawBody.initialTaskId.trim() }
        : {}),
    };
    try {
      const result = await webRemoteControlManager.start(context);
      return c.json(result, 200);
    } catch (error) {
      if (error instanceof WebRemoteControlV2ConnectionError && error.reason === "auth-required") {
        return c.json({ status: "auth-required", error: "auth-required" }, 401);
      }
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message }, 502);
    }
  });
  app.post("/api/web-remote-control/stop", async (c) => {
    await webRemoteControlManager.stop();
    return c.json({ ok: true });
  });
  app.post("/api/web-remote-control/auth-state", async (c) => {
    const rawBody = await c.req.json().catch(() => null);
    const parsed = webRemoteControlAuthStateChangeSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ error: "Invalid auth state change payload" }, 400);
    }
    webRemoteControlManager.notifyAuthStateChanged(parsed.data);
    return c.json({ ok: true });
  });
  app.post("/api/web-remote-control/workspaces", async (c) => {
    const rawBody = (await c.req.json().catch(() => null)) as {
      workspaces?: WebRemoteControlWorkspaceTarget[];
    } | null;
    if (!rawBody || !Array.isArray(rawBody.workspaces)) {
      return c.json({ error: "Invalid workspaces payload" }, 400);
    }
    webRemoteControlManager.syncWorkspaces(rawBody.workspaces);
    return c.json({ ok: true });
  });

  // 普通 `/ws` 永远是 terminal-client；浏览器/任意客户端设置旧 mode header
  // 都不能再把自己提升为 trusted host。
  app.get(
    "/ws",
    upgradeWebSocket(() => ({
      onOpen(_event, ws) {
        setupChannelServer(
          ws.raw as WebSocket,
          services,
          "web-remote-replayable",
          options.workspaceIdentityMapper,
        );
      },
    })),
  );

  const upgradeTrustedHostWebSocket = upgradeWebSocket(() => ({
    onOpen(_event, ws) {
      setupChannelServer(
        ws.raw as WebSocket,
        services,
        "desktop-continuous",
        options.workspaceIdentityMapper,
        options.topicResourcePeers,
      );
    },
  }));
  app.use("/ws/host", async (c, next) => {
    const capability = c.req.header(WCODE_RPC_HOST_CAPABILITY_HEADER);
    if (!hostCapabilities.consume(capability)) {
      return c.json({ error: "Invalid or expired host capability" }, 401);
    }
    await next();
  });
  app.get("/ws/host", upgradeTrustedHostWebSocket);

  const handleBotCallback = async (c: Context) => {
    const provider = c.req.param("provider") as BotProvider;
    if (!botProviders.includes(provider)) {
      return c.json({ error: `Unsupported provider: ${provider}` }, 400);
    }
    if (provider !== "webhook") {
      return c.json({ error: `Provider ${provider} does not support HTTP callbacks.` }, 400);
    }
    const botsService = services.getOptional(IBotsService);
    if (!botsService) {
      return c.json({ error: "Bots service is not available." }, 503);
    }
    const rawBodyText = await c.req.text().catch(() => "");
    let rawBody: unknown = {};
    if (rawBodyText) {
      try {
        rawBody = JSON.parse(rawBodyText) as unknown;
      } catch {
        rawBody = { payload: rawBodyText };
      }
    }
    const webhookSecret = c.req.header("x-wcode-bot-secret");
    const botId = c.req.param("botId");
    const result = await botsService.handleProviderCallbackResponse(provider, {
      ...(typeof rawBody === "object" && rawBody !== null ? rawBody : { payload: rawBody }),
      rawBody: rawBodyText,
      ...(botId ? { botId } : {}),
      ...(webhookSecret ? { webhookSecret } : {}),
    });
    const responseBody = result.responseBody ?? { ok: result.ok, replies: result.replies };
    if (result.status === 400) {
      return c.json(responseBody, 400);
    }
    if (result.status === 401) {
      return c.json(responseBody, 401);
    }
    if (result.status === 503) {
      // Bugfix：Bot 业务失败必须把可重试状态透传给 HTTP provider；返回 200 会让
      // webhook/网关误以为消息已消费，效果与提前提交 Telegram offset 相同。
      return c.json(responseBody, 503);
    }
    return c.json(responseBody, 200);
  };

  app.post("/api/bots/:provider", handleBotCallback);
  app.post("/api/bots/:provider/:botId", handleBotCallback);

  // Bug 原因：旧 `/api/connect-remote` + `/ws/remote/:id` 会在 Server 内另起临时 stdio
  // runtime，绕过 R3 的 Window Host → Source Server attachment 主链；两个入口必须一起不可达。

  if (options.staticRoot?.trim()) {
    const staticRoot = options.staticRoot.trim();
    app.get("*", async (c) => {
      const pathname = new URL(c.req.url).pathname;
      const filePath = await resolveStaticFile(staticRoot, pathname, options.spaFallback ?? true);
      if (!filePath) {
        return c.notFound();
      }
      return c.body(await readFile(filePath), 200, {
        "Cache-Control": filePath.endsWith("index.html")
          ? "no-cache"
          : "public, max-age=31536000, immutable",
        "Content-Type": staticContentType(filePath),
      });
    });
  }

  const server = serve({ fetch: app.fetch, hostname: options.host, port }, () => {
    const address = server.address();
    const listenPort = typeof address === "object" && address ? address.port : port;
    const listenHost = options.host?.trim() || "localhost";
    log(`http://${listenHost}:${listenPort}`);
  });

  injectWebSocket(server);
  if (ownsRemoteControlManager) {
    server.on("close", () => {
      webRemoteControlManager.dispose();
    });
  }

  return server;
}
