# 原生移动端: 审查、前台同步与消息确认

沿用 [工作台 v1](./mobile-workspace.md) 的 WSS、鉴权和 AHP 会话. 只在完成 initialize 或 reconnect 后调用, 请求使用连接内唯一整数 id. 每次连接重新查询 `vscode/workspaceCapabilities` 的 features. 不支持的方法或缺失的字段不启用, 旧客户端不必改变现有请求. 不需要打开网页、额外服务、推送证书或修改 SDK.

| 能力字段 | 方法 | 作用 |
| --- | --- | --- |
| review | vscode/workspaceReview | 列出实际待审工作集 |
| watch | vscode/workspaceWatch | 前台等待刷新信号, 不消费其他端的事件 |
| runtime | vscode/sessionRuntime | 查一条聊天当前的宿主活动 |
| messageStatus | vscode/messageStatus | 根据发送时保存的 ID 核对状态 |
| draftControl, guardedSend | vscode/chatControl | 按版本更新草稿、开始一轮或新增排队消息 |
| health | vscode/workspaceHealth | 当前连接的宿主与提供方概况 |
| preview | vscode/workspacePreview | 移动入口读取授权内文件的预览 |

宿主扩展只用于受信任的非 relay 连接. 列表以该连接可见的本机聊天为准, 排除隐藏、工具子代理、仅展示和其他凭据的聊天. `session` 是会话 URI, `chat` 是实际聊天 URI, 不用默认聊天代替子聊天. 以下示例的值仅供说明, channel、nonce 和游标都应使用服务端原值.

## 审查: 与 Web 操作同一个 Working Set

```jsonl
{"jsonrpc":"2.0","id":1,"method":"vscode/workspaceReview","params":{"limit":12}}
{"jsonrpc":"2.0","id":1,"result":{"reviews":[{"session":"ahp-session:/S","chat":"ahp-chat:/C","channel":"ahp-chat:/C/changeset/working-set","title":"示例","agent":"codex","readOnly":false,"files":[{"resource":"file:///root/workspace/demo/a.ts","nonce":"edit-1","turnIds":["T"],"added":2,"removed":1}]}],"partial":false}}
```

- `limit` 为本页检查的聊天数, 默认 12, 范围 1–32. 返回 `next` 时把它作为下一页的 `after`, 即使本页没有文件. 也可传 `{chat}` 单查, 不与 after 混用. 按聊天 URI 排序, 不是冻结快照.
- `turnIds` 来自待审记录, 不包含已完整保留的旧基线. `added/removed` 是差异计数. 列表只展示授权根内的记录. 冷聊天读取已有数据库, 不为扫描创建新聊天. 无法读取时 `partial:true`, 不能据此清空待审列表. 只在所有页都成功且完整时以全量替换, 访问被撤销时丢弃相应数据.
- 读取聊天、标为已读、任务结束、切换设备都不执行保留. 仅展示宿主已跟踪且仍有差异的记录, 不把所有 Git 变更推断成 Agent 修改.
- `vscode/workspaceActivity` 的 `{"op":"inbox","includeReviews":true}` 在原响应上增加 `reviewPage` (上述第一页), 之后用 workspaceReview 翻页. 独立刷新, 不把 reviewPage 当成 inbox 的增量或 removed. 审批、用户问题、结果确认、认证及未读终态继续走[原待办协议](./mobile-activity.md).

打开一项时先用 AHP subscribe 订阅 chat 和返回的 channel. 等待工作集 `status:"ready"`, 从 files 中找 id 对应 resource 且 nonce 仍相同的记录. 用 `resourceRead` 读 `edit.before.content.uri` 和 `edit.after.content.uri` 指向的快照, 不用当前磁盘内容拼接历史. 创建或删除时可能只有一侧. 只读、计算中、编辑中 (文件 status 的 Editing 位)、缺少 nonce、操作未声明或不可用时不要提交. 重新计算后必须重新核对显示版本.

