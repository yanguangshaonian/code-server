---
description: "Learn how to install and run code-server using VS Code. Start here and access all documentation for code-server today!"
---

# code-server

[!["GitHub Discussions"](https://img.shields.io/badge/%20GitHub-%20Discussions-gray.svg?longCache=true&logo=github&colorB=purple)](https://github.com/coder/code-server/discussions) [!["Join us on Slack"](https://img.shields.io/badge/join-us%20on%20slack-gray.svg?longCache=true&logo=slack&colorB=brightgreen)](https://coder.com/community) [![Twitter Follow](https://img.shields.io/twitter/follow/CoderHQ?label=%40CoderHQ&style=social)](https://twitter.com/coderhq) [![Discord](https://img.shields.io/discord/747933592273027093)](https://discord.com/invite/coder) [![See latest](https://img.shields.io/static/v1?label=Docs&message=see%20latest&color=blue)](https://coder.com/docs/code-server/latest)

Run [VS Code](https://github.com/Microsoft/vscode) on any machine anywhere and
access it in the browser.

![Screenshot](./assets/screenshot-1.png)
![Screenshot](./assets/screenshot-2.png)

## 自用补丁维护

当前基于 Coder `v4.150.0` 和微软 VS Code `1.150.0`。更新 VS Code 时，先对照目标版本的实现和测试，再迁移官方尚未覆盖的差异。

本定制版覆盖电脑浏览器、PWA 和手机浏览器，并通过同一个 Agent Host 为原生 iOS 客户端提供[移动工作台协议](./mobile-workspace.md)。Web 发布目标为 `server-web` 和手机版的 `bundle-mobile`，原生客户端使用已认证的 `/api/agent-host` 入口。未另行说明时，`build` 默认指 `server-web` Web 构建（`pnpm run build:vscode`），不构建 Electron/桌面版。VS Code 的部分 Node 单测可能用 Electron 作为测试宿主，这只是测试运行器；Web 功能应通过 Web 构建和浏览器入口验收。排查构建依赖时，区分上游全量安装需要的编译依赖与 Web 发布包的运行依赖。

### 界面功能验收

用户要求浏览器试用时，直接使用 Playwright 打开 `/tmp` 隔离工作区并给出访问方式；只构建该 Web 预览必需内容。若 Playwright 工具不可用，立即提供预览 URL 和明确限制，不改用 shell/CDP 探测浏览器。用户已开启桌面时，不再调查桌面启动方式。临时预览使用独立端口、用户数据目录和共享数据目录，不触碰现有服务及数据。

### 向 GitHub 推送（网络受限环境）

不要用 HTTPS `origin` 执行 `git push`：Git 可能转入交互式账号密码或登录提示。此仓库经 `ssh.github.com:443` 使用已有 SSH 凭据推送。命令设置 `BatchMode=yes` 和 `GIT_TERMINAL_PROMPT=0`，凭据不可用时直接失败，不要求用户输入。不要关闭主机校验、使用交互式重试或强制推送。

推送前确认当前分支和提交正确。以下脚本拒绝 detached HEAD，通过显式 refspec 把当前 `HEAD` 推到当前分支；远端有新提交时，普通 `git push` 会拒绝非快进更新，不会覆盖远端。脚本临时创建 `known_hosts`，写入 GitHub 公开的 Ed25519 主机公钥并核对 SHA-256 指纹，退出时删除临时文件。该公钥用于验证服务器身份，不是账户私钥或访问令牌。若官方指纹变更，先对照 [GitHub SSH 主机密钥指纹文档](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints)核验并更新，不能跳过校验。

```bash
set -euo pipefail

branch=$(git branch --show-current)
test -n "$branch" || { printf '%s\n' '当前处于 detached HEAD, 停止推送' >&2; exit 1; }
remote=ssh://git@ssh.github.com:443/yanguangshaonian/code-server.git
commit=$(git rev-parse HEAD)
known=$(mktemp)
trap 'rm -f -- "$known"' EXIT

printf '%s\n' '[ssh.github.com]:443 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' > "$known"
fingerprint=$(ssh-keygen -l -E sha256 -f "$known" | awk '{print $2}')
test "$fingerprint" = 'SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU'

export GIT_TERMINAL_PROMPT=0 GIT_PAGER=cat
export GIT_SSH_COMMAND="ssh -o UserKnownHostsFile=$known -o StrictHostKeyChecking=yes -o HostKeyAlgorithms=ssh-ed25519 -o BatchMode=yes -o ConnectTimeout=9"
git push --porcelain --no-follow-tags --recurse-submodules=no "$remote" "HEAD:refs/heads/$branch"

actual=$(git ls-remote --exit-code "$remote" "refs/heads/$branch")
remote_sha=${actual%%[[:space:]]*}
test "$remote_sha" = "$commit"
printf '已确认远端提交: %s\n' "$remote_sha"
git fetch --no-tags "$remote" "refs/heads/$branch:refs/remotes/origin/$branch"
git status --short --branch
```

脚本使用已有 SSH agent/密钥，不会请求账号密码。若 SSH 凭据不可用或主机指纹不匹配，命令会失败并停止；此时先检查现有 SSH 配置，不能改回 HTTPS 登录提示。

### 构建与部署

前端静态资源的目录名是 `stable-<提交>-<构建时间>`。`ci/build/build-vscode.sh` 在提交之后附加构建时间，写入 `product.json` 的 `commit`；`lib/vscode/build/lib/getVersion.ts` 允许提交后带一段构建标识。[构建标识补丁](../patches/my_cloud_studio/build-version-build-stamp-1.150.0.diff)

目录名每次构建都不同，浏览器和网关不会继续用旧脚本，部署后不需要手动清缓存。不要改回只用提交的做法：改了源码但还没提交时目录名不变，浏览器会一直加载旧代码。

安装新包后必须重启 code-server 实例。`product.json` 在进程启动时读入内存，只安装不重启，浏览器拿到的仍是旧目录名和旧脚本。

核对新版本是否生效：

- 已安装的 `/usr/lib/code-server/lib/vscode/product.json` 里 `commit` 末尾带构建时间。
- 浏览器开发者工具的 Network 里，静态资源 URL 的 `stable-` 段与该值一致。

VS Code 1.150.0 支持通过原生 Model Source 向独立远程 Agent Host 注册符合条件的公网 HTTPS 模型。code-server 自带的远程 Copilot Agent Host 继续使用原来的模型 ID，兼容的模型仍由服务器直连，浏览器断开后配置保留在宿主内存中，宿主重启后重新同步。在这条连接上由原有桥接统一公布模型，避免同一个模型被注册两次。其他模型继续走浏览器桥接，云沙箱沿用官方限制。[远程 BYOK 补丁](../patches/my_cloud_studio/remote-byok-1.150.0.diff)

普通工作台和 Agents 发送消息时，若所选的 BYOK 模型还在同步，会等待宿主公布该模型，最多等待 10 秒。超时后原消息留在对话中，点击 `Retry` 会用原请求的模型和配置重试。[BYOK 发送恢复补丁](../patches/my_cloud_studio/byok-send-recovery-1.150.0.diff)

打开旧会话时，若原 BYOK 模型还在同步，先显示已保存的历史，并在输入区提示等待该模型。发送时超时会保留原消息并显示 `Retry`。模型就绪后，用原会话和原模型继续。[BYOK 旧会话恢复补丁](../patches/my_cloud_studio/byok-open-recovery-1.150.0.diff)

### 关闭网页后继续执行

在网页端发送普通聊天消息时，先显示“正在发送, 等待服务器确认…”。看到“服务器已接收, 可以关闭页面”后，就可以关掉浏览器或访问电脑。等待确认时关页可能丢失尚未送达的消息。重连时，工作台也可以根据服务器快照确认同一轮次。拒收会显示错误，不会显示已接收。[聊天发送回执补丁](../patches/my_cloud_studio/chat-turn-receipt-1.150.0.diff)

如果服务器快照或完成事件先于开始回执抵达, 迟到的回执不会清空已有进度、重开已完成的回答或覆盖后续轮次. [迟到回执补丁](../patches/my_cloud_studio/chat-late-turn-echo-1.150.0.diff)

回执在轮次结束时被删除。删除后，已完成回答里的工具步骤和思考仍排在正文之前，不会落到正文之后，也不会多出重复的步骤汇总。[进度消息删除对齐补丁](../patches/my_cloud_studio/chat-progress-removal-realign-1.150.0.diff)

轮次进行中，若工作台读不到这一轮所在会话或对话的状态（例如重连后订阅无法恢复），会重新订阅并继续跟随这一轮：服务器已经结束的回答会补进当前回答，不会停在“正在分析”。重新订阅也失败时，这一轮以明确的错误结束。[轮次状态恢复补丁](../patches/my_cloud_studio/chat-turn-subscription-recovery-1.150.0.diff)

关闭网页不会主动取消已接收的聊天或后台子代理。点击停止仍然会取消执行。宿主进程、直连模型和所需服务必须仍然可用，需要人工确认或补充输入的步骤仍要等用户处理。重启服务器不能保证正在执行的轮次自动续跑。

启用工具搜索时，code-server 的 Copilot 宿主直接在当前会话可用的延迟加载工具中查找，优先匹配完整名称，再按名称关键词和描述排序。搜索不需要浏览器或远程向量缓存。工作台专属工具仍需有可用的执行窗口。[宿主工具搜索补丁](../patches/my_cloud_studio/host-tool-search-1.150.0.diff)

一个窗口创建会话时, 另一个窗口可以立即订阅. 宿主等该会话完成注册后再读取状态, 其他会话照常打开. [会话创建与订阅补丁](../patches/my_cloud_studio/session-subscribe-creation-1.150.0.diff)

Codex 和 Claude 优先将工作台工具交给本轮发送窗口. 只选择当前接收连接已订阅目标聊天、工具定义与本轮提供给模型的版本一致的窗口. 只订阅所属会话不够. 找不到可用窗口时直接返回失败, 已开始的调用不转交、不重放. 提前到达的回执只消费一次, 调用结束后不再缓存重复结果. [多窗口工具分派补丁](../patches/my_cloud_studio/workbench-tool-routing-1.150.0.diff)

Codex 只在创建原生线程时登记工作台工具. 继续旧对话时, 宿主通过轮次上下文补充同名工具变更后的说明和参数, 例如 `configureAutomation` 的 `preScript`. 不修改原生工具清单或历史文件. 原线程没有登记过的工具仍需新建聊天. [Codex 工具定义更新补丁](../patches/my_cloud_studio/codex-workbench-tool-updates-1.150.0.diff)

网页工具等待确认或执行时，宿主每 10 秒探测执行窗口，等待响应最多 20 秒。同一客户端的新旧连接重叠时，只要订阅了该对话或所属会话的连接仍能响应，就不会因另一条连接冻结而中断。其他窗口的心跳不能代替执行窗口。断开后有 30 秒重连宽限期；如果只剩未订阅的连接，从探测到缺少订阅时起计算宽限期。[网页工具等待补丁](../patches/my_cloud_studio/remote-tool-liveness-1.150.0.diff)

执行窗口正常响应时，人工审批不限时。执行窗口失联导致网页工具失败时，宿主拒绝该工具尚未完成的受管审批，不会自动批准。只有执行中的网页工具受连续 5 分钟无进度限制，断线期间开始执行的工具也会计时，重连不会重置期限。已结束的调用不再接收排队中的迟到回执。宿主不会把执行中的操作交给另一窗口重跑；结果未知时，重试前要核对实际结果。宿主命令和人工认证不受工具计时限制。自动化静默查询已有 MCP 凭据时，每个连接最多等待 20 秒，超时或断开后继续询问下一个连接。

搜索“创建定时任务”“每分钟提醒我”等请求时，优先列出当前可用的服务器自动化工具。搜索 `configureAutomation` 时也会列出本机创建、修改和查询工具，保留工作台版本供跨宿主和云端管理使用。两个删除工具对历史记录的处理不同，不互相替代。自动化开关变化后，已有会话在下一次发送或恢复时更新 SDK 工具清单，不重放当前轮次。[离线工具与多窗口恢复补丁](../patches/my_cloud_studio/host-offline-tool-recovery-1.150.0.diff)

启用自动化后，code-server 上的普通主会话可以直接在服务器查询、创建、修改、运行和删除本机自动化。支持定时新建独立会话，或向当前对话投递一次性和周期性跟进。新建独立会话沿用发送时的提供方、消息携带的模型和工作目录。写操作遵循工具审批策略，删除保留历史和对话。当前对话不能管理其他对话的专属跟进。跨宿主和云端管理仍走工作台，已有服务器会话管理工具保持不变。[宿主自动化工具补丁](../patches/my_cloud_studio/host-automation-tools-1.150.0.diff)

在网页工具设置中可分别控制 Codex 和 Copilot 的本机调度工具。同一会话包含多个智能体时，工具清单和调用按当前对话的智能体判断。关闭某个智能体的本机工具不会取消已有计划。网页面板和本机工具为同一对话创建相同的一次性或周期跟进时，第二次创建会提示已有计划 ID。不同对话仍可分别安排。[调度补丁](../patches/my_cloud_studio/web-automation-chat-scope-1.150.0.diff)

### 在聊天窗口中使用 Codex

Linux x64 独立包随附 [OpenAI Codex CLI](https://github.com/openai/codex) 0.178.0。VS Code 1.150.0 的 [Codex Agent Host](https://code.visualstudio.com/docs/agents/run/agent-harnesses#_codex) 在服务器上通过标准输入输出与官方 `codex app-server` 通信。无需安装 Codex Desktop、另外的编辑器扩展或配置 MCP，也没有新增对外的模型接口。[补丁](../patches/my_cloud_studio/codex-agent-host-1.150.0.diff)

1. 在工作台新建聊天，点击输入框下方的智能体图标，在 Local、Copilot、Codex 中选择 Codex。模型菜单只用于选择模型和调整参数。手机 Agents 在模式和模型面板点“切换智能体”，再选 Codex。
2. 在模型菜单选择服务器配置的模型，或点“配置 API”。使用个人订阅时选“登录 ChatGPT”。登录 GitHub 可以使用 Copilot 模型。
3. 确认工作目录和权限。根据所选权限，需审批的操作会在会话里等待确认。工作台可以审阅原生编辑和 Codex 捕获的终端文本修改。Git 暂存、提交和任务委派不会代替你选择保留或撤销。
4. 切换引擎请新建对话。已发送的聊天仍属于原智能体，保留在会话列表中。若刷新后显示新对话，可以通过命令面板的 `Show Agent Sessions Sidebar` 打开列表并继续。Copilot 的 BYOK 配置、调用明细和工具专属逻辑仍由 Copilot 处理。

Codex 的模式和权限菜单使用工作台语言, 可选项和审批规则仍由宿主决定. [菜单本地化补丁](../patches/my_cloud_studio/codex-picker-localization-1.150.0.diff)

首轮发送与工具同步同时要求重建预热线程时, 共用同一次启动结果. 首轮已经发出后, 配置刷新不再用空线程替换当前对话. [线程重建补丁](../patches/my_cloud_studio/codex-thread-restart-1.150.0.diff)

同一 Agent Host 内的 Codex 会话自动连接 HTTP MCP 时, 通过已有的本机代理按服务 URL 排队. 同一地址同时只发一个 `initialize`, 两次起始时间至少相隔 500ms. 收到 HTTP 429 后, 该地址的后续初始化按 `Retry-After` 共同等待, 未指定时等 2 秒. 不延长原有启动超时, 不重放工具调用. 不同地址可并行, 普通工具调用、事件流和 stdio 服务不排队. 服务就绪后只查询该线程上的对应服务, 不再为每条就绪通知重新连接全部服务. [MCP 初始化节流补丁](../patches/my_cloud_studio/codex-mcp-init-throttle-1.150.0.diff)

#### 在网页中使用自有 Responses API

自有网关支持 OpenAI Responses API 时，无需登录 ChatGPT。登录提示可以关闭。按 F1 搜索 `Codex: 配置 API`，也可以从“自定义 → 工具 → Codex → 配置 API”或手机的模式和模型面板进入。

**Cloud Studio 与 CLI 共用服务用户的 `~/.codex`**。Cloud Studio 的 Compose 将 `./user/codex-data` 读写挂载到容器内服务用户主目录下的 `.codex`，无需设置 `CODEX_HOME`。配置、登录和会话都保存在该目录。升级前请备份并核对旧目录的数据，切换挂载不会自动迁移。能修改 `config.toml` 的用户可指定网关地址和密钥环境变量，只应允许受信任的用户写入。

使用服务器配置时，Web、Desktop 和 CLI 共用原生 `model_provider`。同名提供商更换地址后，继续聊天会使用新地址。网页手填的网关只在工作台注册，按地址区分。

尚未选择来源时，未设置配置档且没有 `auth.json` 的工作台默认使用有效的服务器配置。模型或地址变更后，在网页选择“使用服务器配置”，空闲时生效。

在 `user/codex-data/config.toml` 中填写模型和提供商，密钥由 `env_key` 指定的服务环境变量提供。把示例地址和模型名换成网关支持的值。

```toml
model_provider = "gateway"
model = "your-model-id"

[model_providers.gateway]
name = "Gateway"
base_url = "https://gateway.example.com/v1"
wire_api = "responses"
env_key = "GATEWAY_API_KEY"
requires_openai_auth = false
```

更换环境变量后需要让服务重新读取环境。仅支持 `/chat/completions` 的地址无法直接使用。

刷新模型时，服务器会用当前网关的密钥请求基础地址下的 `GET /models`。配置的模型排在前面，其余模型按 ID 去重后追加。请求失败、超时或列表为空时仍保留配置的模型。列出模型不保证有调用权限。

在 VS Code 用户设置 JSON 中，`chat.codex.allowedModelPatterns` 控制 Codex 模型菜单。默认值为 `["^gpt-"]`，只显示 GPT 系列。每条正则匹配去掉提供方前缀的原始模型 ID，任一匹配即可。空列表显示全部可选模型，无效表达式不匹配任何模型。这个设置不改变网关授权或 Local、Copilot 的模型列表。[模型筛选补丁](../patches/my_cloud_studio/codex-model-visibility-1.150.0.diff)

推理强度和图片输入优先采用网关返回的 `supported_reasoning_efforts` 和 `input_modalities`。缺少某项时，Codex 启动后会从原生模型目录按完整模型 ID 补充。两边都没有对应信息时，不显示该模型的推理档位或启用图片输入。

如需手动指定档位, 在同一份用户设置中增加 `chat.codex.modelReasoningEfforts`. 下面的例子让 GLM 和 MiniMax 出现在菜单里, 只覆盖两个指定模型的推理档位, GPT 继续使用原有档位. [推理档位补丁](../patches/my_cloud_studio/codex-model-reasoning-efforts-1.150.0.diff)

```json
{
  "chat.codex.allowedModelPatterns": ["^gpt-", "^glm-", "^minimax-"],
  "chat.codex.modelReasoningEfforts": {
    "^glm-5\\.3-flash$": ["low", "medium", "high"],
    "^minimax-m4$": ["low", "high"]
  }
}
```

规则区分大小写, 按不带提供方前缀的原始 ID 匹配, 保留模型命名空间. 第一条匹配且有有效档位的规则生效. 无效正则、未知档位和重复值会被忽略. 默认值为 `{}`, 不覆盖任何模型. 保存后菜单自动更新, 旧选项不在新列表时下一轮改用有效默认值. 配置只决定 Codex 可以选择和发送的档位, 实际支持范围取决于网关和模型.

**网页手填**时，选“自定义 Responses API”，依次输入基础地址、模型 ID（多个用逗号分隔）和密钥。输入密钥需要通过 HTTPS 或 localhost 打开工作台。设置供当前服务器实例共用，手填密钥以明文保存在服务器 `$CODEX_HOME/code-server-api.json`，Linux 文件权限为 `0600`。切回服务器或原生配置会移除手填密钥。选择服务器配置只保存来源，不复制密钥。

选择“使用 Codex 原生配置和登录”可恢复 `$CODEX_HOME/config.toml` 和账号提供的模型。官方 OpenAI 密钥登录仍可用，会替换原生登录。Copilot 的 BYOK 模型列表独立管理。[官方配置参考](https://learn.chatgpt.com/zh-Hans/docs/config-file/config-reference#configtoml) · [网页配置补丁](../patches/my_cloud_studio/codex-configured-model-1.150.0.diff)

#### 执行进度与上下文

从 Codex Desktop 打开同一条会话时，工作台会保留同轮的多次输入，已回答的选择题按时间顺序显示为问答卡片。[问答历史补丁](../patches/my_cloud_studio/codex-question-history-1.150.0.diff)

聊天会显示 Codex 发出的推理摘要、工具调用和审批请求。只有模型提供公开摘要时才会显示摘要内容。遇到提问时，可以在聊天中选择选项或填写自定义答案。跳过待审批的终端命令后，复制回复和读屏提示也会标明命令已跳过。

支持多智能体 V2 的 Codex 可以在会话中显示子代理的运行状态，点击子代理可查看当前任务的回复。测试时在服务器使用的 Codex 目录中编辑 `config.toml`，在任何表头之前设置 `features.multi_agent_v2 = true`。如果已有 `[features]` 表，在表内设置 `multi_agent_v2 = true` 即可。实际可用性还取决于版本、模型和组织策略。恢复历史时会在有相应记录的情况下显示子代理启动条目，不保证恢复整个子会话。

聊天分页只影响界面加载。接近模型上下文上限时，Codex 按模型或 `model_auto_compact_token_limit` 配置自动生成摘要，再用摘要和近期内容继续。也可发送 `/compact` 手动压缩。摘要可能省略细节，重要约束建议保存在项目中。Codex 按线程累计用量, 同一快照重复上报只计一次. 恢复时复用原生日志和空闲通知中的累计值. 看板读取已结束的单段历史时, 只有轮首重放且其余调用与原生日志逐项吻合, 才排除多记的一笔, 不改原记录. [用量与速率校验补丁](../patches/my_cloud_studio/chat-usage-reliability-1.150.0.diff) 主线程和归属该轮的子代理一起计入回答, 上下文窗口只看主线程. 每轮最多保留 256 条调用明细, 超出的已上报调用仍计入总数和 token. 历史记录缺失的用量不会补算. [Codex 用量补丁](../patches/my_cloud_studio/codex-session-totals-1.150.0.diff) · [回答与会话统计补丁](../patches/my_cloud_studio/chat-answer-session-usage-1.150.0.diff)

#### 与 Codex Desktop 并用

Cloud Studio 的启动脚本和终端入口优先使用 Desktop 自带的 Codex，没有安装时使用随包版本。独立安装 code-server 默认使用随包版本。要指定程序，请在 **code-server 服务进程** 的启动环境中设置 `CODE_SERVER_CODEX_BINARY` 并重启。以下为本机 Linux 路径示例，其他安装位置请按实际情况填写。

```bash
export CODE_SERVER_CODEX_BINARY=/usr/lib/chatgpt/resources/codex
```

该路径必须是服务用户可执行的绝对文件路径，指向支持 [App Server](https://developers.openai.com/codex/app-server/) 的 Codex 程序。错误路径会报错。取消变量后重启即可恢复默认选择。在终端使用下方登录脚本时也应设置相同变量。

code-server 会独立启动 `codex app-server`，通过标准输入输出交换 JSON-RPC 消息。可以同时使用 Desktop。共用 Codex 目录时，工作台不会接管正在运行的 Desktop 会话，也不会自动获得 [Desktop 内置浏览器](https://learn.chatgpt.com/docs/browser) 等桌面专属工具。

同一条对话一次只能由一端写入。Web 侧的原生 Codex 轮次结束且无待处理子任务时，工作台会退订，下次发送时恢复同一线程。Cloud Studio 首次生成配置时默认设置 `thread_unload_delay_secs = 0`，已有配置不覆盖。另一端仍占用时，先让它释放该线程再发送。

派生聊天的 Codex 线程不会再作为独立会话接管消息。压缩完成事件返回原聊天，释放重复记录不会中断原线程的订阅。空闲回收后再发送时，按原绑定恢复，只发送本次输入，不重放之前失败的消息。[聊天线程归属补丁](../patches/my_cloud_studio/codex-chat-backing-ownership-1.150.0.diff)

停止后可以立即编辑。尚未提交的消息不会发给模型；已提交的请求会在取得原生轮次编号后中断，同时结束待答问题、工具和审批的等待。新输入会等中断和相关文件快照完成。停止不会自动撤销工具已产生的外部操作。

#### 文件审阅

Agent Host 将待审差异保存在会话里，刷新或重连后仍可继续审阅。保留后，同一文件的新修改会重新出现。工作集的 Undo 遇到冲突会保留文件和待审记录，包括用户后来又编辑过的新建文件。整轮丢弃和回退检查点是另外的操作。空文件的创建、删除以及 BOM 变化也需要审阅。[审阅补丁](../patches/my_cloud_studio/agent-edit-review-1.150.0.diff)

Codex 原生编辑仍通过路径和 Git blob 哈希校验前后内容。终端命令可能在开始通知到达前就完成，所以发送前先记录 Git 工作目录的索引版本和已有脏文件原文。命令结束后，按执行时段和文件变化时间补录普通文本，失败或中断的命令也会检查。原生编辑和终端修改按同一轮、同一路径合并，不需要开启 Git 检查点。[原生编辑快照补丁](../patches/my_cloud_studio/codex-edit-snapshot-1.150.0.diff)

终端补录按时间推断，不能识别实际写入进程。如果你或其他程序同时修改文件，请先核对差异。检测到同一宿主的 Codex 会话执行窗口重叠、无法区分归属时，跳过有歧义的变更。补录只覆盖工作目录内 Git 列出的文件，不跟随符号链接，不处理二进制、非 UTF-8 或超过 1 MiB 的文件。每个目录每次最多检查 512 个候选文件，单轮快照预算为 16 MiB。不能通过 Undo 撤销任意命令的副作用，也不会反推旧会话缺失的快照。

编辑已发送的问题时, 如需确认撤销, 先等用户确认. 若回答仍在生成, 工作台先中断当前请求, 等待原生轮次结束和文件快照就绪, 再恢复检查点. Codex 确认回退成功后才发送修改后的问题. 取消确认不会停止原回答, 恢复失败不会重发. 排队和引导消息不回退已发送的请求. 同一轮 Codex 回答中追加的指令可以逐条编辑. 输入框只显示选中的消息. 提交时, 工作台回到这一轮开始前, 把本轮中更早的用户指令和修改后的内容合成一条发送, 不带上被替换的原文和后续消息. 更早轮次保持不变. 同轮消息跨页时先补齐历史, 无法补齐则不重发. [轮次与跨端接力补丁](../patches/my_cloud_studio/codex-turn-lifecycle-1.150.0.diff) · [编辑重发顺序补丁](../patches/my_cloud_studio/chat-edit-stop-before-restore-1.150.0.diff) · [同轮编辑补丁](../patches/my_cloud_studio/codex-shared-turn-edit-1.150.0.diff)

编辑排队消息时, Copilot 和 Codex 都使用底部输入框, 工具输出不会把提交按钮挤走. 按 Enter 或点击主按钮会把修改后的消息放回队列, 不中断当前回答. 按 Esc 或点击消息上的取消按钮可放弃修改, 保留原排队消息. 提交或取消后恢复原草稿和附件. 已发送消息和引导消息的编辑位置不变. [排队编辑补丁](../patches/my_cloud_studio/chat-queue-edit-input-1.150.0.diff)

#### 聊天回复中的文件与图片

Copilot 和 Codex 共用工作台的链接、代码块和文件菜单。[文件跳转与图片预览补丁](../patches/my_cloud_studio/chat-file-links-images-1.150.0.diff) 支持 `[定位](src/math.ts:18:7)`、`[定位](src/math.ts#L42C6)` 和 `[选区](src/math.ts#L21C5-L24C7)`。带空格的路径可写成 `[说明](<src/中文 空格.ts:15:4>)`。普通行内代码仍以代码显示。

桌面单击文件链接打开编辑器，右键可在侧边打开并保留行列位置，也可复制路径、在资源管理器中定位或添加到聊天。手机轻点链接打开，长按查看操作。菜单内容随链接类型和当前选区而变。

普通 Web 工作台从聊天变更列表打开 VS Code 原生多文件差异编辑器. 选择文件时按文件锚点定位, 首次测量文件高度后会校正滚动位置. 指定行列或选区的跳转仍按原范围定位. [聊天变更入口补丁](../patches/my_cloud_studio/chat-changes-multi-diff-1.150.0.diff) · [原生编辑器定位补丁](../patches/my_cloud_studio/multi-diff-reveal-anchor-1.150.0.diff)

在普通文本编辑器中选择代码块的“在编辑器应用”时，优先使用已注册的代码映射器。没有映射器时，工作台在选区中预览替换内容。没有选区时，在光标所在行前预览插入内容。检查差异后选择保留或撤销。此方式不会推断函数的合并位置，也不处理 Notebook 单元格。

用 `![截图](screenshots/result.png)` 在回复中展示图片，用 `[查看原图](screenshots/result.png)` 提供文件链接。开启 `imageCarousel.chat.enabled` 时可点开图片预览。对于 code-server 映射的远程文件，预览只接受当前会话能映射回同一资源的受支持位图，不额外放行外站图片。历史消息中的文件图片读取文件当前的内容，移动或删除文件可能导致预览失效。

#### 远程登录

工作台依次使用服务环境的 `CODEX_HOME`、设置 `chat.agentHost.codexAgent.codexHome`、服务用户的 `~/.codex`。`--user-data-dir` 不影响此目录。只在自己控制的 code-server 实例使用个人订阅，能使用同一实例和用户数据的其他人也可能用到已登录的账号。

如果手机或远程浏览器无法完成本机回调，在服务器上以运行 code-server 的用户执行以下命令。按官方页面提示在自己的浏览器中完成授权，然后回到会话点“重新加载配置”或重启实例。设备登录需要账号或组织允许。

```bash
/usr/lib/code-server/lib/vscode/codex-sdk/login --device-auth
/usr/lib/code-server/lib/vscode/codex-sdk/login status
```

若服务或工作台显式指定 Codex 目录，请给登录脚本设置相同的 `CODEX_HOME`。无需向聊天发送登录码或凭据。

#### 构建与检查

Linux x64 构建使用 `KEEP_MODULES=1`、`VSCODE_TARGET=linux-x64`，手机入口需开启 `VSCODE_BUILD_WEB_MOBILE=true`。VS Code 的协议生成器保留上游版本。发布脚本从 code-server 固定版本的 npm 依赖复制 CLI 和原生程序到 `lib/vscode/codex-sdk`，同时附上 LICENSE 与 NOTICE。升级依赖时同步核对协议、平台二进制路径及许可证。已有 SDK 路径覆盖和启用策略继续有效。

验收时分别检查未登录的 ChatGPT 入口、可用模型、审批拒绝、临时文件的保留与撤销、会话列表续聊，以及新聊天切回 Copilot BYOK。保留原版本的安装包，回滚时重新安装原包并重启实例。切勿把账号目录打进发布包。

### 离线 BYOK

通过 code-server 的站点认证后，普通工作台和桌面、手机 Agents 可以使用自带 API key 的模型。打开 Agents 时直接进入会话界面，内联聊天也不再弹出登录。可在普通工作台通过 `Manage Language Models` 添加模型，或在服务端集中配置。发送前请选择已配置的模型。使用需要 Copilot 订阅的模型时，可从 `Accounts` 手动登录。[Web BYOK 登录补丁](../patches/my_cloud_studio/byok-web-sign-in-1.150.0.diff)

在自托管 Web 的插件市场安装插件、MCP 服务器或技能时不会弹出登录，内置和远程 Agent Host 都一样：已登录的账号照常转发凭据，没有账号也继续安装，由 Agent Host 决定是否真的需要凭据，需要时返回错误而不是登录框。插件市场里显式的 `Sign In` 按钮仍会打开登录；远程 Agent Host 的会话启动仍按原逻辑询问登录。[Web 插件市场登录补丁](../patches/my_cloud_studio/byok-web-marketplace-sign-in-1.150.0.diff)

在 code-server 服务的环境变量中设 `CODE_SERVER_BYOK_CONFIG=/绝对路径/byok.json`。Copilot Agent Host 启动时读取该文件，只提供其中的模型。只要服务器能访问配置的推理端点，就可以在 GitHub 不可达、未登录 GitHub 的情况下打开聊天和发送消息。修改文件后重启 code-server。

文件沿用 `chatLanguageModels.json` 中 `customendpoint` 组的 `vendor`、`name` 和 `models` 结构。迁移时保留原来的组名和模型 `id`，以便匹配历史会话。直连支持 `responses`、`chat-completions` 和 `messages`。服务器配置使用组级 `apiKey`，不解析 VS Code 的 `${input:…}` 凭据引用。将文件放在项目外，由运行 code-server 的账户读取，建议权限为 `0600`。

```json
[
  {
    "vendor": "customendpoint",
    "name": "newapi",
    "apiKey": "YOUR_API_KEY",
    "models": [
      {
        "id": "my-model",
        "name": "My model",
        "url": "https://models.example.org/v1/responses",
        "apiType": "responses",
        "maxInputTokens": 64000,
        "maxOutputTokens": 8192
      }
    ]
  }
]
```

移除模型后，原聊天仍可打开历史。选择仍在清单里的模型后可在同一条对话继续发送。清单为空时只能查看已有历史。[离线 BYOK 补丁](../patches/my_cloud_studio/byok-offline-resume-1.150.0.diff)

### 工作台定制

VS Code 已支持手选会话目录和记住上次选择，Agents 继续使用新版的工作区分组。定制版创建草稿时预选活动文件所在的工作区根目录。没有活动文件时，使用资源管理器选中的工作区内目录，支持子目录。没有可用的上下文目录时，沿用本窗口上次手选且仍在工作区列表中的目录，否则使用列表第一项。发送首条消息时按当时的活动文件确认目录，优先保留手动选择。会话启动后主工作目录固定。[Copilot 新会话目录补丁](../patches/my_cloud_studio/copilot-session-folder-1.150.0.diff)

编辑器和 Agents 中的新 Copilot 会话默认使用一个项目目录。需要跨项目时，可在 Agents 新建聊天中通过 `Add Context` → `Folder...` 添加服务器上的目录。Agents 的工作区分组按项目根目录归并两个入口创建的 Copilot 会话，包含旧编辑器会话及同一项目的 worktree。Files 默认打开当前聊天的实际主工作目录，多根会话的其余目录可手动展开。

普通聊天侧栏用 VS Code 原生的编辑器恢复接口记住每个会话最后成功显示的编辑器。切回会话时，可以重新打开原来的 Diff、Markdown 预览或其他支持恢复的编辑器，同时保留其余标签。没有编辑器或导航记录的会话会保留当前编辑器。聊天编辑器标签（如子代理对话）也会被记住，切回会话时重新激活。打开失败的标签或暂时无法保存的视图时，会保留上次记录。新 Copilot 会话首发时，可以继承所选项目内当前显示的编辑器。选择新 worktree 时，从该会话实际打开的编辑器开始记录。已有的文件和 Markdown 记录继续可读。开启 `--enable-remote-storage` 后，记录保存在 code-server 端，重启后也可以恢复。[会话活动编辑器补丁](../patches/my_cloud_studio/copilot-session-active-editor-1.150.0.diff) · [聊天标签记忆补丁](../patches/my_cloud_studio/copilot-session-chat-editor-tab-1.150.0.diff)

在默认导航范围下，普通工作台的可见聊天和 Agents 的当前聊天各自保存代码跳转历史。比如 A 在同一个文件从第 20 行跳到第 80 行，再后退到第 20 行。切到 B 浏览后切回 A，恢复 A 的文件和光标位置，仍可前进到第 80 行。Agents 沿用工作集恢复标签，并把保存的行列应用到已打开的代码标签。记录保存在工作区存储，刷新后可以继续使用。[会话导航补丁](../patches/my_cloud_studio/copilot-session-navigation-1.150.0.diff)

桌面聊天侧栏中的 Copilot 会话在首发确认工作目录后，会从该目录创建一个专属终端。首发创建可以在后台完成，同一个项目里的不同会话各有自己的终端。切回会话时，工作台先等终端重连，再选中已有的终端并沿用 shell 当前的目录。终端关闭后，再次进入会话会从会话工作目录补建。切走会话或收起侧栏会取消本次进入触发的终端恢复和补建等待。终端面板收起时也会切换选中的标签。[聊天会话专属终端补丁](../patches/my_cloud_studio/copilot-session-terminal-1.150.0.diff)

Copilot 和 Codex 保留原有首轮命名策略. 每个聊天每完成 10 轮非空用户提问, Agent Host 在后台用原标题和最近 10 个问题复核主题. 每问最多保留 360 个字符, 不附带回答、工具结果或附件正文, 不向当前 Agent 插入消息. 失败、取消、本地命令和自动化消息不计入轮数. 仅在主题明显变化时更新自动标题, 手动改名、明确要求 Agent 改的名称和来源不明的旧标题保持不变.

标题请求复用后台模型服务. 选用 Codex 自定义网关时, 用当前模型单独请求同一网关, 不可用时保留原标题. 模型上报的后台用量计入个人用量看板的模型、项目和会话统计, 即使最终不改名也计量, 不增加聊天轮数或并入某次回答. [后台标题补丁](../patches/my_cloud_studio/chat-periodic-title-1.150.0.diff)

Copilot 和 Codex 在回答进度区显示本轮输入 (↑)、输出 (↓)、缓存命中率、整轮吞吐、首字延迟、调用次数和可识别的子代理数量. 完成后同一组统计显示在时间、模型和用时旁. 有用量数据时, 进行中和完成后的「响应详细信息」共用概览、分模型用量表和调用明细表. 鼠标可移入表内滚动、选取和复制, 点击统计或聚焦后按 Enter、空格可固定, 按 Esc 或点击外部关闭. 数字随用量通知和工作计时更新, 不额外请求模型. 统计包含归属该轮的子请求、子代理和已上报的压缩调用. 缓存是输入的一部分, 总 token 只加输入和输出. [回答与会话统计补丁](../patches/my_cloud_studio/chat-answer-session-usage-1.150.0.diff)

聊天输入区的「会话信息」按整个聊天累计用量、分模型统计、调用次数、缓存命中率与性能样本, 子代理按每轮去重后累计人次. 会话概览和模型表与回答明细同款, 「已加载的调用明细」单独打开逐次调用表. 面板另列当前上下文窗口、组成和可用的费用信息. 宿主随分页返回未加载历史的汇总, 上翻不会重复累计. 回答中按上报进度更新, 手动停止后保留已上报用量. [实时用量补丁](../patches/my_cloud_studio/chat-turn-usage-live-1.150.0.diff)

聊天标题栏「管理自动化」左侧的图表按钮和命令面板的「用量统计」打开同一原生弹窗. 提供商和模型平铺单选, 默认在其下方显示「每日用量」热力图. 热力图按浏览器本地日期默认选中近 30 天, 单击选一天, 按住正向或反向拖动选择包含首尾的连续日期, 点「近 30 天」恢复默认选区. 悬停不改变用量颜色, 选区只描外沿. 选区联动用量概览、每日模型分布、模型用量和项目、会话排行. 柱状图仅提供悬停明细, 点击不切换日期. 每日用量下方依次显示用量概览、每日模型分布、模型用量、项目排行和会话排行. 看板宽度达到 960px 时, 模型用量和两组排行并排显示, 较窄时自动换行. 看板和列表支持滚轮滚动并隐藏滚动条, 模型用量和两组排行各显示至多 5 行, 更多记录在各自列表内滚动查看. 弹窗打开期间每 4 秒读取变化的轮次, 不请求模型. [个人用量看板补丁](../patches/my_cloud_studio/chat-usage-dashboard-1.150.0.diff)

统计范围是当前 Agent Host 下的 Codex 和 Copilot. 宿主在已有的 agent-host.db 的 usage_snapshots 表里按聊天存储身份、轮次保存最新快照, 不存对话正文和标题. 子代理只计入父轮, 重复上报不累加. Copilot 恢复后若换用 SDK 事件 ID, 看板按同一聊天的轮次映射核对分模型用量和已有调用明细. 恢复快照完整覆盖旧快照时, 只统计恢复后的累计值, 保留原始记录. 截断单轮或归档会话保留已记用量. 宿主首次查询时从现有聊天库补入可识别的历史, 跳过不能区分继承记录的分叉和旁聊. 用量按调用结束时间归到浏览器本地日期. 首次打开也会检查已保存的旧快照: Codex 仅在原生日志的轮次、逐次输入和缓存、整段输出唯一匹配时补回调用日期; Copilot 旧版整轮用量和缺时间的差额按关联请求最后一次调用结束时间归日. 请求事件 ID 缺失时, 通过同一 SDK 会话中最后一次 API 调用的唯一结束事件补日期, 不改已有调用时间. 找不到可靠日期的用量不计入日历或日期区间, 可在概览中点击「未归日期用量」单独查看. Copilot 积分仅合计筛选范围完整包含且已上报费用的轮次, 不估算账单.

会话排行按会话 ID 汇总, 和侧栏一样显示主聊天的当前标题. 看板打开时, 即使没有新用量, 每 4 秒也会同步改名和删除. 删除分支只排除该分支的用量, 删除整个会话则排除该会话的全部用量. 本地项目目录不存在时, 对应记录从筛选项、总量、图表和排行中移除, 目录恢复后重新计入. 无工作区聊天的临时目录归入「无项目」. 以上操作不改写原始快照. [用量看板会话同步补丁](../patches/my_cloud_studio/chat-usage-session-sync-1.150.0.diff)

「模型性能」沿用看板的提供商、模型和日期筛选, 按智能体和主模型分行, 可点击表头排序. 整轮按结束日归属, 排除取消、进行中、后台标题和主模型不唯一的记录. P50/P95 为已完成轮次的耗时分位数. 首字和生成速率仅看主模型, 整轮吞吐包含子代理. 工具只统计已知执行结果, 同参失败后再次执行才计重试, 恢复率是重试中成功的比例. 构建和测试只识别能直接判断结果的命令, 不从复合脚本的退出码推断各步骤. 历史只按原生轮次标识恢复, 无可靠样本显示「—」. 不分析用户消息或反馈, 不调用模型评分. [模型性能补丁](../patches/my_cloud_studio/chat-model-performance-1.150.0.diff)

底栏 t/s 为本轮已上报的输出 token 总数除以工作秒数, 包含模型等待和工具执行, 扣除等待用户确认的时间. 会话吞吐按有工作计时的轮次合计输出和用时再相除. 「首字」按主线程和子代理有计时的模型调用逐次平均, 明细显示样本覆盖. 回答明细和个人看板只用提供方有有效计时的调用计算生成速率: 各次扣除首个 token 的输出量之和除以扣除首字延迟后的总秒数. 混合筛选时只有符合条件的样本参与, 看板没有有效样本时显示「—」. Codex 从本轮开始或工具完成到首段文本或推理增量估算首字, 不从局部观测片段推算纯生成速率. 无法对应的计时不补算. 明细还显示主回答首次正文时间、推理 token、工具用时和等待确认时间. 并行工具的重叠时间只计一次. Codex 超出 256 条明细的调用继续参与汇总. [实时与会话性能补丁](../patches/my_cloud_studio/chat-live-performance-1.150.0.diff)

每轮和会话都用对应范围内的缓存读取总量除以输入总量, 不平均各次百分比. 计数不完整时底栏显示「—」, 面板显示「数据不完整」. 点击「已加载的调用明细」可查看当前已加载的调用, 包括模型、输入、缓存读取量、输出和已上报的首字与耗时. 网关内部未上报的调用无法统计. [回合用量补丁](../patches/my_cloud_studio/chat-turn-model-usage-1.150.0.diff) · [会话信息弹窗补丁](../patches/my_cloud_studio/chat-session-info-1.150.0.diff) · [回合用量中文补丁](../patches/my_cloud_studio/chat-turn-usage-zh-cn-1.150.0.diff)

普通工作台的聊天产物和引用包含 GitHub 提交时，未登录或尚未选定可用账号会保留原始标签和链接，暂停查询提交详情。登录或切换账号后自动重新查询。网络故障和权限不足仍会记录警告。[GitHub 提交预览补丁](../patches/my_cloud_studio/github-commit-preview-signed-out-1.150.0.diff)

多根工作区的挂钩设置页会合并同一用户配置在各项目中的副本，每条挂钩单独列出。[用户挂钩去重补丁](../patches/my_cloud_studio/copilot-user-hook-dedup-1.150.0.diff)

同一条命令分批返回输出时，聊天会在原卡片内刷新内容，手动收起后不会被新输出重新展开。[命令输出刷新补丁](../patches/my_cloud_studio/chat-terminal-stream-reuse-1.150.0.diff)

聊天时间线展开后的历史列表支持鼠标滚轮和触控板双指上下滑动。[聊天时间线滚动补丁](../patches/my_cloud_studio/chat-timeline-scroll-1.150.0.diff)

同一请求里，主助手的正式答复后紧接着收到后台完成通知时，收起执行步骤仍会保留原答复和后续更新。重新打开会话时沿用这个分界。“复制最终答复”会按顺序保留两段正文，用空行隔开，不加入通知和工具输出。普通进度仍按原规则折叠。[后台通知与正式答复分界补丁](../patches/my_cloud_studio/chat-background-answer-1.150.0.diff)

普通 Web 工作台的聊天历史默认按项目文件夹分组。项目名旁显示文件夹图标，点击箭头可以单独展开或收起项目，列表会记住折叠状态。会话切换到 worktree 后仍在原项目下显示，刷新后也会保留。[工作目录切换补丁](../patches/my_cloud_studio/chat-worktree-sessions-1.150.0.diff)。同名目录显示路径。无目录记录的对话集中在 `No project`，已归档的对话仍在 `Archived`。[项目分组补丁](../patches/my_cloud_studio/chat-project-groups-1.150.0.diff)

项目行平时显示对话状态，悬停时在同一位置显示展开或收起箭头。状态沿用会话的圆点、点阵动画和待处理等图标，优先显示运行中，其次是待处理、失败和已完成。项目下的主会话及其派生对话逐层缩进，沿用灰色连线。有子对话时可悬停点击箭头独立折叠。已归档的对话仍显示在主会话下。[项目状态与派生层级补丁](../patches/my_cloud_studio/chat-project-fork-branches-1.150.0.diff)

普通 Web 工作台的主会话蓝点汇总主聊天和各分支的未读状态。打开主聊天只将主聊天标为已读，打开派生对话只将对应分支标为已读。最后一条未读聊天被查看后，主会话蓝点消失。[主聊天已读补丁](../patches/my_cloud_studio/chat-main-read-1.150.0.diff)

聊天侧栏滚动时，置顶行的树线与下方列表保持对齐。[置顶行对齐补丁](../patches/my_cloud_studio/chat-session-sticky-scroll-alignment-1.150.0.diff)

Agents 复用官方会话列表模型处理 Inbox、比较组及原生分组。派生对话接入该模型，显示在直接来源下方。有子对话的分支默认展开，可点左侧箭头单独收起，列表会记住手动选择。来源因归档等条件从当前列表滤除时，派生对话显示在主会话下。[派生对话树补丁](../patches/my_cloud_studio/chat-fork-tree-1.150.0.diff)

在普通工作台或 Agents 删除一个中间派生对话时，它的子对话接到同一会话内最近仍存在的祖先下。重开后沿用这个层级。没有可用祖先时，子对话显示在主会话下。[派生对话删除补丁](../patches/my_cloud_studio/chat-fork-reparent-1.150.0.diff)

开启 `--enable-remote-storage` 后，普通 Web 工作台与桌面、手机 Agents 共用服务器上的会话分组，适用于在该服务器运行且带项目目录的 Agent Host 会话。普通 Web 工作台侧栏的「新建会话」与「新建分组」按钮并排等宽。Agents 用文件夹图标新建分组。分组可以留空，也可以改名、建立子组和从组内新建会话。同一层级的共享分组名称唯一，会话标题可以重复。已有会话和从顶部新建并首发的会话按项目目录查找根层同名分组，找不到就创建。两个路径下的同名项目用路径区分默认分组。给分组改名时，已有成员仍在该组，下一次顶部新建会话重新按项目名查找。

Web 会话的项目和工作目录元数据保留服务器 URI 路径，Windows、macOS 和 Linux 浏览器共用同一种格式。共享分组的路径运算不使用浏览器平台的文件系统规则，也不将 Linux 文件名中合法的反斜杠替换成目录分隔符。启动缓存里的会话身份尚未登记时，不保存新的分组归属；身份登记后刷新列表并使用已登记的完整会话 URI，派生对话仍保留各自的标识。此修复不自动删除或合并已有分组。[跨平台分组身份补丁](../patches/my_cloud_studio/chat-session-group-identity-1.150.0.diff)

电脑上可以拖动共享分组。放到另一个分组标题的中间会移入该组，放到标题的上、下边缘会插到该组的前、后。拖到顶层分组的边缘可将子组移回顶层。手动顺序随分组保存并跨端同步，之后新增的分组按名称排在已排序的分组后面。[分组拖放补丁](../patches/my_cloud_studio/chat-session-group-drag-1.150.0.diff)

普通 Web 工作台默认将“自动化”（日历）排在第一位，“聊天”（对话气泡）排在第二位，项目组排在后面。这两个系统组常驻，即使没有对话或筛选结果为空也会显示。系统组标题不显示“将所有内容标记为已完成”按钮，右键菜单保留该操作。[系统分组标题补丁](../patches/my_cloud_studio/chat-system-group-headers-1.150.0.diff)

将系统组或项目组拖到另一个顶层组标题的上、下边缘即可调整顺序。手动排序优先于默认顺序，刷新或重启后保留位置。系统组不能重命名、删除、嵌套或接收拖入的会话。[系统分组排序补丁](../patches/my_cloud_studio/chat-system-group-order-1.150.0.diff)

在普通 Web 工作台，将鼠标移到系统组标题上，右侧会显示 `+`；触屏设备上始终显示。点击“聊天”的 `+` 新建不绑定项目的普通对话，不会改变下次新建聊天时的默认项目。点击“自动化”的 `+` 打开新建任务窗口，默认选择“无工作区”，也可以改选项目。自动化窗口中的“无工作区”只表示任务不绑定项目，独立运行的对话仍归入“自动化”。普通项目组沿用原来的新建方式。[系统分组新建入口补丁](../patches/my_cloud_studio/chat-system-group-create-1.150.0.diff)

重新打开无项目聊天时，输入框显示 `No Workspace`，后台仍使用原工作目录。Codex Desktop 自动生成的目录不作为项目分组，使用自定义模型提供方时也按会话来源识别。已经保存的分组仍可见。将普通侧栏中的单条会话拖到同一 Agent Host 的另一聊天输入框，可以添加聊天引用。[无项目会话与聊天引用补丁](../patches/my_cloud_studio/chat-workspace-references-1.150.0.diff)

电脑上将主会话拖到目标共享分组的标题上, 或在会话菜单中选「移动到分组」. 派生聊天和下级分支一起移动, 不再弹出选择菜单. 子聊天即使因筛选单独显示, 也不能单独改组. 不能把会话拖到另一个会话下. 移动只修改分类, 不改变工作区、聊天历史或委派关系. 旧版单独移出的子聊天按真实来源显示. 分组本身仍支持排序和子分组. [共享会话分组补丁](../patches/my_cloud_studio/chat-session-groups-1.150.0.diff)

分组只负责分类, 拖动不能改变父子关系. 新建独立会话时, 默认聊天就是根. [手动新建嵌套聊天](../patches/my_cloud_studio/session-nested-parent-1.150.0.diff) 归所属会话的根聊天, Agent 在同会话中新建聊天归调用者, Fork 和 SideChat 归实际来源. 父聊天及其祖先可以管理下级. 任务结束后, 父子关系保留. 普通聊天不自动汇报, 明确分配任务时才记录执行和回报. 兄弟聊天和独立会话可以传话、查询上下文和等待回执, 不能相互控制. [协作任务协议](./session-collaboration-protocol.md) · [分组与协作权限补丁](../patches/my_cloud_studio/session-collaboration-1.150.0.diff)

普通工作台和 Agents 在会话列表中显示当前协作任务. 缩进按直接父对话排列, 跨级委派不改变层级. 收起父对话后显示下级任务摘要, 悬停标识可看状态、模型、耗时和用量. 右键可定位父对话, 并按宿主允许的操作补充消息、排队发送、停止、继续或停止整个任务分支. 有文件快照时可查看修改. 聊天转回普通轮次后不再显示上次任务的标识和操作.

普通工作台按当前分组层级连接派生会话的树线, 「新建分组」随界面显示中文. [分组树线与翻译补丁](../patches/my_cloud_studio/chat-session-group-rendering-1.150.0.diff)

子分组行接上父分组的竖线并用横线连到自己的图标，同层最后一个子分组收成拐角。会话增删或移动后重新计算各行的树线。拖动会话或分组时，指针越过分区边界或行边界后要再移动 3 像素才切换落点，避免停在边界附近时来回闪烁。[分组树线与拖动吸附补丁](../patches/my_cloud_studio/session-group-guides-snap-1.150.0.diff)

鼠标左键或触摸点击会话列表的空白处不会清空选中，当前对话所在的行保持高亮，之后还能在列表里找到它。点在行上的选择照常处理。[会话列表保留选中补丁](../patches/my_cloud_studio/sessions-list-keep-selection-1.150.0.diff)

分组顶层的对话行不画层级树线。对话保存在分组顶层时，它和会话行同级显示，不再按嵌套对话的样式画竖线和拐角。[分组顶层对话树线补丁](../patches/my_cloud_studio/sessions-list-group-chat-guides-1.150.0.diff)

分组菜单提供「删除分组」。删除前先确认，确认后子分组和组内的会话一并删除，无法恢复。列表里找不到已保存在分组中的会话时给出提示，说明它是未创建、已归档、处于对比中，还是无法解析会话标识或项目路径；分组里保存了会话却没有任何会话行时也会提示。[分组删除补丁](../patches/my_cloud_studio/session-group-delete-1.150.0.diff)

普通工作台打开工作区文件时，也列出只在某个文件夹里新建、没有记录该工作区文件的会话，按会话的工作目录是否在窗口的工作区文件夹内判断。记录了其它工作区文件的会话仍然不显示。[会话作用域补丁](../patches/my_cloud_studio/session-workspace-file-folder-fallback-1.150.0.diff)

Agent Host 按窗口汇总直连模型。某个窗口刚连接、扩展还没注册模型时推送的空清单不再清掉其它窗口的直连模型，发送时恢复会话不会因为另一个窗口还没加载完而报模型不可用。所有窗口都还没有模型或都已断开时，沿用最近一次的直连模型。[直连模型汇总补丁](../patches/my_cloud_studio/byok-bridge-direct-models-1.150.0.diff)

调用列表的序号画在列表项外侧，位数变多时起始留白随之加宽，序号不会被列表边缘裁掉。[调用明细序号宽度补丁](../patches/my_cloud_studio/chat-model-call-index-width-1.150.0.diff)

普通工作台和 Agents 里的鼠标样式统一为默认箭头，不再随按钮、链接、输入框和拖动区域变化。[工作台光标补丁](../patches/my_cloud_studio/workbench-cursor-default-1.150.0.diff)

模型调用明细在模型名后显示调用完成的墙上时间。悬停框里的调用列表可以用鼠标滚轮滚动，滚到边界后交给悬停框。[调用明细时间与滚动补丁](../patches/my_cloud_studio/chat-model-call-wall-clock-1.150.0.diff)

自托管 Web 的聊天输入框不显示添加 BYOK 模型的横幅，可从模型选择器查看可用模型。已登录但缺少 Copilot 权限时仍会提示。判断模型是否可用时会计入渲染端的直连模型。[Web BYOK 登录补丁](../patches/my_cloud_studio/byok-web-sign-in-1.150.0.diff) · [自托管模型提示补丁](../patches/my_cloud_studio/byok-code-server-models-notice-1.150.0.diff)

Web 普通工作台和 Agents 通过远程 Agent Host 打开聊天时自动使用 VS Code 原生历史分页，首屏请求最近 5 轮已完成的对话，每页目标大小约 4 MiB。向上滚动或搜索历史时按需加载更早的对话，断线恢复沿用原生分页恢复机制。单轮超出目标大小时仍可能返回更大的页面。[聊天历史分页补丁](../patches/my_cloud_studio/chat-history-pagination-1.150.0.diff)

当聊天停留在底部或没有可见视图时，已加载历史超过 5 轮且约一分钟没有新历史变化，浏览器会尝试刷新到最近一页。达到 30 轮时会提前尝试。翻看旧消息、查找、生成回复、等待已排队的请求或处理检查点和未审阅编辑时会暂缓回收。每次回收会重新请求最近一页并换用新的分页游标，完整记录仍保存在服务端，旧消息可以再次上翻加载。[聊天历史回收补丁](../patches/my_cloud_studio/chat-history-window-1.150.0.diff)

聊天行回收时会释放反馈问卷持有的旧回复。会话销毁时清除本地历史，最后一个聊天订阅引用释放时丢弃订阅快照。系统通知可通过会话地址重新打开聊天。[聊天销毁回收补丁](../patches/my_cloud_studio/chat-history-disposal-1.150.0.diff)

普通工作台的左侧时间线显示已加载轮次，点击标题会跳到该轮。到达时间线顶部后可用向上箭头继续加载旧轮次。时间线打开或悬停展开时会暂缓回收，旧页回收后对应的预览也会释放。[时间线分页补丁](../patches/my_cloud_studio/chat-timeline-pagination-1.150.0.diff)

流式回复的首批正文立即刷新，连续到达的正文按约 300 ms 合并刷新。工具交互和回复结束等状态变化立即刷新，并带上已收到的正文。[流式刷新补丁](../patches/my_cloud_studio/chat-stream-refresh-1.150.0.diff)

普通工作台和 Agents 的聊天输入框会保护尚未同步的本地草稿，避免回复期间的模型状态更新覆盖刚输入的文字。停止回复前立即将草稿保存到本地输入模型，远端草稿同步仍使用原有的 500 ms 防抖。[草稿保护补丁](../patches/my_cloud_studio/chat-input-draft-1.150.0.diff)

普通聊天模型列表最多显示 6 个可选项，更多选项可滚动查看。推理强度等模型设置按内容收高，内容较多或窗口较矮时可以滚动。[模型选择器高度补丁](../patches/my_cloud_studio/chat-model-picker-height-1.150.0.diff)

Agents 手机版复用 VS Code 的 `bundle-mobile`，构建时设 `VSCODE_BUILD_WEB_MOBILE=true` 随包发布。手机打开原网址并登录后自动进入手机版，可以打开同一个 Agent Host 上的会话。新建会话时，点 `Select Repository` 并选中服务器上的项目文件夹，按钮会显示所选目录名。[Agents 手机版补丁](../patches/my_cloud_studio/agents-mobile-1.150.0.diff)

手机版默认跟随系统外观，也尊重工作台的主题设置。浅色使用奶油底和粉彩分组，深色使用暗紫灰底、淡紫主按钮和低亮度的粉彩分组。高对比度模式和代码语法高亮沿用工作台主题。右上角新建会话的 `+` 在浅色模式下使用浅紫底和深紫图标。聊天区的长路径可换行，宽代码块可在块内横向滚动。屏幕阅读器的工具播报文本不会覆盖聊天消息。

会话列表保留 Agents 的分组和权限设置。支持无工作区聊天时，点 `Chats` 右侧的 `+` 新建普通聊天。点 `Automations` 进入任务列表，点右侧的 `+` 打开默认选中「无工作区」的新建表单。点项目或会话行尾的「更多」或长按该行可打开原有操作菜单。

在手机浏览器通过 HTTPS 访问实例，使用浏览器或系统菜单添加到主屏幕。支持的系统会以独立窗口打开当前实例，名称和图标沿用 `app-name` 和 `app-icon`。手机专属样式随 `bundle-mobile` 加载，电脑普通工作台和 Agents 保留原来的样式与启动方式。[手机端样式补丁](../patches/my_cloud_studio/agents-mobile-pastel-1.150.0.diff)

VS Code 的桌面 Agents Web 入口用于 CDN 构建，定制版将桌面 Agents 随 `server-web` 构建发布。在电脑浏览器或 PWA 的普通工作台顶部点 `Open Agents`，从 Agents 顶部点 `Back to Editor` 回到原编辑器。第一次打开时加载 Agents，之后在同一页面内切换，保留编辑器和终端状态。可从已启动的 Copilot 会话菜单选 `Open in Agents`，在 Agents 中继续同一条对话。在 Agents 会话列表中选 `Open in` → `Editor Window`，可在原工作台打开所选的 Copilot 对话。`Automations` 使用服务器 Agent Host 的调度功能。[Agents 电脑版补丁](../patches/my_cloud_studio/agents-desktop-web-1.150.0.diff)

切回普通工作台后，桌面 Agents 连续隐藏两小时就会移除浏览器里的 Agents iframe，下一次打开时重新加载。卸载前最多等待五秒保存视图状态，提前打开会取消本次卸载。已保存的会话和聊天历史仍由 Agent Host 管理，未持久化的草稿或界面状态可能丢失。[Agents 清退补丁](../patches/my_cloud_studio/agents-idle-unload-1.150.0.diff)

在桌面 Agents 的用户设置 JSON 中填写 `"sessions.showTitleBar": false` 并刷新页面，可隐藏整条顶栏。改回 `true` 或删除该设置后刷新可恢复。隐藏顶栏后，可从命令面板运行 `Back to Editor`。[Agents 顶栏补丁](../patches/my_cloud_studio/agents-titlebar-visibility-1.150.0.diff)

普通工作台和桌面 Agents 可以共用一条 `cmd+l` 绑定，执行 `workbench.action.toggleSidebarAndActivityBar`。活动栏开启时同时关闭主侧栏和活动栏，活动栏关闭时同时开启两栏。普通工作台显示时会恢复原活动栏位置，桌面 Agents 控制聊天旁边的 `Session Activity Bar`。快捷键的 `when` 可设为 `!layoutMode && !inZenMode && (!isSessionsWindow || agentSessionsDesktopLayout)`。[侧栏与活动栏快捷键补丁](../patches/my_cloud_studio/sidebar-activity-bar-visibility-1.150.0.diff)

Markdown 编辑器的大小上限从 64 KB 提到 256 KB。不超过上限的 `.md` 按 `workbench.editorAssociations` 打开成 Markdown 编辑器，不再因为文件大小退回文本编辑器；超过上限的文件仍退回文本编辑器，或用 `Reopen Editor With` 显式打开。[Markdown 编辑器大小上限补丁](../patches/my_cloud_studio/markdown-editor-max-file-size-1.150.0.diff)

未登录时，工作台向 Agent Host 索取会话绑定的 SDK 安装记录不再报错。运行时因为没有策略上下文拒绝列出技能或 MCP 安装时按空清单处理，已配置的 MCP 服务器仍会列出。[策略上下文补丁](../patches/my_cloud_studio/customization-installations-policy-context-1.150.0.diff)

Agent Host 的文案跟随窗口的界面语言。Agent Host 没有窗口上下文，启动时沿用启动参数、配置文件或最近一个窗口上报的语言加载语言包。[Agent Host 语言补丁](../patches/my_cloud_studio/agent-host-nls-language-1.150.0.diff)

终端命令确认里的辅助权限审核提示和 `Explain` 按钮在简体中文下显示中文。官方语言包不含这些较新的文案。[权限提示中文补丁](../patches/my_cloud_studio/permission-prompt-zh-cn-1.150.0.diff)

终端命令确认里的 `Explain` 在发起对话所在的编辑器组里打开侧边聊天，不再新开侧边分组。[Explain 分组补丁](../patches/my_cloud_studio/terminal-explain-current-group-1.150.0.diff)

会话初始化时，若扩展贡献的默认智能体只有数据而没有实现（扩展主机还没注册实现，或扩展未登录），不再抛出 `No default agent registered`，只记调试日志；发送请求时仍按没有默认智能体处理。没有任何默认智能体被贡献时仍按原样报错。[默认智能体回退补丁](../patches/my_cloud_studio/chat-default-agent-fallback-1.150.0.diff)

读取最近打开的工作区文件时，文件已被删除不再打 WARN，其余读取失败照旧告警。[最近工作区缺失文件补丁](../patches/my_cloud_studio/sessions-recent-workspaces-missing-file-1.150.0.diff)

Agent Host 协议里读取、解析或监听本地文件资源（`resourceRead`、`resourceResolve`、`createResourceWatch`）返回 `Resource not found` 时不再按请求失败告警，客户端和服务端日志都跳过。[文件探测未找到补丁](../patches/my_cloud_studio/agent-host-file-probe-notfound-1.150.0.diff)

子代理的用量事件重发父轮次聚合时沿用父轮次最近一次取到的上下文归因，不再把「会话信息」里的分类明细清掉。主代理自己的用量事件仍等归因补报到达后才显示；同一轮多个归因读取逆序完成时，只允许最新发起的读取更新缓存，避免旧结果覆盖新结果；轮次结束后归因不带到下一轮。[上下文归因保留补丁](../patches/my_cloud_studio/chat-context-attribution-keep-1.150.0.diff)

`/compact` 的用量断言补上回合用量补丁加入的 `turnModelCalls`。压缩调用的完成时间是墙上时间，单独断言为数字，其余字段仍整体比较。[压缩用量断言补丁](../patches/my_cloud_studio/chat-compact-usage-assertion-1.150.0.diff)

code-server 的普通工作台也注册本机 Agent Host 的会话提供方，会话列表和聊天里的自动化工具（`listAutomations`、`configureAutomation` 等）可以使用服务器上的 Agent Host。桌面窗口原本就注册，纯 Web 窗口仍然不注册。[编辑器窗口本地会话提供方补丁](../patches/my_cloud_studio/agents-editor-window-local-provider-1.150.0.diff)

服务器上由 code-server 启动的 Agent Host 也公布一次性自动化和已有会话跟进，可以定时向已有会话发送后续消息。桌面主进程启动的宿主原本就公布，未知启动形态仍然不公布。[服务器宿主定时会话补丁](../patches/my_cloud_studio/automation-server-host-conversations-1.150.0.diff)

code-server 下一次性定时（Send Later）默认打开，可以在聊天里让智能体定时向已有会话发送后续消息，其它构建保持上游的默认关闭。在设置里把 `sessions.sendLater.enabled` 设为 `false` 可以关掉。[一次性定时默认补丁](../patches/my_cloud_studio/sessions-send-later-default-1.150.0.diff)

在本机 Agent Host 对话中，可以说“每分钟在当前对话里回复你好，十分钟后停止”。服务器工具 `create_host_automation` 用 `target = currentChat` 绑定当前对话，工作台工具 `configureAutomation` 使用 `target.kind = currentChat`。把频率写进计划，提示词只描述单次动作。每次投递都沿用该对话的上下文和权限，默认跟随会话模型。

设置时限时，先从 `list_host_automations` 获取服务器当前时间，再用 `disableConditions` 指定一个 `afterDate` 条件。`date` 必须是带时区的 ISO 8601 时间，新设或修改的时间必须在将来。到达截止时刻即停止后续调度，已排队或执行中的消息仍可继续。修改任务时省略该字段会保留原截止时间，传 `[]` 可清除限制，不会自动恢复已停用的任务。一次性任务只需设置 `runAt`。

自动化表单会显示“发送到：原对话标题”。从空白表单新建本地独立任务时，“复用任务对话”默认开启，后续运行沿用首轮创建的会话。关闭后每轮新建对话。编辑已有任务保留原设置。

本机周期和手动任务可在“模型顺序”中按优先级勾选同一智能体的多个模型，用上下箭头调整顺序，取消勾选会自动重新编号。“跟随会话”可排在任意位置，沿用会话当时的模型和推理强度。没有绑定原对话或可复用的任务会话时，这一项会跳过，不能单独选它保存。重置后按原会话或任务模板的默认选择执行。

勾选具体模型后，右侧可单独选择该模型支持的推理强度。选择“默认”不覆盖原配置，未提供可选档位的模型不显示控件。调序时档位随模型移动。运行时若指定档位已不可用，跳到下一项。任务结束后恢复原会话的选择；如果用户已经切换了模型或档位，则保留新选择。

自动化工具用 `models` 读写顺序，例如 `["$followSession", {"id":"模型 ID","reasoningEffort":"high"}, "备用模型 ID"]`。仅指定 ID 表示使用默认配置，跟随会话不能指定档位。更新时省略 `models` 保留原设置，传 `[]` 重置。

每次运行重新解析并去重，跳过目录里已下架的模型。遇到限流、额度不足等明确的模型拒绝，且当前轮次还没有输出、推理或工具调用时，才按顺序尝试下一项。切换模型不重复执行前置命令，也不改变下次运行的顺序。运行历史显示尝试的模型，悬停可查看顺序。一次性延后发送不使用这套机制。[模型顺序补丁](../patches/my_cloud_studio/automation-model-priority-1.150.0.diff)

本机周期和手动任务默认关闭「前置命令」, 按原流程发送必填的任务提示词. 开启后填写 Shell 命令, 原提示词改为可选的「任务上下文」. 同一次编辑中关闭再打开会恢复命令和超时草稿, 关闭并保存会移除命令配置. 复制任务只复制配置, 不复制检测结果和命令状态.

开启后, 右键「运行检测」和定时触发都会先执行命令. 列表的「上次运行」按最近一次检测显示和排序, 详情中分开显示任务上下文、前置命令、最近检测和智能体运行历史. 自动化工具沿用 `preScript` 和 `preScriptTimeoutSeconds` 设置命令和超时, 此时任务的 `prompt` 可省略. Agent Host 在第一个项目目录中用 `/bin/sh -c` 执行命令, 无项目时使用主目录. 默认上限 60 s. 一次性定时消息不执行前置命令.

命令可在 stdout 先打印日志, 最后一行非空内容应为 JSON 对象, 例如 `{"summary":"发现 1 个异常","prompt":"请分析网关断开原因","state":{"cursor":42}}`. 三个字段均可省略:

- `summary` 仅用于面板的最近一次检测摘要. 不保存 stdout 和 stderr 日志.
- `prompt` 为非空文本时才调用智能体. 同一条消息依次包含可选的固定上下文、任务 ID、任务名称、前置命令原文和本次检测结果, 不写回任务定义. 任务 ID 是宿主资源标识, 更新任务时使用 `listAutomations` 返回的带提供方前缀的完整 ID. 命令原文不会展开环境变量, 请用环境变量引用密钥, 不要直接写进命令. 无输出或 `prompt` 缺失、为 `null`、空串或纯空白时不创建智能体运行记录.
- `state` 只给同一任务的下一次命令使用, 不添加到智能体消息或面板. 首次执行没有 `AUTOMATION_STATE`. 后续从该环境变量读取 JSON 文本, 例如 Python 用 `json.loads(os.environ.get("AUTOMATION_STATE", "{}"))` 读取上例的对象. 返回新值会整体覆盖旧值, 省略保留原值, `null` 清空. 字符串也按 JSON 编码, `0`、`false` 和空串都是有效状态.

手动和定时检测共用同一个状态. 检测成功后即使不调用智能体或智能体正忙, 也会保存最新状态. 非零退出、超时、无效 JSON 或结果行超过 32 KiB 时显示检测失败, 不调用智能体, 也不更新状态. 状态保存在宿主的自动化存储中, 不累积历史. 暂停、重启或调整超时保留状态; 更换命令、修改任务的首个工作目录、关闭前置命令并保存或删除任务时清空.

同一任务的前置命令尚未结束时跳过本次检测. 智能体忙时仍会检测, 新异常合并到内存中的一条待处理消息, 保留最新 32 KiB 并标明截断, 待上一轮结束再投递, 任务信息只附带一次. 暂停、编辑、删除、到期或宿主退出会清理正在执行的检测和待处理内容, 已投递的消息不撤回. [自动化前置命令补丁](../patches/my_cloud_studio/automation-pre-script-1.150.0.diff)

未配置前置命令且原对话忙时，每个周期任务最多排队一条请求。上一轮报错后，新一期任务仍可在原对话独立开始，不重试旧请求，也不需要手动发消息。排队时显示等待，轮次开始后显示运行中，回答结束后才显示完成或失败。运行历史保留失败原因。一次性延后发送和仅记录过投递的旧历史仍显示“已投递”。[原对话运行状态补丁](../patches/my_cloud_studio/automation-conversation-turns-1.150.0.diff)

可在“管理自动化”里暂停、恢复或删除任务。暂停只停止后续调度，已排队的请求可在对话中撤回。删除原会话、删除对话或将对话移出原会话时，相关周期计划自动暂停。删除任务及其运行历史会保留原对话。[周期任务投递原对话补丁](../patches/my_cloud_studio/automation-recurring-current-chat-1.150.0.diff)

在 code-server 普通 Web 工作台的 Chat 面板顶部，点击“新建会话”（＋）左侧的日历按钮即可打开“管理自动化”，也可以在命令面板执行 `Chat: Manage Automations`。日历按钮不依赖工作台标题栏或命令中心。关闭 `chat.automations.enabled` 或 `chat.automations.modal` 会隐藏按钮。面板支持查看、新建、编辑和删除本机 Agent Host 上的自动化，也会显示一次性定时请求。Agents 窗口的一次性定时请求仍在聊天输入框的定时列表里管理。

普通工作台中，绑定定时任务的原对话和独立自动化运行生成的会话都显示日历。同一个任务多次使用同一会话只计一次，任务全部暂停后日历变灰，仍可点击恢复。点击会话日历只显示本会话的任务，仍可暂停或恢复。点击标题旁的“全部自动化”或从顶部日历打开可查看完整列表，不再显示左侧分类栏。已有时钟的列表沿用时钟显示一次性消息，其他列表将待发送的一次性消息计入日历。回答中、等待确认和错误仍使用原生会话状态。[会话日历补丁](../patches/my_cloud_studio/automation-session-calendar-1.150.0.diff)

自动化表格在“上次运行”右侧显示“添加时间”，按本地时间显示任务创建日期和时刻，可按从新到旧或从旧到新排序。普通工作台新建本地任务时隐藏“在云端运行”开关和“预览”标记，列表不提示云端自动化不可用或已禁用。编辑或复制云端任务时仍标明云端运行位置。[工作台 Automations 面板补丁](../patches/my_cloud_studio/code-server-workbench-automations-panel-1.150.0.diff)

运行历史按日期分组。发往原对话的任务每次投递保留一张卡片，显示任务名、项目（如有）、时间和投递结果；点击可打开当初绑定的具体对话。本地独立任务的详情按每次运行记录查找对话，不受当前工作区列表限制。复用同一对话时，最近一次运行显示会话卡片，较早的记录显示各自的时间和结果，点击可打开同一对话。对话暂不可用时仍显示运行时间和结果，加载后可直接打开。普通工作台新建任务时按活动文件或 Explorer 选中目录预选项目，单项目工作区可直接预选项目根目录；已有任务和 Agents 窗口不受当前工作区影响。普通 Web 工作台按项目分组时，有项目的对话仍留在所属项目下。选择“不使用工作区运行”时，手动对话归入“聊天”，任务生成的对话归入“自动化”。同一任务只显示当前筛选下最新创建的未归档对话，点击可打开该对话；较早的运行仍可从“管理自动化”中的运行历史查看。临时工作目录不再单独生成项目组。复制任务默认暂停，删除发往原对话的任务会明确保留原聊天及已发送消息。智能体搜索自动化工具时可识别稍后提醒和周期任务，不会用 Shell 等待代替调度。[自动化跨工作台体验补丁](../patches/my_cloud_studio/automation-workbench-ux-1.150.0.diff)

启用简体中文语言包并重新加载窗口后，在命令面板搜索“管理自动化”。自动化列表、创建和编辑表单、触发条件、高级设置、运行历史及操作确认使用项目补充的简体中文译文。任务名称、提示词和 Cron 表达式保留原内容，其他界面语言仍使用原语言包。[自动化简体中文补丁](../patches/my_cloud_studio/automations-zh-cn-1.150.0.diff)

启用 `--enable-remote-storage` 后，可以在同一实例的电脑版通过 `Manage Language Models` 配置 BYOK，并在手机版使用。选好项目后，点输入框旁的模型名称，在 `Configure Session` 的 `Model` 中选好首条消息使用的模型。

Linux x64 独立包复用微软的标准 `server-web` 构建和 Coder 的 pnpm 发布流程。使用 `.node-version` 所指定的 Node 版本：

```bash
corepack enable pnpm
git submodule update --init
quilt push -a
ELECTRON_SKIP_BINARY_DOWNLOAD=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 pnpm install --frozen-lockfile
pnpm run build
VERSION=4.150.0-byok VSCODE_TARGET=linux-x64 VSCODE_BUILD_WEB_MOBILE=true pnpm run build:vscode
KEEP_MODULES=1 VSCODE_TARGET=linux-x64 pnpm run release
```

Cloud Studio 的 Debian 安装包统一使用 xz 6 级压缩。用 `dpkg-deb` 打包时传入 `-Zxz -z6`。

本机生成的 code-server 安装包及其他最终构建产物统一放在 `/root/files/`。

## Highlights

- Code on any device with a consistent development environment
- Use cloud servers to speed up tests, compilations, downloads, and more
- Preserve battery life when you're on the go; all intensive tasks run on your
  server

## Requirements

See [requirements](https://coder.com/docs/code-server/latest/requirements) for minimum specs, as well as instructions
on how to set up a Google VM on which you can install code-server.

**TL;DR:** Linux machine with WebSockets enabled, 1 GB RAM, and 2 vCPUs

## Getting started

There are four ways to get started:

1. Using the [install
   script](https://github.com/coder/code-server/blob/main/install.sh), which
   automates most of the process. The script uses the system package manager if
   possible.
2. Manually [installing
   code-server](https://coder.com/docs/code-server/latest/install)
3. Deploy code-server to your team with [coder/coder](https://cdr.co/coder-github)
4. Using the [code-server feature for
   devcontainers](https://github.com/coder/devcontainer-features/blob/main/src/code-server/README.md),
   if you already use devcontainers in your project.

If you use the install script, you can preview what occurs during the install
process:

```bash
curl -fsSL https://code-server.dev/install.sh | sh -s -- --dry-run
```

To install, run:

```bash
curl -fsSL https://code-server.dev/install.sh | sh
```

When done, the install script prints out instructions for running and starting
code-server.

> **Note**
> To manage code-server for a team on your infrastructure, see: [coder/coder](https://cdr.co/coder-github)

We also have an in-depth [setup and
configuration](https://coder.com/docs/code-server/latest/guide) guide.

## Questions?

See answers to [frequently asked
questions](https://coder.com/docs/code-server/latest/FAQ).

## Want to help?

See [Contributing](https://coder.com/docs/code-server/latest/CONTRIBUTING) for
details.

## Hiring

Interested in [working at Coder](https://coder.com/careers)? Check out [our open
positions](https://coder.com/careers#openings)!

## For Teams

We develop [coder/coder](https://cdr.co/coder-github) to help teams to
adopt remote development.
