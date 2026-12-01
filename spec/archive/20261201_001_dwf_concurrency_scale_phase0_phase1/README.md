# Spec 001: DWF Concurrency Scale (Phase 0 + Phase 1)

> 根治单会话多 DWF 并发时的状态错乱（「待启动」/「尚未启动」）与 Web 严重卡顿，并将 DWF 本地引擎、传输链路与前端渲染扩展至稳定支撑单会话 100 并发运行。

## 概述

| 字段           | 内容                                                                                          |
| -------------- | --------------------------------------------------------------------------------------------- |
| **编号**       | `001`                                                                                         |
| **创建日期**   | `2026-12-01`                                                                                  |
| **状态**       | ✅ 已完成                                                                                     |
| **产物层级**   | `large`                                                                                       |
| **依赖**       | 无（首个 SDD Spec；前置审计基线参见两轮源码审计与 Opus 5.5 复核结论）                         |
| **可并行**     | 部分可并行（Phase 0 与 Phase 1 内前后端、CLI 引擎与服务端传输轨道可并行，详见 `03_tasks.md`） |
| **预估工作量** | Phase 0（止血与 20+ 并发流畅可用）+ Phase 1（100 并发稳定扩展与架构重构）                     |

## Goals

### Phase 0（高收益低风险止血：彻底解决 20+ 并发错乱与卡顿）

1. **消除单会话 > 8 个 DWF 时的状态擦除与空壳复活雪崩**：将 `workflowRuns` 投影的淘汰规则改为**状态感知（永不驱逐运行中的 run）**，同步协调 `@wcode/shared` Schema、CLI 冷回放（保证 `cold === live`）与详情/子代理门禁，彻底根治「外面运行中、点进详情变『待启动』且无法停止」以及「上游已跑完、下游已启动但上游仍显示『尚未启动』」。
2. **消除子代理冷启动与生产态调试日志风暴**：向 DWF 子代理共享父会话的只读工作区上下文快照（`envInfo` / `gitSnapshot` / 技能目录），避免每个子代理重复并行拉起 5–7 个 `git` 子进程；workflow 子代理默认跳过 `runner-debug.ts` 的 3 文件同步滚动并约束内存 Map 上界。
3. **消除 Web 端每帧全页重绘级联**：将 `workflowRuns` 从 `SessionPane` 的 `rowContext` 移出，改为按 `runId` / `toolCallId` 精确订阅；在 `conversationProjectionStore` 实现**仅合并订阅通知（不延迟状态应用）**的 rAF 批处理；收敛 `WorkflowAgentFace` 的 SVG 与观察器开销并修复无依赖 `useLayoutEffect` 回流与目录防抖刷新。

### Phase 1（面向单会话 100 并发稳定运行：控制面大幅降载与防崩溃）

4. **沙箱与编译去重升级**：用**每 run 独占的可 `terminate()` `worker_thread`**（内存直传脚本，不落工作区 `.mjs` 文件，保留子进程降级开关）替代 100 个完整 OS 子进程；对 TypeScript 内置 `TS_LIBS` + `FACADE_DTS` 实行模块级 `SourceFile` 复用、跨阶段 SHA-256 编译 LRU 缓存与冷编译异步 Worker 化。
5. **消除 CLI 主线程隐性阻塞与内存泄漏**：对 0 订阅者的 `workflow_child` detached 子会话采用**按需懒建** v4 投影发布器；清理 `InMemorySessionEventStore` 中已落盘的 `DynamicWorkflowRunProgress` 与终态子会话事件；优化 `SqliteDwfJournalStore` 语句缓存、微批量事务与 `PRAGMA synchronous = NORMAL`（附明确崩溃一致性边界），并以事件驱动替代 `BackgroundTaskTracker` 100× 1s SQLite 轮询。
6. **打通传输背压、串行队首阻塞与前端百卡虚拟化**：将 7 个只读工作流查询 RPC 与 `v4/connection/flow` 移出 CLI 全局串行队列 `this.processing` 并防 180s Watchdog 误杀进程树；优化 `ConversationTopicPublisher` 缓冲合并为 flush 时单次计算；对 `SourceServerWorkspaceIdentityChannelServer` 按实际改写需求快路径放行并查表优化分片编解码；为 `/ws` 补齐 `bufferedAmount` 背压并降低 `LoggingChannelServer` 同步日志开销；在前端对单回合大量 DWF 卡片、目录侧栏与活动弹窗实行虚拟化/上限裁剪。

## Non-Goals

