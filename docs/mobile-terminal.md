# 06. 移动终端 v1

使用已认证的 AHP 连接. 仅可信非 relay 连接在 `vscode/workspaceCapabilities` 返回 `features.terminal === true` 时使用 `vscode/terminalAccess`. 无能力时不要尝试通过原生动作取得控制. 不需要新服务、端口或修改官方 SDK.

## 调用顺序

1. 每次 initialize 或 reconnect 后先请求 `vscode/terminalAccess`, 参数 `{"mode":"observe"}`, 返回 `{"mode":"observe","canInput":false,"canDispose":false}`. 这是整条连接的只读模式, 多个订阅可以并存. 不改 claim, 不清空输出, 不取消订阅. 同一连接可随时切回观察.
2. 订阅 `{"channel":"ahp-root://"}`. 从 `snapshot.state.terminals[]` 读 PTY 列表, 用 `root/terminalsChanged.terminals` 整体更新. 每项含 `resource,title,claim,lifecycle`. `claim.kind=session` 指向 Agent 的 session/chat 和可选 turnId/toolCallId. 工具结果的 terminal 块用 `resource`, 后台 shell 用 `terminal`. 非 PTY 不在根列表, 只能观察, 留存快照不可用时可看工具的 `result.preview`.
3. 新建时用标准请求 `createTerminal` (返回 null), 每次选择新的 UUID, claim.clientId 与本次握手相同. 可省略 name、cwd (宿主默认目录, 无效目录可能回落 HOME)、cols/rows (80/24). 已有终端直接使用原 resource, 不重新创建.
4. 对原 URI 发 `subscribe`, 收到 `snapshot` 后以其 `fromSeq` 为基线接收更新. `state.content` 按序拼接 command.output 和 unclassified.value. PTY 的数据为 VT, `isPty:false` 为纯文本. 继续处理 `terminal/data`、`terminal/cleared`、`terminal/resized`、`terminal/exited` 等, 忽略被拒动作. 宿主历史有限, 超过约 100000 字符时向约 80000 字符裁剪, 非持久日志.
5. 用户主动选择输入目标后请求 `vscode/terminalAccess` 的 `control` 模式. 要求该连接已有效订阅, 仅限本 clientId 归属的真实独立 PTY. 每连接同时控制一个目标, 其余只读. 切换到目标时若发现缺少订阅、终端失效或不属于本客户端, 回到观察模式. 已退出的 PTY 仅可关闭. 归属、订阅或终端实例变更后须重新接管.
6. 键入和调整尺寸发送标准 `dispatchAction` **通知**, 不带 id. 每次递增 clientSeq, data 原样写入 PTY, 不自动加换行. 输入动作在广播和重放中保留回执, `data` 为空字符串; 终端自身输出和回显仍按原协议传递. 例中为回车和 Ctrl+C. 输入仅允许 1–65536 个 UTF-16 码元, 行列各 1–1000 整数. 不允许改 claim、清屏或改名.
7. 离开面板时切回 observe 并 `unsubscribe`, 断网无需发送任何清理. 只有用户明确确认终止时才对受控目标发 `disposeTerminal` 请求 `{"channel":"原 URI"}` (返回 null, 将杀掉仍在运行的进程并移除历史). 切后台、退出 App、连接释放都不能发送此请求.

以下省略 JSON-RPC 外壳, 使用合成标识:

```jsonl
{"method":"createTerminal","params":{"channel":"agenthost-terminal://mobile/6ed280ad-b29a-4872-85c0-ea8e09aec867","claim":{"kind":"client","clientId":"device"},"cols":90,"rows":24}}
{"method":"subscribe","params":{"channel":"agenthost-terminal://mobile/6ed280ad-b29a-4872-85c0-ea8e09aec867"}}
{"method":"vscode/terminalAccess","params":{"mode":"control","channel":"agenthost-terminal://mobile/6ed280ad-b29a-4872-85c0-ea8e09aec867"}}
{"result":{"mode":"control","channel":"agenthost-terminal://mobile/6ed280ad-b29a-4872-85c0-ea8e09aec867","canInput":true,"canDispose":true}}
{"method":"dispatchAction","params":{"channel":"agenthost-terminal://mobile/6ed280ad-b29a-4872-85c0-ea8e09aec867","clientSeq":1,"action":{"type":"terminal/input","data":"hello\r\u0003"}}}
{"method":"dispatchAction","params":{"channel":"agenthost-terminal://mobile/6ed280ad-b29a-4872-85c0-ea8e09aec867","clientSeq":2,"action":{"type":"terminal/resized","cols":100,"rows":30}}}
```

## 恢复与失败

- 断线不销毁独立 PTY. 同一宿主进程内保持原 clientId, 用原通道和 lastSeenServerSeq 走 AHP reconnect, 应用重放或替换快照. 丢失本地基线时显式 subscribe 取新快照. 若已不存在, 刷新根列表. 不重放输入、创建或关闭, 不恢复写权限. 重新订阅后也须重新请求控制权. 宿主重启、进程自行退出、显式关闭或 Agent 清理工具不属于断线保活.
- -32601 未开放, -32602 参数无效, -32009 未订阅或无权操作, -32008 没有当前可控制终端, -32603 请求已取消或内部错误. AHP subscribe 找不到资源时可返回 -32001. 通知失败看动作信封的 rejectionReason, 不把发送成功当成进程执行成功.
- 新移动终端使用保留 URI `agenthost-terminal://mobile/<uuid>`, 未协商的连接也不能写或关闭它. 未启用扩展的其他普通 AHP 终端不改变行为. clientId 仅核对 AHP 归属, 不替代入口鉴权, 不是跨设备互斥锁或多用户隔离边界.
