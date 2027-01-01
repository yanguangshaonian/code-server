# Cloud Studio 原生工作台协议 v1

## 边界与分工

沿用单用户 code-server 的 HTTPS/WSS 入口、代理鉴权和已有 Agent Host. 不要求打开网页, 不新增监听服务、数据库或 OAuth URL 参数. iOS 不改官方 AHP SDK. 新增 JSON-RPC 方法使用 vscode/ 前缀, 能力通过 vscode/workspaceCapabilities 查询. 老客户端仍用现有 AHP. 代理和浏览器均不应缓存含用户文件的响应.

- 聊天、状态、审批、产物、终端和检查点由宿主提供, 复用可见性及现有状态机. 优先 AHP 原有方法. 连接中断时重新获取能力, 过期游标回到快照, 不盲重放变更命令.
- 分组和跨设备偏好使用工作台共享存储. 以实际版本进行冲突检查, 不接收任意存储键.
- 工作台的文件、Git、执行与系统信息在已认证的移动桥处理. 使用同一个授权路径检查. 大文件走同一入口的 HTTP 流, 不占用聊天帧.
- 文件默认限定 /root/workspace 与 /root/files. 身份由入口校验, 不采信客户端自报的身份或工作区根. 普通文件接口不负责沙箱化已被明确授权的终端或项目构建命令. 不把此单用户部署当成多租户隔离服务.

## 能力范围

| 范围 | 复用 | 增补 |
| --- | --- | --- |
| 01–05 | ChatState、AHP resource、登记产物、审批及协作同步 | 目录独立时间、路径和版本校验、流式传输、产物查询、全局待办 |
| 06–12 | 终端协议、端口代理、Git、工作区脚本、文件搜索 | 终端恢复、开发服务发现、操作确认、运行记录、资源与进程信息、搜索分页 |
| 13–15, 17–20 | 既有会话目录、共享分组、提供方能力、修改跟踪及任务状态 | 全局检索、条件写入、能力清单、快照比较恢复、活动与摘要及设备状态 |

共 19 项, 随同一套补丁交付. 原编号 16 (独立长期记忆管理) 不纳入交付和验收, 不改变提供方自身的记忆能力. 客户端按能力选择入口, 不按发布版本猜测某台机器支持的提供方、GPU 或网关能力.


## 连接与发现

1. 同原客户端, 经现有 Authelia / OpenResty 验证后连接 `WSS /api/agent-host`, 原样完成 AHP initialize 或 reconnect. 不要在 App 中保存反代内部凭据.
2. 在每次连接上调用以下方法. `-32601` 时继续使用原 AHP, 不显示新操作. 只启用结果明确标记为 true 的功能. 无需向 Swift SDK 注册新数据类型, 使用其扩展请求能力.
3. `epoch` 是宿主世代, `gatewayEpoch` 是入口进程世代. 二者变化分别重新拉取宿主和入口状态. 下例为 Linux 且已启用端口代理的示例, 实际以连接响应为准.

```jsonl
{"jsonrpc":"2.0","id":1,"method":"vscode/workspaceCapabilities","params":{}}
{"jsonrpc":"2.0","id":1,"result":{"version":1,"epoch":"host-id","gatewayEpoch":"gateway-id","roots":["file:///root/workspace","file:///root/files"],"transferPath":"/api/agent-host/files","features":{"chatModifiedAt":true,"artifacts":true,"activity":true,"review":true,"watch":true,"runtime":true,"messageStatus":true,"draftControl":true,"guardedSend":true,"health":true,"preview":true,"sessionTasks":true,"terminal":true,"providers":true,"fileManagement":true,"fileTransfer":true,"git":true,"build":true,"systemMetrics":true,"portPreview":true,"processes":true,"fileSearch":true,"snapshots":true,"state":true}}}
```

宿主扩展只在支持原协作协议的非 relay 连接上注册. 移动入口补充 `gatewayEpoch`、根目录、传输路径及本机能力. 根目录为配置值, 具体挂载是否存在仍以访问结果为准. 文件功能面向 Linux, 可用 `CODE_SERVER_IOS_ROOTS` 传入冒号分隔的绝对目录, 不允许文件系统根. 工作台和宿主需要同样的环境及挂载.

