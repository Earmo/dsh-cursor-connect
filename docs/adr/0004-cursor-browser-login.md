---
status: accepted
---

# 使用官方 SDK 登录并按 DSH profile 保存凭据

采用 `Cursor.auth.login()` 让用户在浏览器完成授权。SDK 签发用户 API Key，先保存到内存。插件只提交仍有效的登录结果，将凭据与所选认证方式写入当前 DSH profile 的同一条记录。API Key 模式继续沿用设置、环境变量、旧保管库的取用顺序。

- 使用宿主已认证的本机浏览器会话。登录链接只返回给持有本次操作凭证的设置页，插件只接受 Cursor 官网的 HTTPS 登录地址。
- 按 profile 原子替换记录。提交期间用独占文件串行化，登录提交检查开始时的修订，避免另一个宿主或独立 CLI 退出后恢复旧登录。
- 模型目录、对话与委派使用明确选中的凭据。身份变更会取消进程内运行及挂起调用，释放旧 agent 和目录，拒绝旧结果写回。跨进程变更通过读取与定时复核发现。
- 退出只清除本插件的本地登录凭据，保留认证方式。远端撤销在 Cursor Dashboard 执行。

使用 SDK 的默认共享登录文件会让不同 DSH profile 共享凭据和退出操作。直接复用 Cursor 桌面端或 CLI 登录也无法给现有 SDK 调用提供有文档支持的认证接口，两种做法均未采用。[SDK 认证文档](https://cursor.com/docs/sdk/typescript#cursorauth)

存储、文件保护和对外数据边界见[隐私说明](../PRIVACY.md)。
