# Crystal 001: DWF Concurrency Scale (Phase 0 + Phase 1)

- **日期**：2026-12-01 ｜ **状态**：✅ 已完成 ｜ **归档原件**：[spec/archive/20261201_001_dwf_concurrency_scale_phase0_phase1/](../archive/20261201_001_dwf_concurrency_scale_phase0_phase1/)

## 触发原因

- 单会话并发超过 8 个 DWF（或 1 个长 run 叠加 8+ 短终态 run）时，固定 `maxRuns = 8` 盲目驱逐运行中的 run，后续进度事件将其复活为 `status: "pending"` 空壳，造成外部显示运行中、详情页显示「待启动」且停止失效，以及已完成上游子代理显示「尚未启动」。
- 20–100 并发下叠加多处控制面与渲染瓶颈：100 个 OS 子进程与工作区 `.mjs` 落盘、TS 标准库重复解析与主线程同步编译、每子代理重复 `git` 探测与 `runner-debug` 同步滚盘、无订阅者 detached 投影与内存事件无界增长、SQLite 同步写放大与 1s 轮询、读 RPC 串行队首阻塞与 180s Watchdog 误杀、`/ws` 缺背压及前端 `rowContext` 级联全页重绘。

## 做了什么

- **协议与冷回放**：将 `WORKFLOW_RUNS_LIMITS` 拆分为 `maxActiveRuns = 128` 与 `maxTerminalRuns = 8`（`maxRuns = 136`、`maxTotalEntries = 16_384`），实现状态感知淘汰、终态摘要裁剪与 SQLite `listRunsForSessionReplay` 对齐（保证 `cold === live`），并将 `v4ConversationWorkflowRunsParamsSchema.limit` 放宽至 `256`；前端补齐 `queued` 提前打开子代理 tab 的 journal 恢复与 `slot`/`backoff` 等待原因区分。
- **沙箱与编译**：默认采用每 run 独占的可 `terminate()` `worker_thread` 沙箱（内存直传代码、零 `.mjs` 写盘，保留 `WCODE_DWF_SANDBOX_MODE=process` 降级）；模块级缓存 57 个 `TS_LIBS` 与 `FACADE_DTS` 的 `SourceFile`，建立 64 槽 SHA-256 LRU 缓存并将冷编译卸载至专用 `worker_thread`。
- **CLI 存储、子代理与网关**：对 `workflow_child` 默认跳过 `runner-debug` 滚盘并加 64 槽 LRU；父会话按 `cwd` 提供 30s TTL + single-flight 只读工作区上下文与技能缓存；SQLite 启用 `PRAGMA synchronous = NORMAL` + `cache_size = -32000`、语句缓存与 10ms 微批量事务（读前与边界事件即时 flush），并用事件推送取代 1s 轮询；`v4-gateway` 对 0 订阅者 detached 子会话懒建 publisher 且宽限期后清理 `InMemorySessionEventStore`，同时将进度事件内存保留压在 512 条并防止半截尾屏蔽冷回放。
- **传输与 Web 渲染**：7 个只读工作流查询与 `v4/connection/flow` 旁路 CLI 全局串行队列并在服务端豁免 180s Watchdog 杀树；`ConversationTopicPublisher` 改为 flush 期单次合并与 O(1) 日志头压缩；身份映射层按 `hasActiveRemap`（存在 `canonical !== stable`）零拷贝直通；查表 CRC32、原生 Base64 与 O(1) 分片预算；`/ws` 接入 1 MiB / 256 KiB 背压水位与常规 RPC 日志降级；前端将 `workflowRuns` 移出 `rowContext` 改按 `runId` 精确订阅、store 仅合批 rAF 通知、头像单例观察器与精简 SVG、目录防抖不闪空及单回合卡片/目录/弹窗虚拟化。

## 关键决策（为什么选 A 不选 B）

- **状态感知双池上限（128 活跃 + 8 终态 + 终态摘要裁剪）而非无上限放开**：防止 100+ 历史重载荷击穿 16 MiB 逻辑帧上限，同时保护全部运行中 run 零驱逐。
- **每 run 独占 `worker_thread` 而非共享 `node:vm` 池**：`vm` 非内存与死循环隔离边界，单 run 独立线程支持 `maxOldGenerationSizeMb` 与即时 `terminate()` 而不波及兄弟 run。
- **共享只读工作区上下文快照而非推迟 `AgentRuntime` 创建至 Governor 准入后**：保住 UI 依赖的 `dispatched ⇒ session 已存在` 门禁与既有 `workflowActor` 提示词语义。
- **同步 `setState` + 仅合批 rAF 订阅者通知而非延迟帧应用**：保住 `editPresentation` 与命令 ACK 的严格同步交接顺序。
- **身份映射按 `hasActiveRemap`（`canonical !== stable`）直通而非按 `map.size === 0`**：本地已解析工作区会注册同值条目，判空直通永不生效。
- **SQLite `NORMAL` + 10ms 微批量 + 读/边界即时刷盘而非全异步丢序队列**：在显著削减 fsync 的同时维持调用方强一致、跨进程 `max(sequence)+1` 顺序安全与确定性重放契约。

## 变更范围

- `packages/shared/src/wcode-protocol-v4/`：状态感知 `workflowRuns` 规约/裁剪、目录上限 schema、查表 CRC32 / 原生 Base64 / O(1) 分片预算。
- `apps/wcode-cli/packages/dynamic-workflow/` & `dynamic-workflow-runtime/`：TS `SourceFile` + SHA-256 编译缓存、每 run 独占 `worker_thread` 沙箱及回归测试。
- `apps/wcode-cli/packages/adapters/`、`contracts/`、`core/`、`bootstrap/`：SQLite 微批量与状态感知冷回放、`runner-debug` 跳过、共享工作区上下文快照、事件驱动后台追踪、懒建 detached 投影、事件保留裁剪与只读 RPC 旁路。
- `packages/services/`、`packages/rpc/`、`packages/server/`：只读查询 Watchdog 豁免、身份映射快路径、`/ws` 背压接线与常规 RPC 日志降级。
- `packages/ui/src/`（`v4/`、`app-shell/`、`components/workflow-*`、`hooks/`、`i18n/`、`styles.css`）：精确订阅、rAF 通知合批、单例观察器、合成层动画、目录防抖与虚拟化。

## 依赖关系

- **前置依赖**：无（WCode 仓库首个 SDD 规格 `001`）。
- **后续演进接口**：为未来 Phase 2（多账号/多 Provider 池路由以突破上游模型速率限制）奠定稳定百并发本地控制面与渲染基线。
