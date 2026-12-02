# 独立 Server 手机 Web 远程控制规格（Relay V2 + 官方中转兼容）

本规格定义 WCode 独立 HTTP/WS Server（`packages/server`）作为手机 Web 远控 Host 接入外部 Relay V2（默认兼容官方 `https://zcode.z.ai` 中转与 `/remote/v4` 手机页，同时支持通过环境变量切换到自建 Relay V2）的架构、状态归属、协议边界与验收场景。

## 1. 产品目标与适用边界

- **目标**：在无 Electron 桌面端的前提下，让运行 `wcode --web` 或独立 `packages/server` 的主机支持与 ZCode 一致的「扫码/链接手机远程控制」体验：
  - 本机 Web 工作台左下角展示手机远控按钮，点击弹层可自动启动/查看连接状态、展示二维码与复制链接、停止远控；
  - 电脑端与手机端登录同一 Z.ai / BigModel 官方账号后，通过 Relay V2（默认 `wss://zcode.z.ai/api/v1/remote/ws2`）完成设备注册、配对、心跳与 RPC 桥接；
  - 即使电脑端关闭浏览器标签页，只要 `wcode --web` 仍在运行，手机仍可继续访问默认工作区与已登记本地项目。
- **非目标 / 边界**：
  - 不恢复 Electron 桌面端（`packages/desktop`）或桌面专属的远程 SSH/WSL/Docker 连接管理；
  - 不在 Relay 或控制管理层保存 task/session/stream/queue 业务事实；
  - 不改变现有浏览器直连 `/ws` 与 `/ws/host` 的鉴权及传输边界；
  - 不开放桌面专属的高权限 RPC 频道（如 `provider-provisioning-target`、`skill-sync`、`plugin-sync`、`user-config-sync` 或 `credentialStoreRecovery: "local-desktop"`）。

## 2. 状态所有者与模块边界

新增受管模块 `server-web-remote-control`（位于 `packages/server/src/web-remote-control/`，层级 `adapters`，owner `remote`）：

| 关注点                   | 唯一所有者                                                       | 职责与约束                                                                                                                                                         |
| ------------------------ | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 设备身份持久化           | `ISettingService`（`AppSettings.webRemoteControlRelayV2Device`） | 保存 `{ deviceSid, userId, endpointOrigin }`，不保存 JWT 或一次性 token                                                                                            |
| 账号凭据与登录态         | `ICredentialService` + `IOAuthService`                           | Server 进程内直接订阅 `IOAuthService.onDidChangeSession`，并通过 `createTelemetryUserIdLoader` / `createTelemetryAuthorizationLoader` 只读加载 JWT；不触发全局登出 |
| Relay V2 生命周期与桥接  | `ServerWebRemoteControlManager`                                  | 独占设备注册、WS2 transport、3 秒断连宽限、terminalOwnerId、单活 `bridgeRuntime`、`pendingBridgeInvalidation` latch 及浏览器同步的工作区快照                       |
| 业务会话、任务与流式状态 | `IWCodeAgentService` / `IWCodeTaskService` / CLI runtime         | 唯一业务事实源；远控 bridge 只通过 `createWCodeAgentConnectionScope(..., clientMode: "web-remote-replayable", role: "terminal-client")` 附着                       |
| 手机 PTY 生命周期        | `ServerTerminalOwnerRegistry`                                    | 按 `terminalOwnerId`（或 bridge 生命周期）隔离手机端创建的 PTY；配对断连宽限过期或停止远控时统一回收                                                               |
| 外部线协议兼容           | `wireCompat.ts` + `bridgeChannelServer.ts`                       | 仅在 Relay V2 边界处理 `zcode_type ↔ wcode_type` 与 `zcode-agent`/`zcode-task`/`zcode-session` 频道别名，不污染 WCode 内部品牌隔离                                 |

### 所有者与时序图

