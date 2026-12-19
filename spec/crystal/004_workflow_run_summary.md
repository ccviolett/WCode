# 004 · 工作流历史摘要长度边界

[规格与验收](../archive/20261218_004_workflow_run_summary/)

## 现象

V4 对整个 runs 数组执行严格校验。
超长 failureMessage 曾导致同一页的正常记录也无法读取。
读取失败不能推断会话是否空闲。

## 数据边界

- journal 保存原始错误。
- listRunsForSession 保持原有运行态合成规则。
- ConversationV4Gateway.workflowRuns 负责构造有界响应。
- 共享协议的 WORKFLOW_RUN_FAILURE_MESSAGE_MAX_LENGTH 同时约束构造与校验。
- 既有数据在查询时生效，无需历史迁移。

## 规则

- 上限为 2048 个 UTF-16 码元。
- 边界内原样返回。
- 超限保留前缀，避免切开代理对。
- 名称、错误码、状态和可恢复性保持原约束。
- 无效状态仍须拒绝。

## 回归入口

- bootstrap/tests/v4-native-interaction-background.test.ts 覆盖整页响应。
- bootstrap/tests/dynamic-workflow-run-service.test.ts 覆盖运行摘要。
- 同页保留正常记录和超长失败记录，检查输入未被改写。
- 核对 2048、2049、5000 和 emoji 跨界情形。
