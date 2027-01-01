# 工作台状态: 会话分组和跨设备偏好

通过已认证的移动桥查询 `vscode/workspaceCapabilities`, 支持时调用 JSON-RPC 方法 `vscode/workspaceState`. 只按需读写, 不订阅推送. 旧方法 `vscode/sessionGroups` 仍为无参只读, 直接返回分组内容, 不返回写入所需的版本.

## 调用与冲突

- 读: `{section, action?: "get"}`. 写: `{section, action, expectedVersion, operationId, ...操作字段}`. 不接受任意存储键或整份状态替换. 写请求的 `operationId` 供移动桥识别操作, 不代替版本.
- 成功返回 `{section, version, value, createdId?}`. `version` 是该分区内容的 64 位小写十六进制标识, 不是递增序号. 用同一分区上次读取或写入返回的版本作为 `expectedVersion`. 仅创建分组时另有 `createdId`.
- 同一服务实例内按分区条件写入, 不跨分区提交. 分组与 Web 共用原始记录, Web 修改会话位置也会改变版本. 冲突、重连或响应不明时重新读取, 检查操作是否已生效, 合并后再提交. 不直接拿冲突响应里的版本重放旧操作.
- 每次写入后的分区 JSON 最多 2 MiB. 名称、路径和列表项均非空, 不含 ASCII 控制字符, 长度按 UTF-16 代码单元计.

示例 (每行一次请求, 尖括号内替换为对应读取结果的 `version`):

```jsonl
{"jsonrpc":"2.0","id":1,"method":"vscode/workspaceState","params":{"section":"groups"}}
{"jsonrpc":"2.0","id":2,"method":"vscode/workspaceState","params":{"section":"groups","action":"createGroup","projectPath":"/root/workspace/demo","expectedVersion":"<1.version>","operationId":"54ce827d-b52c-46ea-8df0-0b5cc994185f"}}
{"jsonrpc":"2.0","id":3,"method":"vscode/workspaceState","params":{"section":"readSessions"}}
{"jsonrpc":"2.0","id":4,"method":"vscode/workspaceState","params":{"section":"readSessions","action":"add","item":"ahp-session:/demo","expectedVersion":"<3.version>","operationId":"ed03925c-90a7-4d28-8394-1655830f916e"}}
```

## 分组 groups

`value` 为 `{groups: [{id, name, createdAt, projectPath, parentId?, order?, ...}], placements: {[会话 URI]: {groupId, parentId: string | null}}, rootOrder?: string[]}`. 时间为 Unix 毫秒. 未保存时返回 `{groups: [], placements: {}}`. 保留会话位置和分组外观, 不支持删除、移动会话或跨级移动.

| action | 操作字段及语义 |
| --- | --- |
| createGroup | 传 `projectPath` 时创建或复用项目根, `createdId` 为该根的 ID. 名称由服务器按目录名生成, 同名时附路径. 旧客户端传入的合法 `name` 不用于根命名. 项目路径须为授权根内规范的服务器绝对路径 (最多 4096). 按 Web 规则将 `<repo>.worktrees/<task>` 归入仓库, 归入后的目录必须存在, 不接受链接或跨设备路径. 创建自定义子组改传 `parentId, name`, 不传 `projectPath`, 子组继承父组路径. |
| renameGroup | `id, name`. 仅子组能改名, 对项目根调用返回 `-32602`. 自定义子组创建和重命名均要求名称原始长度不超过 128, 去除首尾空白后在同级内不区分大小写唯一. |
| moveGroup | `id, beforeId`. 插到另一个同级分组前, `null` 表示末尾. 根级可用 `cloud-studio:automations` 和 `cloud-studio:chats` 作锚点, 系统组本身不可编辑. |
| pinGroup | `id`. 移到同级第一, 顶层写入 `rootOrder`, 子组写入 `order`. 后续可重新排序, 不设置独立的锁定标记. |

## 跨设备偏好

各分区 `value` 为字符串数组, 初始为空. `action` 为 `add` 或 `remove`, 操作字段 `item` 最多 4096. 同一项不重复添加. 路径只作为引用, 添加时校验规范绝对路径及授权根, 不读写目标文件, 失效后仍可移除.

| section | item | 数量限制 |
| --- | --- | --- |
| readSessions | 后端会话 URI, 添加表示已读, 移除取消已读 | 10000 |
| favoriteProjects | 收藏项目路径 | 500 |
| recentWorkspaces | 最近工作区路径 | 200, 添加时移到开头, 超限淘汰末项 |
| recentFiles | 最近文件路径 | 200, 同上 |

这些列表只在主动调用的客户端之间共享, 不覆盖浏览器本地收藏和历史, 不替代 AHP 的 `chat/isReadChanged`.

## 错误

`-32602` 参数、动作、同级重名或限额错误; `-32001` 路径越界或目录不可用; `-32004` 分组或项目目录不存在; `-32009` 版本冲突 (`error.data.version` 为当前版本); `-32603` 存储或已保存的数据格式异常, 不用空记录覆盖损坏数据.
