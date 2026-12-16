# 设计

## 所有者和时序
```mermaid
sequenceDiagram
 participant P as 父执行器及 PermissionService
 participant U as 用户
 participant H as App Host 或 CLI 根管理器
 participant C as 新根运行时
 P->>P: 校验模式和拒绝规则，读取内存授权
 P->>U: 展示本次权限范围
 U-->>P: 仅允许此次或拒绝
 P->>H: 已批准快照与原请求身份
 H->>H: 核验绑定、工作区、能力和回执
 H->>C: 创建独立根，设置模式和可选会话规则
 C->>C: 接纳首条输入
 C-->>H: 创建与首发结果
 H-->>P: 沿用现有回执
```

## 接口和边界
工具只请求 inheritPermissions。可信端口附加 permissionSnapshot，包含 mode（build、edit、guarded、yolo）与 workflow（布尔值）。用户确认的是弹窗时冻结的值。执行器通过 user-once 阻止自动批准和持久化。App 复验根会话、sourceServerId 与 workspaceIdentity（本地缺省回退 workspacePath），沿用远端路由与 owner fence。V4 仅由可信连接装配工作流位，实际 CLI 握手必须支持。CLI 管理器沿用进程内绑定。

## 失败与取舍
阻断不受支持的模式和未批准输入。配置失败沿用严格模式的清理路径。先前创建由原命令身份和回执裁决，禁止新建补偿。仅新根初始化时调用现有会话规则接口，不在持久化或恢复入口重放。持续同步需要跨会话撤权和生命周期管理，本次不引入。无新 UI、存储或基线迁移。

## 创建后的会话通信

父会话通过已有 SendToSession(sessionId, prompt) 传递人类原话或自身线索。App 在 sendText.source 中标记来源会话，忙时由目标排队。来源会话标识不能证明转述内容是用户授权。遇到不确定结果使用原 requestId 作为 retryOf 对账，不凭超时再次发新消息。接收不表示采纳。

父面板只发送文本。子面板自己决定如何理解、使用、更新记录及回传事实。此分工由面板协议表达，WCode 没有新增消息类型、自动转发或面板写入路径。
