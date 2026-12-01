# 01 Requirements — DWF Concurrency Scale (Phase 0 + Phase 1)

## 1. 范围与用户场景

### 场景 S1：单会话高并发运行（20 个 DWF，当前高频实发痛点）

- 用户在同一个 WCode Web 会话中并发发起 20 个动态工作流（或 1 个长工作流 + 同会话陆续完成 8+ 个短工作流）。
- **当前问题**：
  1. 超过 8 个后活跃 run 被无条件踢出投影，后续事件将其复活为 `status: "pending"` 空壳：外部列表显示「正在运行/运行中」，点进详情页顶栏却显示**「待启动」**且停止按钮置灰；
  2. 上游阶段已完成且下游节点已启动，但上游 agent 状态被空壳擦除，点开子代理详情显示**「尚未启动」**；
  3. 每次进度事件击穿整页 `React.memo`、叠加目录反复重查与 CLI 同步 `git`/`runner-debug` 风暴，Web 端严重卡顿掉帧。
- **期望结果（Phase 0 达成）**：20 个并发 DWF 全部准确显示真实状态与历史阶段，均可正常停止，Web 交互流畅无卡顿，CLI 无 `git` 与同步日志风暴。

### 场景 S2：单会话极限并发运行（100 个 DWF，核心扩展目标）

- 用户在同一个 WCode Web 会话中并发运行 100 个动态工作流（每个工作流包含多个阶段与并发子代理，且可能包含已完成的历史工作流与跨刷新的冷回放场景）。
- **当前问题**：100 个 OS 子进程占用数 GB 内存、数十秒主线程同步编译阻塞、数百 detached 投影发布器与永久内存事件泄漏、同步 `fsync` SQLite 写与 200 次/秒轮询、无背压 `/ws` 内存暴涨、180s Watchdog 误杀整棵 CLI 进程树、前端挂载数万至十万级 SVG 节点卡死浏览器。
- **期望结果（Phase 1 达成）**：单会话稳定支撑 100 个并发 DWF 持续运行直至结算，不 OOM、不触发 Watchdog 误杀、刷新/重连后冷回放状态与实时态一致，Web 端保持流畅滚动与详情查看。

### 场景 S3：跨桌面 Web 与手机远控双链路一致性

- 用户在本机 Web（`desktop-continuous` / 本地 `/ws` `web-remote-replayable`）与手机远控（Relay V2 `web-remote-replayable`）查看同一高并发会话。
- **期望结果**：两条链路均能稳定接收增量与快照恢复，不因 100 并发触发无限 `resyncRequired` 循环或 WS 缓冲 OOM。

---

## 2. 功能验收标准（Functional ACs）

### Phase 0 — 核心止血与状态正确性

