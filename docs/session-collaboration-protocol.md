# Cloud Studio 协作任务扩展协议 v1

本文是 Web 和原生客户端共用的 Agent Host 线协议. 任务由 Agent Host 创建、调度、持久化和恢复. 关闭网页或断开一条客户端连接不取消任务. 这里不定义另一套会话、审批或后台调度服务.

## 连接与发现

先通过已有认证入口 `wss://<host>/api/agent-host` 建立 WebSocket, 正常完成微软 AHP 的 `initialize` 或 `reconnect`. 使用文本 JSON-RPC 2.0 帧, 每条连接使用不同的 AHP `clientId`. 手机入口的代理校验、Origin 检查和登录认证保持不变. 不要把内部宿主令牌、代理凭据或浏览器窗口 ID 放进扩展请求.

仅本机身份的直连开放任务扩展. 不向受限 relay、被动连接、分凭据连接或禁用扩展的宿主开放. 存在其他凭据归属时整棵相关任务树都不返回, 包括操作回执. 这里的隔离单位是宿主的执行凭据, 不是客户端自报的名字. 已认证手机桥接的是同一个本机宿主, 不是为每个设备启动一个宿主.

检查 `initialize.result._meta["vscode.sessionTasks"]`, 或在连接建立后主动查询:

```json
{"jsonrpc":"2.0","id":1,"method":"vscode/sessionTaskCapabilities","params":{}}
```

```json
{
  "jsonrpc":"2.0","id":1,
  "result":{
    "version":1,"epoch":"chat-host-A","maxWaitMs":20000,"receiptLimit":256,
    "methods":["vscode/sessionTaskCommand","vscode/sessionTaskSync","vscode/sessionTaskOperation","vscode/chatControl"],
    "features":["delta","wait","pendingInput","guardedControl","operationReceipts"]
  }
}
```

扩展版本与 AHP 协议版本独立. 本文后续例子仅展示 params 或 result. 省略不存在的可选字段, 不用 null 占位. 允许服务端新增字段. 方法不存在、能力不可用或不支持版本时, 不发送扩展写请求, 保留标准 AHP 聊天. 旧版 `vscode/sessionTaskCommand` 的 `{"action":"list"}` 仍返回数组. 不根据旧列表猜测控制权限.

## 任务快照、等待和恢复

`vscode/sessionTaskSync` 返回当前任务投影, 不要求订阅所有子聊天. 第一次发送 `{}`, 返回示例:

```json
{
  "kind":"snapshot",
  "cursor":{"epoch":"tasks-A","seq":14},
  "upserts":[{
    "id":"job-B","taskId":"job-B","key":"check","title":"检查结果","role":"verify",
    "root":"ahp-chat:/A","parentChat":"ahp-chat:/A","session":"ahp-session:/S",
    "chat":"ahp-chat:/B","openLink":"agent-host-session://ahp-session/S?chat=B",
    "turnId":"t2","attempt":2,"revision":"tasks-A:14","status":"inputNeeded",
    "runtime":"codex","model":"example-model",
    "allowedActions":["interrupt","release","steer","queue"],
    "pendingInput":[{"kind":"approval","id":"tool-1"},{"kind":"input","id":"q2"}],
    "dependsOn":[],"claims":[],"files":[],"createdAt":1700000000000,"updatedAt":1700000000200
  }],
  "removed":[]
}
```

后续沿用上一次**成功应用**的游标, 例如:

```json
{"cursor":{"epoch":"tasks-A","seq":14},"waitMs":20000}
```

- `waitMs` 是 0 到 20000 的整数, 省略为 0. 游标落后时立即返回, 已追平时等待宿主变化或超时. 每条连接最多 4 个并发等待, 推荐一个串行读循环, 客户端超时应大于等待时长. 断线取消该连接的等待.
- `kind:"snapshot"` 时**替换**本地集合. `kind:"delta"` 时删除 `removed: string[]` 中的任务 ID, 再按 ID 整行替换或插入 `upserts`. 两者都返回新 cursor. 超时可能返回两个空数组, 正常继续等. 不依赖数组排序构建父子关系.
- 增量是游标之后的**最新状态合并**, 不是逐事件审计日志. 同一任务离线期间多次重试只返回最新行, 可读 attempt 和 history. 创建、移除、关系、状态、输入、用量、结果、文件和冲突变化均通过任务行或删除 ID 传递.
- 不提供游标、游标指向未来、任务实例重启或删除记录超过保留窗口时返回全量. 断线后先按 AHP 重连并重新发现能力, 用最后游标续读, 必要时发 `{}`. 不得将旧连接迟到的结果应用到新连接. 手动刷新与等待重叠时, 仅接收基于当前游标的增量.
- Swift SDK 不需要转发未知 Notification. 用普通 JSON-RPC 请求等待更新, 不占用负责接收响应的读取循环. 仍通过标准 AHP `subscribe`、动作回放或快照读取具体聊天、问题内容、工具参数和原生审批界面.

