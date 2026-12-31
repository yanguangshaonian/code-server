# 04. 产物与引用中心

JSON-RPC 方法 `vscode/workspaceArtifacts`, v1. 只在可信非 relay 连接调用. 使用当前连接的 AHP 会话及聊天 URI, 不从 URI 猜归属. 仅查询 Agent Host 已登记的 `agentHost/sessionArtifacts`, 不扫描文件目录, 不发起外部网络请求.

## 查询

```json
{"jsonrpc":"2.0","id":1,"method":"vscode/workspaceArtifacts","params":{"op":"list","type":"file","extension":"pdf","isArtifact":true,"limit":20}}
```

- `op` 默认 `list`. 所有筛选可选, 同时提供取交集: `session`, `chat`, `isArtifact` (true 产物, false 引用), `favorite`, `versionGroup`, `type` (file, resource, website, issue, pullRequest, commit), `extension` (本地文件末段后缀, 不带点, 忽略大小写), `from` 含, `to` 不含 (登记时间, Unix 毫秒).
- 省略会话和聊天即跨会话查询. 按登记时间降序. 新登记使用 UUIDv7 的毫秒时间, 重复登记或提升引用不改变首次登记时间. 旧记录 `recordedAt:null` 排最后, 时间筛选时不纳入.
- `limit` 默认 30, 允许 1 至 100. 返回 `{items, partial, cursor?}`. 有 cursor 时保留筛选条件并带回该字符串, 无则到末页. 可见结果变化会令游标失效. 归属无法核实或冷存储读取不完整时 `partial:true`, 不返回未经授权的记录.
- 每条含 `id, session, chat, label, type, isArtifact, recordedAt, favorite, revision`. 有同聊天来源时返回 `turnId`, 按该聊天的 AHP turn 定位消息, 不捏造历史缺失的来源. 可选 `link` (HTTP/S), `commitHash`, `uri` (授权根内的本地文件), `versionGroup, version`. 不返回其他聊天的来源标识.
- 只检查当前页文件, `file:{exists:true,size,mtimeMs}` 表示普通文件, 大小为字节, 时间为 Unix 毫秒. `exists:false` 表示不存在, `exists:null` 表示无法确认 (例如链接、目录、跨设备或权限不足). 未提供可检查路径时省略 file. Linux 下使用宿主的 `CODE_SERVER_IOS_ROOTS` (默认 /root/workspace 与 /root/files), 禁止跟随符号链接. 文件状态不参与记录 revision, 打开文件仍须通过文件桥的权限校验.

## 更新

用查询返回的 `session, chat, id, revision` 组成目标. 以下示例为 params, 占位值必须替换为真实查询结果:

```jsonl
{"op":"favorite","session":"<session>","chat":"<chat>","id":"<id>","revision":"<revision>","favorite":true}
{"op":"version","session":"<session>","chat":"<chat>","id":"<id>","revision":"<revision>","versionGroup":"abcdefab-f012-4123-8123-abcdefabcdef","version":2}
{"op":"remove","session":"<session>","chat":"<chat>","id":"<id>","revision":"<revision>"}
```

- favorite 传 false 取消收藏. version 用同一客户端生成的独立 UUID 关联多条记录, version 为正安全整数, 两字段均传 null 解除. 可跨可见会话按组查询. 仅关联已有登记, 不复制文件、不保存历史内容、不保证组内编号唯一. 同一聊天同一 URI 按原生规则去重, 不自动生成新版本.
- 两种更新返回 `{item}` (新 revision, 不查文件). remove 仅移除当前登记和已有的关联状态, 返回 `{removed:true}`, **不删除物理文件**, 不接受删除文件选项. 写入与原生登记串行, 排队后复核归属和 revision. 归档或只读聊天不可写.
- 错误: -32602 参数无效, -32008 不可见、不可写或不存在, -32011 游标过期或记录冲突, -32800 已取消, -32603 更新失败. 取消不回滚已经开始的持久化. 冲突、断线或结果不明时重新查询, 不盲重放写入.
