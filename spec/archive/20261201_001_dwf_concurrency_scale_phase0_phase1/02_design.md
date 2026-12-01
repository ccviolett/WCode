# 02 Design — DWF Concurrency Scale (Phase 0 + Phase 1)

## 1. 架构概览与状态所有权

本改造覆盖「CLI 引擎/运行时 → V4 协议投影 → Server/RPC 传输 → Web 前端」四层，坚持 **单状态所有者（One Owner）**、**单路径（One Path）** 与 **显式时间/交付边界**。

```mermaid
flowchart LR
    subgraph CLI["CLI 进程（每 Workspace 1 个）"]
        CW["CreateWorkflow / Submit"] --> CC["Compiler Worker + SHA-256 LRU 缓存"]
        CC --> WTS["Per-Run worker_thread 沙箱\n(maxOldGen=256MB, 可 terminate)"]
        WTS <-->|MessagePort| ENG["WorkflowEngine + AskScheduler\n(唯一 run 状态机所有者)"]
        ENG --> JRN["SqliteDwfJournalStore\n(预编译缓存 + 5-15ms 微批量 WAL)"]
        ENG --> PROJ["ProductProjection\n(状态感知: <=128 active + <=8 terminal)"]
        ENG --> DRV["AgentRuntimeWorkflowDriver\n+ 共享只读 WorkspaceContextSnapshot"]
        DRV -->|仅订阅时懒建| V4G["V4Gateway\n(flush 期单次合并 + 旁路只读 RPC)"]
        PROJ --> V4G
    end

    subgraph SRV["wcode-server (HTTP/WS)"]
        V4G -->|NDJSON stdio| WSC["WCodeProtocolClient\n(只读查询豁免 180s Watchdog)"]
        WSC --> IDM["IdentityMapper ChannelServer\n(无实质映射直通 + 查表 CRC32)"]
        IDM --> WS["/ws SocketProtocol\n+ bufferedAmount 高低水位背压"]
        IDM --> REL["Relay V2 Bridge\n(web-remote-replayable 复用)"]
    end

    subgraph WEB["Web 前端 (packages/ui)"]
        WS --> STO["ConversationProjectionStore\n(同步 setState + rAF 通知合并)"]
        STO -->|按 runId 精确订阅| CRD["虚拟化 WorkflowRunDigest 卡\n+ 单例 IO WorkflowAgentFace"]
        STO -->|脱离 rowContext| TL["ConversationTimeline\n(零跨卡重绘)"]
    end
```

### 双交付链路边界（`desktop-continuous` vs `web-remote-replayable`）

```text
desktop-continuous    ── 30ms flush 窗口增量流 ──┐
                                                ├─ 同一 ProductProjection 所有者 & 同一 sequence 水位
web-remote-replayable ── 150ms flush + 缺口快照 ─┘
```

- 两种交付模式共用同一套状态感知 `reduceWorkflowRunsState` 与冷回放策略；
- `/ws`（`web-remote-replayable`）与 Relay V2 手机远控共用 `connectionScope.setTransportFlowState("saturated" | "drained")` 流控信号，均不丢弃活跃 run 状态。

---

## 2. 核心实体、阈值与数据结构设计

### 2.1 状态感知的 `WORKFLOW_RUNS_LIMITS`（Phase 0）

在 `packages/shared/src/wcode-protocol-v4/workflow-runs.ts` 将单一 `maxRuns = 8` 演进为结构化双预算：

- `maxActiveRuns: 128`：单会话实时投影内允许保留的活跃 run（`status === "pending" || status === "running"`）上限。
- `maxTerminalRuns: 8`：单会话实时投影内保留的最近终态 run（`completed` / `errored` / `stopped`）上限。
- `maxRuns: 136`（`= maxActiveRuns + maxTerminalRuns`）：`workflowRunsStateSchema` 的 `.max(WORKFLOW_RUNS_LIMITS.maxRuns)` 协议数组上界。
- `maxTotalEntries: 16_384`（按 `active` 优先保护；当终态 run 过多触发预算时，优先淘汰最旧终态 run，其次仅对终态 run 做摘要化裁剪 `actors: [] / nodes: [] / truncated: true`，保留 `status / usage / artifacts / phaseNames / lastEventSequence`）。

**归约与淘汰规则（纯函数、确定性）**：

1. 现有 run 原地更新，保持插入序；
2. 当 `terminalCount > maxTerminalRuns` 时，仅按 FIFO 淘汰最旧的**终态** run（且不淘汰本条事件所属 `eventRunId`）；
3. 仅当 `activeCount > maxActiveRuns` 时，才按 FIFO 淘汰最旧的活跃 run（为极端失控脚本保留硬防线）；
4. 执行 `evictForEntryBudget`，同样优先淘汰/摘要化终态 run，绝不擦除活跃 run 的已完成上游节点。

