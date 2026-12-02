# server-web-remote-control

Standalone HTTP/WS Server (`packages/server`) 手机 Web 远程控制受管模块（层：`adapters`，owner：`remote`）。

## 职责边界

- 唯一拥有独立 Server 进程内的 Relay V2 device 生命周期、配对会话、工作区 bridge 与手机 PTY 作用域。
- 在 Relay V2 外部边界集中隔离三处上游线协议兼容：
  1. `zcode_type ↔ wcode_type` 外层 payload 判别键翻译（默认对 `zcode.z.ai` 使用 `zcode_type`）；
  2. 远控专用 `ChannelServer`（`clientMode: "web-remote-replayable"`）同时暴露原生 `wcode-*` 频道与上游 `zcode-agent` / `zcode-task` / `zcode-session` 别名及单机 `window-controller`；
  3. 手机远控二维码 `app_version`、Relay `meta.version` 与 `bootstrap-response.result.desktopAppVersion` 统一通过 `@wcode/shared` 的 `resolveUpstreamWCodeVersion` 对齐到官方基准版本（如 `4.0.0-wcode.1` → `4.0.0`），并支持 `WCODE_WEB_REMOTE_CONTROL_APP_VERSION` 覆盖或省略。
- 不在控制管理层保存 task/session/stream/queue 业务状态；所有会话读写均委托至现有 `ServiceCollection` 与 CLI runtime。

## 公开入口

- `contract.ts`：对外类型与配置接口。
- `index.ts`：`createServerWebRemoteControlManager` 与线协议兼容辅助导出。
