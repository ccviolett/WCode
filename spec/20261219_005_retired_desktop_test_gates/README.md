# 005 · Web-only 工程测试边界

状态：已完成。

## 问题

仓库已裁剪为 Web 端和 CLI 运行时，但两个工程门禁仍引用已删除的 Desktop 文件。结果是无关的 Desktop 历史索引阻断当前 Web/CLI 的工程测试。

## 规则

- 删除只验证已移除 `packages/desktop` 产物的预装工具 catalog 测试，不恢复 Desktop 目录。
- 会话覆盖审计保留历史 Desktop 路径作为索引信息，但将其标记为退役路径，不读取文件、不把它计入当前缺失或无测试错误。
- 当前 CLI、Web、共享协议和工程脚本路径继续按原规则检查。其他不存在路径仍然报错。
- 规格文档明确说明历史路径和当前可执行测试边界，避免后续维护者误以为需要恢复 Desktop。

## 验收

1. `audit-conversation-session-case-coverage.mjs --check` 返回成功。
2. 工程测试全量通过，且不再尝试读取 `packages/desktop`。
3. 架构检查通过，删除的 Desktop catalog 测试不再进入工程测试集合。
