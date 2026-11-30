import {
  mobilePluginDiscoveryTelemetrySchema,
  resolveLocaleFromLanguageTag,
  toZhOrEnLocale,
  sessionCreateTelemetrySchema,
  type IPlatformService,
  type RemoteTarget,
  type WebRemoteControlStatus,
} from "@wcode/shared";
import { playTaskNotificationSound } from "@wcode/ui";
import { resolveWebCommunityUrl, resolveWebHelpConfig } from "#src/communityUrl.js";
import type {
  WebRemoteControlHostClient,
  WebRemoteControlPlatformProxy,
} from "#src/platform/contract.js";
import { saveBrowserFile } from "#src/platform/saveBrowserFile.js";
export type {
  WebRemoteControlHostClient,
  WebRemoteControlPlatformProxy,
} from "#src/platform/contract.js";

async function resolveFeedbackUrl(): Promise<string | undefined> {
  return (await resolveWebHelpConfig()).feedback_url;
}

export function createWebPlatform(options?: {
  externalWebRemoteControlProxy?: WebRemoteControlPlatformProxy;
  /** 独立 Server 宿主的手机远控控制面；提供时允许 Web 工作台发起并管理手机远控。 */
  webRemoteControlHost?: WebRemoteControlHostClient;
  /**
   * 在 Server 所在机器的文件管理器中定位路径。
   * Web 端不再有 Electron，能力由服务端 system.revealPath 提供；
   * 未注入（如手机远控）时保持不可用。
   */
  revealPath?: (path: string) => Promise<{ success: boolean; error?: string }>;
  /** 用 Server 默认应用打开文件或目录。 */
  openPath?: (path: string) => Promise<{ success: boolean; error?: string }>;
  /** Server 上可用的编辑器；为空时编辑器入口自然不出现。 */
  listEditors?: () => Promise<readonly { id: string; name: string }[]>;
  /** 用指定编辑器打开路径。 */
  openInEditor?: (editorId: string, path: string) => Promise<{ success: boolean; error?: string }>;
  /**
   * Server 是否具备图形文件管理器 / 默认应用打开能力。
   * 桌面端时代恒为 true；Web 端取决于 Server 所在机器，启动时探测一次。
   */
  canOpenLocalFiles?: boolean;
}): IPlatformService {
  const platformProxy = options?.externalWebRemoteControlProxy;
  const remoteControlHost = options?.webRemoteControlHost;

  // getInstalledEditors 会在多个菜单渲染路径里被调用，缓存一次结果即可；
  // 服务端编辑器安装状态在会话内不会变化。
  let editorsPromise: Promise<{ id: string; name: string }[]> | undefined;
  const resolveEditors = () => {
    if (!options?.listEditors) return Promise.resolve<{ id: string; name: string }[]>([]);
    editorsPromise ??= options.listEditors().then((editors) => [...editors]);
    return editorsPromise;
  };

  return {
    canSelectFilePath: false,
    // 不再是"Web 一律不能"：Server 可能与浏览器同机且有 GUI。
    canOpenLocalFiles: options?.canOpenLocalFiles === true,
    saveFile: saveBrowserFile,
    // Web 端无法打开系统目录选择框
    selectDirectory: () => Promise.resolve(null),
    // Web 端无法打开系统文件选择框
    selectFile: () => Promise.resolve(null),
    selectFiles: () => Promise.resolve([]),
    getPathForFile: () => null,
    createTempTextAttachment: (payload) =>
      platformProxy
        ? platformProxy.requestPlatformMethod("createTempTextAttachment", payload)
        : Promise.reject(new Error("Temporary text attachments require a desktop host")),
    onRemoteConnectionLog: () => () => {},
    onRemoteSessionClosed: () => () => {},
    // Web 端无多窗口管理
    activateOrSetWorkspace: () => Promise.resolve({ activated: false }),
    // Bugfix: Web 远程控制模式虽然复用了 web UI，但它背后其实挂着 desktop。
    // 之前这里仍然走普通 web 的 `/api/connect-remote`，既不能命中 desktop main，
    // 也拿不到 remote session 的 MessagePort，结果看起来像“支持”，实际必然失败。
    // 先显式拒绝，避免用户沿着错误链路继续排查；后续如果要支持，需要单独补 remote session 注入协议。
    async connectRemote(
      options: RemoteTarget,
      _requestId?: string,
      _context?: {
        workspacePath: string;
        workspaceIdentity?: string;
        connectTrigger?: import("@wcode/shared").RemoteWorkspaceConnectTrigger;
      },
    ) {
      if (platformProxy) {
        return {
          success: false,
          error: `Remote connect is not supported in Web remote control mode yet: ${options.kind}`,
        };
      }

      // TODO(web-remote-workspace): 普通 Web 模式先只保证 server 本地工作区可用。
      // 之前这里虽然能打开 ?remote=<id> 新标签页，但远程 WebSocket 只暴露部分 service，
      // 与 Root/RemoteServiceAccess 需要的完整 accessor 不匹配，最终会在项目向导或首屏卡住。
      return {
        success: false,
        error: `Remote connect is not supported in Web mode yet: ${options.kind}`,
      };
    },
    cancelPendingRemoteConnection: (_requestId?: string) => Promise.resolve(),
    // 独立 Server 宿主提供 webRemoteControlHost 时，允许 Web 端直接发起/停止/同步手机远控；
    // 未提供（如手机远控被控端或静态分享页）时保持显式拒绝。
    startWebRemoteControl: (context) =>
      remoteControlHost
        ? remoteControlHost.start(context)
        : Promise.reject(new Error("Web remote control host is unavailable")),
    stopWebRemoteControl: () => (remoteControlHost ? remoteControlHost.stop() : Promise.resolve()),
    getWebRemoteControlStatus: () =>
      remoteControlHost
        ? remoteControlHost.getStatus()
        : Promise.resolve<WebRemoteControlStatus>({
            status: "idle",
          }),
    ...(remoteControlHost
      ? {
          notifyWebRemoteControlAuthStateChanged: (change) => {
            remoteControlHost.notifyAuthStateChanged(change);
          },
          syncWebRemoteControlWorkspaces: (workspaces) => {
            remoteControlHost.syncWorkspaces(workspaces);
          },
        }
      : {}),
    disposeRemoteSession: () => Promise.resolve(),
    isDockerAvailable: () =>
      platformProxy
        ? platformProxy.requestPlatformMethod("isDockerAvailable")
        : Promise.resolve(false),
    listWSLDistros: () =>
      platformProxy ? platformProxy.requestPlatformMethod("listWSLDistros") : Promise.resolve([]),
    listDockerContainers: () =>
      platformProxy
        ? platformProxy.requestPlatformMethod("listDockerContainers")
        : Promise.resolve([]),
    listSSHConfigAliases: () =>
      platformProxy
        ? platformProxy.requestPlatformMethod("listSSHConfigAliases")
        : Promise.resolve([]),
    loadMcpFromUserDirectory: (payload) =>
      platformProxy
        ? platformProxy.requestPlatformMethod("loadMcpFromUserDirectory", payload)
        : Promise.resolve({ servers: [] }),
    saveMcpToUserDirectory: (payload) =>
      platformProxy
        ? platformProxy.requestPlatformMethod("saveMcpToUserDirectory", payload)
        : Promise.resolve({
            success: false,
            error: "MCP native directory management requires a desktop attachment",
          }),
    migrateLegacyCommonMcp: (payload) =>
      platformProxy
        ? platformProxy.requestPlatformMethod("migrateLegacyCommonMcp", payload)
        : Promise.resolve({
            servers: {},
            totalCount: 0,
            importedCount: 0,
            skippedCount: 0,
          }),
    openExternal: (url) => {
      window.open(url, "_blank", "noopener,noreferrer");
    },
    openFeedback: async () => {
      const feedbackUrl = await resolveFeedbackUrl();
      if (!feedbackUrl) {
        return;
      }
      window.open(feedbackUrl, "_blank", "noopener,noreferrer");
    },
    openCommunity: async () => {
      // openCommunity() 不带参数；WCodeIntlProvider 会把当前界面语言同步到 <html lang>，
      // 这里按界面语言解析，再收敛成中/英（社群链接只配了中英）。以前要求 lang 精确等于 "en-US"，
      // Web+Server 的 index.html 是 lang="en"，英/日/俄/韩都会被当成中文。
      const locale = toZhOrEnLocale(resolveLocaleFromLanguageTag(document.documentElement.lang));
      const communityUrl = await resolveWebCommunityUrl(locale);
      if (!communityUrl) {
        return;
      }
      window.open(communityUrl, "_blank", "noopener,noreferrer");
    },
    canOpenCommunity: async (locale) => {
      const communityUrl = await resolveWebCommunityUrl(locale);
      return typeof communityUrl === "string" && communityUrl.length > 0;
    },
    // 桌面端时代由 Electron shell 打开本机 Finder；现在改为请求 Server 在它所在机器执行。
    // 服务端会校验路径必须位于已登记 workspace 根目录内。
    openInFileManager: (path) =>
      options?.revealPath
        ? options.revealPath(path)
        : Promise.resolve({ success: false, error: "Not supported in web mode" }),
    openExternalFile: (path) =>
      options?.openPath
        ? options.openPath(path)
        : Promise.resolve({ success: false, error: "Not supported in web mode" }),
    registerOAuthState: (_payload) => {},
    onOAuthCallback: () => () => {},
    onPaymentCallback: () => () => {},
    onShareImport: () => () => {},
    notifyRendererReady: () => {},
    reportTelemetryEvent: async (event) => {
      // 手机只开放 session_create 和插件发现事件；管理结果仍由 Desktop Host 唯一上报。
      const parsed = sessionCreateTelemetrySchema
        .or(mobilePluginDiscoveryTelemetrySchema)
        .safeParse(event);
      if (parsed.success) platformProxy?.reportTelemetryEvent?.(parsed.data);
    },
    reportArmsCustomEvent: () => Promise.resolve(),
    showTaskNotification: (payload) => {
      if (document.hasFocus()) {
        return;
      }

      if (
        typeof window.Notification === "undefined" ||
        window.Notification.permission !== "granted"
      ) {
        return;
      }

      try {
        new window.Notification(payload.title, {
          body: payload.body,
          silent: true,
        });
        void playTaskNotificationSound();
      } catch {
        // 浏览器通知不可用时静默忽略，避免打断主流程
      }
    },
    // Web 端不需要跨窗口 tab 管理
    syncWindowTabs: () => {},
    // Web 端没有宿主层 Dock / 任务栏徽标，保持空实现以兼容统一平台接口
    syncWindowUnreadCount: () => {},
    syncActiveTaskSession: () => {},
    onFocusTab: () => () => {},
    onNewTab: () => () => {},
    onCloseActiveContextRequest: () => () => {},
    onOpenBrowserUrl: () => () => {},
    onNewTask: () => () => {},
    onOpenWorkspace: () => () => {},
    onWindowFullscreenChanged: () => () => {},
    onTaskNotificationClick: () => () => {},
    exportLogs: () => Promise.resolve({ success: false, error: "Not supported in web mode" }),
    captureWindowScreenshot: () => Promise.resolve(null),
    importChromeBrowserData: (_options) =>
      Promise.resolve({
        success: false,
        cookies: { imported: 0, skipped: 0, failed: 0 },
        localStorage: {
          originsImported: 0,
          entriesImported: 0,
          originsSkipped: 0,
          originsFailed: 0,
        },
        error: "chrome_import_not_supported" as const,
      }),
    clearEmbeddedBrowserData: () =>
      Promise.resolve({ success: false, error: "Not supported in web mode" }),
    // IPlatformService 新增更新提示能力后，Web fallback 没有同步补齐空实现，
    // 根级 typecheck 会直接失败，连与桌面端无关的改动都没法完成校验。
    // Web 端当前没有桌面更新器，先显式 no-op，保持接口完整且不改变现有行为。
    onUpdateReady: () => () => {},
    onUpdateCheckResult: () => () => {},
    onUpdateStateChanged: () => () => {},
    getUpdateState: () => Promise.resolve({ kind: "idle", enabled: true }),
    downloadUpdate: () => Promise.resolve(),
    cancelUpdateDownload: () => Promise.resolve(),
    getDesktopSessionActivity: () => Promise.resolve({ runningAgentSessionCount: 0 }),
    getDesktopZoomLevel: () => Promise.resolve({ zoomLevel: 0 }),
    onDesktopZoomLevelChanged: () => () => {},
    onPostUpdateReleaseNotes: () => () => {},
    acknowledgePostUpdateReleaseNotes: () => Promise.resolve(),
    skipUpdateVersion: () => Promise.resolve(),
    quitAndInstallUpdate: () => Promise.resolve(),
    getInstalledEditors: async () =>
      (await resolveEditors()).map((editor) => ({
        id: editor.id,
        name: editor.name,
        // Web 端拿不到本机图标；UI 会退回文字入口。
        iconDataUrl: "",
      })),
    getFileApplications: () => Promise.resolve([]),
    openFileWithApplication: () => Promise.resolve({ success: false, error: "not_supported" }),
    openInEditor: (editorId, path) =>
      options?.openInEditor
        ? options.openInEditor(editorId, path)
        : Promise.resolve({ success: false, error: "Not supported in web mode" }),
    executeDesktopCommand: () => Promise.resolve(),
    setApplicationLocale: (_locale) => Promise.resolve(),
    setTitleBarTheme: () => Promise.resolve(),
    getDeviceId: () => {
      const nav = globalThis.navigator as Navigator & { platform?: string };
      const platform = nav?.platform ?? "";
      const screenWidth = globalThis.screen?.width;
      const screenHeight = globalThis.screen?.height;
      const colorDepth = globalThis.screen?.colorDepth;
      const parts = [
        platform,
        screenWidth !== undefined ? String(screenWidth) : "",
        screenHeight !== undefined ? String(screenHeight) : "",
        colorDepth !== undefined ? String(colorDepth) : "",
      ];
      return parts.filter(Boolean).join("|");
    },
  };
}