- [x] **AC-001**: 状态感知的 `workflowRuns` 投影上限与活跃保护 — `reduceWorkflowRunsState`（`packages/shared/src/wcode-protocol-v4/workflow-runs-reducer.ts`）与 `WORKFLOW_RUNS_LIMITS`（`workflow-runs.ts`）永不淘汰处于 `pending`/`running` 状态的活跃 run（支持单会话至少 `128` 个活跃 run + 最近 `8` 个终态 run 摘要），且在单会话并发 20～100 个 DWF 或「1 个长 run + 后续 10 个短终态 run」场景下，没有任何活跃 run 被驱逐或复活为 `status: "pending"` 空壳。
- [x] **AC-002**: 终态 run 摘要裁剪与 16 MiB 快照红线保护 — 当同会话终态 run 或总条目触及预算（`maxTotalEntries`）时，仅淘汰/裁剪最旧终态 run 的明细（保留可索引摘要与完整 SQLite Journal 查询能力），确保 100 个并发活跃 run 的单次 `ConversationSnapshot` 序列化体积可控、不触发 `logicalFrameAssemblyMaxBytes`（16 MiB）越界。
- [x] **AC-003**: 冷回放与实时态严格一致（`cold === live`） — `dynamic-workflow-run-service.ts` 的 `replayProgressForSession` 与 `SqliteDwfJournalStore` 改为按「全部非终态 run（上限 `maxActiveRuns`）+ 最近 `maxTerminalRuns` 个终态 run」回放，且 CLI 现有及新增属性测试验证「顺序冷回放结果 === 交错实时归约结果」；同步解决 `queued` 期打开的 actor tab 在 run 淘汰或刷新后永久停留在「尚未启动」的问题（`WorkflowActorSessionSidePane` / `workflowRunPanel.ts`）。
- [x] **AC-004**: DWF 子代理跳过生产态 `runner-debug` 同步滚动并限制内存 Map — `apps/wcode-cli/packages/adapters/src/model/runner-debug.ts` 对 `taskType === "workflow_child"` 默认跳过 `model-io-*.jsonl` 写入与 3 文件同步滚动（保留显式环境变量开关用于排障），并将 `modelIOCompactionStates` 改为有界缓存，消除 > 3 个并发 actor 互删文件与主线程重写 64 条基线风暴。
- [x] **AC-005**: 会话级只读工作区上下文快照共享 — `script-workflow-child-runtime.ts` 与 `create-app.ts` / `context.ts` 为同一父会话 + 同一 `workingDirectory` 下的 DWF 子代理提供带 TTL 的共享只读上下文快照（覆盖 `envInfo`、`gitSnapshot`、技能目录扫描与工作区指令文件），保持 `workflowActor` 提示词构建路径与 `dispatched ⇒ session 已存在` 不变量不变，20～100 并发子代理首轮 `git` 子进程触发次数从 $O(\text{actors} \times 5)$ 降至共享缓存窗口内 `1` 次。
- [x] **AC-006**: 前端 `workflowRuns` 与 `rowContext` 解耦及按 `runId` 精确订阅 — 从 `SessionPane.tsx` 的 `rowContext` 移除 `workflowRunByToolCallId`、`workflowRunByRunId`、`workflowRunPendingQuestionsByRunId`，新增按 `runId`/`toolCallId` 精确订阅的 selector hooks，并对 `WorkflowRunDigest` / `ConversationWorkflowDigests` 稳定回调与 `React.memo`；单个 DWF 的进度更新仅重绘目标卡片，不再触发 `SessionPane`、`ConversationTimeline` 或其余 99 张卡片重渲染。
- [x] **AC-007**: `conversationProjectionStore` 通知层 rAF 批处理（不延迟状态应用） — `packages/ui/src/v4/conversationProjectionStore.ts` 保持 `setState` 状态归约与 `editPresentation`/ACK 交接逻辑 100% 同步即时执行，仅将高频 `workflowRun.*` 引发的订阅者通知合并到 `requestAnimationFrame`（或受控批窗）内统一派发，且对终态/交互/编辑态切换即时刷出。
- [x] **AC-008**: `WorkflowAgentFace` 单例观察器与轻量化 + `WorkflowTimelineFills` 回流修复 — `workflow-face-motion.ts` 使用模块级共享的 1 个 `IntersectionObserver`、1 个 `visibilitychange` 与 1 个 `matchMedia` 监听器替代每头像各建一套；`WorkflowAgentFace.tsx` 包装 `React.memo` 且仅渲染当前生效的眼睛表情 `<g>`（节点数由 ~30 降至 ≤ 8）；修复 `WorkflowTimelineFills.tsx` 无依赖 `useLayoutEffect` 与空 fills 仍建 `ResizeObserver` 的问题；将 `.wf-lamp-running` 动画改为 GPU 合成属性（`transform`/`opacity`）。
- [x] **AC-009**: 工作流目录查询防抖与去抖动 — `useWorkflowRunJournalSummaries.ts` 对 `refreshKey` 变化做防抖/共享请求去重，刷新期间保留上一份 `summaries` 不清空为 `undefined`，并将目录查询上限与 `maxActiveRuns` 对齐（不再在 64 处截断 100 个活跃 run）。

### Phase 1 — 百并发扩展与基础设施升级

