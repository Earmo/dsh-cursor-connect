---
status: accepted
---

# 内核走官方 @cursor/sdk，不逆向私有协议

Provider 路径用官方 `@cursor/sdk` 本地 agent（`tools: ["mcp"]`、`settingSources: []`）承载 Cursor 模型，工具由 DSH 经工具回交执行。该决定避免依赖 Cursor 私有接口及其协议变动，公开发布前仍需确认服务条款。调用使用用户选中的账号凭据或 API Key，具体额度归属与计费以 Cursor 官方规则为准；账号登录的后续设计见 [ADR-0004](0004-cursor-browser-login.md)。

## 候选方案

- **逆向私有协议**：可避免 agent 系统提示词叠加和工具回交复杂度，但增加私有接口维护及服务条款风险，未采用。
- **只做 `cursor_ask` 委派工具**：实现范围较小，但用户无法在 DSH 里直接选 Cursor 模型对话。立项时将其作为 Provider 不可行时的降级方案。

## 影响

- 初始计划以同轮工具续答、长等待取消及原生工具配置的 PoC 决定是否继续 Provider 实现。当前 Provider 和委派均已实现；早期实验范围与真实环境验收限制见[设计说明](../DESIGN.md)和 [README](../../README.md#已知限制)。旧闸门不作为当前任务清单。
- 依赖专有许可证 SDK 及其各平台原生二进制；SDK 调用集中在一个模块，以隔离 Beta 期接口变动。
- Cursor 的 harness 系统提示词叠加在 DSH 提示词之外；插件不使用按账号开放的 `systemPrompt` 选项。