## SessionTask 字段

| 字段 | 类型和含义 |
| --- | --- |
| id, key, title, role | 稳定任务 ID, 委派幂等键, 标题, 角色 work / verify / review. taskId 是已有兼容别名, 不另建身份. |
| root, rootTitle?, parentChat, parentId? | root 是根聊天 URI, 非根任务 ID. parentChat 是直接负责聊天 URI. 没有受管父任务时没有 parentId. |
| session, chat, turnId? | 所属会话 URI, 真正执行的聊天 URI, 该聊天中已受理的轮次 ID. 一个会话可有多个聊天, 同一个聊天可先后有多个任务. |
| openLink, turnLink? | 宿主生成的跳转地址. 订阅使用 chat, 不把链接或会话 URI 当作聊天 URI. |
| adopted?, runtime?, requestedModel?, model? | 是否接管已有聊天, 实际运行时、请求模型、宿主已知的执行模型. 未确认时不要以请求值冒充实测. |
| attempt, revision | 非负整数执行次数, 初次排队可以为 0. revision 是不透明字符串, 只做相等比较. 原生恢复可能沿用 turnId 和 attempt, 但会换版. 后代变化也使祖先版本失效. |
| status, reason?, allowedActions | 任务状态、说明和当前允许的用户操作字符串数组. 只展示认识且被允许的操作, 不按模型名或状态自行推算. |
| pendingInput | 引用数组 `{kind,id}`. input 对应 requestId, approval / result / auth 对应 toolCallId, 依次是提问、参数确认、结果确认、认证. 按 chat、turnId、kind、id 定位, 每次以新数组为准. |
| dependsOn, claims, files, conflicts?, diffs? | 依赖任务 ID、声明的文件、已记录修改、冲突路径、可选的 `{file,turnId,before?,after?}` 快照地址. 地址不是文件内容. |
| workingDirectories?, isolation?, acceptance? | 工作目录数组、folder / worktree 和验收说明. |
| createdAt, updatedAt, startedAt?, finishedAt? | Unix 毫秒. updatedAt 描述宿主发布状态时间, 不作并发令牌. |
| input?, output?, nanoAiu?, partialUsage?, maxTokens? | 累计输入、输出 Token、十亿分之一 AIU、统计不完整标记和分支预算. 缺值不是零. 单行不是整支总量, 汇总时每个任务只计一次. |
| result?, report?, history? | 回复摘录, 结构化报告 `{outcome,evidence}` (passed / failed / changesRequested), 以及旧执行的 `{attempt,turnId?,status,reason?,report?,files}` 数组. |

**状态转换**: queued 等待依赖、配额或启动确认, running 执行中, inputNeeded 与 running 可相互转换. 父轮次完成但仍需汇总时进入 waiting, 新汇总轮次受理后回到 running. completed 表示完成, failed 表示失败或验收不通过, cancelled 表示已取消, interrupted 表示恢复或核对未能确认继续, blocked 表示依赖或预算阻塞, released 表示已解除管理. 上游新版本可使原结果变为 blocked. 继续任务可重新排队, 新派发增加 attempt; 原生重接原轮次不是重新派发. 删除会话可能移除任务, 普通断线不会.

## 任务控制与操作回执

`vscode/sessionTaskCommand` 查询使用 `{"action":"list"}`. 写操作示例:

```json
{"action":"interrupt","id":"job-B","attempt":2,"turnId":"t2","revision":"tasks-A:14","operationId":"client-unique-uuid","cascade":false}
```

从展示该操作的同一行复制 id、attempt、revision 和 turnId (该行没有时省略). 每次新的用户意图生成全新 operationId, 建议 UUID, 限 1 到 128 个 ASCII 字母、数字、点、冒号、下划线或连字符. 宿主检查执行版本、权限和动作, 落盘和异步恢复后再次核对. 成功返回当前 `SessionTask[]`, 不是历史回执快照. 使用同步循环的客户端可继续从原游标取增量.

| allowedActions | action 和附加参数 | 语义 |
| --- | --- | --- |
| interrupt | interrupt, cascade 省略或 false | 只停止此次任务. |
| interruptBranch | interrupt, cascade true | 停止该任务及该版本下受管后代, 不是每个聊天的全局取消. |
| resume | resume | 继续未完成任务, 按宿主依赖、文件和预算规则重新调度. |
| release | release | 解除管理, 原轮次继续执行. |
| steer | steer, message 非空字符串 | 用户补充给当前轮次, 不自动降级到排队. |
| queue | queue, message 非空字符串 | 排入该聊天的普通下一轮, 不重试或延长当前受管任务. |

