# 授权生命周期

CLI 的 SessionStore 在已有 local_setting 里按 session / sessionId / permission / CreateWorkflow 保存版本化工作区绑定。身份取 workspaceIdentity.trim() 或 workspacePath（缺省使用 workingDirectory）。单条 UPSERT 幂等，删除只匹配该会话。无 schema 迁移，不复制 session.permission。拒绝从日志回填。PermissionService 对工作流授权在判定时直接查此记录，其他工具继续使用内存规则。无存储测试宿主保留内存行为。

```mermaid
sequenceDiagram
 participant U as 用户
 participant P as PermissionService
 participant S as CLI SQLite
 participant R as 恢复后的执行器
 U->>P: 明确会话允许或同意带许可快照
 P->>S: 继承前复用运行时首发持久化，先创建目标会话行
 P->>S: 写入目标会话授权
 S-->>P: 提交后才准入
 R->>S: 检查工作流或构造快照时按身份读取
 S-->>R: 当前值，缺失或不匹配则不授予
 U->>S: wcode revoke-workflow-grant SESSION_ID
 R->>S: 下一次检查重新读取
```

撤销仅作用于执行命令的存储主机，原子删除幂等。已批准的创建快照仍以审批时冻结值为准。新授权和撤销依 SQLite 提交顺序生效。桌面连续流、Web 和手机重放继续走原审批及 owner 准入，回放不写许可。无新 UI、协议消息或自动批准路径。
