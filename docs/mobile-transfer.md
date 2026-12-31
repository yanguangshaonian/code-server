# 03. 大文件传输

同一 HTTPS 入口 `/api/agent-host/files`, 每次请求重新经网关鉴权, 无需 WebSocket. 参数均为 URL 查询项, 按 UTF-8 百分号编码, 同名只传一次. `path` 是授权根内的绝对文件路径或本地 `file:` URI, 含最终文件名, 父目录必须存在. 响应禁止缓存. 不传 OAuth 凭据到 URL.

## 上传

客户端生成并保存小写 UUID `id`, 它是这次 HTTP 上传的幂等键. 所有写请求均须 `confirm=true`. 除 PUT 外均无请求体. 例如新建内容为三个字节 `abc` 的文件:

```http
POST /api/agent-host/files?action=start&id=00000000-0000-4000-8000-000000000001&confirm=true&path=%2Froot%2Ffiles%2Fdemo.bin&size=3&version=new&sha256=ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad

PUT /api/agent-host/files?id=00000000-0000-4000-8000-000000000001&confirm=true&offset=0
Content-Type: application/octet-stream
Content-Length: 3

abc
```

| 请求 | 语义 |
| --- | --- |
| `POST ?action=start&id=…&confirm=true&path=…&size=…&sha256=…&version=…` | 总字节数和整文件 SHA-256 小写 hex. `new` 仅新建, 覆盖须传 HEAD 的 `X-File-Version` 或普通文件接口的同版版本串. 重发须保持原参数. |
| `PUT ?id=…&confirm=true&offset=…` | 从 0 起算, 原始二进制, 必须声明正的 Content-Length, 不压缩. 同一 id 串行上传. 允许重发, 重叠字节必须一致, 不允许跳过或超长. 空文件跳过此步. |
| `GET ?id=…` | 查看进度或找回丢失的响应. 断线不等于取消, 从返回的 offset 续传. |
| `POST ?action=complete&id=…&confirm=true` | 复核长度和落盘 SHA-256, 在普通写入共用锁内复查目标版本, 同目录原子发布. 重发返回原回执. |
| `DELETE ?id=…&confirm=true` | 停止接收或校验, 清理临时文件, 可重试. 已发布不可撤销. |

成功返回 200 JSON: `{id,uri,size,offset,sha256,state,version?}`. size 和 offset 为十进制字节数 (0 至 2^53−1), offset 是已写入的连续前缀长度. state 为 `uploading`、`complete` 或 `cancelled`. 只有 complete 表示哈希已验证并发布, 附带新 version. 请求超时先查状态, 不另起 id 覆盖.

iOS 后台 URLSession 可直接从本地文件上传, 或按网关限制将分片存成文件再传. 用任务的字节进度更新 UI, 重连以服务端 offset 为准. 取消网络任务后另发 DELETE 才会放弃会话.

## 下载

`HEAD ?path=…` 返回 Content-Length、Accept-Ranges: bytes、ETag 和 X-File-Version. `GET ?path=…` 流式返回 200. 例如设置 `Range: bytes=1048576-` 与 `If-Range: "<上次的 ETag 值>"` 续传, 仅收到 206 且 Content-Range 起点匹配才追加. ETag 不匹配返回完整 200, 必须从头写. 支持单个 `bytes=N-M`、`bytes=N-`、`bytes=-N`, 无效或多段返回 416 和 `Content-Range: bytes */总长度`. 取消下载直接中断请求.

`GET ?action=checksum&path=…&version=…` 独立流式计算, 返回 `{uri,size,version,sha256}`. ETag 是版本标识而非文件摘要. GET/HEAD 均可指定 version 拒绝版本变化, 推荐按已下载版本校验本地内容.

## 边界与错误

- 同一进程最多 128 个会话 (含回执). 未完成会话在初建或最后一次上传处理结束后保留 24 小时, 完成或取消回执保留 10 分钟. 网络中断不释放上传句柄. 进程重启后 ID 失效 (-32004), 先检查目标版本和摘要, 未发布时以新 ID 从头传输.
- 上传接收及校验使用 Linux `O_TMPFILE`, 最后一个句柄关闭后由内核回收, 进程崩溃不会留下未校验的具名分片. 依赖目标文件系统支持匿名文件、`/proc/self/fd` 和 `/usr/bin/ln` 独占发布. 不支持匿名文件时返回 -32017 (HTTP 415). 覆盖旧文件仅在校验通过后短暂建立同目录临时名称, 失败时核实身份后清理; 此时强杀进程可能留下已校验的中间文件, 不扫描删除同名文件. 普通写锁不约束外部程序直接写磁盘.
- 入口统一映射错误: -32602 参数错误, -32001 未确认或越界, -32004 文件或会话不存在, -32009 版本、内容、状态或并发冲突, -32013 会话上限, -32017 不支持的操作或编码. 哈希不符时取消并用新 id 重传. 已开始流式响应后出错时中止传输, 不向文件尾部写 JSON.
