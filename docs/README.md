# code-server

[!["GitHub Discussions"](https://img.shields.io/badge/%20GitHub-%20Discussions-gray.svg?longCache=true&logo=github&colorB=purple)](https://github.com/coder/code-server/discussions) [!["Join us on Slack"](https://img.shields.io/badge/join-us%20on%20slack-gray.svg?longCache=true&logo=slack&colorB=brightgreen)](https://coder.com/community) [![Twitter Follow](https://img.shields.io/twitter/follow/CoderHQ?label=%40CoderHQ&style=social)](https://twitter.com/coderhq) [![Discord](https://img.shields.io/discord/747933592273027093)](https://discord.com/invite/coder) [![See latest](https://img.shields.io/static/v1?label=Docs&message=see%20latest&color=blue)](https://coder.com/docs/code-server/latest)

Run [VS Code](https://github.com/Microsoft/vscode) on any machine anywhere and
access it in the browser.

![Screenshot](./assets/screenshot-1.png)
![Screenshot](./assets/screenshot-2.png)

## 自用补丁维护

当前基于 Coder `v4.146.0` 和微软 VS Code `1.149.0`。更新 VS Code 时，先对照目标版本的实现和测试，再迁移官方尚未覆盖的差异。

本定制版只在浏览器中使用，覆盖电脑浏览器、浏览器安装的 PWA 和手机浏览器。补丁取舍以 code-server 的 Web 行为为准，发布目标为 `server-web` 和手机版的 `bundle-mobile`，功能验收以相关浏览器入口为准。排查构建依赖时，区分上游全量安装需要的编译依赖与 Web 发布包的运行依赖。

VS Code 1.149.0 恢复 BYOK 会话时会等待前端上报所选模型。兼容的模型可在 code-server 的 Copilot Agent Host 直连，浏览器断开后配置保留在宿主内存中，宿主重启后需要重新同步。其他模型沿用浏览器桥接。独立远程 Agent Host 和云沙箱仍遵守官方限制。[远程 BYOK 补丁](../patches/my_cloud_studio/remote-byok-1.149.0.diff)

VS Code 已支持手选会话目录和记住上次选择。定制版创建草稿时预选活动文件所在的工作区根目录。没有活动文件时，使用资源管理器选中的工作区内目录，支持子目录。没有可用的上下文目录时，沿用本窗口上次手选且仍在工作区列表中的目录，否则使用列表第一项。发送首条消息时按当时的活动文件确认目录，优先保留手动选择。会话启动后主工作目录固定。[Copilot 新会话目录补丁](../patches/my_cloud_studio/copilot-session-folder-1.149.0.diff)

编辑器和 Agents 中的新 Copilot 会话默认使用一个项目目录。需要跨项目时，可在 Agents 新建聊天中通过 `Add Context` → `Folder...` 添加服务器上的目录。Agents 的工作区分组按项目根目录归并两个入口创建的 Copilot 会话，包含旧编辑器会话及同一项目的 worktree。Files 默认打开当前聊天的实际主工作目录，多根会话的其余目录可手动展开。

普通聊天侧栏记住每个会话中最后选中且成功显示的普通文件。Diff、聊天编辑器和打开失败的文件会保留上次记录。新 Copilot 会话首发时，如果已经显示所选目录内的普通文件，就把它记到正式会话。选择新 worktree 时，从实际打开的文件开始记录。切回会话时，记录的文件读取完成后才激活标签。再次切换会话或手动选择编辑器时，旧读取结果会被丢弃。没有记录的会话保留当前编辑器，成功选中文件后建立记录。开启 `--enable-remote-storage` 后，记录保存在 code-server 端，重启后也可以恢复。[聊天会话活动文件补丁](../patches/my_cloud_studio/copilot-session-editor-tabs-1.149.0.diff)

桌面聊天侧栏中的 Copilot 会话在首发确认工作目录后，会从该目录创建一个专属终端。首发创建可以在后台完成，同一个项目里的不同会话各有自己的终端。切回会话时，工作台先等终端重连，再选中已有的终端并沿用 shell 当前的目录。终端关闭后，再次进入会话会从会话工作目录补建。切走会话或收起侧栏会取消本次进入触发的终端恢复和补建等待。终端面板收起时也会切换选中的标签。[聊天会话专属终端补丁](../patches/my_cloud_studio/copilot-session-terminal-1.149.0.diff)

多根工作区的挂钩设置页会合并同一用户配置在各项目中的副本，每条挂钩单独列出。[用户挂钩去重补丁](../patches/my_cloud_studio/copilot-user-hook-dedup-1.149.0.diff)

聊天时间线展开后的历史列表支持鼠标滚轮和触控板双指上下滑动。[聊天时间线滚动补丁](../patches/my_cloud_studio/chat-timeline-scroll-1.149.0.diff)

### `.13` 项目会话树与流式刷新

普通 Web 工作台的聊天历史默认按项目文件夹分组。同一项目的 worktree 归入同一组，无目录记录的会话放在 `No project`，已归档的会话放在 `Archived`。项目行省略会话数量，平时显示原生状态圆点或运行中的点阵动画，悬停时在同一位置显示展开或收起箭头。项目收起时仍会显示状态，优先显示运行中，其次是待处理、失败和已完成。[项目分组补丁](https://github.com/yanguangshaonian/code-server/blob/9334d63694da71bc17693bf24974cfd93a2c574a/patches/my_cloud_studio/chat-project-groups-1.149.0.diff)

项目下的主会话缩进一级，派生对话按直接来源继续缩进。灰线从文件夹接到主会话，再沿各级派生分支延伸。悬停有子对话的会话行可以单独收起或展开该分支，列表会记住折叠状态。[项目状态与派生层级补丁](https://github.com/yanguangshaonian/code-server/blob/9334d63694da71bc17693bf24974cfd93a2c574a/patches/my_cloud_studio/chat-project-fork-branches-1.149.0.diff)

流式回复的首批正文立即显示，连续到达的正文约每 300 ms 合并刷新一次。工具交互和回复结束等状态变化仍立即刷新，并显示截至当时收到的正文。[流式刷新补丁](https://github.com/yanguangshaonian/code-server/blob/9334d63694da71bc17693bf24974cfd93a2c574a/patches/my_cloud_studio/chat-stream-refresh-1.149.0.diff)

### Agents 浏览器入口

Agents 手机版复用 VS Code 的 `bundle-mobile`，构建时设 `VSCODE_BUILD_WEB_MOBILE=true` 随包发布。手机打开原网址并登录后自动进入手机版，可以打开同一个 Agent Host 上的会话。新建会话时，点 `Select Repository` 并选中服务器上的项目文件夹，按钮会显示所选目录名。[Agents 手机版补丁](../patches/my_cloud_studio/agents-mobile-1.149.0.diff)

VS Code 的桌面 Agents Web 入口用于 CDN 构建，定制版将桌面 Agents 随 `server-web` 构建发布。在电脑浏览器或 PWA 的普通工作台顶部点 `Open Agents`，从 Agents 顶部点 `Back to Editor` 回到原编辑器。第一次打开时加载 Agents，之后在同一页面内切换，保留编辑器和终端状态。可从已启动的 Copilot 会话菜单选 `Open in Agents`，在 Agents 中继续同一条对话。在 Agents 会话列表中选 `Open in` → `Editor Window`，可在原工作台打开所选的 Copilot 对话。`Automations` 使用服务器 Agent Host 的调度功能。[Agents 电脑版补丁](../patches/my_cloud_studio/agents-desktop-web-1.149.0.diff)

启用 `--enable-remote-storage` 后，可以在同一实例的电脑版通过 `Manage Language Models` 配置 BYOK，并在手机版使用。选好项目后，点输入框旁的模型名称，在 `Configure Session` 的 `Model` 中选好首条消息使用的模型。

Linux x64 独立包复用微软的标准 `server-web` 构建和 Coder 的 pnpm 发布流程。使用 `.node-version` 所指定的 Node 版本：

```bash
corepack enable pnpm
git submodule update --init
quilt push -a
ELECTRON_SKIP_BINARY_DOWNLOAD=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 pnpm install --frozen-lockfile
pnpm run build
VERSION=4.149.0-byok VSCODE_TARGET=linux-x64 pnpm run build:vscode
KEEP_MODULES=1 VSCODE_TARGET=linux-x64 pnpm run release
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
