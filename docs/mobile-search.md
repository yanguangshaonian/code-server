# 跨设备文件搜索: vscode/workspaceSearch

由移动桥调用 `mobileSearch(ctx, params)`. 只读, 不需 `confirm`、`operationId` 或预先打开聊天. 与输入框文件补全独立. 先通过 `vscode/workspaceCapabilities` 确认能力.

## 请求

```json
{"jsonrpc":"2.0","id":12,"method":"vscode/workspaceSearch","params":{"action":"files","directory":"file:///root/workspace/demo","query":"router","extensions":["ts","tsx"],"limit":20}}
```

```json
{"jsonrpc":"2.0","id":13,"method":"vscode/workspaceSearch","params":{"action":"text","directory":"/root/workspace/demo","query":"TODO","caseSensitive":true,"contextLines":0,"limit":20}}
```

- 必填 `directory` 为授权范围中已有目录的绝对路径或本地 file URI. 递归搜索磁盘, 不含编辑器未保存内容. `action` 为 `files` (文件名, 不含父目录) 或 `text` (内容). `query` 为 1–256 个 UTF-16 单元的单行字面子串, 不含 NUL, 不执行正则、glob 或命令.
- `caseSensitive` 默认 false. `extensions` 默认 [] (不限), 最多 32 个不区分大小写的扩展名, 可带前导点或复合后缀, 每项最多 64 个 UTF-16 单元, 仅字母、数字、下划线、加号、井号、连字符和段间点. `text` 专有的 `contextLines` 是匹配行上下各取的行数, 0–3, 默认 1.
- `limit` 为每页 1–100 项, 默认 30. 首页不传 `cursor`; 续页保持其他搜索条件不变, 将 `nextCursor` 原样放入 `cursor`. 原请求 ID 对应的桥取消信号 `ctx.signal` 会停止遍历和正在执行的 rg, 不保留后台任务. 不发送额外的搜索 action 来取消.

## 结果和引用

```json
{"jsonrpc":"2.0","id":13,"result":{"items":[{"uri":"file:///root/workspace/demo/a.ts","relativePath":"a.ts","lineNumber":2,"column":4,"context":[{"lineNumber":2,"startColumn":1,"lineLength":9,"text":"// TODO x","truncated":false}],"reference":{"type":"resource","uri":"file:///root/workspace/demo/a.ts","label":"a.ts:2","displayKind":"selection","selection":{"range":{"start":{"line":1,"character":0},"end":{"line":1,"character":9}}}}}],"scanned":1,"skipped":0}}
```

每项含 `uri`、`relativePath` 和可直接加入 AHP 消息 attachments 的 `reference`. 文件名结果引用整个文件 (`displayKind:"document"`, 无 selection). 内容结果每行一项, `lineNumber`、首个命中的 `column`、预览 `startColumn` 从 1 起算, 列及 `lineLength` 按 UTF-16 算. 预览每行最多 384 单元, `truncated` 标记裁剪, 不影响引用. 内容引用默认选中完整命中行. 改为第 a–b 行时, 使用 `reference.selection.range` 的零基半开区间 `start:{line:a-1,character:0}` 到 `end:{line:b-1,character:第 b 行的 lineLength}`, 同步更新 label. 附件顶层 range 表示消息正文位置, 不是文件选区.

按目录内名称排序、深度优先、行号升序. 文件名页的 `scanned` 为返回的匹配文件数, 内容页为本次尝试扫描的候选文件数 (包括预读), `skipped` 为其中超大小、超行数、非 UTF-8 或含 NUL 的文件数. 每页内容最多尝试 4096 个候选文件、读取 32 MiB. 即使空页也按 `nextCursor` 继续, 无该字段才结束. 游标绑定条件和锚点文件版本, 不冻结目录快照, 变化后可重新从首页搜索.

## 范围和错误

Linux + procfs. 跳过 .git 和 node_modules 子目录、软链接、多硬链接文件、特殊文件和跨设备目录项. 包含其他隐藏文件, 不读取忽略配置. 每次最多遍历 100000 个目录项、64 层子目录. 内容搜索只向 VS Code 内置 ripgrep (不存在时使用 /usr/bin/rg) 的标准输入传递已校验的普通文件, 每文件最多 2 MiB、100000 行, 单批 10 秒.

错误码: -32602 参数或游标格式错误; -32001 路径或访问被拒绝; -32004 目录不存在; -32009 文件变化或游标失效, 从首页重试; -32013 遍历超限、搜索进程失败或超时, 缩小范围; -32017 不支持的平台或缺少 rg; -32800 已取消.
