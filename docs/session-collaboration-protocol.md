# Cloud Studio 协作任务扩展协议 v1

本文是 Web 和原生客户端共用的 Agent Host 线协议. 任务由 Agent Host 创建、调度、持久化和恢复. 关闭网页或断开一条客户端连接不取消任务. 这里不定义另一套会话、审批或后台调度服务.

## 协作范围

- 新建独立会话时, 默认聊天是根, 没有父聊天. 手动在已有会话中新建普通嵌套聊天 (New Nested Session) 时, 宿主在创建时将该会话的默认聊天记为直接父级. Agent 在同一会话中新建普通或委派聊天时, 直接父级是调用者. Fork 和 SideChat 保留实际来源.
- 父聊天及其祖先可以管理下级. 拖动只改变分组, 不能指定或更换父级. 不根据分组、消息、列表缩进或聊天时间推断权限. 没有可核实来源的既有聊天不自动归属给同会话的其他聊天.
- 聊天关系独立于任务. 普通创建、手动 Fork、用户聊天和普通传话不会创建任务或唤醒上级汇总. 只有明确委派才生成任务. 同一聊天可先后承接不同任务, 完成任务不解除父子关系. 上级跨层分配任务时不改变真实父聊天.
- 兄弟聊天和独立会话之间可以查询基本信息、按用户要求读取上下文、传话和等回执, 只能替换或取消自己仍在排队的消息. 不能借传话获得管理权. 移动分组不影响授权. 宿主拒绝跨会话、跨凭据或成环的控制.
- Agent 可以重命名当前聊天, 也可按用户要求重命名或归档下级聊天. 整理操作不覆盖正在执行的普通轮次. 用户本人仍通过客户端管理自己的聊天和任务.
- 旧的接管、跨会话、已解除和父链失效记录不再恢复为受管任务, 不重发指令, 不停止原聊天或删除聊天历史. 老客户端应按 `allowedActions` 展示按钮, 不再发送 `release`; 该动作返回 -32602.

### Agent 工具的目标选择

以下是 Agent Host 提供给模型的工具, 不是新增的 AHP 方法. 用户客户端仍使用下面的任务协议和标准聊天控制.

- `get_session_capabilities.parent` 是当前聊天的直接来源. `list_session_tree` 分别返回 `chats` 和 `tasks`. 前者列出真实下级, 包含 `session`、`chat`、`parentChat`、`openLink`、`status`、`revision` 和可选的 `title`、`turnId`、`taskId`. 遇到 `unloaded` 可用 `list_session_tree({chat})` 加载指定下级. 使用宿主返回的原始聊天 URI, 不从链接或标题拼接.
- 普通轮次: 对 `wait_sessions`、`interrupt_session`、`resume_session` 传同一聊天行的 `chat` 和 `revision`. 等待只观察当前轮次, 返回 `reason` 和可用的 `chat`、`result`. 继续可恢复的错误轮次时, 未传 `prompt` 则使用原生恢复; 其他继续请求开启普通下一轮. 旧执行版本不能用于控制新轮次, 即使原生恢复沿用了轮次 ID.
- 明确分配任务: `delegate_session` 提供 `key`、`title`、`prompt`. 另传 `chat` 和对应聊天的 `revision` 时使用空闲下级, 不能混入模型、工作区等创建参数. 不传二者则新建子聊天. `fork_session` 始终新建并核实分叉来源. 不接管已经在运行的普通轮次.
- 任务轮次: 用任务 `id` 停止或继续, 用 `ids` 等待. 不与普通聊天参数混用. 只有任务支持整支停止. 自动汇报、预算和依赖沿任务关系计算, 不沿聊天关系扩散. 聊天版本和任务版本不可混用.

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
    "features":["delta","wait","pendingInput","guardedControl","operationReceipts","chatLinks","draftControl"]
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
    "allowedActions":["interrupt","steer","queue"],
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

## 聊天树与当前任务关联

