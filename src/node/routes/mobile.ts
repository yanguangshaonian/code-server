import { timingSafeEqual } from "crypto"
import type * as express from "express"
import path from "path"
import WebSocket from "ws"
import { WebSocketHandler, WebsocketRequest, wss } from "../wsRouter"

import { mobileContext } from "./mobileBoundary"
import { workspaceError } from "./mobileResources"
import { mobileTransfer } from "./mobileTransfer"
import { MobileWorkspace } from "./mobileWorkspace"

// 只暴露连接操作. 宿主地址, 启动参数和内部令牌全部留在 VS Code 进程.
export interface MobileConnection {
  connect(): Promise<void>
  workspaceState?(params: Record<string, unknown>): Promise<unknown>
  readSessionGroups?(): Promise<string | undefined>
  send(frame: string): void
  onFrame(listener: (frame: string) => void): { dispose(): void }
  onClose(listener: () => void): { dispose(): void }
  dispose(): void
}

// auth: none 时也不能信任来自局域网的任意请求. 仅通过专用反代的已认证连接.
function mobileGuard(expected: string | undefined) {
  const token = expected && expected.length >= 32 ? Buffer.from(expected) : undefined
  return (req: express.Request) => {
    const actual = Buffer.from(req.get("X-Cloud-Studio-iOS") ?? "")
    return token && actual.length === token.length && timingSafeEqual(actual, token)
  }
}

export function requireMobileHttp(expected: string | undefined): express.RequestHandler {
  const trusted = mobileGuard(expected)
  return (req, res, next) => {
    res.setHeader("Cache-Control", "no-store")
    if (!trusted(req)) {
      res.sendStatus(403)
      return
    }
    next()
  }
}

export function requireMobileProxy(expected: string | undefined): WebSocketHandler {
  const trusted = mobileGuard(expected)
  return (req, _res, next) => {
    if (!trusted(req)) {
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

function workspaceDir(req: express.Request) {
  return path.join(req.args["user-data-dir"], "mobile-workspace")
}

export async function mobileFiles(req: express.Request, res: express.Response): Promise<void> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  req.once("aborted", abort)
  res.once("close", abort)
  try {
    await mobileTransfer(req, res, mobileContext(workspaceDir(req), controller.signal, !req.args["disable-proxy"]))
  } catch (error) {
    if (res.headersSent || res.destroyed) {
      res.destroy()
      return
    }
    const detail = workspaceError(error)
    const codes: Record<number, number> = {
      [-32602]: 400,
      [-32001]: 403,
      [-32004]: 404,
      [-32009]: 409,
      [-32013]: 413,
      [-32017]: 415,
    }
    res.status(codes[detail.code] ?? 500).json({ error: detail })
  } finally {
    req.off("aborted", abort)
    res.off("close", abort)
  }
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
      const send = (frame: string) => {
        if (mobile.readyState === WebSocket.OPEN) mobile.send(frame)
      }
      const workspace = new MobileWorkspace(upstream, send, workspaceDir(req), !req.args["disable-proxy"])
      const frames = upstream.onFrame((frame) => send(workspace.response(frame)))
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
        void workspace.receive(data.toString()).catch(() => mobile.close(1011, "host disconnected"))
      })
      mobile.once("error", () => mobile.terminate())
      mobile.once("close", () => {
        clearTimeout(lifetime)
        workspace.dispose()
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