- [x] **AC-010**: 前端高并发列表与单回合卡片虚拟化 — 单回合（含 `liveUnit`）存在大量 DWF 卡片（> 阈值，如 12 张）时启用虚拟化或视口窗口化渲染，同步对 `WorkflowRunDirectorySidePane` 与 `ConversationStatusPanel` 展开弹窗启用列表虚拟化、子代理头像上限裁剪（如最多 6 个 + `+N`）及 `Map`/`Set` + $O(N)$ Top-3 替换嵌套 `.find()`/全量排序。
- [x] **AC-011**: 每 run 独占 `worker_thread` 沙箱执行器（免写工作区 `.mjs`） — `apps/wcode-cli/packages/dynamic-workflow-runtime/` 新增默认启用的 `WorkerThreadScriptWorkflowHarness`：每个 DWF run 独占 1 个带 `resourceLimits: { maxOldGenerationSizeMb: 256 }` 的 `worker_thread` + 内部 `vm` cell，支持强杀 `worker.terminate()` 隔离失控脚本，代码经 `workerData`/内存直接传入不再写入 `<cwd>/.wcode/workflow-runs/<runId>.mjs`；同时保留原有 OS 子进程模式作为环境变量降级开关（如 `WCODE_DWF_SANDBOX_MODE=process`），且通过现有沙箱 fault-matrix 与确定性重放测试。
- [x] **AC-012**: TypeScript 编译缓存与冷编译异步化 — `apps/wcode-cli/packages/dynamic-workflow/src/compiler/compile.ts` 实现模块级 `TS_LIBS` + `FACADE_DTS` 预解析 `ts.SourceFile` 复用与按脚本内容 SHA-256 键控的跨阶段 LRU 编译/分析缓存（覆盖 `resolveInput` / `prepareApproval` / `handler` / `compileOnce` / `resume`），并将未命中缓存的冷编译卸载至专用编译 `worker_thread`，使同脚本并发启动消除 2×–4× 重复编译且不冻结 CLI 主线程事件循环。
- [x] **AC-013**: 无订阅者 detached 子会话投影懒建与内存事件回收 — `v4-gateway.ts` 对无订阅者的 `workflow_child` detached 子会话不再预先构建 `ConversationTopicPublisher` + `ProductProjection` 逐帧处理流式分片，改为首次被订阅时从持久化记录 + 活跃流懒建；`InMemorySessionEventStore` 对已落盘的 `DynamicWorkflowRunProgress` 实行有界淘汰并在 actor 终态宽限期后回收子会话内存条目，消除单会话 100 并发下的无界内存增长。
- [x] **AC-014**: SQLite Journal 语句缓存、微批量事务、WAL 调优与去除 1s 轮询 — `SqliteDwfJournalStore` 缓存常用 `prepare` 语句并支持短窗微批量事务提交（在 `run-started` / `run-settled` / `hole-reached` / `escalation-raised` 与外部读前立即同步刷盘，保持跨进程 `max(sequence)+1` 顺序安全）；配置 `PRAGMA synchronous = NORMAL` 与 `PRAGMA cache_size = -32000`（明确 WAL 崩溃一致性边界）；`BackgroundTaskTracker` 改由 `DynamicWorkflowRunService` 事件回调驱动终态感知，取消 100× `setInterval(1000)` 同步 SQLite 轮询。
- [x] **AC-015**: CLI 只读工作流 RPC 旁路全局串行队列与 Watchdog 误杀防护 — 将 7 个只读工作流查询 RPC 与 `v4/connection/flow` 移出 `apps/wcode-cli/packages/bootstrap/src/wcode-protocol/transport.ts` 的全局串行队列 `this.processing`，并在服务端 `wcodeAgentService.ts` 将纯只读查询标记为不触发 180s Watchdog 杀进程树（`invalidateConnectionOnTimeout: false` 或 `lifecycle: "observation"`），避免慢查询队首阻塞或误杀全部运行中的 DWF；同时修复 `ConversationTopicPublisher` 缓冲内 $O(K^2)$ 重复全量 `coalesce` + `JSON.stringify`，改为增量字节估算 + flush 时单次合并。
- [x] **AC-016**: 服务端身份映射快路径与分片编解码优化 — `SourceServerWorkspaceIdentityChannelServer` 在所有已登记映射均满足 `canonical === stable`（无实质身份重映射）时启用零深拷贝、零重编码直通快路径（并在存在真实远端别名时仅针对包含身份字段的路径按需改写）；`wire-binary.ts` 使用 256 项查表 CRC32 与原生 Base64 编解码替代逐位循环与 `indexOf`；`wire-codec.ts` 消除分片预算计算中的 20 步 `"A".repeat(~1MB)` 临时大字符串分配。
- [x] **AC-017**: Server `/ws` 背压接线与同步日志降级 — `packages/server/src/http.ts` 基于 `ws.bufferedAmount` 高低水位（如 1 MiB / 256 KiB）接线 `connectionScope.setTransportFlowState("saturated" | "drained")`，防止慢客户端引发服务端内存暴涨；`LoggingChannelServer` 不再对高频常规 RPC 执行同步阻塞 `console.log`（保留错误与慢调用日志或降级到结构化 `debug` 日志）。

---

## 3. 用户体验验收标准（UX ACs）

