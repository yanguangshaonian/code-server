# code-server

[!["GitHub Discussions"](https://img.shields.io/badge/%20GitHub-%20Discussions-gray.svg?longCache=true&logo=github&colorB=purple)](https://github.com/coder/code-server/discussions) [!["Join us on Slack"](https://img.shields.io/badge/join-us%20on%20slack-gray.svg?longCache=true&logo=slack&colorB=brightgreen)](https://coder.com/community) [![Twitter Follow](https://img.shields.io/twitter/follow/CoderHQ?label=%40CoderHQ&style=social)](https://twitter.com/coderhq) [![Discord](https://img.shields.io/discord/747933592273027093)](https://discord.com/invite/coder) [![codecov](https://codecov.io/gh/coder/code-server/branch/main/graph/badge.svg?token=5iM9farjnC)](https://codecov.io/gh/coder/code-server) [![See latest](https://img.shields.io/static/v1?label=Docs&message=see%20latest&color=blue)](https://coder.com/docs/code-server/latest)

Run [VS Code](https://github.com/Microsoft/vscode) on any machine anywhere and
access it in the browser.

![Screenshot](./assets/screenshot-1.png)
![Screenshot](./assets/screenshot-2.png)

## 自用补丁维护注意事项

每次新增、修改或迁移补丁前，必须检查目标官方版本的实际实现及对应测试；官方已经支持的不得重复实现，部分覆盖的只补必要差异。未确认的必须先核实，不得直接重放旧补丁。这是硬性准入要求。

本次基线为 code-server v4.145.2（302bc774），VS Code 1.145.2（c4453f8e）；开始修改前已通过 Git 回退并确认主仓库和子模块干净。旧隔离目录和旧 deb 不作为本轮交付。

| 行为 | 官方已做，我们不重复做 | 官方缺口与本轮处理状态 |
| --- | --- | --- |
| 远程资源 URI | 官方 createEditorRemoteAgentHostResourceUriMapper 已接入客户端和附件路径。 | 不移植旧 transport URI 转换。 |
| 远程 BYOK | 复用现有模型协议与桥接机制。 | getAddModelsUnavailableReason 仍拒绝远程 Copilot；接线修复待实施验证。 |
| 断连后直连模型 | 复用 Copilot SDK provider 配置。 | 注册表仍移除断连模型，会话仍使用 loopback proxy；服务端配置保留待实施验证。 |
| 编辑审阅 | 官方已使用 resourceAuthority。 | changeset 路径仍有所属 mapper TODO，实际编辑流程待核实。 |
| 活动项目目录、快照源路径、回复文件和目录链接 | 复用官方目录状态、快照和资源 mapper。 | 分别核对直接控制路径后决定最小修改，不整套移植旧文件上下文补丁。 |

### 构建与交付约束

- 只构建 Linux x64 的 server-web，设置 `VSCODE_BUILD_TARGET=server-web VSCODE_TARGET=linux-x64`；不构建 desktop 或纯 server。
- 未构建目标的独立错误忽略，不为其修改代码；共享依赖实际阻止 server-web 构建时才处理。不得把 desktop 全量检查作为 web 交付的额外门槛。
- 只修复核心功能、构建阻塞或严重问题，低概率边界和非必要重构不扩大处理。

### 本轮实际处理

| 行为 | 官方已有，不重复做 | 官方未做，本轮实际做法 |
| --- | --- | --- |
| 远程附件 URI | 复用官方双向 mapper 和附件映射。 | 不移植旧 transport。 |
| 远程编辑器 BYOK | 复用官方协议客户端和注册表。 | 接通模型同步、反向推理及主进程 WebSocket 入口，开放远程编辑器模型添加；独立远程 Agent Host 的限制保留。 |
| 断连保留直连模型 | 复用 Copilot SDK provider。 | 可等价表达的配置在服务端直连，内存缓存断连后保留；其余配置继续桥接。重启后需重新同步。 |
| 凭据日志 | 复用官方日志 replacer。 | 仅隐藏新增 BYOK 模型同步消息参数。 |
| 活动目录、快照提示、链接和审阅边界 | 保留官方实现及 mapper。 | 本轮不移植这些非致命体验补丁，不宣称官方全部修复。 |
| 构建目标 | 使用官方 server-web 产品任务。 | core-ci 增加 server-web 筛选，避免生成其他两个 bundle。 |

实现保存在 `patches/remote-byok-1.145.2.diff`，不包含构建生成的 Copilot 清单变化。
本轮隔离目录：`/root/workspace/code-server-builds/rebuild-4.145.2`。
server-web 正式构建已完成；断连注册表等核心测试共 10 项通过，未进行真实供应商及浏览器断连端到端验收。构建是未提交补丁的工作区快照，官方提交号不代表自用补丁已提交。未部署或替换当前服务。

最终 deb：`/root/workspace/code-server-builds/rebuild-4.145.2/release-packages/code-server_4.145.2-byok_amd64.deb`（约 228 MiB）。发布入口已验证为 `4.145.2-byok / Code 1.145.2`，deb 架构 amd64，Debian 版本为 `4.145.2~byok`。
SHA256：`dfe5f659456a4554cf837109f6452b4ec19e0971826bdb6211503bfa664688f6`。
分支清理：已在禁止交互认证的条件下尝试删除远端 `byok/server-owned`，因当前无可用 GitHub HTTPS 认证失败；远端分支未删除，也未以删除本地跟踪引用冒充成功。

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

There are five ways to get started:

1. Using the [install
   script](https://github.com/coder/code-server/blob/main/install.sh), which
   automates most of the process. The script uses the system package manager if
   possible.
2. Manually [installing
   code-server](https://coder.com/docs/code-server/latest/install)
3. Deploy code-server to your team with [coder/coder](https://cdr.co/coder-github)
4. Using our one-click buttons and guides to [deploy code-server to a cloud
   provider](https://github.com/coder/deploy-code-server) ⚡
5. Using the [code-server feature for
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