- **不包含 Phase 2 模型配额与端到端 API 提速**：不改造多 API Key / 多账号 / 多 Provider 池路由，不承诺将包含大模型 API 等待的端到端墙钟时间优化 100 倍（Opus 5.5 校准预期：UI 单帧 10×–50×、CLI CPU 3×–10×、端到端 ~1.1×–1.5×，核心交付是 20→100 并发状态 100% 准确、不卡顿、不 OOM、不被 Watchdog 团灭）。
- **不将多个 DWF 复用进同一个共享 `node:vm` 池**：`vm` 非隔离边界，单个脚本异步死循环或 OOM 会拖垮整池；采用每 run 独立 `worker_thread`（可 `terminate()`）或预热进程池。
- **不将 `AgentRuntime` 创建推迟到 Governor 准入之后**：避免破坏 UI 依赖的 `dispatched ⇒ session 已存在` 门禁，改用共享只读上下文快照解决冷启动开销。
- **不改变 DWF 脚本语法、Facade 语义、确定性重放契约与模型错误策略**。
- **不新增或恢复已退役的 App 业务单测（`packages/ui` / `packages/web` 业务 unit test 或 `contract.test.ts`）**；CLI 引擎/协议/SQLite 回归测试严格落在 `apps/wcode-cli` 与工程门禁测试中。

## Boundaries

### ✅ Always（无需再请示，按本 Spec 自主推进）

- 在 `packages/shared`、`apps/wcode-cli`、`packages/services`、`packages/rpc`、`packages/server`、`packages/ui` 内按 `02_design.md` 与 `03_tasks.md` 实施 Phase 0 与 Phase 1 改动。
- 为修改的 CLI / 协议 / SQLite / 沙箱核心补齐回归与属性测试（`apps/wcode-cli` 测试入口与工程测试），并运行 `pnpm typecheck`、`pnpm lint`（含 React Hooks 逐条复核）、`pnpm architecture:check --changed` 与实际运行时压测。
- 严格遵守 `AGENTS.md` 与 `architecture-governance` 模块分层边界；若新增源码文件属于未受管目录，先走 `pnpm architecture:adopt`。

### ⚠️ Ask First（遇到下列变更必须先暂停与用户确认）

- 若调整共享协议 Schema 需要引入破坏性版本不兼容字段、或改动对外持久化 SQLite 表结构（涉及 `db:schema:check` baseline 变更）。
- 若调整 `WORKFLOW_RUNS_LIMITS` 常量或 `PRAGMA synchronous = NORMAL` 的持久化权衡需要偏离 `02_design.md` 已约定的默认阈值。
- 若发现既有代码存在超出本 Spec 范围的严重架构缺陷，需要扩大修改面或推迟某项 AC。

### 🚫 Never（绝对禁止）

- 禁止无上限放开 `workflowRuns.runs` 而不限制终态载荷与 16 MiB 快照红线。
- 禁止在 `conversationProjectionStore` 中延迟 `setState` 状态应用（只允许合并监听通知），以免破坏 `editPresentation` / ACK 顺序。
- 禁止破坏 `cold replay === live projection` 确定性不变量与 `desktop-continuous` / `web-remote-replayable` 双交付语义。
- 禁止用 `setTimeout` 掩盖同步竞态、禁止引入 App 业务单测、禁止修改无关本地文件或在日志/文档中写入任何凭据。

## 产物导航

| 产物               | 职责                                                               | 路径                                       |
| ------------------ | ------------------------------------------------------------------ | ------------------------------------------ |
| **需求与验收标准** | 用户场景、编号化 `AC`/`UX`/`INT` 验收清单、慢链路交互语义          | [01_requirements.md](./01_requirements.md) |
| **系统设计**       | 架构图、核心实体与阈值、状态所有者与时序、崩溃一致性与替代方案权衡 | [02_design.md](./02_design.md)             |
| **实施任务与验证** | Phase 0 / Phase 1 文件级拆分、并行轨道与可执行验证命令             | [03_tasks.md](./03_tasks.md)               |

## 影响范围摘要

