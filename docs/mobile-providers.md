# 15. Agent 配置与能力发现

在可信非 relay 连接上检查 `vscode/workspaceCapabilities` 的 `features.providers`. `vscode/workspaceProviders` v1 是只读 JSON-RPC 请求, 不启动 Agent、不登录、不扫描磁盘. 每次取当前注册表和本连接可见模型的交集. 管理操作沿用原 AHP 和已开放的宿主扩展, 不需要修改 SDK.

```jsonl
{"jsonrpc":"2.0","id":1,"method":"vscode/workspaceProviders","params":{}}
{"jsonrpc":"2.0","id":2,"method":"vscode/workspaceProviders","params":{"provider":"claude","session":"ahp-session:/sample"}}
{"jsonrpc":"2.0","id":3,"method":"vscode/workspaceProviders","params":{"op":"memory","session":"ahp-session:/sample","scope":"project"}}
```

- `op` 默认 `list`. `provider?` 是精确 ID (1–256 字符), `session?` 是已订阅的会话 URI (1–4096 字符, 不是聊天 URI). 传会话只返回该会话的提供方. 未注册、已隔离、已删除、不可见、未订阅或归属不符均为 `{"status":"unavailable"}`, 不回退到其他提供方.
- `list` 返回 `{status:"available",providers:[…]}`. 每项有 `provider,name?,models,modelsPartial,management,rootSettings,customizations,memory,session?`. 模型含原数组 `index`、可显示的 `id/name`、`policyState?`、`supportsVision?`、`maxContextWindow?`、`configurable`. `rootSettings` 为提供方登记的 `key,type,readOnly`, 不含值. 会话另有 `lifecycle,workingDirectories?,config,customizations`; 非本地或带认证、查询或片段的目录用 `null` 保留下标.
- 两层 `customizations:{rows,partial}` 分别对应根 Agent 与会话生效清单, 后者不全是项目项. 每行有 `type,name?,enabled,path`, 视类型附 `contents,writable,load,state,userInvocable,alwaysApply,toggle`. 模型、每份定制清单各最多 512 项, 截断时看 `modelsPartial/partial` 并改读 AHP 快照. 不转发配置原文、凭据、MCP 连接参数、错误正文或任意定制 URI. `path:[2,0,1]` 对应原快照 `customizations[2].children[0].children[1]`; **下标不作写入标识**. 操作前在最新快照核实目标和真实 id/uri, 变更或歧义时重新选择.
- `op:"memory"` 要求 provider 或 session, 可用 `scope:"global"|"project"` 过滤文件, 不过滤宿主设置. 返回 `{status,provider,memory}`, 无可发现设置或文件能力时 status 为 `unavailable`. 仅接受上列参数. 参数无效 `-32602`, 取消 `-32800`, 方法不可用 `-32601`. 重连后重查能力、订阅与清单.

## 使用已有管理操作