能力列表包含 `chatLinks` 时, 用标准 AHP `listSessions` 读取 `result.items[]._meta["vscode.chatLinks"]`. 它是本次会话目录的完整投影, 类型为 `Record<chatURI, { parentChat?: string; taskId?: string }>`. 键和 parentChat 均为该会话 `chats[].resource` 的原始 URI, 不用会话 URI、显示标题、跳转链接或数组下标代替. 例如 A 创建 C, C 派生 D, A 跨层给 D 派发 job-2:

```json
{
  "resource":"ahp-session:/S",
  "_meta":{"vscode.chatLinks":{
    "ahp-chat:/C":{"parentChat":"ahp-chat:/A"},
    "ahp-chat:/D":{"parentChat":"ahp-chat:/C","taskId":"job-2"}
  }}
}
```

- **画聊天树**只用关联中的 `parentChat`. 包括手动新建的嵌套聊天在内, Web 和 iOS 均以宿主返回的直接父级为准. 创建记录没有任务时只返回 `parentChat`. 仅对已删除的 Fork 来源沿宿主记录回溯. 来源缺失、不可见或成环时不挂对应的父节点, 不猜成默认聊天. 例中任务行的 `SessionTask.parentChat` 仍是派发者 A, D 的直接父聊天仍是 C.
- **关联任务**只用 `taskId` 匹配当前可见的 `SessionTask.id`, 并核对 session、chat. 按宿主与 `list_session_tree` 相同的规则, 仅考虑这个聊天最新接受的任务. 派发或重试尚未启动时, 聊天仍停在预期历史位置才关联. 已确认轮次后, 当前或最后一轮必须匹配任务的 turnId. 即使任务还在排队、核对文件或等待子任务, 开始普通轮次也清除原 taskId, 不回退到更早的任务. 接受下一项委派时切换 ID. 宿主实际启动汇总轮次后可重新关联同一任务.
- **冷目录**只核实会话凭据归属, 不为列目录载入聊天历史. 归属未知或读取失败时暂不返回对应任务和关联, 后续同步或重新列出时可重试. 空闲卸载保留已核实的可见性和父聊天, 没有轮次证据时省略 taskId, 加载历史后重新判断. 不因标注消失取消任务或解除任务占用.
- 两个字段独立可选. 仅返回本次可见的聊天和允许读取的任务关联. 两者皆无则省略该聊天, 整张表为空则省略扩展键. 每次成功的完整列表**整体替换**关联, 不合并旧值. 不可见、已移除、字段缺失都清除相应旧关联. 关联只用于展示和定位, 不增加控制权, 仍以任务行的 `allowedActions` 和执行版本为准.

### 更新、重连与清除

1. **首次**先调 `vscode/sessionTaskSync` 并传 `{"watchChatLinks":true}`, 保存响应的完整 `cursor`, 再取 `listSessions`. 先拿游标可避免两次请求之间漏掉变化. 只需要一次性目录时可直接取列表.
2. **后续**每次同步都传 `watchChatLinks:true` 和上次成功应用的完整游标. 例如 `{"cursor":{"epoch":"tasks-A","seq":14,"chatLinks":8},"watchChatLinks":true,"waitMs":20000}`. 返回的 `cursor.chatLinks` 是同一 epoch 内的非负整数, 只做相等比较, 不是控制版本. 收到 snapshot 或观察到该值变化时重读 `listSessions`, **即使 seq 不变、upserts 和 removed 都为空**. 目录增删、来源补录、任务切换、轮次变化导致关联变化或凭据归属变化都可能唤醒等待. 多次变化可合并, 版本变了也可能读到相同结果. 不传此选项时保持原有任务等待及游标格式.
3. **读取顺序**: 同一连接串行应用任务变更和必要的目录刷新, 成功后才推进游标. 列表读取失败时重试, 丢弃旧连接或过期请求的迟到响应. 两个请求不是事务, 新 ID 对应的任务行还没同步时不显示旧任务, 等下次同步补齐. 任务被移除时立即撤下其关联和操作.
4. **重连**后重新发现能力, 用上次游标续读或重新取快照, 并无条件重取完整列表. 连接身份变化、扩展不再可用或切换宿主时先清空旧关联. 不支持此能力的宿主仍可使用标准 AHP 聊天和已有任务功能.
5. 该键只在 `listSessions` 响应中生成, 不持久化到 AHP 原始摘要, 也不要求 SDK 转发自定义通知. 客户端应单独保存这张表, 不用 `root/sessionSummaryChanged` 的局部 `_meta` 覆盖它. 标准目录通知可以触发重读, 其中明确移除的聊天或会话应立即撤下. 不以通知中缺少该键作为清空依据.

