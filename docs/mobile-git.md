# Git 仓库管理: vscode/workspaceGit

已认证的移动桥调用 `mobileGit(ctx, params): Promise<unknown>`. 方法不依赖网页、扩展宿主或活动聊天. VS Code 的 Git 扩展 API 需要已激活的扩展; Agent Host 的 Git 状态按会话刷新, 不能作为当前索引或写入依据. 这里沿用本机 Git 和已有身份配置, 不新建服务或存储.

## 查询

除 `list` 外都传 `repo` (准确的工作树根). 所有输入路径是授权根内的绝对路径或本地 file: URI, 不跟随符号链接, 不向上猜仓库. 只接受下列字段.

| action | 额外参数 | 结果 |
| --- | --- | --- |
| list | directories?: string[], 默认 ctx.roots, 最多 32 个 | {repositories: 摘要[]}, 去重, 跳过普通目录, 不递归 |
| status / conflicts | 无 | 摘要加 files, 后者只列未解决冲突 |
| diff | path, staged?: boolean (默认 false) | {patch}, 工作区对索引或索引对 HEAD; 未跟踪文件与空文件比较 |
| log | limit?: 1–100 (默认 30), skip?: 0–10000 (默认 0) | {commits: [{id, author, date, subject}]}, 从 HEAD 开始, date 为 ISO 8601 |
| show | commit: 完整的 40 或 64 位小写十六进制提交 ID | {commit, patch}, 包括作者、消息和差异 |
| branches | 无 | {branches: string[]}, 本地分支名 |
| worktrees | 无 | {worktrees: [{uri, primary, locked, branch, head}]}, 仅返回授权内有效登记, 最多检查 128 项 |

摘要为 `{uri, branch, head, upstream}`, 分离 HEAD 时 branch 为 null, 初始提交前 head 为 null, 无上游时 upstream 为 null. 文件为 `{uri, path, index, worktree, conflict}`, path 为显示用的仓库相对路径, 操作传 uri. index / worktree 为 Git porcelain v2 的两列, `.` 未改, `?` 未跟踪, 重命名按删除和新增分别报告. 只看子模块提交指针, 不递归检查其内部改动.

## 写入

1. 使用 `action:"preview", change:"<下表动作>"`, 携带 repo 和该动作的全部参数. 返回 `{impact, version}`. impact 包含 action、repo、branch、head 和下表影响范围. 客户端展示后请求确认.
2. 将 action 改成实际动作, 去掉 change, 其余参数原样发送, 另加 `confirm:true`、原 version 和新 operationId. 桥负责 operationId 校验与幂等缓存, 不在桥外层再次获取 ctx.exclusive. 模块复核现场, 成功返回 `{ok:true}`, 再查 status. 同一仓库共享写入互斥, 不能锁住桌面或外部 Git 进程.
3. 超时、取消、断线或冲突后先刷新, 不假设回滚, 不盲重放. version 绑定参数和预览时的 Git 状态, 不是永久凭证.

| 动作 | 参数 | 影响范围和约束 |
| --- | --- | --- |
| stage / unstage | paths: string[], 1–100 个不重复文件 | paths 列出实际 URI, 仅更改索引. 暂存冲突文件会把工作区版本标记为已解决; 不允许取消暂存未解决冲突 |
| commit | message: 非空, 最多 16 KiB | message、paths, 合并中另有 mergeHeads (当前工作树的合并父提交 ID 列表). 只提交当前索引, 拒绝未解决冲突. 进入、退出合并或父项变化均须重新预览 |
| createBranch / switchBranch | branch: 本地分支名 | targetBranch, 从 HEAD 创建但不切换; 切换已有分支还返回 target 提交, 要求干净, 不覆盖忽略文件 |
| pull / push | remote: 已配置的单一远端名 | remote、ref, 当前分支和远端同名分支. pull 预览会联网精确匹配完整 ref 并读取 target, 拉取后重新核对授权路径、工作树与 Git 元数据目录身份和本地状态, 仅在干净工作树快进到该提交; push 推送所示 head, 不强推或跟随标签 |
| addWorktree | path: 不存在的新目录, branch: 已有本地分支 | path、targetBranch、target, 在当前和主工作树外检出 |
| removeWorktree | path: 已登记的链接工作树目录 | path、worktree (登记信息及 count 索引文件数), 删除整棵目标目录和登记, 保留分支. 拒绝主树、当前树、受保护目录、锁定、改动、未跟踪或忽略文件、索引外目录、跳过检查条目和符号链接. 不提供强删 |

例如, 以下为预览与确认的 params, version 用预览返回值替换:

```jsonl
{"action":"preview","change":"stage","repo":"file:///projects/demo","paths":["file:///projects/demo/main.cpp"]}
{"action":"stage","repo":"file:///projects/demo","paths":["file:///projects/demo/main.cpp"],"confirm":true,"version":"<version>","operationId":"stage-demo-1"}
```

Git 不使用交互输入、仓库钩子或外部差异命令. 拒绝仓库级外部过滤器、配置重定向等不支持的配置. 远端使用已有非交互凭据, 仅支持 HTTPS、SSH 或授权根内绝对路径的本地裸仓库. 每条 Git 命令本地 15 秒、传输 60 秒, 终止宽限 5 秒, 每个输出流最多 1 MiB. 路径使用 UTF-8, 新工作树路径不含换行.

错误: -32602 参数或动作无效; -32001 未确认、路径或操作被拒绝; -32004 仓库、目标、提交或文件改动不存在; -32009 状态变化、仓库忙、取消或 Git 执行失败; -32013 超时或超限; -32017 工具或编码不支持. 不返回原始 Git stderr 或远端凭据.
