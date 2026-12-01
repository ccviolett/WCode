# 03 Tasks — DWF Concurrency Scale (Phase 0 + Phase 1)

## 1. 实施顺序总览

遵循「**数据结构/协议契约 → 核心逻辑 → 接口/传输 → 前端集成 → 回归与压测验证**」，先完整闭环 Phase 0（确保 20+ 并发立即可用、零回归），再推进 Phase 1（100 并发基础设施升级）。

```text
Phase 0（先收口并验证）
  ├── Track P0-A：协议与冷回放（shared + CLI journal/replay + actor tab 恢复）
  ├── Track P0-B：CLI 子代理止血（runner-debug 跳过 + 共享 WorkspaceContextSnapshot）  [可与 P0-A 并行]
  └── Track P0-C：Web 渲染解耦（rowContext 拆分 + rAF 通知合并 + Face 单例 IO + 目录防抖） [协议就绪后收口]

Phase 1（基于 Phase 0 基线并行展开）
  ├── Track P1-D：Worker 沙箱 + TS 编译缓存与异步 Worker
  ├── Track P1-E：Detached 投影懒建 + EventStore 回收 + SQLite 批量/去轮询
  ├── Track P1-F：CLI 读 RPC 旁路 + IdentityMapper 快路径 + 分片加速 + /ws 背压
  └── Track P1-G：前端单回合卡片 / 目录 / 弹窗虚拟化与 $O(N)$ 清理
```

---

## 2. 文件级任务拆分表

### Phase 0 任务清单

| 任务 ID   | 轨道 | 目标文件 / 目录                                                                                                                                                                                                                          | 具体变更                                                                                                                                                                                                                             | 对应 AC                | 可并行         |
| --------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------- | -------------- |
| **T-001** | P0-A | `packages/shared/src/wcode-protocol-v4/workflow-runs.ts`、`workflow-runs-reducer.ts`、`workflow-runs-caps.ts`                                                                                                                            | 新增 `maxActiveRuns = 128`、`maxTerminalRuns = 8`、`maxRuns = 136`；将淘汰逻辑改为状态感知 FIFO（永不淘汰活跃 run）；终态超预算时支持摘要化裁剪；同步更新 `workflowRunsStateSchema`                                                  | AC-001, AC-002         | 起步基线       |
| **T-002** | P0-A | `apps/wcode-cli/packages/adapters/src/storage/session-store/repositories/dwf-journal-reads.ts`、`bootstrap/src/app/dynamic-workflow-run-service.ts`                                                                                      | 新增 `listRunsForSessionReplay`（全部活跃 + 最近 `maxTerminalRuns` 终态），改造 `replayProgressForSession` 保证 `cold === live`；调高 `MAX_LIST_RUNS_LIMIT` 以覆盖 100+ 活跃 run                                                     | AC-003, AC-009         | 依赖 T-001     |
| **T-003** | P0-A | `packages/ui/src/app-shell/WorkflowActorSessionSidePane.tsx`、`workflowRunPanel.ts`、`components/workflow-graph/run-status.ts`                                                                                                           | 修复 `queued` 时提前打开的 actor tab 在 run 变化后卡死「尚未启动」；区分 `waiting(slot/backoff)` 与未开始提示文案                                                                                                                    | AC-003, UX-001, UX-002 | 依赖 T-001     |
| **T-004** | P0-B | `apps/wcode-cli/packages/adapters/src/model/runner-debug.ts`                                                                                                                                                                             | 对 `workflow_child` 默认跳过 `model-io-*.jsonl` 写入与同步轮转（支持 `WCODE_DEBUG_WORKFLOW_MODEL_IO=1` 显式开启）；为 `modelIOCompactionStates` 增加有界 LRU 上界                                                                    | AC-004                 | 与 P0-A 并行   |
| **T-005** | P0-B | `apps/wcode-cli/packages/bootstrap/src/app/create-app.ts`、`script-workflow-child-runtime.ts`、`core/src/runtime/methods/context.ts`                                                                                                     | 实现父会话 + `cwd` 维度带 TTL（30s）与 single-flight 去重的只读 `WorkspaceContextSnapshot`，透传给 `workflow_child` 复用 `envInfo`/`gitSnapshot`/技能与指令探测结果                                                                  | AC-005                 | 与 P0-A 并行   |
| **T-006** | P0-C | `packages/ui/src/v4/conversationProjectionStore.ts`                                                                                                                                                                                      | 新增 `scheduleNotify(urgent)`：保持 `setState` 与 `editPresentation`/ACK 同步执行，将非紧急进度通知合并至 rAF / 50ms 批窗                                                                                                            | AC-007                 | 与 P0-A/B 并行 |
| **T-007** | P0-C | `packages/ui/src/v4/SessionPane.tsx`、`ConversationWorkflowDigests.tsx`、`WorkflowRunDigest.tsx`、新建 `packages/ui/src/v4/useWorkflowRunSelector.ts`（或归入既有受管模块）                                                              | 将 `workflowRunByToolCallId` / `workflowRunByRunId` / `workflowRunPendingQuestionsByRunId` 移出 `rowContext`，改为按 `runId`/`toolCallId` 精确订阅；为 `WorkflowRunDigest` 与回调加 `React.memo` / 稳定引用                          | AC-006, UX-003         | 依赖 T-006     |
| **T-008** | P0-C | `packages/ui/src/components/workflow-timeline/WorkflowAgentFace.tsx`、`workflow-face-motion.ts`、`WorkflowTimelineFills.tsx`、`packages/ui/src/styles.css`、`hooks/useWorkflowRunJournalSummaries.ts`、`v4/workflowRunDirectoryModel.ts` | `WorkflowAgentFace` 加 `React.memo`、仅渲染当前表情 `<g>`、单例共享 IO/visibility/matchMedia；修复 `WorkflowTimelineFills` 无依赖 `useLayoutEffect` 与空 fills RO；`.wf-lamp-running` 改为合成层动画；目录查询防抖且不闪空、上限对齐 | AC-008, AC-009, UX-003 | 与 T-007 并行  |

