import { strict as assert } from "assert"
import { randomUUID } from "crypto"
import { once } from "events"
import express from "express"
import { promises as fs } from "fs"
import http from "http"
import { AddressInfo } from "net"
import fetch from "node-fetch"
import WebSocket from "ws"
import {
  bridgeMobile,
  mobileFiles,
  MobileConnection,
  requireMobileProxy,
  requireMobileHttp,
} from "../../../../src/node/routes/mobile"
import * as resources from "../../../../src/node/routes/mobileResources"
import { MobileWorkspace } from "../../../../src/node/routes/mobileWorkspace"
import { handleUpgrade, Router } from "../../../../src/node/wsRouter"

function gateway(workspaceState: MobileConnection["workspaceState"] = async () => ({})) {
  const forwarded: string[] = []
  const replies: { id: number; result?: unknown; error?: { code: number } }[] = []
  const upstream: MobileConnection = {
    connect: async () => undefined,
    workspaceState,
    send: (frame) => forwarded.push(frame),
    onFrame: () => ({ dispose() {} }),
    onClose: () => ({ dispose() {} }),
    dispose() {},
  }
  const ws = new MobileWorkspace(
    upstream,
    (frame) => replies.push(JSON.parse(frame)),
    "/fixture/mobile-workspace",
    false,
  )
  const call = (id: number, method: string, params?: object) =>
    ws.receive(JSON.stringify({ jsonrpc: "2.0", id, method, params }))
  return { ws, call, forwarded, replies }
}

test("入口复验: 重连复用进行中的写入, 取消等待不覆盖真实回执", async () => {
  let release = () => {}
  const block = new Promise<void>((done) => (release = done))
  let writes = 0
  const state = async () => {
    writes += 1
    await block
    return { revision: 2 }
  }
  const a = gateway(state)
  const b = gateway(state)
  const operationId = randomUUID()
  const method = "vscode/workspaceState"
  const first = a.call(1, method, { action: "set", operationId, items: [1, 2] })
  a.ws.dispose()
  const duplicate = b.call(1, method, { items: [1, 2], operationId, action: "set" })
  await b.call(2, method, { action: "set", operationId, items: [2, 1] })
  await b.call(3, "vscode/workspaceCancel", { id: 1 })
  await b.call(4, "vscode/workspaceOperation", { operationId })
  release()
  await Promise.all([first, duplicate])
  await b.call(5, "vscode/workspaceOperation", { operationId })
  assert.equal(writes, 1)
  assert.deepEqual(a.replies, [])
  const byId = (id: number) => b.replies.find((r) => r.id === id)
  assert.equal(byId(2)?.error?.code, -32009)
  assert.deepEqual(byId(3)?.result, { requested: true })
  assert.deepEqual(byId(4)?.result, { state: "pending" })
  assert.equal(byId(1)?.error?.code, -32800)
  assert.deepEqual(byId(5)?.result, { state: "completed", result: { revision: 2 } })
})

test("入口复验: 取消查询后不等待迟到的状态响应", async () => {
  let release = () => {}
  const block = new Promise<void>((done) => (release = done))
  const g = gateway(() => block)
  const read = g.call(1, "vscode/workspaceState")
  await g.call(2, "vscode/workspaceCancel", { id: 1 })
  await new Promise<void>((done) => setImmediate(done))
  const code = g.replies.find((r) => r.id === 1)?.error?.code
  release()
  await read
  assert.equal(code, -32800)
  assert.equal(g.replies.length, 2)
})

test("入口复验: 能力发现与宿主请求不能相互占用编号, 反向回复仍透传", async () => {
  const g = gateway()
  await g.call(1, "vscode/workspaceCapabilities")
  await g.call(1, "subscribe")
  const reverse = JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} })
  await g.ws.receive(reverse)
  assert.deepEqual(g.forwarded.slice(1), [reverse])
  assert.equal(g.replies[0].error?.code, -32602)
  await g.call(2, "resourceRead", { uri: "session-db:/output" })
  g.ws.response(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "authenticate" }))
  await g.call(2, "vscode/sessionGroups")
  assert.equal(g.replies[1].error?.code, -32602)
  g.ws.response(JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32008 } }))
  await g.call(2, "vscode/sessionGroups")
  assert.equal(g.replies[2].error?.code, -32601)
})

