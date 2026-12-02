# 第三方声明（Third-Party Notices）

本文件记录本项目参考或借鉴的开源项目、它们的许可证，以及运行时依赖 `@cursor/sdk` 的许可条件。通用平台与构建依赖（`@deepseek-ai/*`、`react`、`typescript`、`tsdown`、`vitest` 等）的许可证随各自的 npm 包提供，不在本文件范围内。

## 一、参考项目

| 项目 | 仓库 | 参考内容 | 许可证 |
| --- | --- | --- | --- |
| dsh-connect-qoder | <https://github.com/dingminhua/dsh-connect-qoder> | 插件外壳与工程骨架：插件 id 约定、`dsm-*` 卡片外观、`settingsScope` 回写、模型标签槽的委托规则、回环 shim 的安全模型、模型目录的草稿与保存语义、发布工程、README 中英文一致性测试 | MIT，Copyright (c) 2026 LaoDing |
| dsh-connect-workbuddy | <https://github.com/dingminhua/dsh-connect-workbuddy> | 委派桥的设计：工具参数（如 `allow_unattended`）、频率闸门、目录挂载、`--edit` 命令语义、进度看板；`dsm-plugin-card` 卡片外壳样式 | MIT，Copyright (c) 2026 LaoDing |
| dsh-connect-trae | <https://github.com/dingminhua/dsh-connect-trae> | 宿主版本基线与 Node 版本要求；经上面两个项目转引的卡片外观 | MIT，Copyright (c) 2026 LaoDing |
| pi-cursor-sdk | <https://github.com/fitchmultz/pi-cursor-sdk> | 工具回交状态机（挂起、合并、恰好一次结算）、上下文指纹、重建 prompt 的形状、转写中旧图片的占位句 | MIT，Copyright (c) 2026 Mitch Fultz |

## 二、使用方式

- **复用的代码**：`src/client/styles.ts` 中共享的 `.dsm-plugin-card*` 卡片外壳样式来自插件家族，尺寸、圆角和主题变量保持一致。
- **独立实现**：回环 shim、MCP 桥、会话池、对话转写、委派运行器等模块按参考项目的设计与行为独立编写，没有复制其源码；`src/mcp-bridge.ts`、`src/session-pool.ts`、`src/transcript.ts`、`src/shim.ts` 的文件头注明了所参考的项目。
- **有意不移植的部分**：pi-cursor-sdk 替换全局 `setTimeout` 以延长 MCP 超时的补丁，原因见 `docs/adr/0002-no-global-timeout-patch.md`。
- 引入新的参考来源或复用其他项目的代码时，同步更新本文件，并在对应源文件头部注明来源。

## 三、`@cursor/sdk` 的许可证

`@cursor/sdk` 是本插件的运行时依赖（`~1.4.1`），由 Anysphere Inc. 发布，采用专有许可证：

> © Anysphere Inc. All rights reserved. Use is subject to Cursor's [Terms of Service](https://cursor.com/terms-of-service).

- 本插件的发布包**不包含** `@cursor/sdk` 的任何代码。构建时它被声明为外部依赖，安装插件时由包管理器从 npm 单独拉取，连同它的各平台原生包（如 `@cursor/sdk-win32-x64`）。
- 使用 SDK 即受 Cursor 服务条款约束。本插件的 MIT 许可只覆盖本项目自己的代码，不授予任何与 SDK 或 Cursor 服务相关的权利。
- 本插件只用官方 SDK 接入，不逆向 Cursor 的私有协议。

## 四、商标

Cursor 名称与标识归 Anysphere Inc. 所有。本项目仅在说明兼容关系时使用这些名称，不表示获得 Cursor 官方出品、背书或授权。

## 五、MIT 许可证原文

下列版权声明适用于上文标注为 MIT 的参考项目：

```text
Copyright (c) 2026 LaoDing
Copyright (c) 2026 Mitch Fultz
```

```text
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

本文件列入 `package.json` 的 `files` 白名单，随包分发。