### Phase 1 任务清单

| 任务 ID   | 轨道 | 目标文件 / 目录                                                                                                                                                                                                                                                                           | 具体变更                                                                                                                                                                                         | 对应 AC                 | 可并行           |
| --------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------- | ---------------- |
| **T-009** | P1-D | `apps/wcode-cli/packages/dynamic-workflow-runtime/src/harness.ts`、`worker-harness.ts`、`worker-entry.ts`、`bootstrap/src/app/dynamic-workflow-run-launch.ts`                                                                                                                             | 实现每 run 独占 `worker_thread` 沙箱执行器（`maxOldGenerationSizeMb: 256`、`MessagePort`、可 `terminate()`、免写 `.mjs`），保留 `WCODE_DWF_SANDBOX_MODE=process` 降级开关                        | AC-011                  | 与 P1-E/F/G 并行 |
| **T-010** | P1-D | `apps/wcode-cli/packages/dynamic-workflow/src/compiler/compile.ts`、`compiler-worker.ts`、`core/src/tool/handlers/workflow-script-analysis.ts`、`bootstrap/src/app/dynamic-workflow-run-compile.ts`                                                                                       | 模块级缓存 `TS_LIBS` + `FACADE_DTS` 的 `ts.SourceFile`；建立 SHA-256 跨阶段 LRU 编译/分析缓存；冷编译卸载至专用 `worker_thread`（含主线程回退）                                                  | AC-012                  | 与 P1-E/F/G 并行 |
| **T-011** | P1-E | `apps/wcode-cli/packages/bootstrap/src/wcode-protocol-v4/v4-gateway.ts`、`contracts/src/events/in-memory-session-event-store.ts`、`session-event-retention.ts`                                                                                                                            | 无订阅者 `workflow_child` detached 子会话按需懒建 publisher；`InMemorySessionEventStore` 对 `DynamicWorkflowRunProgress` 做有界保留并在 actor 终态宽限期后回收子会话内存                         | AC-013                  | 与 P1-D/F/G 并行 |
| **T-012** | P1-E | `apps/wcode-cli/packages/adapters/src/storage/session-store/migration-runner.ts`、`repositories/dwf-journal.ts`、`core/src/tool/executor/background-tasks.ts`、`bootstrap/src/app/dynamic-workflow-run-service.ts`                                                                        | 设置 `PRAGMA synchronous = NORMAL` + `cache_size = -32000`；`SqliteDwfJournalStore` 缓存预编译语句 + 5–15ms 微批量事务（读前与关键事件即时 flush）；用事件订阅替代 1s 轮询                       | AC-014                  | 与 P1-D/F/G 并行 |
| **T-013** | P1-F | `apps/wcode-cli/packages/bootstrap/src/wcode-protocol/transport.ts`、`wcode-protocol-v4/conversation-topic-publisher.ts`、`packages/services/src/wcode-agent/wcodeAgentService.ts`                                                                                                        | 7 个只读工作流查询与 `v4/connection/flow` 旁路 `this.processing`；只读查询标 `invalidateConnectionOnTimeout: false`；`ConversationTopicPublisher` 改为增量字节估算 + flush 单次 `coalesce`       | AC-015                  | 与 P1-D/E/G 并行 |
| **T-014** | P1-F | `packages/services/src/source-server-workspace/sourceServerWorkspaceIdentityChannelServer.ts`、`sourceServerWorkspaceIdentityMapper.ts`、`packages/shared/src/wcode-protocol-v4/wire-binary.ts`、`wire-codec.ts`、`packages/server/src/http.ts`、`packages/rpc/src/logging-middleware.ts` | 按 `hasActiveRemap`（`canonical !== stable`）实现零深拷贝直通快路径；查表 CRC32 + 原生 Base64 + 算术分片预算；`/ws` `bufferedAmount` 高低水位接线 `setTransportFlowState`；常规成功 RPC 日志降级 | AC-016, AC-017, INT-004 | 与 P1-D/E/G 并行 |
| **T-015** | P1-G | `packages/ui/src/v4/ConversationWorkflowDigests.tsx`、`WorkflowRunDirectorySidePane.tsx`、`ConversationStatusPanel.tsx`、`conversationStatusPanelModel.ts`                                                                                                                                | 单回合 > 12 张 DWF 卡片、目录侧栏与活动弹窗接入 `@tanstack/react-virtual` 虚拟化；裁剪子代理头像展示上限（6 + `+N`）；消除 `.find()`/`.includes()` 与全量排序                                    | AC-010, UX-003, UX-004  | 与 P1-D/E/F 并行 |
| **T-016** | 验证 | `apps/wcode-cli` 测试套件 + 压测脚本（放 scratch，不污染仓库）                                                                                                                                                                                                                            | 补齐所有单元/属性/回归测试，执行单会话 20 & 100 并发合成压测与双链路验证，逐条核验并勾选 `01_requirements.md` 全部 AC                                                                            | INT-001 ~ INT-004       | 收口阶段         |