**冷回放一致性规则（`cold === live`）**：

- `SqliteDwfJournalStore.listRunsForSessionReplay(parentSessionId, { maxActiveRuns, maxTerminalRuns })`：
  - SQL 查询分两部分 UNION 或两次查询合并：全部 `status IN ('pending', 'running')`（按 `created_at ASC` 取最新 `maxActiveRuns` 条）+ 终态 run（按 `updated_at DESC` 取最新 `maxTerminalRuns` 条后再按时间升序排列）。
  - `replayProgressForSession` 按时间升序逐 run 回放，其终态与活跃保留集合与 live 归约完全同构。

### 2.2 共享只读上下文快照 `WorkspaceContextSnapshot`（Phase 0）

- **所有者**：父会话级缓存（挂在 `AgentRuntime` / `create-app.ts` 会话生命周期内，按 `workingDirectory` 键控）。
- **结构骨架**：
  `WorkspaceContextSnapshot { cwd, capturedAt, ttlMs: 30_000, envInfo, gitSnapshot, skillsCatalog, workspaceInstructions }`
- **行为**：
  - 同一父会话下多个 `workflow_child` actor 首次初始化上下文时，命中未过期的 `inFlight` Promise 或已缓存快照（单飞去重 single-flight），避免并发起 5–7 × N 个 `git` 子进程与重复磁盘扫描；
  - 仅替换底层数据源探测，**不改变** `workflowActor` 的 Prompt 拼装规则，也不修改 `subagentContext` 的业务含义。

### 2.3 每 Run 独占 `worker_thread` 沙箱（Phase 1）

- **接口复用**：保持现有 `ScriptWorkflowChildHarness` / `WorkflowHostApi` 契约不变，在 `apps/wcode-cli/packages/dynamic-workflow-runtime/` 新增 `worker-harness.ts` 与 `worker-entry.ts`。
- **执行模型**：
  - 主线程通过 `new Worker(workerEntryUrl, { workerData: { loweredCode, argsJson, runJson }, resourceLimits: { maxOldGenerationSizeMb: 256 } })` 启动；
  - Worker 内部复用现有 `vm.createContext` 零原型 realm + 确定性禁令（`Date.now` / `Math.random` / dynamic `import`）+ `CELL_STREAMS_BOOTSTRAP` + `__checkStalled` 死锁检测器；
  - 通过结构化 `parentPort.postMessage` / `on("message")` 替代磁盘 `.mjs` 文件 + OS 管道 NDJSON；
  - Run 结算或中止时立即调用 `worker.terminate()`，确保异步死循环或 OOM 被严格隔离在单个 Worker 线程内，绝不波及其他并发 run；
  - 保留 `WCODE_DWF_SANDBOX_MODE=process` 环境变量强制切回旧 OS 子进程路径（便于灰度与对比排障）。

### 2.4 TypeScript 编译器复用与异步化（Phase 1）

- **静态 Lib 复用**：`compile.ts` 将 57 个 `TS_LIBS` 与 `FACADE_DTS` 的 `ts.SourceFile` 解析结果提升为模块级只读缓存（一次解析、跨 Program 复用）；
- **内容寻址 LRU 缓存**：`WorkflowCompileCache`（LRU 容量 `64`，Key = `sha256(scriptText + "\0" + facadeVersion + "\0" + modelBindingsKey)`），缓存 `{ analysisResult, loweredBundle }`，跨 `resolveInput` / `prepareApproval` / `handler` / `compileOnce` / `resume` 统一复用；
- **冷编译异步 Worker**：新增常驻单实例（或 2 线程）`compiler-worker.ts`，冷脚本编译经异步 RPC 卸载出 CLI 主线程，避免 100 个新脚本并发提交时卡死主事件循环。

### 2.5 Detached 子会话按需懒建与事件回收（Phase 1）

- **`V4Gateway` 懒建策略**：
  - `ingestDetachedLiveSession(childSessionId, event, parentSessionId)` 先记录子会话活跃状态与父子索引，但**检查 `this.publishers.get(childSessionId)?.hasSubscribers()`**：
  - 若当前无任何订阅者，**仅做轻量化状态登记**（跳过 `ProductProjection` 归约、跳过 `ConversationTopicPublisher` 构造与 `ModelStreaming` 增量合并）；
  - 当 UI/远控首次调用 `subscribeConversationV4(childSessionId)` 时，按需创建 publisher 并从持久化 `SqliteSessionStore` + `eventStore` 实时尾部水合快照，随后切换为实时投递；所有订阅者退订且进入终态后在宽限期回收。
