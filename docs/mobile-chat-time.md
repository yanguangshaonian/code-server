# 01. 聊天独立更新时间

可信非 relay 直连调用原有 `listSessions` 即可, 参数不变. 返回的每个会话在 `_meta["vscode.chatModifiedAt"]` 中给出当前可见聊天的原始 URI 到 UTC ISO 8601 字符串的映射, 不改变会话聚合 `modifiedAt`, 不需要订阅单个聊天.

```json
{
  "modifiedAt": "2026-12-31T10:30:00.000Z",
  "_meta": {
    "vscode.chatModifiedAt": {
      "ahp-chat:/example-a": "2026-12-31T10:00:00.000Z",
      "ahp-chat:/example-b": "2026-12-31T10:30:00.000Z"
    }
  }
}
```

- `root/sessionAdded.summary` 使用相同格式. `root/sessionSummaryChanged.changes._meta` 携带该键时, 按会话整体替换时间表, 空对象清空, 未携带时保留. 收到会话删除时丢弃, 重连重新列目录.
- 默认、普通嵌套、Fork、SideChat 和任务聊天按自己的创建、轮次开始与结束、归档或取消归档时间更新. 不继承父聊天时间, 迁移保留时间. 复用目录合并通知, 不按流式文本片段写入或推送.
- 使用宿主已有存储. 首次读取旧目录时对缺项限并发读取聊天归档记录及提供方被动元数据, 不主动打开会话或拉取历史. 无可靠时间、提供方不可用或单项读取出错时省略该项, 不以会话时间或读取时间代替. 后续列目录或聊天恢复时可补齐. 无此扩展的客户端可忽略该键, 不增加 RPC 或错误码.
