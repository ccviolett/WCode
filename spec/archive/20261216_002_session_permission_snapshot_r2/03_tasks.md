# 实施与验证

- [x] 先补会话许可、创建快照、撤销及隔离回归，再实现 CLI SQLite 读写和 PermissionService 装配。
- [x] 新根在首轮准入前按会话、授权、首条输入的顺序提交。永久清理时随会话删除，独立 fork 保留自身授权。
- [x] 直接审批、无条件授权、硬拒绝、写入失败、冷恢复、快照、跨连接撤销和幂等重试通过。
- [x] 首轮 4 项编译次数断言未观察 Worker。改用同步及异步分析共用的缓存未命中计数后，保留一次分析的断言并通过。

定向测试共 346 项通过。core 的 guarded-approval、create-workflow-permission、session-control/tools 共 178 项。bootstrap 的 cli-session-control/runtime、v4-native-session-mgmt、v4-cold-resume 共 166 项。CLI 撤销和 adapters 永久清理各 1 项。另用临时 SQLite 验证独立进程写入、恢复、构建版 CLI 撤销、再次检查工作流与父快照。未操作真实会话审批，未重启运行中的 Web 服务，也未实测异地主机。

contracts、core、adapters、bootstrap 和 CLI 构建、CLI tsc 及仓库类型和架构检查通过。根 Lint 484 条警告，CLI Lint 88 条警告，均无错误。CLI 打包有两处 import.meta 格式告警。