```mermaid
sequenceDiagram
    participant W as WCode Web UI
    participant H as packages/server HTTP (/api/web-remote-control/*)
    participant M as ServerWebRemoteControlManager
    participant R as 外部 Relay V2 (默认 zcode.z.ai)
    participant P as 官方手机页 (/remote/v4)
    participant S as Server ServiceCollection (web-remote-replayable)

    W->>H: POST /api/web-remote-control/start (受现有 authToken/Cookie 保护)
    H->>M: start(context)
    M->>M: 只读加载 userId + Bearer JWT
    alt 未登录官方账号
        M-->>H: status = auth-required (不注册、不建连)
        H-->>W: 200 { status: "auth-required" }
    else 已登录
        M->>R: POST /api/v1/remote/device (复用或注册 device_sid)
        M->>R: POST /api/v1/remote/token { role: "device" }
        M->>R: WSS /api/v1/remote/ws2?token&mid → auth_init
        R-->>M: auth_ack (waiting)
        M-->>H: status = running + qrUrl(/remote/v4?app_version&sid&mid&name)
        H-->>W: 返回二维码与状态
    end

    P->>R: 同账号 JWT + terminal token → auth_init(sid)
    R-->>M: pair_status_ack (matched)
    P->>R: data.payload (zcode_type: "bootstrap-request")
    R-->>M: 透传 → wireCompat 归一化为 wcode_type
    M-->>P: bootstrap-response (workspaces = 浏览器同步 ∪ Server默认工作区 ∪ IProjectService 本地根)
    P->>R: data.payload (zcode_type: "workspace-bridge-open")
    M->>S: 创建 ChannelServer(relayProtocol.protocol, clientMode="web-remote-replayable")
    M-->>P: workspace-bridge-ready
    P->>R: rpc-frame (调用 zcode-agent / zcode-task / zcode-session / window-controller ...)
    R-->>M: 分片重组 + CRC32 + 累积 ACK → ChannelServer(含 zcode-* 别名) → S
```

### Continuous 与 Replayable 边界

```text
浏览器直连 /ws       ──▶ 独立 ChannelServer (terminal-client / replayable) ──┐
受信任 Host /ws/host ──▶ 独立 ChannelServer (desktop-continuous)           ──┼─▶ 同一 ServiceCollection 与 CLI runtime owner
手机 Relay V2 bridge ──▶ 专用 ChannelServer (web-remote-replayable +       ──┘
                         allowlist + zcode-* 频道别名 + 流控背压转发)
```

- Relay `relayProtocol.onSaturated` / `onDrained` / `dispose` 串行转发给 `connectionScope.setTransportFlowState("saturated" | "drained" | "closed")`，防止慢网压垮 CLI 内存且不让迟到 `saturated` 复活已关闭会话。
- 手机短抖超过 **3 秒断连宽限**（或发生 raw transport 终态错误）时，立即释放当前 `ChannelServer`、回收 `terminalOwner` 持有的 PTY、置 `pendingBridgeInvalidation`，并在后续每次 `send-ready` 补发 `bridge-degraded`，直到手机以新 `(bridgeSessionId, bridgeGeneration)` 重新发起 `workspace-bridge-open`。

## 3. 外部协议兼容边界（方案 A）

1. **Endpoint 与覆盖优先级**：
   - 默认 Origin：`resolveRuntimeWCodeEndpointOrigin(process.env)`（结合 `ISettingService.get().wcodeEndpointOrigin`，缺省 `https://zcode.z.ai`）。
   - Relay WS：`resolveWebRemoteControlRelayWsUrl({ endpointOrigin, overrideUrl: process.env.WCODE_WEB_REMOTE_CONTROL_RELAY_WS_URL })`（缺省 `wss://zcode.z.ai/api/v1/remote/ws2`）。
   - 手机入口页：`process.env.WCODE_WEB_REMOTE_CONTROL_URL?.trim() || buildWCodeEndpointUrls(endpointOrigin, { appVersion: upstreamAppVersion ?? appVersion }).remoteUrl`（缺省 `https://zcode.z.ai/remote/v4`）。
