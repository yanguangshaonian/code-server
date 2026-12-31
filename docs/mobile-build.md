# 构建和注册服务: vscode/workspaceBuild

走已认证的移动桥. 每个请求的 params 为对象, 含 action. 所有变更必须先向用户展示并确认目标和操作, 传 `confirm:true` 和独立的 `operationId`. 同一请求重试原样复用 ID, 桥负责去重. 重新连接先查状态, 不重放启动命令.

## 请求和返回

| action | 其余字段和结果 |
| --- | --- |
| list | 返回 `{tasks:Task[],active:Run[]}`, 含已注册服务. |
| discover | `cwd` → `{cwd,scripts:[{name,script,command,args}]}`. 仅读 package.json (≤512 KiB), 识别 npm、pnpm、yarn、bun, 默认 npm. 至多 128 条, 不执行、不自动登记. |
| save (变更) | 传 Task 全部必填字段. 新建不传 revision, 修改必须传当前 revision. 返回含新 revision 的完整 Task. |
| remove (变更) | `taskId,revision` → `{removed:taskId}`. 运行中不可改删; 保留历史. |
| start (变更) | `taskId,revision,sessionUri?` → 新 Run. 仅执行已有定义. 落盘后、执行前再次核对工作目录授权和身份, 变更则拒绝启动, 已写入的记录显示 interrupted. |
| stop (变更) | `runId` → stopping 的 Run. 已发停止请求, 继续查询终态. |
| restart (变更) | `runId` → 新 Run. 仅正在运行的 service, 等旧进程退出后重验版本和目录, 沿用会话. 第二步失败时旧进程已停. |
| rerun (变更) | `runId,sessionUri?` → 新 Run. 要求旧运行结束、任务仍在且版本未变. 默认继承来源会话. |
| status / history | status: `runId` → Run. history: `taskId?,sessionUri?` → `{runs:Run[]}`, 最新在前, 包含活动项. |
| logs | `runId,offset?` → `{runId,text,offset,nextOffset,truncated,done}`. 合并 stdout/stderr, UTF-8 解码, 按 UTF-16 码元计数. 首次从 0, 后续原样传 nextOffset; 即使本次为空也轮询至 done. 单页 ≤16384, 仅保留末尾 65536. 落后时 truncated 为 true, offset 指实际起点. |

Task: `taskId` (1–64 位, 字母数字开头, 后接字母数字、点、下划线或连字符), `name` (≤128), `cwd`, `command` (可执行程序名或路径, ≤1024), `args?` (字符串数组, ≤64 项、JSON ≤8192 码元), `kind?` (默认 task, 注册服务用 service), `timeoutSeconds?` (1–86400 整数, 默认任务 1800、服务 86400), `artifacts?` (≤16 个预期文件), `revision` (服务端生成). cwd 和产物用授权目录下的绝对路径或 file URI, 父目录需存在, 返回 file URI. 版本只标识任务定义, 不锁定项目源码或脚本内容.

Run: `runId,taskId,revision,name,kind,cwd,sessionUri?,state,startedAt,finishedAt?,durationMs,exitCode,signal,artifacts`. 时间为 Unix 毫秒, 耗时为毫秒. 未知退出码、信号为 null. 状态为 running、stopping、succeeded、failed、stopped、timedOut 或 interrupted (启动前目录复核失败或服务端重启后无法跟踪, 耗时为 null). 产物只关联退出时新建或文件版本变化的已声明普通文件, 不复制文件. sessionUri 为来源会话 URI, 仅用于关联.

## 示例

以下为同一方法的连续 params, revision 和 runId 从上一步返回值取, 不能使用示例占位符.

```jsonl
{"action":"save","taskId":"unit","name":"单元测试","cwd":"/root/workspace/demo","command":"npm","args":["run","test"],"artifacts":["/root/workspace/demo/report.xml"],"confirm":true,"operationId":"demo-save-001"}
{"action":"start","taskId":"unit","revision":"<revision>","sessionUri":"ahp-session:/demo","confirm":true,"operationId":"demo-run-001"}
{"action":"logs","runId":"<runId>","offset":0}
{"action":"status","runId":"<runId>"}
```

## 范围和错误

Linux 单进程, 最多 64 个定义 (每个 ≤32 KiB)、4 个并发、最近 40 次运行. 同一工作目录和相同命令参数不能并发. `ctx.dataDir/mobile-build.json` 保存定义、历史和终态日志; 执行中的日志保存在内存. 断开连接不终止任务; 服务端重启不重放、不接管旧 PID. 系统监控调用 `runningBuilds()` 获取本进程活动数量.

直接执行已有脚本或前台程序, 用 GNU timeout 限时并留 5 秒终止宽限. 不隐式拼接 shell, 不提供交互式 stdin、任意 PID 控制、守护进程托管或调度. 任务以服务用户权限运行, 不是沙箱. 不在参数、会话或输出中写入秘密. 需要编辑器变量、交互终端或定时调度的场景仍用原 Tasks、终端或 Automations.

错误: -32602 参数无效; -32001 缺少确认或路径被拒; -32004 目标不存在; -32009 版本、运行状态、日志游标冲突或记录损坏; -32013 大小、数量或并发超限; -32017 不支持的平台或操作. 程序退出失败通过 Run 返回, 不当作 RPC 失败.