1. `management.createSession` 表示宿主允许该提供方创建会话, 仍需满足认证和策略. 在 `ahp-root://` 调 `resolveSessionConfig` 传 `provider,workingDirectory?,config?`, 动态选项用 `sessionConfigCompletions` 增加 `property,query?`. `createSession` 用新的会话 `channel`、`provider,workingDirectories?,config?`. 模型和自定义 Agent 在聊天 `chat/turnStarted` 的 `message.model:{id,config?}` 与 `message.agent:{uri}` 选择, 禁用模型不可选. 跨提供方聊天按该聊天自己的 provider、schema 及能力判断.
2. AHP `dispatchAction` 发通知, 带目标 `channel`、递增 `clientSeq` 与 `action`. 以订阅返回的接受、拒绝和新状态为准, 不盲重放. `session.config` 给出 `key,type,dynamic,sessionMutable,chatMutable`; 按目标最新 schema 用 `session/configChanged` 或 `chat/configChanged` 的 `config` 合并可改字段. 宿主设置用 `root/configChanged`, 不整表覆盖.
3. `management.workingDirectories` 给出 `multiple,immutablePrimary,sessionActions,chatActions`. 普通移动客户端不开放会话目录增删, 创建时选根. 多目录聊天可用列出的 `chat/workingDirectorySet`、`chat/workingDirectoryRemoved` 传 `directory`, 仅限会话已有目录, 不能移除聊天主目录. 仍受会话就绪、工作区和聊天提供方限制. 不支持替换主根.
4. `rule` 为指令, `agent/skill` 以 `userInvocable` 判断能否主动调用. `toggle:scoped` 的插件或 MCP 用 `session/customizationToggled` 传 `id,enablement`; 这是完整替换, 保留未改的决定, 依 session、workspace (附 uri)、global 排序, 每项含 `kind,enabled`. MCP 技能 `toggle:session` 仅会话有效. `toggle:runtime` 走所属运行时的 `vscode/setPluginEnabled` (provider, plugin, enabled, scope 为 global 或 repository), 不通用切换. 其他文件型指令和技能只在授权路径内按文件管理.
5. `management.mcp.start/stop` 非 `unavailable` 时可在会话发 `session/mcpServerStartRequested` 或 `session/mcpServerStopRequested`, 传服务器 `id`. Codex 的 start 是 `reload` (重载配置), stop 不可用. `management.extensions` 仅列当前连接和运行时均支持的方法. 例如 `vscode/searchCustomizationMarketplace` 传 `{provider,session,request:{query,limit}}`, 按选中项走 prepare、审阅、apply, 不跳过确认. `vscode/addMcpServerConfiguration` 传 `{provider,name,config}`, config 可为 `{type:"stdio",command,args?}` 或 `{type:"http",url}`. 不把访问令牌放进 URL 或日志.

## 已有只读记忆发现 (非交付项)

保留提供方原有能力, 不增加记忆存储、自动提取、跨会话注入或统一写入接口. 下述原生设置和项目文件不是工作台管理的记忆条目.

```json
{"status":"available","provider":"claude","memory":{"entries":{"status":"unavailable"},"settings":[],"files":{"status":"available","items":[{"scope":"project","uri":"file:///root/workspace/demo/CLAUDE.md"}]}}}
```

- 当前 AHP / IAgent 没有通用记忆条目列举、查看、修改、删除接口, `entries.status` 为 `unavailable`. 不推测 SDK 存储, 不把 Codex 私有线程摘要或整库 reset 当单项管理.
- Claude 只列该会话实际上报且与官方扫描器匹配的常驻规则: 用户 `~/.claude/CLAUDE.md` 为 global, 主项目的 `CLAUDE.md`、`.claude/CLAUDE.md`、`CLAUDE.local.md` 为 project. 无规则快照时 `files.status=unavailable`, 已扫描无匹配项为 `items:[]`. 对授权范围内的普通文件, 移动网关使用 `resourceResolve` 获取 etag, `resourceRead` 查看, 核实版本后 `resourceWrite` 带 `data,encoding:"utf-8",ifMatch`, 或 `resourceDelete` 带 `ifMatch,confirm:true`. 均传 `channel:"ahp-root://",uri`. 冲突重新读取, 不递归删除. 清单不授予文件权限, 用户主目录通常在授权根外, 这种全局项仅展示来源.
- Copilot 按根 schema 列 `settings:[{key,readOnly,value?}]`. `localMemory` 是仓库本地存储偏好, `memoryMode` 为 system-prompt 或 user-prompt, 不等于记忆作用域或运行时实际启用. 可写时示例: `{"jsonrpc":"2.0","method":"dispatchAction","params":{"channel":"ahp-root://","clientSeq":7,"action":{"type":"root/configChanged","config":{"memoryMode":"user-prompt"}}}}`. 设置影响共享宿主, 新启动的会话仍受仓库与策略限制.
