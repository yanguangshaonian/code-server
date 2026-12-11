# 本仓库的协作约定

## 部署后必须确认新代码生效

改动前端或服务端代码并部署后，不要因为"包已安装"就认为完成。

1. 安装新包后必须重启 code-server 实例。`product.json` 在进程启动时读入内存，只安装不重启，浏览器拿到的仍是旧目录名和旧脚本。
2. 确认浏览器加载的是新产物：已安装的 `/usr/lib/code-server/lib/vscode/product.json` 里 `commit` 末尾带构建时间，浏览器开发者工具 Network 里静态资源 URL 的 `stable-` 段与该值一致。
3. 前端资源目录名由 `ci/build/build-vscode.sh` 附加的构建时间决定。不要改回只用提交的做法，否则改了源码但还没提交时，浏览器会一直加载旧代码。

验证界面行为时，先确认资源 URL 已更新，避免把旧缓存的结果当成新代码的行为。

详见 [docs/README.md](../docs/README.md) 的"构建与部署"。

## 安装由用户自己负责

不要执行安装，也不要在答复里提安装的事。构建完成后把包放到 `/root/files/`，报告包名、SHA-256 和版本标识即可，用户会自己安装。

## 网络受限环境与 GitHub 登录

用户在网络受限的环境中运行 code-server。凡是需要先登录 GitHub 才能使用的功能，对用户来说都是不可用的，都是有问题的。

1. 设计或修改功能时为用户考虑：用户需要的功能如果必须登录 GitHub 才能用，就去掉这个登录认证。
2. 只有确实用到了网络资源（例如访问 GitHub 的仓库或 API）时，才保留登录要求。

## Git 推送

推送前先登记凭据助手，不要让用户输入 GitHub 凭据。重建环境后登记会丢，所以每次推送都重新登记。

1. 推送前执行 `gh auth setup-git`。确认 `git config --get-regexp '^credential\.https://github\.com'` 能看到 `!/usr/bin/gh auth git-credential`。
2. 凭据助手没登记时，git 会改用环境里的 `GIT_ASKPASS`，表现为 `Invalid username or token` 或 `unable to read askpass response`。遇到这类报错，重新登记后重试，不要让用户手动登录。
3. 推送走代理：`git -c http.proxy=http://127.0.0.1:7890 -c https.proxy=http://127.0.0.1:7890 push origin <分支>`。代理没监听时直连也能推。
4. 推送后用 `git ls-remote --heads origin <分支>` 核对远端指向，与本地 HEAD 一致再报告成功。