- **`InMemorySessionEventStore` 回收**：
  - `DynamicWorkflowRunProgress` 已有 `SqliteDwfJournalStore` 作为持久化真相源；在 `InMemorySessionEventStore` 中按会话设置环形保留上界（如保留最近 256 条用于热重连，超界由 journal 冷回放接管）；
  - 子代理 actor 结算且超过宽限期（无订阅者）后调用 `eventStore.deleteSession(actorSessionId)` 释放内存。

### 2.6 SQLite Journal 微批量提交与事件驱动状态同步（Phase 1）

- **语句缓存**：在 `SqliteDwfJournalStore` 内按 SQL 模板缓存 `StatementSync` 实例，消除每次 `appendEvent` / `putNode` / `putActor` 重复 `this.db.prepare()`。
- **WAL 与同步模式**：在 `migration-runner.ts` 初始化连接时显式设置 `PRAGMA synchronous = NORMAL; PRAGMA cache_size = -32000;`（与 `tasks-index.sqlite` 口径一致）。
  - **崩溃一致性明确声明**：WAL + `synchronous = NORMAL` 保证进程崩溃后数据库结构完整不损坏，但在极端操作系统掉电时可能丢失最后几毫秒已提交事务；为保护关键节点，**生命周期边界写入（`run-started`、`run-settled`、`hole-reached`、`escalation-raised`、`node-settled`）立即 flush 批量队列**。
- **微批量队列（5–15ms flush）**：高频进度类事件（`node-waiting` / `node-executing` / `node-progress` / `usage-updated` / `concurrency-changed`）进入连接级微批量缓冲，每 10ms 在单个 `BEGIN IMMEDIATE ... COMMIT` 事务内批量落盘；**所有读操作（`getRun` / `listEvents` / `getNode`）及关键边界事件前先执行同步 `flush()`**，保证对调用方强一致且保留跨进程 `max(sequence)+1` 顺序语义。
- **取消 1s 轮询**：`DynamicWorkflowRunService` 向 `BackgroundTaskTracker` 暴露订阅回调 `onRunStateChanged(taskId, snapshot)`，终态与状态变化由事件直接推送，彻底移除每 run 一条 `setInterval(1000)` 的同步 SQLite 轮询。

### 2.7 传输层、身份映射与前端精确订阅设计（Phase 0 + Phase 1）

- **CLI 读 RPC 旁路 & Watchdog 隔离**：
  - 在 `transport.ts` 新增 `WORKFLOW_READ_CONCURRENT_METHODS`（含 7 个 `v4/conversation/workflowRun*` 查询与 `v4/connection/flow`），跳过全局串行队列 `this.processing`；
  - 在 `packages/services/src/wcode-agent/wcodeAgentService.ts` 将上述 7 个只读查询显式传入 `{ invalidateConnectionOnTimeout: false }`，防止单次慢读误触 `WCodeAgentProcessManager` 的 180s 进程树击杀。
- **`ConversationTopicPublisher` 消除 $O(K^2)$**：
  - 在 `appendConversationSubscriberBuffer` 中改为增量累加新入队 delta 的粗估字节数，仅在 `flush` 时执行一次 `coalesceConversationDeltas` 与精确编码。
- **身份映射层定向快路径**：
  - `SourceServerWorkspaceIdentityMapper` 维护布尔计数器 `hasActiveRemap`（仅当存在 `canonical !== stable` 的真实映射条目时为 `true`；本地同值解析不置位）；
  - 当 `hasActiveRemap === false` 时，`SourceServerWorkspaceIdentityChannelServer` 直接透传原始 RPC 结果与 `TopicWireFrame`（0 组装、0 Zod 重检、0 深拷贝、0 重编码）；当存在远端工作区别名时仍走原有映射逻辑（并优化为仅改写包含身份的字段）。
- **分片编解码提速**：
  - `wire-binary.ts` 使用 256 项预计算 CRC32 查表与 `Buffer.from(..., "base64")` / 原生编解码；
  - `wire-codec.ts` 用固定信封常量开销直接算术计算分片字节预算，移除 20 步 `"A".repeat(~1MB)` 二分循环。
- **Server `/ws` 背压**：
  - 在 `packages/server/src/http.ts` 监控 `ws.bufferedAmount`：写入后超过 `1 MiB` 触发 `connectionScope.setTransportFlowState("saturated")`，轮询/排空跌破 `256 KiB` 触发 `"drained"`；`LoggingChannelServer` 常规成功 RPC 改记 `debug`（仅失败或超过慢阈值记 `warn`/`info`）。
