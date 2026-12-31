# 17. 工作区快照: `vscode/workspaceSnapshots`

## 现有 AHP 与手动快照

只查看 Agent 修改时优先使用 AHP: 在会话或聊天状态的 `changesets[]` 查找 `changeKind` 和 `uriTemplate`. 对 `turn` 填入 `{turnId}`, 对 `compare-turns` 按先后顺序填入 `{originalTurnId}`、`{modifiedTurnId}`. 按 RFC 6570 展开后调用 `subscribe({channel})`, 读取快照及后续动作中的 `status` 和 `files[].edit`, 结束后 `unsubscribe`. 宿主依可用的 Git Checkpoint 或修改跟踪计算差异. 没有公布模板或历史不可用时不推测引用. 这些 URI 不是下述手动快照 ID.

在已认证的原生连接上调用 `vscode/workspaceSnapshots`. 参数为对象, 必填 `action`、`workspace` (授权内现存目录的绝对路径或本地 file URI). `create`、`restore`、`remove` 还须 `confirm:true` 和唯一 `operationId`, 同一次重试原样复用此 ID. 不依赖网页、当前分支或聊天订阅.

| action  | 其他参数                            | 结果与语义                                                                                                                                                                                    |
| ------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| list    | 无                                  | `{items:[{id,createdAt,size}]}`, 最新在前, ISO 时间和存储字节数.                                                                                                                              |
| create  | 可选 `paths:string[]`               | `{id}`. 省略时在普通 Git 仓库根目录用 `git ls-files --cached -z` 取清单, 保存磁盘当前内容而非暂存内容. 显式路径可包含未跟踪文件, 也适用于非 Git 目录和关联工作树. 相同工作区、选区及内容去重. |
| compare | `id`, 可选 `otherId`、`path`        | `{files:[{path,uri,status,before,after,version?}]}`. 默认比较快照覆盖的文件与磁盘; 给出 otherId 则比较两个快照的路径并集, 不发恢复版本.                                                       |
| restore | `id`, 非空 `files:[{path,version}]` | `{restored:string[]}`. 只恢复点选文件, 不删除其他文件, 不修改 Git 索引、分支和提交.                                                                                                           |
| remove  | `id`                                | `{id}`. 只移除当前工作区的该份快照, 不删除工作文件.                                                                                                                                           |

比较磁盘时, 文件的父目录已删除也返回 `deleted`, 不发恢复版本; 先重建父目录再重新比较. 比较按字节返回 `added`、`deleted`、`modified`、`unchanged`. 两份快照的增删仅表示选区内有无该文件. `before/after` 为 `null` 或 `{size,sha256,text?}`. 指定单个 `path` 时, 不含 NUL 的 UTF-8 内容每侧不超过 32 KiB 才返回 text, 可在客户端对比原文. 路径相对 workspace, 用 / 分隔, 不允许点段、空段、反斜杠或 .git.

## 调用示例

以下依次为 params, 用实际结果替换尖括号. 恢复前先向用户展示目标文件和差异.

```jsonl
{"action":"create","workspace":"/root/workspace/demo","paths":["src/a.ts","src/b.ts"],"confirm":true,"operationId":"snapshot-demo-01"}
{"action":"compare","workspace":"/root/workspace/demo","id":"<id>","path":"src/a.ts"}
{"action":"restore","workspace":"/root/workspace/demo","id":"<id>","files":[{"path":"src/a.ts","version":"<files[0].version>"}],"confirm":true,"operationId":"restore-demo-01"}
```

## 边界与错误

- Linux 容器, 仅普通文件, 拒绝符号链接、硬链接和越权路径. 创建时文件必须存在; 恢复可重建缺失文件, 父目录须存在. 现存文件保留普通权限位, 新建默认 0600, 快照有用户执行位时 0700. 不恢复 ACL、所有者、时间或未落盘的编辑器缓冲.
- 每工作区最多 32 份, 每份最多 512 个文件、原文合计 16 MiB, 编码后 32 MiB. 磁盘比较和恢复预检的当前文件总量同限, 可用单路径比较. Git 清单限 2 MiB 和 10 秒. 快照保存在服务端私有数据目录, 工作区路径或目录身份改变后需重新创建.
- `version` 是不透明值, 绑定快照 ID、目标路径、父目录身份、目标存在性、文件版本与内容. 写入在移动端共享临界区内整批预检, 逐文件再次检查并同目录发布. 不提供跨文件事务或对外部编辑器的排他锁. 途中失败时若已有成功项, 错误 data 包含 `{restored,failed}`. 断线或状态不确定时重新比较再确认.
- -32602 参数错误、重复选项或缺少版本; -32001 未确认、越权或类型不允许; -32004 工作区、文件或快照不存在; -32009 版本冲突、快照校验失败或部分恢复; -32013 数量、大小、空间或超时限制; -32017 不支持自动读取 Git 清单, 可改用显式 paths.