```jsonl
{"jsonrpc":"2.0","id":2,"method":"invokeChangesetOperation","params":{"channel":"ahp-chat:/C/changeset/working-set","operationId":"accept-changes","target":{"kind":"resource","resource":"file:///root/workspace/demo/a.ts","nonce":"edit-1"}}}
{"jsonrpc":"2.0","id":3,"method":"invokeChangesetOperation","params":{"channel":"ahp-chat:/C/changeset/working-set","operationId":"discard-changes","target":{"kind":"range","resource":"file:///root/workspace/demo/a.ts","nonce":"edit-1","side":"after","range":{"start":{"line":1,"character":0},"end":{"line":3,"character":0}}}}}
```

以上为两种独立选择, 不连续调用. `operationId` 在这里是原生动作名而非去重号. `accept-changes` 记录接受的基线, 不写 Git; `discard-changes` 撤销相应未接受的修改, 会改变工作区. 文件用 resource, 代码块用 range 和对应的 before/after 侧, 位置从 0 开始, 按触及的差异块处理. 只用当前 operations 声明的 scopes. 重命名或不能分块的文件可能拒绝操作. 多文件逐项确认和汇报, 没有批量原子性. 不用 Git 丢弃、修改 reviewed 标记或恢复整个快照来代替.

成功响应表示宿主接受操作. 按 `changeset/*` 事件及新的工作集刷新两端; 超时、冲突、断线重新读再决定, 不拿新 nonce 自动重试旧选择. 离开详情时释放订阅.

## 前台更新和恢复

1. 先请求 `vscode/workspaceWatch {}` 得到 `{cursor,changed:true}`, 再读待办、待审和感兴趣的运行状态, 避免在首屏读取期间漏掉变化.
2. 用 `{"cursor":"上次游标","waitMs":20000}` 继续等待, 每连接至多两个请求, waitMs 为 0–20000 的整数, 省略即 0. 收到 changed:true 时合并刷新. 游标按可见通道及宿主世代计算, 流式输出按秒合并提示. 不返回消息正文.
3. 超时返回 changed:false, 继续等待并定期校准目录和工作集. 等待开始后新增的聊天、未订阅文件变化或只有任务状态的变化不保证立即唤醒. 此信号不提供事件重放. 具体聊天和差异仍用 AHP 订阅, 任务用 [sessionTaskSync](./session-collaboration-protocol.md), 待办和事件各自保存活动游标.
4. 退到后台停止续等, 断线会取消挂起的等待. 回到前台、重连或 epoch 改变时重新发现能力、订阅、获取快照并核对未决操作. 不是 APNs 或后台常驻推送.

## 发送、草稿与断线确认

先订阅目标聊天. 使用工作台能力的 epoch 和该聊天已应用的 AHP 快照 fromSeq 或最新已应用的 serverSeq. 不用任务 revision、任务游标、watch 游标或 gatewayEpoch. 同一客户端所有写入共用递增的 clientSeq, 草稿写入按聊天串行, 以已确认的版本为准.

```jsonl
{"jsonrpc":"2.0","id":4,"method":"vscode/chatControl","params":{"channel":"ahp-chat:/C","clientSeq":41,"epoch":"host-A","fromSeq":26,"action":{"type":"chat/draftChanged","draft":{"text":"检查结果","origin":{"kind":"user"}}}}}
{"jsonrpc":"2.0","id":4,"result":{"serverSeq":27}}
{"jsonrpc":"2.0","id":5,"method":"vscode/chatControl","params":{"channel":"ahp-chat:/C","clientSeq":42,"clearDraftClientSeq":43,"epoch":"host-A","fromSeq":27,"action":{"type":"chat/turnStarted","turnId":"T","startedAt":"2027-01-01T00:00:00Z","message":{"text":"检查结果","origin":{"kind":"user"}}}}}
{"jsonrpc":"2.0","id":5,"result":{"serverSeq":28,"draftCleared":true}}
{"jsonrpc":"2.0","id":6,"method":"vscode/messageStatus","params":{"chat":"ahp-chat:/C","turnId":"T"}}
```