## SessionTask 字段

| 字段 | 类型和含义 |
| --- | --- |
| id, key, title, role | 稳定任务 ID, 委派幂等键, 标题, 角色 work / verify / review. taskId 是已有兼容别名, 不另建身份. |
| root, rootTitle?, parentChat, parentId? | root 是根聊天 URI, 非根任务 ID. 任务的 parentChat 是派发任务的聊天 URI, 可能与聊天列表中的直接来源不同. 没有受管父任务时没有 parentId. |
| session, chat, turnId? | 所属会话 URI, 真正执行的聊天 URI, 该聊天中已受理的轮次 ID. 同一任务的重试使用同一个聊天和任务 ID, 按 attempt 区分. |
| openLink, turnLink? | 宿主生成的跳转地址. 订阅使用 chat, 不把链接或会话 URI 当作聊天 URI. |
| runtime?, requestedModel?, model? | 实际运行时、请求模型、宿主已知的执行模型. 未确认时不要以请求值冒充实测. |
| attempt, revision | 非负整数执行次数, 初次排队可以为 0. revision 是不透明字符串, 只做相等比较. 原生恢复可能沿用 turnId 和 attempt, 但会换版. 后代变化也使祖先版本失效. |
| status, reason?, allowedActions | 任务状态、说明和当前允许的用户操作字符串数组. 只展示认识且被允许的操作, 不按模型名或状态自行推算. |
| pendingInput | 引用数组 `{kind,id}`. input 对应 requestId, approval / result / auth 对应 toolCallId, 依次是提问、参数确认、结果确认、认证. 按 chat、turnId、kind、id 定位, 每次以新数组为准. |
| dependsOn, claims, files, conflicts?, diffs? | 依赖任务 ID、声明的文件、已记录修改、冲突路径、可选的 `{file,turnId,before?,after?}` 快照地址. 地址不是文件内容. |
| workingDirectories?, isolation?, acceptance? | 工作目录数组、folder / worktree 和验收说明. |
| createdAt, updatedAt, startedAt?, finishedAt? | Unix 毫秒. updatedAt 描述宿主发布状态时间, 不作并发令牌. |
| input?, output?, nanoAiu?, partialUsage?, maxTokens? | 累计输入、输出 Token、十亿分之一 AIU、统计不完整标记和分支预算. 缺值不是零. 单行不是整支总量, 汇总时每个任务只计一次. |
| result?, report?, history? | 回复摘录, 结构化报告 `{outcome,evidence}` (passed / failed / changesRequested), 以及旧执行的 `{attempt,turnId?,status,reason?,report?,files}` 数组. |

**状态转换**: queued 等待依赖、配额或启动确认, running 执行中, inputNeeded 与 running 可相互转换. 父轮次完成但仍需汇总时进入 waiting, 新汇总轮次受理后回到 running. completed 表示完成, failed 表示失败或验收不通过, cancelled 表示已取消, interrupted 表示恢复或核对未能确认继续, blocked 表示依赖或预算阻塞. 上游新版本可使原结果变为 blocked. 继续任务可重新排队, 新派发增加 attempt; 原生重接原轮次不是重新派发. 删除会话可能移除任务, 普通断线不会.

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

基础控制支持 chat/turnCancelled、chat/toolCallConfirmed、chat/toolCallResultConfirmed、chat/inputCompleted. action 的其他字段遵守协商好的 AHP 版本. 返回 `{"serverSeq":86}` 表示对应动作被接受. 停止聊天只取消匹配的活跃轮次, 不级联也不解除任务. auth 引用仍走原有 MCP 授权流程.

