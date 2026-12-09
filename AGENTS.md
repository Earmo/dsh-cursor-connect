# 仓库守则（AGENTS.md）

给本仓库的贡献者和 AI 助手使用。工作前，若本机存在 `.agents/README.md`，按其中的任务入口读取本地协作规则。

## 一、隐私：硬约束

进了仓库或 npm 包的内容，发出去就收不回来。动手前先读[隐私说明](docs/PRIVACY.md)第六节，按其中的占位值、截图和提交前检查执行。

## 二、验证：改完要证明它是对的

- `pnpm run check`（类型检查 + 构建 + 测试）必须通过。本地通过不等于 CI 通过：CI 在 Ubuntu 和 Windows 上各跑一遍，路径分隔符、文件权限和子进程行为在两边不同。
- 修缺陷时先写一条会失败的测试，确认它失败，再修到通过。
- 测试不访问真实 Cursor 服务、不读真实凭据。`scripts/poc/` 是会调用真实 SDK 和 CLI 的历史实验，按需单独运行，不进 CI。

## 三、文档

- 中英文 README 一起改。`tests/readme-parity.spec.ts` 比对两份的章节结构、命令与配置键和链接，并点名检查成本与已知限制。
- 能力变化时同步 README 的已知限制和 `CHANGELOG.md`。变更日志记结论与依据（实测数字、试过但放弃的做法），不复述 diff。
- 架构取舍写进 `docs/adr/`，设计说明见 `docs/DESIGN.md`。

## 四、发布

- 选版本号、打包安装、推送版本或更新插件市场前，必须读取[版本发布与插件市场维护](docs/RELEASING.md)，重新核对公开版本和市场条目；本地版本号不能单独作为递增依据。
- 包内容由 `package.json` 的 `files` 决定，`tests/package-files.spec.ts` 用 `pnpm pack --dry-run` 核对：只允许 `lib/` 产物、包清单、`cordis.patch.yml` 和随包文档，`@cursor/sdk` 不能被打进 `lib/`，随包文档的相对链接必须指向包内文件。
- 安装验证只用 `pnpm pack` 打出的 tarball；目录链接安装不会拉取 SDK 的平台原生包。
- 提交、推送、打标签、安装到 DSH 和发布都须有维护者明确授权。`npm login` 与 `npm publish` 由维护者在自己的终端执行。公开发布前先确认 Cursor 服务条款。
