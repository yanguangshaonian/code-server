# vscode/workspaceActivity v1

复用已认证、非 relay 的 Agent Host JSON-RPC 连接, 先从 `vscode/workspaceCapabilities` 确认方法可用. 只读, 不需要预先订阅各聊天. 目录同该连接的 `listSessions`, 过滤非本机凭据、隐藏聊天、工具子代理和仅展示的聊天. 构建结束由网关提供, 不在此方法中推测构建状态.

## 待办、事件与任务

当 features.review 为 true 时, inbox 可传 `includeReviews:true` 同时返回独立的 `reviewPage`. 待审文件不随已读状态消失, 后续分页与前台刷新见[移动审查协议](./mobile-control.md).

```jsonl
{"jsonrpc":"2.0","id":1,"method":"vscode/workspaceActivity","params":{"op":"inbox"}}
{"jsonrpc":"2.0","id":1,"result":{"kind":"snapshot","cursor":"c1","upserts":[{"id":"i1","session":"ahp-session:/S","chat":"ahp-chat:/C","turnId":"T","title":"测试","agent":"sample","kind":"approval","requestId":"tool1","epoch":"h","fromSeq":27}],"removed":[],"partial":false}}
{"jsonrpc":"2.0","id":2,"method":"vscode/workspaceActivity","params":{"op":"inbox","cursor":"c1"}}
{"jsonrpc":"2.0","id":2,"result":{"kind":"delta","cursor":"c2","upserts":[],"removed":["i1"],"partial":false}}
```

各 op 独立串行轮询, 收到 snapshot 替换本视图, delta 按不透明 id 覆盖 upserts 并删除 removed 中的 id, 保存新 cursor. 断线续传最后游标; 无游标、跨视图、重启或最近 32 份基线以外返回快照. 这是状态差量, 不保证逐事件回放. 每次最多补载 12 个冷聊天的末轮摘要; partial 表示尚未补齐、部分来源不可读或历史不全. `events`、`tasks` 使用冷目录中达到 100 项上限的产物清单时也会标记 partial, 需完整清单时另查 `vscode/workspaceArtifacts`. 时间是 Unix 毫秒, 缺失字段表示未知.

- `inbox`: input、approval、result、auth 分别为未回答、参数审批、结果确认、认证. requestId 是原始问题 ID 或 toolCallId. 自动批准不列出. completed、failed 是聊天最近未读的完成或失败, 不把等待汇总的中间轮次当成成功. 已读或归档后结果通知消失, 读消息不代替处理审批.
- 只在操作时订阅目标 chat, 用原生快照展示详情并核对 turnId、请求类别和 requestId. 问答、参数审批、结果确认分别走现有 `vscode/chatControl` 的 chat/inputCompleted、chat/toolCallConfirmed、chat/toolCallResultConfirmed, 使用该待办的 epoch、fromSeq、channel=chat、新 clientSeq 和标准 action. input 使用 requestId, 工具使用 turnId 和 toolCallId. 认证走 AHP authenticate, 已读走 chat/isReadChanged. 另一端处理后下次轮询移除待办. -32071 或回执不明时重新同步, 不补发旧批准.
- `events`: 任务终态、最近聊天轮次、当前请求和已登记 artifact (不含引用), 另保留进程最近 512 条请求及结束事件. 事件不是待办, 无操作权限. 产物按登记 ID 定位, 不用会话修改时间伪造生成时间.
- `tasks`: kind=task 是受管任务, kind=turn 是每个聊天当前或最近普通轮次. 同一受管轮次不重复列为普通轮次. 共用 session、chat、title、agent, 按可用性返回 turnId、taskId、attempt、status、at、startedAt、durationMs、result (最多 512 个 UTF-16 单元)、input、output、partialUsage、nanoAiu 及有明确轮次归属的 artifacts[{id,label,type,turnId}]. 任务用量沿用累计值, 耗时为当前尝试; 普通轮次按单轮, 不跨视图累加. 运行中可根据 startedAt 算已用时间.

## 搜索

```json
{"jsonrpc":"2.0","id":3,"method":"vscode/workspaceActivity","params":{"op":"search","field":"message","query":"复验","project":"demo","agent":"sample","from":1700000000000,"limit":20}}
```

query、project、agent、from、to 至少一个. 文本非空且最多 512 个 UTF-16 单元, 不区分大小写. query 为字面子串; project 匹配项目 URI、名称或工作目录 URI 子串, agent 精确匹配提供方. field=all (默认)、title 或 message. 时间区间 [from,to) 为非负安全整数毫秒, 标题只按聊天独立时间 (未知时不命中时间筛选, 不使用会话聚合时间)、消息按轮次开始时间. limit 为 1–100, 默认 40.

返回 {items,cursor?,partial}. title 行含 excerpt; message 行含 session、chat、turnId 和 matches[{side,offset,excerpt}], 分别定位 request 和 response 中首次命中, offset 为原文 UTF-16 偏移, response 按顺序连接 Markdown. 不检索隐藏请求、工具参数、推理或附件. 按聊天 URI 排序, 每聊天从新到旧. 每页最多恢复 12 个冷聊天, 空页也可能有 cursor; 沿用相同条件和 limit 继续, 无 cursor 即结束. 这是实时检索, 非冻结历史, 结果按 id 去重.

无效操作、参数、条件不匹配、已失效的搜索游标 (最近 128 个之外或锚点消失) 返回 -32602, 修正参数或从首页开始. 已取消返回 -32800. 不可用的扩展按 -32601 处理.

## 系统与构建事件

- `{"op":"metrics"}` 返回 `{agentHost:"connected",activeAgents,partial}`. 只计此连接可见且有活动轮次的聊天, 含等待用户输入, 不按进程数估算. 与 [workspaceSystem](./mobile-system.md) 的容器指标组合展示.
- 当移动入口同时支持 build 时, `{"op":"builds","cursor":["build:<runId>"]}` 返回构建终态事件. 首次省略 cursor, 与 events 独立保存游标并按 id 合并. 返回 `{kind,cursor,upserts,removed}`, 游标为有界数组, 记录来自 [构建历史](./mobile-build.md) 最近 40 个运行中的终态, 包括服务端重启后的 interrupted. 项为 Run 加 `id:"build:"+runId`, kind 为 build, at 为可用的结束时间. 首次 snapshot, 后续 delta, 历史淘汰的 id 在 removed 中. 不使用启动顺序推断完成顺序.