- **前端 `rowContext` 解耦 + 通知 rAF 合并 + 虚拟化**：
  - `ConversationProjectionStore` 保持 `this.state = next` 同步更新，引入 `scheduleNotify(urgent: boolean)`：非紧急帧（如纯 `workflowRun.updated` 进度增量）合并到单个 `requestAnimationFrame`（若页面不可见则回退 `50ms` timer）统一触发 listeners；`editPresentation` / 用户交互 / `status` 切换 / 终态事件传 `urgent: true` 同步通知；
  - 新增 `useWorkflowRunSelector(store, selector)`，由 `WorkflowRunDigest`、`WorkflowRunSidePane`、`WorkflowActorSessionSidePane`、`ResumeWorkflowRun` 工具卡各自按 `runId` 订阅，彻底移出 `SessionPane` 的 `rowContext`；
  - 单回合 DWF 卡片超过 12 张时启用视口虚拟列表（复用项目已安装的 `@tanstack/react-virtual`）；`WorkflowRunDirectorySidePane` 与 `ConversationStatusPanel` 展开列表同步虚拟化并裁剪子代理头像上限（最多 6 + `+N`）。

---

## 3. 关键决策与替代方案权衡（Alternatives Considered）

| 决策点                    | 选定方案                                                                                                         | 被拒方案及拒绝理由（融合 Opus 5.5 复核意见）                                                                                                                                                       |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. `maxRuns` 扩展策略** | `maxActiveRuns = 128` + `maxTerminalRuns = 8` 状态感知淘汰 + 终态摘要裁剪 + 冷回放对齐                           | **拒绝「直接改成无上限」**：100+ 历史与活跃 run 全量明细叠加报告/产物预览会突破 16 MiB 逻辑帧上限；同时必须同步更新共享 Zod Schema，不能只在 CLI 单侧修改。                                        |
| **2. 沙箱替代方案**       | **每 run 独占 1 个 `worker_thread`**（独立 `maxOldGenerationSizeMb: 256`，可 `terminate()`），保留子进程降级开关 | **拒绝「多 run 共享一个 `node:vm` 池」**：`vm` 不是安全/内存隔离边界，单个脚本的异步死循环或 OOM 只能杀死整个 Worker，会连带干掉同池其他正在运行的 DWF。                                           |
| **3. 子代理冷启动优化**   | **保持首次派发懒创建 + 共享父会话只读 `WorkspaceContextSnapshot`**                                               | **拒绝「推迟 `AgentRuntime` 创建至 Governor 准入后」**：Governor 是按单次模型请求而非按 ask 准入的，推迟创建会破坏 UI 依赖的 `dispatched ⇒ session 已存在` 门禁（`workflowRunPanel.ts:458-462`）。 |
| **4. 前端帧合并方式**     | **同步 `setState` + 仅合并订阅者通知（rAF）**                                                                    | **拒绝「把 `applyFrame` / `setState` 本身延后到 rAF」**：`conversationProjectionStore.ts:545-562` 的 `editPresentation` 与 ACK 交接依赖状态立即落地，延迟应用会引入竞态错乱。                      |
| **5. 身份映射快路径判据** | **按 `hasActiveRemap`（存在 `canonical !== stable` 条目）直通**                                                  | **拒绝「按 `map.size === 0` 判空直通」**：`packages/services/src/node.ts:3660-3670` 会为每个已解析的本地工作区注册同值条目，导致 `size === 0` 几乎永不成立。                                       |
| **6. SQLite 写放大优化**  | **`PRAGMA synchronous = NORMAL` + 5–15ms 微批量事务 + 关键边界即时刷盘**                                         | **拒绝「全异步内存队列丢弃落盘顺序」**：DWF 的确定性重放以 Journal 为真相源，读前与关键状态边界必须同步刷盘确保因果序；同时在文档中明确 `NORMAL` 在极端系统掉电下与 `FULL` 的权衡。                |

---

## 4. 失败回写与降级边界

- **Worker 沙箱启动/运行异常**：捕获 `worker` 的 `error` / 非零 `exit` 事件，统一回写 `engine.stop("interrupted")`（附 stderr/错误栈），释放 `worker` 与 `MessagePort`，不遗留僵尸线程；用户可通过 `WCODE_DWF_SANDBOX_MODE=process` 一键回退子进程模式。
- **编译 Worker 崩溃**：自动重启编译 Worker 并在单次失败时回退主线程同步编译，不阻断 `CreateWorkflow`。
- **只读查询超时**：返回标准 RPC 超时错误并在详情侧栏显示可重试提示，绝不触发 `WCodeAgentProcessManager` 进程树回收。
- **`/ws` 背压持续饱和**：通知 `connectionScope.setTransportFlowState("saturated")`，依赖现有 `web-remote-replayable` 快照缺口恢复机制在恢复排空后平滑追平，不导致 `wcode-server` OOM。
