# 工作台系统信息: vscode/workspaceSystem

移动桥在已认证连接上调用 `mobileSystem(ctx, params, { runningBuilds })`. Linux, 单次请求返回快照, 不订阅或启动服务. 只读请求仅有 `action`. 变更的 `operationId` 由桥校验和去重.

## 服务与进程

```json
{ "jsonrpc": "2.0", "id": 7, "method": "vscode/workspaceSystem", "params": { "action": "ports" } }
```

- `ports` 返回 `{ports, truncated}`. 示例项: `{pid:42, identity:"…", name:"Vite", cwdUri:"file:///projects/demo/src", projectUri:"file:///projects/demo", port:5173, running:true, previewPath:"/proxy/5173/", basePath:"/absproxy/5173/"}`. 仅列出项目进程实际持有的 TCP LISTEN 套接字, 不探测协议或健康度. 刷新后按 identity + port 比对; 消失表示本次未发现, 截断、不可见时不能断定已退出.
- 预览路径相对已认证 code-server 入口 (保留部署前缀). 普通 HTTP/WebSocket 用 `previewPath` 去前缀; 需要原路径时用 `basePath`. 例如 Vite 监听 127.0.0.1:5173, `base: "/absproxy/5173/"`, 外部 HTTPS 时使用同源 WSS 和外部端口进行 HMR. 开发服务器须允许实际入口主机. 代理禁用、低于 1024、9229、非本机可达或监听归属有歧义时两个字段为 null. IPv6 通配监听仅在 `/usr/bin/ss` 按套接字 inode 确认 `v6only:0` 时提供链接, 无法判断则不提供. 地址不携带凭据、不锁定端口归属; 打开前刷新, 不向预览页注入移动桥令牌. 不接受目标地址或端口.
- `processes` 返回 `{processes, truncated}`. 每项同样有 pid、identity、name、cwdUri、projectUri, 另有 uptimeMs、cpuMs、cpuPercent (进程生命周期平均, 100% 为一核)、memoryBytes (RSS)、canStop. 未知占用为 null. 项目按授权根下的首层目录归类, 在根中运行则显示根. 只看同 UID、cgroup、网络命名空间且工作目录通过边界检查的进程, 排除工作台启动链与识别到的内部组件. 两个列表最多扫描 4096 个进程、每进程 2048 个描述符, 最多返回 256 项. 达限遗漏用 truncated 标示.
- `stop` 示例参数: `{"action":"stop","pid":42,"identity":"<原样传回列表的64位小写十六进制值>","confirm":true,"operationId":"stop-demo-1"}`. 只允许明确确认的开发运行时, 重新核对进程、启动时刻、程序、参数和目录. 按进程目录描述符发送一次 SIGTERM, 不按数字 PID 回退、不接受信号或进程组. 依赖现有 /usr/bin/python3 的 signal.pidfd_send_signal 和内核支持. 返回 `{pid, identity, requested:true}` 表示已发请求, 需刷新确认退出. 重连或状态冲突后重新获取列表, 不盲重试. 登记服务日志、重启由构建模块提供.

## 指标

`{"action":"metrics"}` 返回 sampledAt (Unix 毫秒)、runningBuilds (桥提供) 和以下字段. 未支持或读不到返回 null, 不可访问的磁盘跳过. 不从物理宿主机补数. Agent Host 状态与活跃 Agent 数由宿主模块返回.

- cpu: `{scope:"cgroup-v2", percent, limitCores, sampleMs}`, 约 150ms 差分, 100% 为一核. memory: `{scope:"cgroup-v2", usedBytes, limitBytes}`. 仅当前进程所属组; 限额为 null 表示未设或未知, 不是宿主总量.
- disks: `[{scope:"filesystem", rootUri, totalBytes, usedBytes, availableBytes}]`, 根所在文件系统, 可能共享, 不可相加. network: `{scope:"network-namespace", rxBytes, txBytes}`, 非回环接口累计值, 非瞬时速率.
- gpu: `{scope:"visible-device", devices:[{percent, usedBytes, totalBytes}]}`, 仅已映射的 NVIDIA 或 DRM 设备, 缺失数据为 null. 统计范围可能与其他工作负载共享, 非当前进程独占.

错误: -32602 未知动作、额外字段或参数错误; -32001 未确认或无权限; -32004 目标不存在; -32009 进程身份变化; -32017 平台、系统接口或安全停止不可用.