| 包 / 模块                                                    | 阶段        | 核心变更摘要                                                                                                                                                                   |
| ------------------------------------------------------------ | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/shared/src/wcode-protocol-v4/`                     | Phase 0 + 1 | `WORKFLOW_RUNS_LIMITS` 状态感知活跃上限与终态摘要裁剪、Delta 合并优化、分片编解码查表加速                                                                                      |
| `apps/wcode-cli/packages/dynamic-workflow/`                  | Phase 1     | `TS_LIBS`/`FACADE_DTS` `SourceFile` 复用与内容寻址编译缓存、冷编译异步 Worker                                                                                                  |
| `apps/wcode-cli/packages/dynamic-workflow-runtime/`          | Phase 1     | 每 run 独立 `worker_thread` 沙箱执行器（保留子进程回退开关）、免写工作区 `.mjs`                                                                                                |
| `apps/wcode-cli/packages/adapters/`                          | Phase 0 + 1 | `runner-debug.ts` 子代理跳过与 Map 上界；`dwf-journal.ts` 语句缓存 + 微批量事务 + `synchronous=NORMAL`                                                                         |
| `apps/wcode-cli/packages/bootstrap/` & `core/`               | Phase 0 + 1 | 冷回放活跃优先、`WorkspaceContextSnapshot` 共享、`v4-gateway` detached 发布器按需懒建、`InMemorySessionEventStore` 淘汰、事件驱动替代 1s 轮询、只读 RPC 旁路 `this.processing` |
| `packages/services/`、`packages/rpc/`、`packages/server/`    | Phase 1     | 只读查询豁免 180s Watchdog 杀树、`SourceServerWorkspaceIdentityChannelServer` 无实质映射快路径/字段定向改写、`/ws` 背压与日志降级                                              |
| `packages/ui/src/v4/`、`components/workflow-*`、`app-shell/` | Phase 0 + 1 | 拆分 `rowContext` 改按 `runId` 订阅、通知 rAF 合并、`WorkflowAgentFace` 单例 IO + 精简 SVG + memo、`WorkflowTimelineFills` 修复、目录防抖、单回合卡片与目录虚拟化              |

## 依赖关系摘要

- **前置依赖**：无（本 Spec 为本仓库首个 SDD 规格 `001`）。
- **阶段内依赖**：Phase 0 的 `workflowRuns` 状态感知淘汰与共享 Schema 必须在前端按 `runId` 订阅和目录防抖之前或同步落地；Phase 1 各子轨道（沙箱 Worker、编译缓存、SQLite、detached 发布器、服务端背压、前端虚拟化）在 Phase 0 稳定基线上可高度并行。

## 技术注意事项

- **Opus 5.5 复核硬约束（必须逐条遵守）**：
  1. `workflowRunsStateSchema` 在 `@wcode/shared` 定义并被 CLI、Server 身份映射层与 Web UI 共同校验，必须同步升级且保持 `cold replay === live` 属性测试通过；
  2. `SourceServerWorkspaceIdentityMapper` 会为每个已解析的本地工作区注册条目，不得依赖「映射表为空」做直通判断，必须判断「是否存在 `stable !== canonical` 的有效改写映射」；
  3. 保留 `desktop-continuous` 与 `web-remote-replayable` 两条投递语义与手机远控 `bridgeChannelServer` 兼容性；
  4. 修改 React 组件与 Hooks 后必须逐条复核 Oxlint `react/exhaustive-deps` 与 `react/rules-of-hooks` 诊断，不得忽略告警或机械补全整对象依赖。

## 实现备注

- **冷回放与内存裁剪跨轨防护（`v4-bridge.ts`）**：`InMemorySessionEventStore` 启用 512 条 `DynamicWorkflowRunProgress` 有界保留后，活跃 run 在极端高频下可能仅留尾部进度事件。`replayDynamicWorkflowRunEvents` 收紧为仅将包含 `run-started` 完整前缀的 run 加入 `excludeRunIds`，防止半截尾事件屏蔽 SQLite 完整回放；同步在 `createConversationV4Gateway` 接线 `deleteDetachedChildEvents` 回收宽限期满的子会话内存。
- **协议目录查询上限对齐（`transport.ts`）**：将 `v4ConversationWorkflowRunsParamsSchema.limit` 从 `.max(64)` 抬升至 `.max(256)`，与前端 `WORKFLOW_RUN_DIRECTORY_LIMIT = WORKFLOW_RUNS_LIMITS.maxRuns`（`136`）及 CLI `MAX_LIST_RUNS_LIMIT`（`256`）完全对齐。
- **冷编译异步主链接线（`create-workflow.ts`）**：在异步 `resolveInput` 与 `createWorkflowHandler` 入口接入 `analyzeScriptAsync`，确保新脚本冷编译在生产路径真实卸载至编译 `worker_thread` 并预热 SHA-256 LRU 缓存。

## 导航

- 上一篇：无（首个 Spec）
- 下一篇：待定
- 索引：[spec/README.md](../../README.md)
