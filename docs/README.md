# code-server

[!["GitHub Discussions"](https://img.shields.io/badge/%20GitHub-%20Discussions-gray.svg?longCache=true&logo=github&colorB=purple)](https://github.com/coder/code-server/discussions) [!["Join us on Slack"](https://img.shields.io/badge/join-us%20on%20slack-gray.svg?longCache=true&logo=slack&colorB=brightgreen)](https://coder.com/community) [![Twitter Follow](https://img.shields.io/twitter/follow/CoderHQ?label=%40CoderHQ&style=social)](https://twitter.com/coderhq) [![Discord](https://img.shields.io/discord/747933592273027093)](https://discord.com/invite/coder) [![codecov](https://codecov.io/gh/coder/code-server/branch/main/graph/badge.svg?token=5iM9farjnC)](https://codecov.io/gh/coder/code-server) [![See latest](https://img.shields.io/static/v1?label=Docs&message=see%20latest&color=blue)](https://coder.com/docs/code-server/latest)

Run [VS Code](https://github.com/Microsoft/vscode) on any machine anywhere and
access it in the browser.

![Screenshot](./assets/screenshot-1.png)
![Screenshot](./assets/screenshot-2.png)

## 自用补丁维护注意事项

每次新增、修改或迁移补丁前，必须检查目标官方版本的实际实现及对应测试；官方已经支持的不得重复实现，部分覆盖的只补必要差异。未确认的必须先核实，不得直接重放旧补丁。这是硬性准入要求。

当前基于 code-server `v4.145.2`（`302bc774`）和 VS Code `1.147.0`（`8a14f0cc`）。自用差异集中在 [remote-byok-1.147.0.diff](../patches/remote-byok-1.147.0.diff)。

- 远程编辑器的 Copilot Agent Host 通过现有模型桥接同步模型和回调推理。独立远程 Agent Host 和云沙箱仍保留上游的 BYOK 限制。
- 可由 SDK 直接配置的模型随 Agent Host 在内存中保留，浏览器断开后仍可推理。其他模型继续使用浏览器桥接，宿主重启后需要重新同步。模型同步消息的参数会从协议日志中隐藏。
- 远程资源和附件沿用上游 URI 映射。Web 产品和内置 Copilot 由 VS Code 的 `vscode-reh-web-linux-x64-min` 任务构建。

### 构建与交付约束

- 交付目标为 Linux x64 `server-web` 独立包。外层 code-server 使用 npm，VS Code 子模块使用 `packageManager` 锁定的 pnpm。使用 `.node-version` 指定的 Node 版本。
- 验证聚焦远程 BYOK、Web 工作台和独立包。其他构建目标的问题仅在阻塞 `server-web` 时处理。

在独立工作树构建时，使用以下入口。VS Code 的通用 npm 发布流程仍需适配 pnpm 锁文件。

```bash
corepack enable pnpm
quilt push -a
ELECTRON_SKIP_BINARY_DOWNLOAD=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci
npm run build
VERSION=4.147.0-byok VSCODE_TARGET=linux-x64 npm run build:vscode
KEEP_MODULES=1 VSCODE_TARGET=linux-x64 npm run release
```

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
