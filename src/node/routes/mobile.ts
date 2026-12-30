import { timingSafeEqual } from "crypto"
import type * as express from "express"
import WebSocket from "ws"
import { WebSocketHandler, WebsocketRequest, wss } from "../wsRouter"

// 只暴露连接操作. 宿主地址, 启动参数和内部令牌全部留在 VS Code 进程.
export interface MobileConnection {
  connect(): Promise<void>
  readSessionGroups?(): Promise<string | undefined>
  send(frame: string): void
  onFrame(listener: (frame: string) => void): { dispose(): void }
  onClose(listener: () => void): { dispose(): void }
  dispose(): void
}

// auth: none 时也不能信任来自局域网的任意请求. 仅通过专用反代的已认证连接.
export function requireMobileProxy(expected: string | undefined): WebSocketHandler {
  const token = expected && expected.length >= 32 ? Buffer.from(expected) : undefined
  return (req, _res, next) => {
    const actual = Buffer.from(req.get("X-Cloud-Studio-iOS") ?? "")
    if (!token || actual.length !== token.length || !timingSafeEqual(actual, token)) {
      req.ws.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
      return
    }
    next()
  }
}

// Authelia 使用 form_post. 不允许客户端指定跳转地址, App 仍须校验 state 和 PKCE.
export function mobileCallback(req: express.Request, res: express.Response): void {
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" })
  const { state, code, error } = req.body ?? {}
  if (!req.is("application/x-www-form-urlencoded") || typeof state !== "string" || !/^[a-f0-9-]{36}$/i.test(state)) {
    res.sendStatus(400)
    return
  }
  const callback = new URL("cloudstudio-ios://oauth/callback")
  callback.searchParams.set("state", state)
  if (typeof code === "string" && code.length > 0 && code.length <= 4096 && !error) {
    callback.searchParams.set("code", code)
  } else if (typeof error === "string" && !code) {
    callback.searchParams.set("error", "access_denied")
  } else {
    res.sendStatus(400)
    return
  }
  res.status(303).set("Location", callback.href).end()
}

// 仅在尚未保存分组时返回空目录. 存储损坏不能让客户端误以为用户删除了分组.
function sessionGroups(raw: string | undefined): unknown {
  if (raw === undefined) {
    return { groups: [], placements: {} }
  }
  const value = JSON.parse(raw)
  if (
    !Array.isArray(value?.groups) ||
    !value.placements ||
    typeof value.placements !== "object" ||
    Array.isArray(value.placements) ||
    (value.rootOrder !== undefined && !Array.isArray(value.rootOrder))
  ) {
    throw new Error("共享分组格式错误")
  }
  return value
}

export async function bridgeMobile(req: WebsocketRequest, upstream: MobileConnection | undefined): Promise<void> {
  const socket = req.ws
  if (!upstream || socket.destroyed) {
    upstream?.dispose()
    if (!socket.destroyed) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n")
    }
    return
  }

  // 先连上宿主再返回 101. 升级前 socket 保持暂停, 不丢客户端的第一条 initialize.
  let released = false
  const release = () => {
    if (!released) {
      released = true
      upstream.dispose()
    }
  }
  socket.once("close", release)
  socket.once("error", release)
  const timeout = setTimeout(() => socket.destroy(), 30000)
  try {
    await upstream.connect()
    if (released || socket.destroyed) {
      release()
      return
    }
    wss.handleUpgrade(req, socket, req.head, (mobile) => {
      const lifetime = setTimeout(() => mobile.close(1001, "reauthenticate"), 5 * 60 * 1000)
      const frames = upstream.onFrame((frame) => {
        if (mobile.readyState === WebSocket.OPEN) {
          mobile.send(frame)
        }
      })
      const closed = upstream.onClose(() => mobile.close(1011, "host disconnected"))
      mobile.on("message", (data, binary) => {
        // 重新认证或上游断开已启动关闭握手, 不再接收新的操作.
        if (mobile.readyState !== WebSocket.OPEN) {
          return
        }
        if (binary) {
          mobile.close(1003, "text frames required")
          return
        }
        const frame = data.toString()
        // 分组属于工作台, 不在 Agent Host 进程中. 其余帧仍原样转发, 包括正文中的同名字符串.
        if (upstream.readSessionGroups && frame.includes("sessionGroups")) {
          let request
          try {
            request = JSON.parse(frame)
          } catch {
            upstream.send(frame)
            return
          }
          if (
            request?.jsonrpc === "2.0" &&
            request.method === "vscode/sessionGroups" &&
            Number.isSafeInteger(request.id)
          ) {
            const reply = (body: object) => {
              if (mobile.readyState === WebSocket.OPEN) {
                mobile.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...body }))
              }
            }
            // 无参调用既可省略 params, 也可传空对象. 不接受客户端指定存储键.
            const { params = {} } = request
            if (!params || Array.isArray(params) || typeof params !== "object" || Object.keys(params).length) {
              reply({ error: { code: -32602, message: "分组查询不接受参数" } })
              return
            }
            upstream
              .readSessionGroups()
              .then((raw) => {
                reply({ result: sessionGroups(raw) })
              })
              .catch(() => reply({ error: { code: -32603, message: "无法读取共享分组" } }))
            return
          }
        }
        upstream.send(frame)
      })
      mobile.once("error", () => mobile.terminate())
      mobile.once("close", () => {
        clearTimeout(lifetime)
        frames.dispose()
        closed.dispose()
        release()
      })
      socket.resume()
    })
  } catch {
    release()
    if (!socket.destroyed) {
      socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
    }
  } finally {
    clearTimeout(timeout)
  }
}