---

## 3. 验证命令清单

```bash
# 1. 类型检查与全量 Lint（含 React Hooks exhaustive-deps / rules-of-hooks 人工逐条复核）
pnpm typecheck
pnpm lint

# 2. 架构与工程门禁
pnpm architecture:check --changed
pnpm run docs:stale-phrases:check
pnpm run db:schema:check
pnpm run test:architecture

# 3. CLI / DWF / 协议 / SQLite 回归测试（按目标包实际入口执行）
pnpm --dir apps/wcode-cli --filter @wcode/dynamic-workflow test
pnpm --dir apps/wcode-cli --filter @wcode/dynamic-workflow-runtime test
pnpm --dir apps/wcode-cli --filter @wcode/bootstrap test
pnpm --dir apps/wcode-cli --filter @wcode/adapters test

# 4. Web + Server 构建冒烟与 100 并发运行时验证
pnpm --filter @wcode/server build
pnpm --filter @wcode/web build
```

---

## 4. 可并行执行说明

- **模块边界清晰，无文件冲突**：
  - Phase 0 中 `P0-A`（`packages/shared` + `dwf-journal-reads`）、`P0-B`（`runner-debug` + `context` 快照）与 `P0-C`（`packages/ui`）三轨可在 `T-001` 定稿常量/Schema 后并行推进；
  - Phase 1 中 `P1-D`（`dynamic-workflow` / `dynamic-workflow-runtime`）、`P1-E`（`v4-gateway` / `dwf-journal` / `background-tasks`）、`P1-F`（`packages/services` / `packages/server` / `packages/rpc`）与 `P1-G`（`packages/ui`）四轨几乎零重叠文件，可通过 Swarm 或多工作区高效并行实施与独立验收。
- **架构托管规则提醒**：若新建源码文件（如 `useWorkflowRunSelector.ts`、`worker-harness.ts`、`compiler-worker.ts`）所在目录尚未纳入 `architecture-policy.yaml` 的受管模块，须先核对 `architecture-policy.yaml` 或运行 `pnpm architecture:adopt`，确保 `architecture:check --changed` 0 新增违规。
