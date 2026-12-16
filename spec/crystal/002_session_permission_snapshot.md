# 002 — Session Permission Snapshot

> 2026-12-16 · [归档规格](../archive/20261216_002_session_permission_snapshot/README.md)

## 触发原因

主控已获工作流会话授权，用户希望一次确认后让独立新根立刻工作。
普通创建仍需维持原有默认模式与授权隔离。

## 做了什么

- CreateSession 增加可选 inheritPermissions，默认关闭。
- 父执行器在单次确认前读取权限模式和 CreateWorkflow 会话允许。
- App 与 CLI 在子会话首轮准入前安装批准的快照。
- 缺少工作流授权时保留常规询问，不产生新许可。

## 关键决策

| 决策 | 选择 | 理由 |
|------|------|------|
| 授权来源 | 执行器读取，模型只提请求 | 防止自报许可 |
| 审批 | user-once | 完全访问和 Hook 都不能代答 |
| 范围 | 同源同工作区 | 避免跨远端和跨项目扩权 |
| 生命周期 | 一次复制，工作流规则只在内存中 | 无长期授权和同步负担 |
| 失败 | 严格拒绝配置降级 | 避免首轮按错误权限执行 |

## 变更范围

| 目录 | 变更说明 |
|------|---------|
| apps/wcode-cli/packages/core | 单次确认和工具上下文 |
| apps/wcode-cli/packages/bootstrap | CLI 根、能力握手与 V4 首发 |
| packages/session-control、shared | 工具与可信端口、运行时协议 |
| packages/services | 来源校验和可信连接派发 |

## 依赖关系

- 沿用 PermissionService、CommandInbox 和既有创建回执。
- 会话沟通复用 SendToSession。来源是父会话，采纳和记录由子面板决定。
- 面板协议和工作流调度器无需进入 WCode 会话层。
