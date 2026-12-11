# 本仓库的协作约定

## 部署后必须确认新代码生效

改动前端或服务端代码并部署后，不要因为"包已安装"就认为完成。

1. 安装新包后必须重启 code-server 实例。`product.json` 在进程启动时读入内存，只安装不重启，浏览器拿到的仍是旧目录名和旧脚本。
2. 确认浏览器加载的是新产物：已安装的 `/usr/lib/code-server/lib/vscode/product.json` 里 `commit` 末尾带构建时间，浏览器开发者工具 Network 里静态资源 URL 的 `stable-` 段与该值一致。
3. 前端资源目录名由 `ci/build/build-vscode.sh` 附加的构建时间决定。不要改回只用提交的做法，否则改了源码但还没提交时，浏览器会一直加载旧代码。

验证界面行为时，先确认资源 URL 已更新，避免把旧缓存的结果当成新代码的行为。

详见 [docs/README.md](../docs/README.md) 的"构建与部署"。