声明 draftControl 时还支持 chat/draftChanged. 工作台能力 `vscode/workspaceCapabilities.features.guardedSend` 为 true 时支持 chat/turnStarted 和新增 queued 消息的 chat/pendingMessageSet. 这三类操作须先订阅目标聊天, 详见[发送、草稿与断线确认](./mobile-control.md#发送草稿与断线确认).

宿主在应用前检查活跃轮次、输入是否仍打开、工具是否仍处于对应审批阶段. 同轮恢复或出现新的待处理请求时, 旧观察版本可能被拒绝. 两端同时处理同一事项时, 只有首次有效操作交给提供方. 通过任务增量撤下对应引用, 不按轮次把后续问题一并去重. 聊天控制超时后按 AHP 权威状态确认, 不使用任务回执.

Web 的乐观 dispatchAction 在宿主声明 v1 时通过 action 的 `_meta["vscode.chatControl"]={epoch,fromSeq}` 携带相同保护, 断线重放保留最初版本. 宿主消费后不转发这个字段. 旧客户端仍可发送标准动作, 宿主也校验当前请求和排队期间的变化. 若旧客户端没有携带观察版本且服务端重用了完全相同的目标 ID, 无法识别其离线时看到的旧实例. 新客户端应使用带版本的控制接口.

## 消息归属和报告

委派、代理传话和宿主回报的 `message.origin.kind` 为 MessageKind.Agent, 用户本人补充或排队的消息为 MessageKind.User. `message._meta["vscode.chat.delegation"]` 沿用 sourceSession、sourceChat、sourceTurnId、messageId 和消息 revision. 关联受管任务时有 sourceTask / targetTask `{id,attempt}`; 批量回报另有 reports `[{id,attempt,status}]`. 由 reports 关联任务行读取 report、result、files 和 conflicts, 不解析提示词. 消息 revision、任务 revision、AHP serverSeq 是不同的版本.

### Web 消息来源

气泡方向区分输入和回复, 不表示输入一定由用户发送. Web 对排队、运行中和历史消息使用同一套来源标识. 普通用户输入保持原样, 系统通知沿用专用样式. [消息来源补丁](../patches/my_cloud_studio/chat-message-origin-1.150.0.diff)

- 委派元数据中有非空 `reports` 时显示“任务回报”. 单项可跳转到来源聊天, 多项只展示任务数量, 不把首项当作全部来源.
- 只有调度器派发任务时才在 `vscode.chat.delegation` 中写入 `isAssignment: true`, 与有效 `targetTask` 一起表示“任务委派”. 普通传话也可能关联正在执行的任务, 不能仅凭任务 ID 推断委派. 旧消息缺少标记时保留普通来源提示.
- 会话传话、委派和单项回报复用来源链接, 按客户端当前可见目录展示标题. 重命名和可见性变化时更新提示. 没有可用来源链接的 Agent 消息和工具发起的消息只显示类型.
- `automation` 消息可带 `message._meta["vscode.chat.automationTitle"]`, 记录投递时的自动化名称, 不根据当前聊天反推. 一次性延后发送不附加名称. 入口可用时点击打开自动化面板.
- 以上字段只用于展示, 不改变任务 v1、控制权限和消息正文. 客户端不从正文猜测来源.

## 错误与恢复

| JSON-RPC code | 含义和处理 |
| --- | --- |
| -32601 | 不支持或该连接未开放此扩展. 退回标准聊天, 不绕过认证. |
| -32602 | 缺少版本、动作或参数错误、游标/等待值无效或并发等待过多. 修正请求. |
| -32071 | 任务、权限、轮次或请求已变化. 撤下旧操作, 刷新任务和聊天, 由用户重新决定. |
| -32072 | operationId 重用冲突、以前的意图未确认或在途操作达到上限. 查回执, 不盲重发. |
| -32603 或断线 | 宿主内部或传输失败, 结果可能未知. 按前述回执和快照恢复. |

标准 AHP 认证和协议错误继续按上游定义处理. 不依赖错误消息文本做状态判断.