test("入口复验: 只转发宿主虚拟资源读取, 不放行虚拟写", async () => {
  const g = gateway()
  const schemes = [
    "pending-edit-content",
    "agent-builtin-skill",
    "agent-builtin",
    "copilot-builtin",
    "vscode-codex-profile-image",
    "git-blob",
  ]
  for (const [id, scheme] of schemes.entries()) {
    await g.call(id, "resourceRead", { uri: scheme + ":/test" })
  }
  await g.call(10, "resourceWrite", { uri: "pending-edit-content:/test" })
  assert.equal(g.forwarded.length, schemes.length)
  assert.equal(g.replies[0].id, 10)
  assert.ok(g.replies[0].error)
})

test("入口复验: 仅单个宿主附件使用受限读取根, 不放开会话数据库或相似路径", async () => {
  const g = gateway()
  const root = "/fixture/agentSessionData"
  const uri = "file://" + root + "/chat-1/attachments/" + randomUUID() + "/test.txt"
  const spy = jest.spyOn(resources, "mobileResource").mockImplementation(async (ctx) => ctx.roots)
  try {
    await g.call(1, "resourceRead", { uri })
    await g.call(2, "resourceResolve", { uri })
    await g.call(3, "resourceDelete", { uri })
    await g.call(4, "resourceRead", { uri: uri.replace(root, root + "-other") })
    await g.call(5, "resourceRead", { uri: "file://" + root + "/chat-1/session.db" })
    assert.deepEqual(g.replies[0].result, [root])
    assert.deepEqual(g.replies[1].result, [root])
    for (const r of g.replies.slice(2)) assert.notDeepEqual(r.result, [root])
    assert.deepEqual(g.forwarded, [])
  } finally {
    spy.mockRestore()
  }
})

test("迁移前附件缺失才交回宿主读副本, 拒绝访问和普通文件缺失绝不转发", async () => {
  const g = gateway()
  const uri = "file:///fixture/agentSessionData/test/attachments/" + randomUUID() + "/test.txt"
  const spy = jest.spyOn(resources, "mobileResource")
  try {
    spy.mockRejectedValueOnce(Object.assign(new Error(), { code: "EACCES" }))
    await g.call(1, "resourceRead", { uri })
    spy.mockRejectedValueOnce(Object.assign(new Error(), { code: "ENOENT" }))
    await g.call(2, "resourceRead", { uri: "file:///fixture/test.txt" })
    spy.mockRejectedValueOnce(Object.assign(new Error(), { code: "ENOENT" }))
    await g.call(3, "resourceRead", { uri, encoding: "base64" })
    assert.deepEqual(
      g.replies.map((r) => r.error?.code),
      [-32009, -32008],
    )
    assert.deepEqual(
      g.forwarded.map((s) => JSON.parse(s).id),
      [3],
    )
  } finally {
    spy.mockRestore()
  }
})

test("入口复验: 旧客户端无 operationId 的写入已发布时保留成功结果", async () => {
  const g = gateway()
  let release = () => {}
  const block = new Promise<void>((done) => (release = done))
  const spy = jest.spyOn(resources, "mobileResource").mockImplementation(async () => {
    await block
    return {}
  })
  try {
    const write = g.call(1, "resourceWrite", { uri: "file:///fixture/test", encoding: "utf-8", data: "x" })
    await g.call(2, "vscode/workspaceCancel", { id: 1 })
    release()
    await write
    assert.deepEqual(g.replies.find((r) => r.id === 1)?.result, {})
  } finally {
    spy.mockRestore()
  }
})

test("入口复验: 文件系统的已存在错误使用 AHP 已存在码", async () => {
  const g = gateway()
  const spy = jest.spyOn(resources, "mobileResource").mockRejectedValue({ code: "EEXIST" })
  try {
    await g.call(1, "resourceMkdir", { uri: "file:///fixture/test" })
    assert.equal(g.replies[0].error?.code, -32010)
  } finally {
    spy.mockRestore()
  }
})