2. **上游 `app_version` 对齐边界（`<upstream-semver>-wcode.<N>` 版本方案）**：
   - 本仓库发行号遵循 `<upstream-semver>-wcode.<N>`（如 `4.0.0-wcode.1`、`4.0.0-wcode.2`；上游升级至 `4.0.1` 或 `4.1.0` 时对应切换为 `4.0.1-wcode.1`、`4.1.0-wcode.1`），避免与官方持续发布的 patch/minor 版本撞号；
   - 官方 `zcode.z.ai` 边缘网关按 `app_version` 精确查找官方已发布版本目录，传入非官方或带 `-wcode.<N>` 后缀的版本号会返回 `404 Not Found`；且手机端 `/remote/v4` 收到 `bootstrap-response.result.desktopAppVersion` 后会据此校验/回写 URL 的 `app_version`；
   - 由 `@wcode/shared` 的 `resolveUpstreamWCodeVersion(version)` 与 `WCODE_UPSTREAM_VERSION` 统一剥离 `-wcode.<N>` 派生后缀，还原官方上游基准版本（`4.0.0-wcode.1` → `4.0.0`；开发态 `0.0.0-dev` 返回 `undefined`）；
   - `ServerWebRemoteControlManager` 在四处官方边界统一使用对齐后的 `upstreamAppVersion`（支持环境变量 `WCODE_WEB_REMOTE_CONTROL_APP_VERSION` 覆盖；设为 `none` 或 `latest` 时省略 `app_version`，让官方网关回落到最新稳定手机页）：
     - `buildWCodeEndpointUrls`（判定 `/remote/v4`）；
     - `buildWebRemoteControlExternalQrUrl`（二维码与连接 URL 的 `app_version` 参数；缺失时省略）；
     - `RelayV2DeviceTransport` 注册元数据 `meta.version`；
     - `bootstrap-response.result.desktopAppVersion`（缺失时省略，手机端保留原 URL）；
   - 其余发往官方 `zcode.z.ai` / BigModel / Z.ai 业务网关的接口（套餐余额/领取/预览、客户端配置、内建模型配置 CDN、OAuth 回调、帮助配置、来源请求头与访问令牌）同步使用 `WCODE_UPSTREAM_VERSION`；WCode 自身接口与发行产物（`/api/server-info`、`wcode --version`、GitHub Release、Docker 镜像标签、SSH 远端部署与兼容握手）保留完整 `WCODE_VERSION`。
3. **App Payload 判别键映射（`wireCompat.ts`）**：
   - 官方 `zcode.z.ai/remote/v4` 使用 `zcode_type`，WCode 内部共享 schema 使用 `wcode_type`（两者同为 10 字节 ASCII）。
   - 入站时若存在 `zcode_type` 且无 `wcode_type`，归一化为 `wcode_type` 交给共享 parser，并记住对端线键为 `"zcode_type"`；若对端发 `wcode_type` 则记住 `"wcode_type"`。
   - 出站时默认使用 `"zcode_type"`（当连接官方源或对端使用 `zcode_type` 时），在最终 JSON 序列化和字节预算计量前完成键名改写。
4. **远控专用 `ChannelServer` 频道白名单与别名（`bridgeChannelServer.ts`）**：
   - 遵循上游 `WEB_REMOTE_REPLAYABLE_ALLOWED_CHANNELS` fail-closed 白名单；
   - 将已作用域化的 `IWCodeAgentService`、`IWCodeTaskService`、`IWCodeSessionService` 同时注册在原生频道名（`wcode-agent`、`wcode-task`、`wcode-session`）与上游外部契约别名（`zcode-agent`、`zcode-task`、`zcode-session`）；
   - 注册单机版 `IWindowControllerService`（`window-controller`）委托至本机 `IWCodeTaskService` + `IProjectService`，支持 `listTaskList`、`getTaskMeta`、`mutateTask`、归档删除预检/删除、`subscribeControllerV4` / `resyncControllerV4` / `unsubscribeControllerV4` 与 `setProjectDisplayOrder`（手机空操作）；
   - `IConversationShareService` 经 `scopeConversationShareServiceForAttachment` 裁剪；`IMcpSyncService` 仅放行 4 个手机配置方法；`IGenUiService` 仅暴露 `listState`；`IHighspeedCardService` 仅暴露只读/调档方法；`ITerminalService` 按 `terminalOwnerId` 隔离并在断连后自动清理 PTY。

## 4. Server HTTP 接口与 Web UI 接入