- [x] **UX-001**: 单会话并发 20 个 DWF 时，任一点开任意运行中或已结束的 DWF 详情面板，顶栏状态与真实引擎状态 100% 一致（不再出现「外面运行中、里面『待启动』」或停止按钮异常失效），已完成的上游子代理点开可正常查看完整对话记录而非「尚未启动」。
- [x] **UX-002**: 当 DWF 节点因 Governor 槽位满或退避处于 `waiting(slot|backoff)` 时，详情页/胶囊给出清晰的等待原因区分（避免与从未启动的 `pending` 混淆），同时保持既有未开始节点的「待开始」语义。
- [x] **UX-003**: 在单会话 20 并发与 100 并发压测下，Web 端滚动消息流、切换 DWF 详情侧栏、展开目录侧栏均无明显掉帧或白屏/闪烁（目录列表刷新不再闪空）。
- [x] **UX-004**: 桌面浏览器与手机 Web 远控在 100 并发会话刷新或重连后，均可平滑恢复全部活跃 DWF 列表与进度，不出现反复重连死循环。

---

## 4. 集成与工程门禁验收标准（Integration ACs）

- [x] **INT-001**: 协议与回放一致性回归测试全通过 — `packages/shared` 与 `apps/wcode-cli` 新增并跑通覆盖「单会话 20 / 100 并发 run」、「1 长 run + 10 终态 run FIFO 淘汰」、「冷回放 === 实时态」、「worker_thread 沙箱中断/异常/确定性重放」、「SQLite 微批量事务并发读写」、「编译缓存命中与隔离」的自动化测试。
- [x] **INT-002**: 100 并发合成压测基线验证 — 使用可重复压测脚本在单会话下并发运行 100 个 DWF（模拟多阶段与高频事件流），实测验证：0 活跃 run 丢失、0 虚假「待启动」/「尚未启动」、无 Watchdog 进程树击杀、内存与单帧渲染耗时满足目标量级。
- [x] **INT-003**: 架构与代码质量门禁全绿 — `pnpm typecheck` 0 错误、`pnpm lint` 0 错误（且本次改动所有 React 组件/Hooks 经逐条复核无新增 `exhaustive-deps` / `rules-of-hooks` 违规）、`pnpm architecture:check --changed` 0 新增违规、`pnpm run db:schema:check` 通过、`pnpm test:architecture` 通过。
- [x] **INT-004**: 双链路与远控兼容性验证 — 验证本机 Web（`/ws`）与手机远控（Relay V2 `web-remote-replayable`，含现有 `bridgeChannelServer` 流控）在新 Schema 与新投影下均可正常订阅、展示并操作 DWF。

---

## 5. 长耗时交互语义（Slow Flows）

本 Spec 涉及两类高耗时/高负载用户交互路径，按 SDD 规范显式约定其同步/异步边界、即时反馈、状态事实源与失败回写：

| 慢链路场景                                             | 同步 / 异步策略                                                                                                                                                                                                           | 用户触发后的即时 UX 反馈                                                                                       | 唯一状态事实源                                                                                                                      | 失败回写路径                                                                                                                                                                                           |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **批量提交 20～100 个 DWF（含冷脚本编译 + 沙箱启动）** | **异步（accepted + 后台执行）**：冷脚本编译卸载到编译 `worker_thread`；编译与审批通过后 `CreateWorkflow` 立即写入 `dwf_run` 并返回 `{ status: "backgrounded", backgroundTaskId: runId }`，由独立 `worker_thread` 异步执行 | 卡片立即进入「已启动 / 运行中」，阶段时间线即时渲染静态图，无需等待执行结束，且 CLI 主线程不因编译阻塞页面交互 | `SqliteDwfJournalStore`（`dwf_run`/`dwf_node`/`dwf_event`）为持久化真相源；`ProductProjection.snapshot.workflowRuns` 为实时派生投影 | 编译失败直接返回行号诊断给模型；沙箱 Worker 启动失败、OOM 或未捕获异常通过 `engine.fail`/`engine.stop("interrupted")` 写入 `dwf_run` + `run-settled` 事件并推送 `<task-notification>` 回写卡片与详情页 |
| **高并发下点开 DWF 详情 / 子代理对话 / 历史运行目录**  | **异步按需加载**：实时运行态直接读本地投影 Store（0 阻塞）；终态历史详情、日志与 detached 子代理对话经旁路只读 RPC 异步拉取（不排进 CLI 串行队列）                                                                        | 详情侧栏立刻打开并渲染实时骨架/上一份摘要（目录刷新不闪空）；子代理历史按需展示轻量加载态                      | 运行中摘要来自 `snapshot.workflowRuns`；完整事件日志与子代理历史来自 CLI `SqliteSessionStore` / `SqliteDwfJournalStore`             | 单次只读查询超时或失败仅在对应侧栏面板展示局部可重试错误态（`invalidateConnectionOnTimeout: false`），**绝不**触发 Watchdog 杀掉 CLI 进程或影响正在运行的 DWF                                          |
