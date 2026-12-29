# DSH Cursor Connect

[English](README.en.md)

DeepSeek Harness（DSH）插件：使用 Cursor 账号登录或 API Key，经官方 `@cursor/sdk` 把 Cursor 模型接入 DSH。插件不逆向 Cursor 的私有协议，也不读取 Cursor 桌面端或 CLI 的本地登录凭据。所有调用都计入你自己的 Cursor 订阅额度。

可从 [GitHub Releases](https://github.com/Earmo/dsh-cursor-connect/releases) 下载预构建包安装，也可从源码打包。当前尚未发布到 npm。

## 功能概览

- **Provider 路径**：Cursor 模型出现在 DSH 的模型选择器里（provider `cursor`），正文和思考内容流式输出。模型发起的工具调用交回 DSH 执行，照常经过 DSH 的审批；Cursor 自带的读写、shell 等原生工具不可用。
- **设置卡片**：使用 Cursor 账号登录或录入 API Key，探测连通性、管理模型（启用、上下文档位、思考档位、其他声明参数、Max 模式、图片输入）。
- **命令行诊断**：`doctor`、`status`、`logout`、`logout-browser`。

## 效果预览

### 设置页

![Cursor 设置页：认证方式与模型目录](docs/image/setting.png)

### 对话效果

![Cursor 模型对话与图片输入示例](docs/image/chat.png)

## 工作原理

### Provider 路径

DSH 用 OpenAI completions 协议访问插件在 `127.0.0.1` 上开的回环端点。插件用 SDK 创建本地 Cursor agent，只开放 `mcp`，不加载本地设置（`settingSources: []`）。可直接调用的工具加上 `dsh__` 前缀。宿主标为 `deferLoading` 的工具通过按需入口 `mcp_execute_tool` 调用。

插件以 `finish_reason: tool_calls` 将调用交给 DSH 审批和执行。初始工具清单包含 `pwsh`、`bash` 或 `mcp_execute_tool` 时，插件通过 SDK 的 `customTools` 回调等待结果，最长 10 分钟。其他清单及运行中新增或改动的工具使用独立的 `127.0.0.1` HTTP MCP 服务，默认等待 55 秒。并行调用按最早到期的挂起请求计算等待上限。两种方式都按调用编号交回文本和支持的图片。点击标题栏的「停止生成」会结束挂起调用并取消本轮运行。超过等待上限或连接断开时，原会话可凭有效恢复记录在同一身份下继续，不影响其他会话。插件不修改宿主的全局定时器。

满足条件时，多轮对话复用同一个 Cursor agent，只发送新增的用户消息（要求模型、凭据与参数未变，前序历史含已有助手正文从开头匹配，且末尾仅新增一条用户消息）。系统提示词、历史、分支或压缩摘要、模型、凭据或参数变化时，以及连续完成 20 次增量发送之后，会从当前对话重建并按上下文预算裁剪旧回合。细节见[设计说明](docs/DESIGN.md)。

卸载插件时，即使凭据还没返回，也会结束正在等待的对话连接。宿主已接收的凭据写入继续按队列执行。

## 安装

### 环境要求

- 开发与本地回归使用 DSH `0.4.0-rc.1`，保留对 `0.3.0-rc.1`、`0.2.2-rc.3` 和 `0.2.2-rc.5` 的支持。完整范围见 `package.json` 的 `engines.dsh`。
- 插件和独立 CLI 要求 Node.js `^22.19.0 || >=24`。运行 DSH `0.4.0-rc.1` 需满足宿主的 `^24.22.3 || >=26.13.1`，桌面版已内置 Node.js。
- pnpm `10.33.2`。仓库通过 `useNodeVersion` 为开发脚本指定 Node.js `24.22.3`，首次运行需要下载或预先缓存该版本。系统默认版本和插件的运行时依赖不变。

### 从 Release 安装（推荐）

```sh
dsh plugin --profile <profile> add https://github.com/Earmo/dsh-cursor-connect/releases/download/v1.3.1/dsh-cursor-connect-1.3.1.tgz
```

安装完成后重启对应 profile 的 DSH 进程。预构建包已包含插件产物，Cursor SDK 及其平台原生包由包管理器安装。

### 从源码打包安装

```sh
pnpm install
pnpm run check
pnpm pack
dsh plugin --profile <profile> add ./dsh-cursor-connect-<version>.tgz
```

装完重启该 profile 的 DSH 进程。

必须安装打包出的 `.tgz`，不要把源码目录直接交给 `dsh plugin add`：目录会被记成链接，安装器不拉取传递依赖，SDK 的平台原生包（Windows 上是 `@cursor/sdk-win32-x64`）就不会出现。

### 验证安装

- 打开 DSH 设置，左侧导航里应出现 **Cursor** 分区，卡片显示 SDK 版本。
- 在 profile 目录里运行 `pnpm exec dsh-cursor-connect doctor --profile <profile>`，并使用该实例对应的 `DSH_HOME`，确认 SDK、当前认证、MCP 回环端口和 Cursor CLI 的状态。

## 配置

### Cursor 账号

在 DSH 的 Cursor 设置中选择「使用 Cursor 账号」，再点击「登录 Cursor 账号」，打开授权页并完成登录。Cursor SDK 为当前 profile 自动签发凭据。模型目录可用后，按需勾选模型并在 DSH 中使用。账号登录需要本机 DSH 的 profile 服务和已认证的浏览器或桌面会话。仅有 DSH API 会话无法登录或查看已保存的 Key。

登录成功后切换为账号模式，环境变量和已保存的 API Key 继续保留。选择「API Key」可切回原模式。退出或到期后仍保留账号模式，不会自动回退到 API Key，可重新登录。

认证身份变化会取消原有对话和挂起工具，并撤销旧工具结果的恢复记录；单独迟到的旧回合结果不会使用新身份续答。

### API Key

在 API Key 模式下，到 [Cursor Dashboard](https://cursor.com/dashboard) 生成 API Key。Key 的来源按以下顺序生效：

1. 设置卡片里填写的 Key（配置项 `apiKey`，标记为 secret）。保存时同时写入本地保管库，清除时一并删除。
2. 环境变量 `CURSOR_API_KEY`，适合无界面或脚本场景。
3. 本地保管库 `$DSH_HOME/.cursor-connect.json`（未设置 `DSH_HOME` 时为 `~/.dsh/.cursor-connect.json`）。写入时把权限收成 0600；Windows 上这只影响只读位，文件保护依赖用户目录本身的访问控制。

保管库无法解析、版本不受支持或 Key 字段无效时，会忽略该来源。设置和环境变量仍按上述顺序生效；两者都没有 Key 时，状态和对话会提示未配置。

当生效来源为插件设置或本地保管库时，打开设置默认显示已保存 Key 的掩码。状态区显示生效 Key 的来源和指纹（由 Key 派生的短哈希）。点击查看、复制或编辑时才读取插件设置或保管库中已保存的 Key（不读取环境变量中的 Key）。「探测」会用 Key 列一次模型，Key 无效时提示「Key 无效」，不显示 SDK 的原始错误。
探测请求失败或响应无效时，卡片会提示无法确认连通状态。再次探测成功后会显示新的结果。
清除请求在 5 秒内未收到确认时，卡片会重新查询当前状态，不自动重复清除；读不到则标为未知。
浏览器超时不取消宿主已接收的写入。宿主写入迟迟未结束时，重载插件仍保留写入顺序；宿主恢复或重启后，先核对当前 Key 状态。
更换生效 Key 会取消旧身份的调用，包括尚未开始发送的已准备调用；重复保存同一 Key 不取消对话。

### 模型目录

- 「刷新」从 SDK 拉取你的账号当前可用的模型。还没保存过勾选时，仅自动启用目录中 id 为 `default` 的模型；若账号目录里没有该 id，选择器为空。保存后以勾选为准（保存空选同样得到空选择器）；路由类的 `auto` 不进目录。勾选在保存之前都是草稿。
- 上下文档位、思考档位和 `fast` 等其他参数只提供 SDK 为该模型声明过的取值；当默认变体缺少可解析的上下文声明时，插件按 200k 作为回退窗口工作。
- Max 模式按模型开关，默认关闭。关闭时不显示也不发送只属于 Max 变体的取值。
- 思考档位随当前上下文、Max 状态和其他参数更新。思考档仅由变体声明时，组合中同样来自变体的取值须匹配同一个变体。独立声明的取值仍按其声明和 Max 限制提供。
- 切换参数后，卡片会把失效的思考档位恢复为草稿中的「跟随默认」。默认档不可用时采用当前组合的首个可用档位。不适用的变体附加默认值可省略，显式选择仍参与校验。保存和对话都会拒绝未声明的显式思考组合。Max 关闭时，已启用模型显式选用的仅限 Max 的上下文或其他参数值也会被拒绝。
- 保存的思考档位会作为该模型的默认值提供给 DSH；会话及宿主继承默认均未指定档位时，选择器显示对应档位，发送时使用同一默认值。会话内手动选择优先，包括显式关闭思考。卡片选「跟随默认」时采用默认变体的可用档位，无法采用时选当前组合的首个可用档位。
- 图片输入只对实测核对表里的模型默认开启；核对表目前为空，所以默认都不开。你可以按模型手动开启，这个选择在目录刷新后保持不变。

## 使用

### 在模型选择器里对话

在设置卡片里勾选并保存模型后，到模型选择器选中提供方为 Cursor 的模型直接对话。不同选择器可能将提供方显示为分组、文字或标签。中途停止生成会取消 Cursor 端的运行。

DSH 底栏按步骤更新生成速率、Token、缓存命中率和上下文占用。输入包含 Cursor 内置系统提示词和缓存读取，输出包含推理 Token。同一步发生多次模型调用时，底栏按末次调用的分项计算。每一步都有用量样本时，回合详情会显示完整总数。仅含工具调用的步骤可能缺少样本，此时 DSH 可能不显示回合详情。

### 委派已停用

Cursor CLI 委派已停用：设置和进度区域已隐藏，`/cursor` 命令与 `cursor_ask` 工具不再注册。旧的 `delegation`、`delegationDefaultDir` 和 `delegationAllowedDirs` 配置仅为升级与回退保留，修改这些值也不会启用委派。使用模型选择器里的 Cursor 模型继续对话。

## 计费与开销

### 计费

Provider 路径使用当前选中的凭据调用 Cursor，模型调用由你自己的 Cursor 订阅承担，具体额度归属与 Max 模式计费以 Cursor 官方规则为准。插件只服务本机单个用户，不做账号池或转发。

### Cursor 内置提示词的开销

SDK 的本地 agent 会在你的消息之外附带 Cursor 自己的系统提示词，这部分无法去除。PoC 用固定短句 `Reply with exactly: pong`（24 个字符）实测：

| 模型 | 输入 token | 其中缓存读取 | 首个思考 | 首个正文 |
| --- | --- | --- | --- | --- |
| `composer-2.5` | 5045 | 384 | 2420 ms | 2842 ms |
| `composer-2` | 5048 | 384 | 1899 ms | 2173 ms |

测试环境为 DSH `0.2.2-rc.3`、Node v24.15.0、Windows、`@cursor/sdk` 1.4.1。在这组 PoC 中，两次新建 agent 各自的总输入约为 5,000 token，首段正文约在 2–3 秒出现（现有记录未扣除同条件基线，因此未单独剥离固定额外开销）。实际输入量和等待时间取决于模型及请求；会话复用只发送增量，可以避免每轮都重发历史；接近一分钟的工具审批和上下文变化会触发从当前对话重建并发送纳入预算的历史。

## 命令行诊断

在已安装本插件的 profile 目录里运行。工作目录只影响命令解析；读取账号认证仍需显式传入 `--profile`：

```sh
pnpm exec dsh-cursor-connect doctor
pnpm exec dsh-cursor-connect status
pnpm exec dsh-cursor-connect logout
pnpm exec dsh-cursor-connect doctor --json
pnpm exec dsh-cursor-connect status --profile <profile>
pnpm exec dsh-cursor-connect doctor --profile <profile>
pnpm exec dsh-cursor-connect logout-browser --profile <profile>
```

- `doctor`：检查 SDK 版本、凭据状态、MCP 回环端口能否监听，以及能否找到 Cursor CLI。配置了凭据时会用真实 SDK 列一次模型。端口检查会短暂监听 `127.0.0.1` 上由系统分配的端口，无需 Key。JSON 字段 `mcpPortAvailable` 表示监听结果，`exitCode` 表示命令退出码。退出码为 `0` 表示回环监听成功且指定 profile 的认证记录无存储错误；回环监听失败或认证记录处于 `storage-error` 时退出码为 `1`。Key 缺失或无效、SDK 探测失败、找不到 Cursor CLI 本身不决定退出码，需分别查看各项诊断结果。
- `status`：只读取当前状态（不调用 SDK）；API Key 模式下显示生效 Key 的来源、掩码和指纹。
- `logout`：清除本地保管库里的 Key。
- `logout-browser`：退出指定 profile 的本地账号登录。
- `--profile`：让 `status` 和 `doctor` 读取对应 profile 的认证方式、账号登录状态，以及可用时的账号与到期时间。
- `--json`：机器可读输出。

命令行进程看不到宿主的设置服务。省略 `--profile` 时只读取环境变量和本地保管库；指定 profile 后，按该 profile 保存的认证方式取用凭据。API Key 模式显示的来源仍可能与设置卡片不同。`logout` 不清除环境变量或设置里的 Key；`logout-browser` 必须指定 profile，清除其账号凭据并保留认证方式。账号模式需要使用实际 profile 名称和对应的 `DSH_HOME`。

## 安全与隐私

- 对话端点只接受 Host 为 `127.0.0.1`、来自回环地址、带进程内令牌的 JSON 请求，令牌用常量时间比对，请求体有上限。
- 工具回交的 MCP 服务只监听 `127.0.0.1` 随机端口，路径里带随机令牌，每一轮运行还有自己的随机路径。
- 对话和 MCP 的 POST 请求均要求 `Content-Type: application/json`，可带合法参数。
- 命令行参数、日志、诊断输出和普通状态接口均不包含明文 Key。保管库与账号登录记录都是本机明文 JSON，使用文件权限保护。
- 插件不修改宿主进程的全局对象，不读写其他插件的状态。
- 你的对话内容、DSH 系统提示词、工具结果和图片会发给 Cursor 处理，适用 Cursor 自己的隐私政策。

完整说明见[隐私说明](docs/PRIVACY.md)。

## 已知限制

- 插件在工具审批期间保留标题栏的停止按钮。已用 DSH `0.4.0-rc.1` 的宿主模块和模拟 Cursor 验证审批、停止、续答与计量；设置卡片和模型标签通过 React `19.3.1` 组件测试。DSH `0.3.0-rc.1` 桌面端曾完成安装与设置页复核。`0.4.0-rc.1` 的桌面端安装、Web 界面和真实工具审批交互仍需分别验收。
- Cursor 胶囊通过模型目录的 `badge` 字段提供。其他插件先渲染标签时，需要读取该字段或委托给 Cursor 渲染器；两者都不支持时仍可能只显示名称。插件保留原有槽位优先级，其他 provider 的模型标签兼容性需要分别验收。
- 识别到模型提供商明确的内容拒绝时，插件显示映射后的固定提示，并按不可重试请求错误处理。上游收到的内容包括 DSH 系统提示词、技能、历史和工具上下文，不能仅从最后一句用户输入判断拦截原因；插件不会绕过提供商的内容限制。
- 模型目录可见不代表当前地区可以使用。SDK 明确报告模型提供商不支持当前地区时，DSH 失败消息显示原句 `This model provider is not supported in your region.`，不附带 HTTP/JSON 包装。协议仍在流开始前使用 HTTP 400，流开始后在 SSE 结束原因中携带 400，避免 DSH 按服务器故障重试；不透传完整 SDK 异常，也不解除 Cursor 的模型访问限制。
- 使用 Proxifier 这类[按应用匹配的代理](https://www.proxifier.com/docs/win-v4/rules.html)时，需要匹配实际运行插件的 DSH 宿主进程，不能只匹配 Cursor 桌面进程。独立命令行则按其 Node 启动进程匹配。本地回环通信应保持直连；插件不自动修改系统或其他应用的代理设置。
- `doctor` 的端口检查只验证命令行进程能否监听回环端口，无法验证 DSH 和 Cursor 之间的实际工具回交。
- 委派已停用。真实使用仍出现「无法确认 Cursor 委派的模型轮次」，此前的 CLI 替身测试不足以证明真实委派可用；本版本撤下全部入口，旧启用值不会恢复功能。
- 图片核对表还没有实测样本，所有模型默认不开放图片输入。插件接收可解析的内联图片，拒绝 HTTP(S) 图片 URL；较早的用户图片不随重建重发。工具图片回交已通过实际适配器的本地回环测试，包括助手无正文或仅有空白时在原运行续答；真实模型识图仍未验证。
- Cursor 内置的系统提示词无法去除，每次新建或重建 agent 都会附带这部分输入。
- DSH 在工具结果后追加时间、运行环境或后台任务通知时，插件会核对来源和正文，将通知随完整的工具结果交回原运行。真实用户输入、未知来源和压缩摘要仍会触发重建。模型本身仍可能重复调用工具。
- 底栏在步骤结束时刷新。SDK 在工具返回后才提供的用量会在后续步骤显示。没有样本时保留已有读数，首次上报前相应读数为空。速率还需要 DSH 记录到有效的解码时长。插件不按文本长度估算用量，也不改写旧会话。已开始的 SSE 出错时，错误结束帧只报告已收到且尚未报告的用量。
- 在原版 DSH `0.3.0-rc.5` 中，同一步的多次调用明细与合计相符时，`totalTokens` 保留本步总数。输入、输出、缓存读取和推理分项取末次调用，避免上下文虚高和提前压缩。底栏会少计同一步中较早的调用，速率和缓存命中率也会受影响。明细不全时仍按合计估算，占用可能偏高。计量与 `stop` 结束判断分开，Cursor 明确报告超限时仍由 DSH 处理。
- 已结束的响应无法补记迟到的推理明细。工具回交结束后迟到的缓存读取也无法补记到原响应。续答没有新增输入时，迟到的缓存读取不会计入续答。按时到达的推理明细已在 DSH `0.2.2-rc.3` 搭配 pi-ai `1.3.0`、DSH `0.3.0-rc.1` 搭配 pi-ai `1.9.0`、DSH `0.4.0-rc.1` 搭配 pi-ai `1.11.0` 的本地用量事件测试中验证。
- Cursor SDK 报告 `connection_stalled` 时，插件将其归为超时。工具结果已交回、续答尚未开始输出时，DSH 可以按重试策略用同一会话、同一身份下的已有结果重建续答。插件不会重新执行工具。停止回合或切换身份会阻止旧结果触发恢复。
- 续答重建需要按上下文预算重发历史，会增加输入费用。审批等待超时、MCP 断连或审批期间在历史开头插入消息也会触发重建。恢复编号默认保留 30 分钟，最多 64 个。重建成功后，只要记录仍在，重复结果就不会再次触发重建。本地回环测试确认断连重建只使用首份有效结果的图文和失败状态。等待旧运行取消时，如果交回结果的客户端断开，插件清理旧运行后不再为该请求重建。正常批准续答和审批期间点击停止已在 DSH `0.2.2-rc.5` 的实际 Web 界面用假 Cursor agent 验证。停止控件依赖宿主提供会话标题栏插槽、审批状态和取消权限。真实 Cursor SDK 的长等待续答尚未验证。
- 已兼容 billion-context 的 `text-only` 前置 ACP 标注：助手回显仅新增已确认格式的标注时，可以续接并传递新助手编号；助手原文中的同形标签不会生成编号说明。历史指纹仍保留完整文本，标注属性、消息编号、实际正文、工具参数或历史摘要变化仍按原规则重建。回显时新插入且与该格式完全相同的字面文本，无法仅凭文本与标注区分，会按标注处理；其他格式不会宽松匹配。本地回环与模拟 SDK 已验证，真实 Cursor 与压缩插件的联合会话尚未验收。工具续接被拒绝而重建时，日志只记录受控原因码。
- Cursor 正常压缩上下文后，当前运行仍可接收匹配的工具结果。降级裁剪或进入下一轮对话时按宿主历史重建。过大的旧工具输出仅保留首尾和省略标记，需要中间细节时可能要重新读取。原会话记录不变。
- 工具及 MCP 服务器各自的超时仍然有效。收到超时提示时，应核对已有任务状态或输出，避免重复启动。旧宿主缺少延迟标记和工具历史时，插件沿用宿主提供的清单。
- 每个 profile 只保存一个 Cursor 账号登录。到期时间由 SDK 返回，到期后需重新登录。账号权限和能否签发 Key 由 Cursor 管理；退出清除本地账号凭据，重写记录并保留当前所选认证方式，不会自动回退到 API Key。远端撤销通过 Cursor Dashboard 执行。
- `@cursor/sdk` 还在 Beta，接口变化可能需要插件跟进。
- 未配置 Key 时也能在设置卡片查看检测到的 SDK 版本。检测不到版本时无法确认是否安装；版本号也不代表原生依赖可用或 Cursor 已连通。
- 默认思考档位只在能精确对应 DSH 支持的档位且参数组合有效时显示；SDK 自定义档位仍由插件在发送时处理，选择器可继续显示 `Default`。DSH 会把上次选模或切档的结果存为宿主默认，新会话可能继承其中的显式档位；即使当时没有手动切档，选择器也可能保存当时的模型默认值。插件不会用设置卡片的新默认值覆盖这些已有或继承的档位。
- 卡片档位过滤、保存校验及发送给 SDK 的参数已通过模拟目录验证。模型默认档位、会话手动覆盖和显式关闭思考已由宿主解析与本地回环测试覆盖；实际 DSH 设置页与选择器的一致性尚未验收。
- CI 配置覆盖 Ubuntu 和 Windows。本地检查通过不代表两端 CI 已通过，具体结果须对应待交付版本核验。macOS 未验证。

## 文档

- [设计说明](docs/DESIGN.md)：边界、模块结构、工具回交与超时策略、会话复用规则
- [隐私说明](docs/PRIVACY.md)
- [ADR-0001：走官方 SDK，不逆向私有协议](docs/adr/0001-official-sdk-not-private-protocol.md)
- [ADR-0002：挂起调用接近超时前取消并重建，不打全局补丁](docs/adr/0002-no-global-timeout-patch.md)
- [ADR-0003：委派只启动默认安装中可识别的 Cursor CLI](docs/adr/0003-cursor-cli-launch-trust.md)
- [ADR-0004：Cursor 账号登录与 profile 存储](docs/adr/0004-cursor-browser-login.md)
- [变更日志](CHANGELOG.md)

## 致谢

外壳、设置卡片外观和发布工程照 LaoDing 插件家族（[dsh-connect-qoder](https://github.com/dingminhua/dsh-connect-qoder)、[dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy)、[dsh-connect-trae](https://github.com/dingminhua/dsh-connect-trae)，MIT）；工具回交状态机、会话指纹和重建 prompt 参考 [pi-cursor-sdk](https://github.com/fitchmultz/pi-cursor-sdk)（MIT）。`@cursor/sdk` 采用 Cursor 的专有许可证，不随本插件分发。详见[第三方声明](THIRD_PARTY_NOTICES.md)。

## License

MIT，详见 [LICENSE](LICENSE)。
