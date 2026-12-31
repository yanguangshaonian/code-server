import { strict as assert } from "assert"
import { once } from "events"
import express from "express"
import http from "http"
import { AddressInfo } from "net"
import fetch from "node-fetch"
import WebSocket from "ws"
import { bridgeMobile, mobileCallback, MobileConnection, requireMobileProxy } from "../../../../src/node/routes/mobile"
import { handleUpgrade, Router } from "../../../../src/node/wsRouter"

// 使用本地回环和合成帧, 不打开真实会话, 不依赖生产凭据.
test("mobile: only the authenticated ingress can upgrade, and each socket owns its upstream", async () => {
  let guard = requireMobileProxy(undefined)
  const token = "local-mock-token".repeat(3)
  const httpApp = express()
  const upgrades = express()
  const server = http.createServer(httpApp)
  const router = Router()
  let opened = 0
  let released = 0
  let rejectUpstream = false
  let disconnect: () => void = () => assert.fail("未订阅宿主关闭事件")
  const groupsState = {
    groups: [{ id: "demo", name: "移动端", createdAt: 1, projectPath: "/demo" }],
    placements: { "ahp-session:/main": { groupId: "demo", parentId: null } },
    rootOrder: ["demo"],
  }
  let raw: string | undefined = JSON.stringify(groupsState)

  httpApp.use(express.urlencoded({ extended: true }))
  httpApp.post("/api/ios/callback", mobileCallback)
  router.ws(
    "/api/agent-host",
    (req, res, next) => guard(req, res, next),
    async (req) => {
      opened += 1
      const number = opened
      let forward: (value: string) => void
      const fake: MobileConnection = {
        connect: async () => {
          if (rejectUpstream) {
            throw new Error("宿主不可用")
          }
        },
        readSessionGroups: async () => raw,
        onFrame(listener) {
          forward = listener
          return { dispose: () => undefined }
        },
        onClose(listener) {
          disconnect = listener
          return { dispose: () => undefined }
        },
        send: (frame) => forward(number + ":" + frame),
        dispose() {
          released += 1
        },
      }
      Object.assign(req, { args: { "user-data-dir": "/tmp" } })
      await bridgeMobile(req, fake)
    },
  )
  upgrades.use(router.router)
  handleUpgrade(upgrades, server)
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const host = "127.0.0.1:" + (server.address() as AddressInfo).port
  const sockets: WebSocket[] = []
  const open = async (header: string) => {
    const ws = new WebSocket("ws://" + host + "/api/agent-host", { headers: { "X-Cloud-Studio-iOS": header } })
    sockets.push(ws)
    await once(ws, "open")
    return ws
  }
  try {
    await assert.rejects(open(token), /403/)
    guard = requireMobileProxy("short")
    await assert.rejects(open("short"), /403/)
    guard = requireMobileProxy(token)
    await assert.rejects(open(""), /403/)
    await assert.rejects(open("x".repeat(token.length)), /403/)
    assert.equal(opened, 0)

    const first = await open(token)
    const second = await open(token)
    const answer = once(first, "message")
    first.send("initialize")
    assert.equal(String((await answer)[0]), "1:initialize")
    // 只有固定的分组查询由手机桥接处理. 不允许指定存储键, 消息正文里的同名字符串不截获.
    const call = async (method: string, params?: object) => {
      const reply = once(first, "message")
      first.send(JSON.stringify({ jsonrpc: "2.0", method, id: 9, params }))
      return String((await reply)[0])
    }
    const groups = await call("vscode/sessionGroups", {})
    assert.deepEqual(JSON.parse(groups), {
      jsonrpc: "2.0",
      id: 9,
      result: groupsState,
    })
    // Foundation 的 JSONSerialization 可能转义斜杠.
    const escaped = once(first, "message")
    first.send('{"jsonrpc":"2.0","id":10,"method":"vscode\\/sessionGroups","params":{}}')
    assert.equal(JSON.parse(String((await escaped)[0])).result.groups[0].id, "demo")
    assert.equal(JSON.parse(await call("vscode/sessionGroups", { key: "other" })).error.code, -32602)
    // AHP 无参数请求允许省略 params. 未写入分组和读取损坏的数据要区分处理.
    assert.deepEqual(JSON.parse(await call("vscode/sessionGroups")).result, groupsState)
    raw = undefined
    assert.deepEqual(JSON.parse(await call("vscode/sessionGroups", {})).result, { groups: [], placements: {} })
    for (const damaged of ["{", "null", '{"groups":[],"placements":[]}']) {
      raw = damaged
      assert.equal(JSON.parse(await call("vscode/sessionGroups", {})).error.code, -32603)
    }
    for (const method of ["vscode/sessionTaskSync", "vscode/readUsageDashboard", "subscribe", "dispatchAction"]) {
      const params = { text: "vscode/sessionGroups", _meta: { "vscode.chat.delegation": { isAssignment: true } } }
      assert.equal(await call(method, params), "1:" + JSON.stringify({ jsonrpc: "2.0", method, id: 9, params }))
    }
    const closed = once(first, "close")
    first.close()
    await closed
    const next = once(second, "message")
    second.send("reconnect")
    assert.equal(String((await next)[0]), "2:reconnect")
    assert.equal(released, 1)

    const post = (data: string) =>
      fetch("http://" + host + "/api/ios/callback", {
        method: "POST",
        redirect: "manual",
        body: new URLSearchParams(data),
      })
    assert.equal((await post("state=bad&code=x")).status, 400)
    const state = "00000000-0000-4000-8000-000000000000"
    const callback = await post("state=" + state + "&code=x%2By&redirect_uri=https://invalid.example")
    assert.equal(callback.status, 303)
    assert.equal(callback.headers.get("location"), "cloudstudio-ios://oauth/callback?state=" + state + "&code=x%2By")
    assert.equal(callback.headers.get("cache-control"), "no-store")
    assert.equal(callback.headers.get("referrer-policy"), "no-referrer")
    const denied = await post("state=" + state + "&error=refused&error_description=private")
    assert.equal(
      denied.headers.get("location"),
      "cloudstudio-ios://oauth/callback?state=" + state + "&error=access_denied",
    )
    assert.equal((await post("state=" + state + "&code=x&error=y")).status, 400)
    assert.equal((await post("state=" + state + "&code=x&code=y")).status, 400)
    const done = once(second, "close")
    second.send(Buffer.from("binary"))
    assert.equal((await done)[0], 1003)
    // 已升级和未升级时的上游失败, 都只能回收对应连接.
    const third = await open(token)
    const lost = once(third, "close")
    disconnect()
    assert.equal((await lost)[0], 1011)
    rejectUpstream = true
    await assert.rejects(open(token), /502/)
    assert.equal(released, opened)
  } finally {
    sockets.forEach((socket) => socket.terminate())
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  }
})
