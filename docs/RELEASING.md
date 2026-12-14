# 版本发布与插件市场维护

适用：选择版本号、打包安装、推送源码、创建 Release 或更新插件市场。执行这些操作前必须读取本文并重新查询线上状态；文中的版本表是带日期的记录，不替代当次查询。

提交、推送、标签、发布与安装的权限以[仓库守则](../AGENTS.md)及当次请求为准。仅维护本文时，不执行这些操作。当前市场使用 GitHub Release 的预构建包；npm 发布另由维护者在自己的终端操作。

## 一、仓库与条目

| 用途 | 地址与分支 | 修改内容 |
| --- | --- | --- |
| 插件源码与 Release | [Earmo/dsh-cursor-connect](https://github.com/Earmo/dsh-cursor-connect)，`master` | 源码、包版本、发布标签、`.tgz` 和校验文件 |
| 维护者的市场 fork | [Earmo/awesome-dsh-plugin](https://github.com/Earmo/awesome-dsh-plugin)，`main` | 本插件的市场 YAML；推送后向公共市场提交 PR |
| 公共市场上游 | [awesome-dsh-plugin/awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)，`main` | PR 合并后生效的市场数据 |
| fork 中的插件条目 | [data/plugins/Earmo__dsh-cursor-connect.yml](https://github.com/Earmo/awesome-dsh-plugin/blob/main/data/plugins/Earmo__dsh-cursor-connect.yml) | `tarball` 指向要分发的 Release 附件 |
| 公共市场中的插件条目 | [data/plugins/Earmo__dsh-cursor-connect.yml](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/data/plugins/Earmo__dsh-cursor-connect.yml) | 合并后必须回读核对 |

包名为 `dsh-cursor-connect`。本地目录名可能为 `dsh-connect-cursor`，不能据此推断 GitHub 仓库名。GitHub 命令显式指定 `--repo`，API 使用完整仓库路径；Git 推送前核对 `git remote -v`。本地没有 remote 时仍能通过上述地址查版本，不能把缺少 remote 当作尚未发布。

## 二、版本状态记录

发布前核对日期：**2026-12-14（Asia/Singapore，UTC+8）**。下表记录准备 `1.2.0` 时的线上基线；后续发布状态以实际 Release、市场 PR 和交付记录为准。

| 位置 | 核对结果 |
| --- | --- |
| 公开 Release | [v1.1.11](https://github.com/Earmo/dsh-cursor-connect/releases/tag/v1.1.11)，发布于 2026-12-09 09:23:47 +08:00 |
| Release 对应提交 | `89875511540928f2e80dc77c2a22d827dd63d9ac` |
| fork `main` 市场条目 | `tarball` 指向 `v1.1.10`（`v1.1.11` 使用独立分支 `release-cursor-1-1-11` 提交 PR） |
| 公共市场条目 | `tarball` 指向 `v1.1.11` |
| 上一版市场 PR | [#21920](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/21920)，`Earmo:release-cursor-1-1-11` → `awesome-dsh-plugin:main`，已于 2026-12-10 00:20:34 +08:00 合并 |
| 本次待发布版本 | [package.json](../package.json) 与[更新日志](../CHANGELOG.md)为 `1.2.0`；当次查询未发现对应远端标签或 Release |

公开 `v1.1.10` 的预构建包：

- [dsh-cursor-connect-1.1.10.tgz](https://github.com/Earmo/dsh-cursor-connect/releases/download/v1.1.10/dsh-cursor-connect-1.1.10.tgz)
- SHA-256：`a78f751995b65e9b0d56c1d0c3d58fa50e21e638e041c4155028f5a866d13803`
- [配套 SHA-256 文件](https://github.com/Earmo/dsh-cursor-connect/releases/download/v1.1.10/dsh-cursor-connect-1.1.10.tgz.sha256)

### 已发生的重号问题

2026-12-07 曾仅根据落后的本地版本，将 ACP 续接修复打成 `1.1.10` 并安装；公开 `1.1.10` 当时已经存在，其内容是默认思考档位与调用身份隔离修复。本地同名包 SHA-256 为 `edaecde1611551766eb4bd7110c9dc9f2cbb9d69133ee53cc578e817135ada82`，与公开包不同。

2026-12-07 的文档维护将源码版本归入待发布 `1.1.11`，当时没有重新安装或修改线上 Release、市场。2026-12-09 起发布准备改从公开 `master` 提交建立独立工作树，按文件核对并合入新改动，保留已发布的依赖兼容修复和分发资源。本机此前安装的同号构建不能据版本字符串认定为公开发行包；后续交付要核对包哈希。旧本地包保留作恢复依据，不再作为新发行包上传。

## 三、版本预检

每次选版本和打包前，记录以下四项：公开 Release/标签、fork 条目、公共市场条目、本地包版本。下面是只读查询示例：

```powershell
git remote -v
gh api --paginate 'repos/Earmo/dsh-cursor-connect/releases?per_page=100' --jq '.[] | {tag_name,draft,prerelease}'
gh api --paginate 'repos/Earmo/dsh-cursor-connect/tags?per_page=100' --jq '.[].name'
gh api 'repos/Earmo/awesome-dsh-plugin/contents/data/plugins/Earmo__dsh-cursor-connect.yml?ref=main' -H 'Accept: application/vnd.github.raw'
gh api 'repos/awesome-dsh-plugin/awesome-dsh-plugin/contents/data/plugins/Earmo__dsh-cursor-connect.yml?ref=main' -H 'Accept: application/vnd.github.raw'
gh pr view 21305 --repo awesome-dsh-plugin/awesome-dsh-plugin --json state,mergedAt,headRefName,baseRefName,url
```

- 选择高于已有相关版本、且未被标签或 Release 占用的版本；同时检查草稿和预发布。不能只看本地清单、更新日志或 GitHub 的 `latest` 标记。
- 查询失败时先排查网络、认证或仓库地址；错误响应不能作为“版本未占用”的证据。
- 本地版本或历史与已发布标签不一致时，核对发布提交与当前差异，保留工作区已有改动；不能把落后的本地代码直接覆盖到已发布版本。
- 同一版本的已发布标签和附件保持不变。出现同号不同内容时选新版本，禁止通过强推标签或覆盖附件来消除差异。
- 更新 [package.json](../package.json) 和[更新日志](../CHANGELOG.md)，未发布的版本明确写“待发布”。新版本规则在下一次任务中仍要重新预检。

## 四、发布与市场更新顺序

以下是流程示意；所有写操作均以维护者授权为前提。

```mermaid
flowchart TD
  A[核对线上版本与操作授权] --> B[选取未占用版本并核对源码差异]
  B --> C[完整检查与目标提交的双平台 CI]
  C --> D[发布标签及 tgz 与 SHA-256 附件]
  D --> E[修改市场 YAML 并推送 fork]
  E --> F[更新既有 PR 或创建上游 PR]
  F --> G[合并后回读公共条目与市场数据]
```

### 1. 检查并生成唯一交付包

- 执行 `pnpm run check`，核对隐私、包内清单及文档链接；[CI](../.github/workflows/ci.yml)在 Ubuntu 和 Windows 上各运行一次。记录测试对应的提交，不能用旧提交的绿色结果代替。
- 明确本次提交范围，保留无关未提交改动。获得提交与推送授权后，将已验证变更推到插件仓库，等待该提交的双平台 CI 通过。
- 从同一待发布提交构建和打包，上传、安装验证使用同一份 tarball。示例中的版本先按第三节确定；输出目录使用尚未存在的新目录，保留以前的包。

```powershell
$Version = 'X.Y.Z' # 替换为当次预检通过的版本
$Out = ".scratch/delivery-$Version"
pnpm pack --pack-destination $Out
$Asset = "$Out/dsh-cursor-connect-$Version.tgz"
$Hash = (Get-FileHash $Asset -Algorithm SHA256).Hash.ToLowerInvariant()
"$Hash  dsh-cursor-connect-$Version.tgz" | Set-Content "$Asset.sha256" -Encoding ascii
```

检查 tarball 内的包名、版本、文件清单与源码一致，保存 SHA-256。安装仅使用打包产物，按当次授权和 DSH 的 `plugin_manager` 安装接口执行；安装成功不代表已经公开发布。

### 2. 推送标签并发布 Release

在插件仓库中核对 `origin` 确实指向 `Earmo/dsh-cursor-connect`。授权推送源码时使用已核对的分支，例如 `git push origin HEAD:master`，不强推。`$Commit` 应填写已通过检查和双平台 CI 的完整提交 SHA，`$Version` 沿用上一步；准备只描述本次版本的发布说明。

```powershell
# 以下均为写操作：获得标签与发布授权后执行。
git tag -a "v$Version" $Commit -m "release: 发布 $Version"
git push origin "refs/tags/v$Version"
gh release create "v$Version" $Asset "$Asset.sha256" --repo Earmo/dsh-cursor-connect --verify-tag --title "v$Version" --notes-file "$Out/release-notes.md"
```

`--verify-tag` 要求远端标签已存在，避免创建 Release 时自动给默认分支打标签。发布后回读 Release 的提交、附件地址、下载文件及 SHA-256，确认附件内版本相符；附件未就绪时不更新市场条目。CLI 参数依据 [gh release create](https://cli.github.com/manual/gh_release_create)。

### 3. 更新市场 fork

在 `Earmo/awesome-dsh-plugin` 的已核对分支中，只修改本插件的 [YAML 条目](https://github.com/Earmo/awesome-dsh-plugin/blob/main/data/plugins/Earmo__dsh-cursor-connect.yml) 的 `tarball`，例如：

```yaml
tarball: https://github.com/Earmo/dsh-cursor-connect/releases/download/vX.Y.Z/dsh-cursor-connect-X.Y.Z.tgz
```

- 保留 `url`、`name`、`category` 和中英文描述；能力确有变化时再同步描述。
- 版本由所选标签下的包清单读取，安装地址由 `tarball` 指定；新建 Release 不会自动替换这条固定地址。
- 市场的两个 README 由脚本生成。按[市场贡献指南](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/contributing.md)提交 YAML，避免夹带生成文档和其他插件的变更。
- 推送前再次核对工作目录、远端与 PR head；示例提交说明为 `chore(market): 更新 Earmo/dsh-cursor-connect 至 X.Y.Z`。此处推送目标是市场 fork。

### 4. 更新 PR 并确认公共市场

上一版 [#21920](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/21920) 与更早的 [#21305](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/21305) 均已合并，不能再用于新版本。执行时查询本插件适用的开放 PR：需要更新同一条目且 PR 仍开放时，修改原 head 分支并同步标题和说明，检查 PR 差异仅含本次目标；不要重复开 PR。

没有适用的开放 PR 时，在已推送且已核对的 head 分支上创建新 PR。下面是 head 为 `Earmo:main` 时的命令模板，实际分支不同时必须替换：

```powershell
gh pr create --repo awesome-dsh-plugin/awesome-dsh-plugin --base main --head Earmo:main --title "chore(market): 更新 Earmo/dsh-cursor-connect 至 $Version" --body "更新预构建包至 $Version；对应 Release 附件与 SHA-256 已核对。"
```

显式 `--head` 可避免 CLI 自动选择推送或 fork 目标，参数依据 [gh pr create](https://cli.github.com/manual/gh_pr_create)。PR 合并后回读公共市场 YAML，并检查使用该上游的市场数据是否已刷新。PR 仍开放时，只报告“fork 已更新，等待上游合并”。

## 五、交付记录

每次操作结束分别记录：

- 源码提交 SHA、包版本和验证结果；
- tarball SHA-256、Release 地址与发布状态；
- fork 提交、市场 PR 地址及合并状态；
- 公共市场条目实际指向的版本与核对时间；
- 如执行安装，记录目标 profile、安装来源及运行实例加载结果。

未执行的阶段写明“未执行”。更新第二节时保留核对日期，使“本地已安装”“Release 已发布”“fork 已推送”“公共市场已更新”各有独立证据。
