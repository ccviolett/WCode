# 实施计划

| 顺序 | 文件范围 | 验证 | 可并行 |
|---|---|---|---|
| 1 | CLI tool spec、core/tests、bootstrap/tests | 先补工具和运行时回归 | 否 |
| 2 | session-control/contract、core/permission、tool | 工具 schema、单次批准和拒绝 | 否 |
| 3 | services/app-control、wcode-agent、shared、bootstrap | 可信派发、首轮与重试 | 否 |
| 4 | 仓库与 spec | pnpm typecheck、pnpm lint、pnpm architecture:check --changed、定向 vitest | 是 |

## 验收记录

- AC-001、AC-002 经 core 的 session-control/tools 和 guarded-approval 验证。工具拒绝注入，完全访问加 Hook allow 仍请求一次人工审批，拒绝与改写均不会创建。
- AC-003、AC-005 经 bootstrap 的 cli-session-control/runtime 和 v4-native-session-mgmt 验证。使用受控模型、SQLite 新根和 V4 命令夹具，核对模式、授权、准入、首发顺序以及重试复用。冷恢复隔离通过检查 PermissionService 实例生命周期和无存储写入路径确认。
- AC-004 在 App 执行端口以模拟 Agent 验证正常、仅模式、默认路径及拒绝客户端、异源、异工作区、缺快照。复核 Host 移除外部授权位并核对目标 CLI 能力。未连接真实远端或操作 Web 弹窗。
- 修正独立 CLI 旧夹具传入已删除的 cwd、未断言回执 requestId 的问题。未更改原端口目录绑定。
- 仓库 typecheck、lint、architecture:check --changed 及 CLI core、bootstrap 构建通过。Lint 484 条警告，0 错误。沿用既有授权与会话所有者，无需新增 Baseline。
- 定向回归 269 项通过（session-control 103、core 126、bootstrap 40）。