- `chat/draftChanged` 省略 draft 表示删除, 不传 null. 清空也推进版本. Web 在宿主声明 draftControl 时沿用原乐观动作并携带版本, 同一端连续输入时允许尚未回执的顺序写入, 不能越过其他端的更新. 冲突后先读共享草稿, 不把旧副本自动写回.
- 开始新轮用 `chat/turnStarted`, 已有活跃轮次时不能抢占. 新增队列用 `{"type":"chat/pendingMessageSet","id":"P","kind":"queued","message":{"text":"下一条","origin":{"kind":"user"}}}`. 此入口只新增, 不是编辑、插话或代 Agent 发言. ID 用 1–128 位字母、数字、下划线、点、冒号或连字符, 建议 UUID. 在发送前记录 chat 和 ID, 重连不要另生成 ID 再发送.
- 可选 clearDraftClientSeq 要另预留一个更大的序号. 只有正文和附件匹配且版本未被替换才尝试清空. serverSeq 是发送动作的回执, 不表示执行完成. 清稿单独走一次 AHP 动作, 以订阅更新或新快照为准. draftCleared:false 包括未请求清稿、内容变化或未确认清稿, 不能据此重发消息.
- `vscode/messageStatus` 的 turnId 和 pendingId 二选一. 返回 `{status:"queued",pendingId}`、`{status,turnId}` (running/completed/failed/cancelled) 或 `{status:"unknown"}`. 已出队时应保存返回的 turnId. 宿主按聊天保留最近 1024 条出队映射 (进程内总量), 期间拒绝复用已出队 ID. 宿主重启、记录淘汰、移除队列或历史不可用时可能查不到. unknown 不能视作未送达; 先核对队列和历史, 不自动重发. 不承诺跨重启恰好执行一次.

## 运行与健康

- `vscode/sessionRuntime {chat}` 返回 session、chat、provider、sampledAt、phase、pending (kind 和 id) 及可用的 taskId、queued、turnId、startedAt、model、lastActivityAt、lastOutputAt、lastTool、activeTools. phase 为 idle、unknown、inputNeeded、tool、generating 或 running. 待处理输入优先于工具和流式输出. 没有驻留状态时不凭历史推断仍在运行. startedAt 是 AHP ISO 时间, 其余时间为 Unix 毫秒. 流式文本或推理事件只记活动时间, 不返回正文. 查看任务依赖、执行次数和允许的控制动作仍用任务同步.
- `vscode/workspaceHealth {}` 返回 `{agentHost:"connected",epoch,sampledAt,activeAgents,partial,providers:[{provider,modelCount}]}`. activeAgents 按可见活跃聊天计数, 等审批也算. 这里不探测外部模型网关, 不能用无输出时长判断断网. MCP 和容器指标分别见 [providers](./mobile-providers.md)、[system](./mobile-system.md).

## 文件预览

`vscode/workspacePreview {uri,action?,version?,offset?}` 在 Linux 移动入口读取授权内的普通文件. 使用与文件读取相同的路径、链接与挂载检查. 返回 uri、version、size (字节)、extension、kind. 后续请求应回传 version.

| action | 返回 |
| --- | --- |
| info (默认) | kind 为 text、markdown、html、image、archive、pdf、audio、video 或 binary. 文本最多读取前 64 KiB, 附 text、truncated, 不发送半个 UTF-8 字符. HTML 作为原文展示, 不在已登录的页面中执行. |
| archive | ZIP 目录 entries[{name,size,directory}]、total、nextOffset?. 每次最多 100 条, 下页使用 offset=nextOffset 并带 version. 名称只用于显示, 不当作可访问路径, 不解压. |
| thumbnail | PNG/JPEG/GIF/WebP 首帧, 返回 png (base64), 最长边 320 像素. 输入至多 32 MiB、2400 万像素. |

ZIP 需要系统 Python 3, 缩略图另需 Pillow. 解码有内存、时间和并发限制. 缺少解码器、格式不支持或需要原文件时使用[既有鉴权下载和 Range](./mobile-transfer.md), 由客户端预览或分享, 不生成公开链接. 入口读请求可按原协议用 vscode/workspaceCancel 取消.

## 常见错误

| code | 处理 |
| --- | --- |
| -32601 / -32602 | 扩展不可用 / 参数或操作范围无效. 核对能力和操作列表. |
| -32001 / -32004 / -32008 | 文件无权限 / 不存在 / 聊天不可用. 停止对该对象的旧操作. |
| -32009 / -32011 / -32071 | 预览版本过期 / 工作集冲突 / 聊天控制冲突. 分别刷新对应状态, 不直接重试写入. |
| -32013 / -32017 | 达到资源限制 / 预览不可用. 减少并发或改用原文件. |
| -32800 | 请求已取消. |