## 入口索引

| 编号 | 能力字段 | 调用与主要返回 |
| --- | --- | --- |
| 01 | chatModifiedAt | [listSessions 与增量时间表](./mobile-chat-time.md) |
| 02 | fileManagement | 下面的 AHP 文件接口、文件监视和多选 |
| 03 | fileTransfer | [HTTP 断点、校验、发布及取消](./mobile-transfer.md) |
| 04 | artifacts | [workspaceArtifacts: 登记产物、来源和版本](./mobile-artifacts.md) |
| 05, 13, 18, 19 | activity | [workspaceActivity: 待办、检索、事件、任务与宿主状态](./mobile-activity.md) |
| 02, 03 | preview | [文本、缩略图和 ZIP 目录](./mobile-control.md#文件预览) |
| 05, 17–20 | review, watch, runtime, messageStatus, draftControl, guardedSend, health | [工作集保留与撤销、前台同步、运行状态、消息确认和共享草稿](./mobile-control.md) |
| 06 | terminal | [AHP PTY、订阅及 terminalAccess 控制权](./mobile-terminal.md) |
| 07, 10, 11 | portPreview, systemMetrics, processes | [workspaceSystem: 本机端口、资源与进程](./mobile-system.md) |
| 08 | git | [workspaceGit: 查询、预览并确认变更](./mobile-git.md) |
| 09, 11, 18 | build | [workspaceBuild: 定义、运行、日志、服务和历史](./mobile-build.md) |
| 12 | fileSearch | [workspaceSearch: 文件名、内容和行范围](./mobile-search.md) |
| 14, 20 | state | [workspaceState: 共享分组和设备偏好](./mobile-state.md) |
| 15 | providers | [workspaceProviders: 已注册提供方与配置发现](./mobile-providers.md) |
| 17 | snapshots | [原 AHP 差异与 workspaceSnapshots 手动快照](./mobile-snapshots.md) |

表内扩展方法加 `vscode/` 前缀. 协作任务及审批仍按[原控制协议](./session-collaboration-protocol.md)操作, 本版不取代或改变其版本及权限.

## 02. 文件与目录

AHP 方法保留 `channel:"ahp-root://"`, 每个请求使用不同的整数 id. 文件参数为本地 file URI 或授权根下绝对路径. 拒绝点段、远程 authority、符号链接、多硬链接文件、设备、嵌套挂载 (含同设备绑定挂载)及对根自身的写入. 不请求额外授权. 会话工具输出、版本库内容等虚拟资源只读仍走原宿主提供方. 会话附件例外仅限 `agentSessionData/<会话>/attachments/<UUID>/<文件名>` 的只读查询; 迁移后旧附件缺失时仅 `resourceRead` 交给宿主查找副本, 权限拒绝不回退.

| 方法 | 参数和响应 |
| --- | --- |
| resourceRequest | uri, read?, write? → {}. 仅检查现有授权, 写入新文件时父目录须存在. |
| resourceList | uri → {entries:[{name,type}]} (file / directory), 最多 25000 项. |
| resourceResolve | uri → {uri,type,size,mtime,ctime?,mode,etag}. 时间 ISO 8601, mode 为数字权限位, etag 为不透明版本. |
| resourceRead | uri, encoding?, position?, length? → {data,encoding,size?}. 字节区间返回总大小. 实际编码以结果为准, 非 UTF-8 回退 base64. 每次至多 4 MiB. |
| resourceWrite | uri, data, encoding (utf-8 / base64), createOnly?, ifMatch?, mode?, position?. 新建不传版本, 更新必须传 etag 作为 ifMatch. 支持 truncate / append / insert, 字节位置遵循 AHP. 新内容和需拼接的原文件至多 4 MiB. |
| resourceCopy / resourceMove | source, destination. 不覆盖现有目标. 移动需 confirm:true 和源 ifMatch. 不跨文件系统移动. 移动使用 `/usr/bin/python3` 调用 Linux `renameat2(RENAME_NOREPLACE)`, 不支持时拒绝而非退化为覆盖. |
| resourceMkdir | uri, 按 AHP 递归创建缺少的目录, 已存在的目录视为成功. |
| resourceDelete | uri, confirm:true, ifMatch, recursive? (默认 false). 无回收站. 递归操作最多 10000 项, 目录 etag 仅表示该目录本身. |
| createResourceWatch | uri, recursive?, excludes? 等原始 AHP 参数. 验证根后转交宿主, 订阅返回的监视通道, 断线重连按 AHP 恢复或重建并重新列目录. |
| vscode/workspaceFiles | operationId, items: 1–100 个扁平写操作. 按顺序返回 {items:[{result} 或 {error}]}, 单项失败不回滚先前项. |

除监视外单项成功写入返回空对象. 每个修改前重新检查目标, 新文件独占发布. 写入的版本校验、串行化只协调本入口; 外部工具不参与锁, 目录复制、递归删除可能部分完成, 失败后重新列目录. 多选和递归删除前应向用户展示具体影响范围.

```jsonl
{"jsonrpc":"2.0","id":2,"method":"resourceResolve","params":{"channel":"ahp-root://","uri":"file:///root/files/demo.txt"}}
{"jsonrpc":"2.0","id":3,"method":"resourceWrite","params":{"channel":"ahp-root://","uri":"file:///root/files/demo.txt","encoding":"utf-8","data":"new text","ifMatch":"<etag>","operationId":"edit-1"}}
{"jsonrpc":"2.0","id":4,"method":"vscode/workspaceFiles","params":{"operationId":"batch-1","items":[{"method":"resourceMkdir","uri":"file:///root/files/example"},{"method":"resourceCopy","source":"file:///root/files/demo.txt","destination":"file:///root/files/example/demo.txt"}]}}
```

## 重试、断开与错误

- 移动入口的 Git、构建、快照、状态写入、停止进程及多选请求必须带 `operationId` (1–256 字符, 建议 UUID). 原 AHP 单项文件写操作可选. 同进程、同数据目录、同方法和参数在回执有效期内只执行一次, 不依赖 JSON 对象键顺序. 同号异参拒绝. HTTP、产物、聊天、终端及协作操作另按各自协议.
- `vscode/workspaceOperation` 传 `{operationId}`, 返回 `{state:"pending"}`、`{state:"completed",result}` 或带 error 的完成结果、`{state:"unknown"}`. 最多缓存 256 项和约 8 MiB 已完成结果, 按完成顺序淘汰, 超大单项不缓存. 不持久化, 执行中不逐出. 取消重复请求只结束本次等待, 不停止原请求. 未知、跨进程或缓存过期时先查真实状态, 不盲重发有副作用的操作.
- `vscode/workspaceCancel` 传 `{id:原请求整数编号}`, 仅向本连接的入口操作请求取消, 返回 `{requested:boolean}`. 断线亦取消未完成查询. 已发布的修改不会被撤销, 运行中的构建和独立终端不会因断线停止. 原宿主用其订阅、控制及取消协议.
- 单连接至多 16 个并发本地操作. 工作台错误形如 `{"error":{"code":-32009,"message":"版本已变化"}}`: -32602 参数, -32601 无方法, -32603 内部错误, -32800 取消, -32001 权限/确认, -32004 不存在, -32009 冲突, -32013 超限, -32017 不支持. **原 AHP 文件方法**使用 -32008 不存在、-32009 权限、-32010 已存在、-32011 版本冲突. 根据方法解析错误, 不能混用.

## 发布条件

最小交付单元是同一版本的 code-server 移动桥和 Agent Host 补丁. 不修改 Authelia 授权流程. 已有 WSS 入口无需新增端口. `fileTransfer` 表示进程具备路由, 不探测外层网关: 若 OpenResty 只匹配原 WSS 精确路径, 还需让 HTTPS 子路径 `/api/agent-host/files` 经过相同的 Bearer 鉴权、清除外来内部头并由可信代理注入内部凭据, 保留 Range 等请求头, 允许请求方法与分片大小, 禁止缓存、避免整包缓冲. 不把代理令牌交给 App. 端口预览走原浏览器认证路径, 不能把移动凭据注入开发页面.