test("入口复验: 缓存按完成顺序淘汰, 超大单条不清空已有回执", async () => {
  let release = () => {}
  const block = new Promise<void>((done) => (release = done))
  const slow = randomUUID()
  const g = gateway(async (p) => {
    if (p.operationId === slow) await block
    return "x".repeat(p.large ? 9 * 1024 * 1024 : 4 * 1024 * 1024)
  })
  const write = (id: number, operationId: string, large = false) =>
    g.call(id, "vscode/workspaceState", { action: "set", operationId, large })
  const first = write(1, slow)
  await write(2, randomUUID())
  release()
  await first
  await g.call(3, "vscode/workspaceOperation", { operationId: slow })
  await write(4, randomUUID(), true)
  await g.call(5, "vscode/workspaceOperation", { operationId: slow })
  for (const id of [3, 5])
    assert.equal((g.replies.find((r) => r.id === id)?.result as { state: string }).state, "completed")
})

test("移动入口: 两个客户端, 重连去重, 授权边界, 下载与版本检查", async () => {
  const root = await fs.mkdtemp("/tmp/mobile-gateway-")
  const dir = await fs.lstat(root)
  assert.equal(await fs.realpath(root), root)
  const name = root + "/test.txt"
  await fs.writeFile(name, "abc", { flag: "wx" })
  const created = await fs.lstat(name)
  const before = process.env.CODE_SERVER_IOS_ROOTS
  process.env.CODE_SERVER_IOS_ROOTS = root
  const token = randomUUID()
  const app = express(),
    upgrades = express(),
    router = Router()
  const server = http.createServer(app)
  const args = { "user-data-dir": root, "disable-proxy": true }
  app.all("/api/agent-host/files", requireMobileHttp(token), (req, res) => {
    Object.assign(req, { args })
    return mobileFiles(req, res)
  })
  let writes = 0
  let release = () => {}
  const block = new Promise<void>((done) => (release = done))
  const forwarded: string[] = []
  router.ws("/api/agent-host", requireMobileProxy(token), async (req) => {
    Object.assign(req, { args })
    let reply: (frame: string) => void
    const fake: MobileConnection = {
      connect: async () => undefined,
      send(frame) {
        const { id, method } = JSON.parse(frame)
        forwarded.push(method)
        reply(JSON.stringify({ jsonrpc: "2.0", id, result: { version: 1, features: { activity: true } } }))
      },
      onFrame(fn) {
        reply = fn
        return { dispose() {} }
      },
      onClose() {
        return { dispose() {} }
      },
      dispose() {},
      workspaceState: async (p) => {
        writes += 1
        await block
        return { value: p.section }
      },
    }
    await bridgeMobile(req, fake)
  })
  upgrades.use(router.router)
  handleUpgrade(upgrades, server)
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const host = "127.0.0.1:" + (server.address() as AddressInfo).port + "/api/agent-host"
  const sockets: WebSocket[] = []
  const headers = { "X-Cloud-Studio-iOS": token }
  async function connect() {
    const socket = new WebSocket("ws://" + host, { headers })
    sockets.push(socket)
    await once(socket, "open")
    return socket
  }
  const call = async (ws: WebSocket, method: string, params: object = {}) => {
    const res = once(ws, "message")
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 5, method, params }).replace("resource", "reso\\u0075rce"))
    return JSON.parse(String((await res)[0]))
  }
  try {
    const a = await connect(),
      c = await connect()
    const cap = (await call(a, "vscode/workspaceCapabilities")).result
    assert.equal(cap.features.activity, true)
    assert.equal(cap.features.fileTransfer, true)
    assert.equal(cap.features.preview, true)
    const preview = await call(a, "vscode/workspacePreview", { uri: name })
    assert.equal(preview.result.kind, "text")
    assert.equal(preview.result.text, "abc")
    assert.equal(preview.result.size, 3)
    assert.ok(preview.result.version)
    assert.equal((await call(c, "vscode/workspacePreview", { uri: name, version: "old" })).error.code, -32009)
    assert.equal((await call(a, "vscode/workspacePreview", { uri: root + "-other/key" })).error.code, -32001)
    assert.equal((await call(a, "vscode/workspacePreview", { uri: name, action: "thumbnail" })).error.code, -32017)
    assert.equal(cap.features.portPreview, false)
    assert.equal((await call(c, "resourceRead", { uri: root + "-other/key" })).error.code, -32009)
    assert.equal((await call(a, "resourceRead", { uri: name })).result.data, "abc")
    assert.equal((await call(c, "resourceWrite", { uri: name, data: "old", encoding: "utf-8" })).error.code, -32011)
    assert.equal((await call(c, "createResourceWatch", { uri: "/" })).error.code, -32009)
    await call(a, "createResourceWatch", { uri: root })
    a.send(JSON.stringify({ jsonrpc: "2.0", method: "resourceDelete", params: { uri: name } }))
    const params = { action: "add", section: "recentFiles", operationId: randomUUID(), expectedVersion: "v" }
    const first = call(a, "vscode/workspaceState", params)
    const second = call(c, "vscode/workspaceState", Object.fromEntries(Object.entries(params).reverse()))
    release()
    assert.deepEqual((await first).result, { value: "recentFiles" })
    assert.deepEqual((await second).result, { value: "recentFiles" })
    a.close()
    await once(a, "close")
    const b = await connect()
    assert.equal(
      (await call(b, "vscode/workspaceOperation", { operationId: params.operationId })).result.state,
      "completed",
    )
    assert.equal((await call(b, "vscode/workspaceState", { ...params, section: "another" })).error.code, -32009)
    assert.equal((await call(b, "vscode/workspaceState", { action: "add" })).error.code, -32602)
    assert.equal(writes, 1)
    // 同一批帧取消当前查询, 不能波及另一连接同号请求.
    const replies = new Map<number, { error?: { code: number }; result?: { requested: boolean } }>()
    await new Promise<void>((done) => {
      const collect = (data: WebSocket.RawData) => {
        const response = JSON.parse(data.toString())
        replies.set(response.id, response)
        if (replies.size === 2) {
          b.off("message", collect)
          done()
        }
      }
      b.on("message", collect)
      b.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 7,
          method: "vscode/workspaceSearch",
          params: { action: "files", directory: root, query: "test" },
        }),
      )
      b.send(JSON.stringify({ jsonrpc: "2.0", id: 8, method: "vscode/workspaceCancel", params: { id: 7 } }))
    })
    assert.equal(replies.get(8)?.result?.requested, true)
    assert.equal(replies.get(7)?.error?.code, -32800)
    assert.deepEqual(forwarded, ["vscode/workspaceCapabilities", "createResourceWatch"])
    const link = "http://" + host + "/files?path=" + encodeURIComponent(name)
    assert.equal((await fetch(link)).status, 403)
    const download = await fetch(link, { headers: { ...headers, Range: "bytes=1-" } })
    assert.equal(download.status, 206)
    assert.equal(await download.text(), "bc")
    assert.equal((await fetch(link + "a", { headers })).status, 404)
  } finally {
    release()
    sockets.forEach((s) => s.terminate())
    await new Promise<void>((done) => server.close(() => done()))
    if (before === undefined) delete process.env.CODE_SERVER_IOS_ROOTS
    else process.env.CODE_SERVER_IOS_ROOTS = before
    assert.match(root, /^\/tmp\/mobile-gateway-[a-zA-Z0-9]+$/)
    assert.equal(await fs.realpath(root), root)
    const current = await fs.lstat(root),
      f = await fs.lstat(name)
    assert.ok(current.isDirectory() && current.dev === dir.dev && current.ino === dir.ino)
    assert.ok(f.isFile() && f.dev === created.dev && f.ino === created.ino)
    await fs.unlink(name)
    await fs.rmdir(root)
  }
})