操作先记录意图再执行. 同一 operationId 和相同有效参数共享进行中的执行, 已成功的重复请求只读最新列表. 同一 ID 不得换参数. 最近 256 份回执保存在宿主存储, 不存消息原文或登录凭据. 版本检查独立于回执保留期.

网络中断时请求 `vscode/sessionTaskOperation`, params 为 `{"operationId":"client-unique-uuid"}`, result 为 `{operationId,status,id?,code?}`:

- pending: 正在处理, 等待并再查. applied: 已应用或已交给宿主, 不保证模型执行成功.
- rejected: 被拒绝. unknown: 未找到、已淘汰、不可访问、意图落盘后进程中断或副作用无法确认. 校验前即被拒绝的请求可能没有回执.
- 结果未知时重新同步任务和相应聊天, 核对后再决定是否操作. 不自动换 ID 重试. 重启不会盲目重放未确认的写入. 分支停止不是跨运行时事务, 部分成功时也要重新同步.

## 聊天取消、审批和回答

`vscode/chatControl` 使用标准 AHP dispatchAction 的 channel、clientSeq、action, 另带 **能力发现的 epoch** 和**该聊天快照的 fromSeq 或已应用的 AHP serverSeq**. 不要使用任务游标中的 epoch、seq 或任务 revision. clientSeq 沿用同一客户端的 AHP 序列. 例:

```json
{
  "channel":"ahp-chat:/B","clientSeq":9,"epoch":"chat-host-A","fromSeq":85,
  "action":{"type":"chat/toolCallConfirmed","turnId":"t2","toolCallId":"tool-1","approved":true,"confirmed":"user-action"}
}
```

只支持 chat/turnCancelled、chat/toolCallConfirmed、chat/toolCallResultConfirmed、chat/inputCompleted. action 的其他字段遵守协商好的 AHP 版本. 返回 `{"serverSeq":86}` 表示对应动作被接受. 停止聊天只取消匹配的活跃轮次, 不级联也不解除任务. auth 引用仍走原有 MCP 授权流程.

宿主在应用前检查活跃轮次、输入是否仍打开、工具是否仍处于对应审批阶段. 同轮恢复或出现新的待处理请求时, 旧观察版本可能被拒绝. 两端同时处理同一事项时, 只有首次有效操作交给提供方. 通过任务增量撤下对应引用, 不按轮次把后续问题一并去重. 聊天控制超时后按 AHP 权威状态确认, 不使用任务回执.

Web 的乐观 dispatchAction 在宿主声明 v1 时通过 action 的 `_meta["vscode.chatControl"]={epoch,fromSeq}` 携带相同保护, 断线重放保留最初版本. 宿主消费后不转发这个字段. 旧客户端仍可发送标准动作, 宿主也校验当前请求和排队期间的变化. 若旧客户端没有携带观察版本且服务端重用了完全相同的目标 ID, 无法识别其离线时看到的旧实例. 新客户端应使用带版本的控制接口.

## 消息归属和报告

委派、代理传话和宿主回报的 `message.origin.kind` 为 MessageKind.Agent, 用户本人补充或排队的消息为 MessageKind.User. `message._meta["vscode.chat.delegation"]` 沿用 sourceSession、sourceChat、sourceTurnId、messageId 和消息 revision. 关联受管任务时有 sourceTask / targetTask `{id,attempt}`; 批量回报另有 reports `[{id,attempt,status}]`. 由 reports 关联任务行读取 report、result、files 和 conflicts, 不解析提示词. 消息 revision、任务 revision、AHP serverSeq 是不同的版本.

## 错误与恢复

| JSON-RPC code | 含义和处理 |
| --- | --- |
| -32601 | 不支持或该连接未开放此扩展. 退回标准聊天, 不绕过认证. |
| -32602 | 缺少版本、动作或参数错误、游标/等待值无效或并发等待过多. 修正请求. |
| -32071 | 任务、权限、轮次或请求已变化. 撤下旧操作, 刷新任务和聊天, 由用户重新决定. |
| -32072 | operationId 重用冲突、以前的意图未确认或在途操作达到上限. 查回执, 不盲重发. |
| -32603 或断线 | 宿主内部或传输失败, 结果可能未知. 按前述回执和快照恢复. |

标准 AHP 认证和协议错误继续按上游定义处理. 不依赖错误消息文本做状态判断.