所有控制接口挂载于 `/api/web-remote-control/*`，自动受 [packages/server/src/http.ts](../../packages/server/src/http.ts) 现有 `isTokenProtectedPath`（Bearer / `wcode_lite_token` Cookie）保护：

| 接口                                 | 方法   | 作用                                                                                                      |
| ------------------------------------ | ------ | --------------------------------------------------------------------------------------------------------- |
| `/api/web-remote-control/status`     | `GET`  | 返回当前 `WebRemoteControlStatus`                                                                         |
| `/api/web-remote-control/start`      | `POST` | 接收 `WebRemoteControlContext`，幂等启动或复用远控会话；未登录返回 `{ status: "auth-required" }`          |
| `/api/web-remote-control/stop`       | `POST` | 停止远控连接、释放 bridge/PTY 并清除启用意图                                                              |
| `/api/web-remote-control/auth-state` | `POST` | 接收 `webRemoteControlAuthStateChangeSchema`（`signed-in` / `signed-out`），通知 manager 重读本地凭据     |
| `/api/web-remote-control/workspaces` | `POST` | 接收浏览器端同步的 `WebRemoteControlWorkspaceTarget[]`，更新列表并在已配对时推送 `workspace-list-updated` |

- **UI 能力门控**：不把 Web 误标为 `isDesktop: true`，而在 `Root` 与 `WorkspaceSidebarFooter` 新增显式属性 `webRemoteControlHostEnabled`（桌面端默认继承 `isDesktop`，Web 端由 `packages/web/src/main.tsx` 开启）。Web 模式下隐藏桌面专属的「拉取手机日志」按钮（`canPullMobileLogs` 仅在桌面端显示），保留二维码、复制链接、状态指示、登录门禁、停止按钮与 Bot Channel 入口。

## 5. 验收场景

1. **未登录门禁**：无官方 JWT 时调用 `start`，状态进入 `auth-required`、不发 Relay 注册/token 请求；登录（`signed-in`）后自动恢复连接并产出带 `sid`、`mid`、`name`、`app_version` 的 `/remote/v4` 二维码。
2. **账号登出与切换撤销**：已配对期间触发 `signed-out` 或换账号 `signed-in`，立即撤销旧 WS2 连接、释放活跃 bridge 与 PTY，切回 `auth-required` 或以新账号重新注册。
3. **官方 `zcode_type` + `zcode-*` 协议端到端互通（基于 `fake-relay-v2` 真实 HTTP/WS）**：
   - 模拟官方手机端使用 `zcode_type` 发起 `bootstrap-request`、`workspace-list-request`、`workspace-bridge-open`、`rpc-frame` / `rpc-frame-ack`、`platform-request`、`task-pin-request`、`task-archive-request`；
   - 经真实 `ChannelClient` 调用 `zcode-agent` / `zcode-task` / `zcode-session` / `window-controller` 频道并校验返回结果；
   - 验证禁止频道（如 `provider-provisioning-target`、`skill-sync`）对手机端 fail-closed 拒绝；
   - 验证 3 秒断连宽限过期后回收手机 PTY 与 bridge，且重连后补发 `bridge-degraded`。
4. **工程门禁与构建**：`pnpm typecheck`、`pnpm lint`（含 React Hooks 诊断检查）、`pnpm architecture:check --changed`、`pnpm --filter @wcode/server build`、`pnpm --filter @wcode/web build` 及新增远控集成测试全部通过。
5. **上游 `app_version` 对齐验收**：
   - 当 `WCODE_VERSION` 为 `4.0.0-wcode.1` 时，产出的远控二维码 URL 携带 `app_version=4.0.0`、`bootstrap-response.result.desktopAppVersion` 为 `4.0.0`、Relay `meta.version` 为 `4.0.0`，且线上请求 `https://zcode.z.ai/remote/v4?app_version=4.0.0` 返回 `HTTP 200`；
   - 设置 `WCODE_WEB_REMOTE_CONTROL_APP_VERSION=latest`（或开发态 `0.0.0-dev`）时，二维码 URL 省略 `app_version` 且 `bootstrap-response` 省略 `desktopAppVersion`；
   - `GET /api/server-info` 与发行产物继续返回完整 `WCODE_VERSION`（`4.0.0-wcode.1`）。
