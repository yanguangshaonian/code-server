import { createHash, randomUUID } from "crypto"
import type * as express from "express"
import { promises as fs, Stats } from "fs"
import { tmpdir } from "os"
import path from "path"
import { PassThrough, Readable, Writable } from "stream"
import { pathToFileURL } from "url"
import { fileVersion, mobileContext, MobileContext } from "../../../../src/node/routes/mobileBoundary"
import { mobileTransfer } from "../../../../src/node/routes/mobileTransfer"

const digest = (body: Buffer) => createHash("sha256").update(body).digest("hex")
const payload = Buffer.alloc(512 * 1024 + 19, 0xa5)
let root: string
let rootStat: Stats
let target: string
let ctx: MobileContext
let controller: AbortController
let id: string
const owned = new Map<string, Stats>()

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(await fs.realpath(tmpdir()), "cs-transfer-test-"))
  rootStat = await fs.lstat(root)
  target = path.join(root, "demo.zip")
  controller = new AbortController()
  id = randomUUID()
  // 合成单根上下文. 不访问开发者的工作区或监听网络端口.
  ctx = mobileContext(root, controller.signal, true, [root])
  jest.spyOn(ctx, "exclusive")
})

function sameFile(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino
}

afterEach(async () => {
  // 只清理本次登记的合成文件, 替换过的目录或未知条目一律保留并报错.
  const parent = await fs.realpath(tmpdir())
  expect(path.dirname(root)).toBe(parent)
  expect(path.basename(root)).toMatch(/^cs-transfer-test-[a-zA-Z0-9]{6}$/)
  expect(await fs.realpath(root)).toBe(root)
  expect(sameFile(await fs.lstat(root), rootStat)).toBe(true)
  const entries = await fs.readdir(root)
  expect(entries.sort()).toEqual([...owned.keys()].sort())
  for (const [name, original] of owned) {
    const current = await fs.lstat(path.join(root, name))
    expect(name).toBe("demo.zip")
    expect(current.isFile() && sameFile(current, original)).toBe(true)
  }
  for (const name of owned.keys()) {
    await fs.unlink(path.join(root, name))
  }
  owned.clear()
  await fs.rmdir(root)
})

// 模拟原始 HTTP 字节流. 路由自行决定状态, JSON 错误由入口处理.
async function request(
  method: string,
  query: Record<string, string>,
  headers: Record<string, string> = {},
  input: Readable = Readable.from([]),
) {
  const req = Object.assign(input, { method, query, headers })
  const output: Buffer[] = []
  const responseHeaders: Record<string, string> = {}
  const res = Object.assign(
    new Writable({
      write(chunk, encoding, done) {
        output.push(Buffer.from(chunk))
        done()
      },
    }),
    {
      statusCode: 200,
      setHeader(name: string, value: string | number) {
        responseHeaders[name.toLowerCase()] = String(value)
      },
    },
  )
  await mobileTransfer(req as unknown as express.Request, res as unknown as express.Response, ctx)
  const body = Buffer.concat(output)
  return { status: res.statusCode, headers: responseHeaders, body, json: () => JSON.parse(body.toString()) }
}

function start(version = "new", bytes = payload) {
  return request("POST", {
    action: "start",
    id,
    path: target,
    confirm: "true",
    size: String(bytes.length),
    version,
    sha256: digest(bytes),
  })
}

function put(offset: number, bytes: Buffer, input = Readable.from([bytes])) {
  return request(
    "PUT",
    { id, offset: String(offset), confirm: "true" },
    { "content-type": "application/octet-stream", "content-length": String(bytes.length) },
    input,
  )
}

const complete = () => request("POST", { action: "complete", id, confirm: "true" })
const cancel = () => request("DELETE", { id, confirm: "true" })
const status = async () => (await request("GET", { id })).json()

async function waitForOffset(expected: number): Promise<void> {
  for (let tries = 0; tries < 100; tries += 1) {
    if ((await status()).offset === expected) {
      return
    }
    await new Promise((resolve) => setImmediate(resolve))
  }
  expect((await status()).offset).toBe(expected)
}

async function original() {
  await fs.writeFile(target, "old", { flag: "wx" })
  const stat = await fs.lstat(target)
  owned.set("demo.zip", stat)
  return fileVersion(stat)
}

test("未发布内容不能在授权目录内被列出或读取, 即使异常退出也没有具名的半成品", async () => {
  const version = await original()
  await start(version)
  try {
    await put(0, payload.subarray(0, 32000))
    expect(await fs.readdir(root)).toEqual(["demo.zip"])
    expect(await fs.readFile(target, "utf8")).toBe("old")
  } finally {
    await cancel()
  }
})

test("校验通过后替换前内容又被修改, 拒绝覆盖并清理本次临时名称", async () => {
  const version = await original()
  // 只向本次新建的匿名文件注入写入, 不依赖调度时机和随机文件名.
  const open = fs.open
  const capture = jest.spyOn(fs, "open").mockImplementation(async (name, flags, mode) => {
    const file = await open(name, flags, mode)
    if ((await file.stat()).nlink === 0) {
      const chmod = file.chmod.bind(file)
      jest.spyOn(file, "chmod").mockImplementationOnce(async (permissions) => {
        await chmod(permissions)
        await file.write(Buffer.from("!"), 0, 1, payload.length)
      })
    }
    return file
  })
  try {
    await start(version)
  } finally {
    capture.mockRestore()
  }
  await put(0, payload)
  const result = await Promise.allSettled([complete()])
  if (result[0].status === "fulfilled") owned.set("demo.zip", await fs.lstat(target))
  else await cancel()
  expect(result[0]).toMatchObject({ status: "rejected", reason: { code: -32009 } })
  expect(await fs.readFile(target, "utf8")).toBe("old")
  expect(await fs.readdir(root)).toEqual(["demo.zip"])
})

test("两个上传同时覆盖同一版本时只有一个完成, 另一个不会破坏结果", async () => {
  const version = await original()
  const first = id
  await start(version)
  await put(0, payload)
  id = randomUUID()
  const second = id
  const bytes = Buffer.from("second")
  await start(version, bytes)
  await put(0, bytes)
  const commit = (key: string) => request("POST", { action: "complete", id: key, confirm: "true" })
  const results = await Promise.allSettled([commit(first), commit(second)])
  owned.set("demo.zip", await fs.lstat(target))
  const winner = results.findIndex((result) => result.status === "fulfilled")
  id = winner === 0 ? second : first
  await cancel()
  expect(results[1 - winner]).toMatchObject({ status: "rejected", reason: { code: -32009 } })
  expect((await fs.readFile(target)).equals(winner === 0 ? payload : bytes)).toBe(true)
})

test("续传、重复请求和条件覆盖只发布一次, 原文件在校验前保持不变", async () => {
  const version = await original()
  const [first, retry] = await Promise.all([start(version), start(version)])
  expect(first.json()).toEqual(retry.json())
  expect(first.json()).toMatchObject({ id, offset: 0, size: payload.length, uri: pathToFileURL(target).href })
  await expect(start(version, Buffer.from("different"))).rejects.toMatchObject({ code: -32009 })
  const part = payload.subarray(0, 91003)
  expect((await put(0, part)).json().offset).toBe(part.length)
  expect((await put(0, part)).json().offset).toBe(part.length)
  await expect(put(0, Buffer.from("bad"))).rejects.toMatchObject({ code: -32009 })
  await expect(put(part.length + 1, Buffer.from("a"))).rejects.toMatchObject({ code: -32009 })
  await expect(complete()).rejects.toMatchObject({ code: -32009 })
  const { offset } = await status()
  await put(offset, payload.subarray(offset))
  expect(await fs.readFile(target, "utf8")).toBe("old")
  expect(ctx.exclusive).not.toHaveBeenCalled()
  const receipt = (await complete()).json()
  const updated = await fs.lstat(target)
  owned.set("demo.zip", updated)
  expect(receipt).toMatchObject({ state: "complete", version: fileVersion(updated), sha256: digest(payload) })
  expect((await complete()).json()).toEqual(receipt)
  expect(ctx.exclusive).toHaveBeenCalledTimes(1)
  expect((await fs.readFile(target)).equals(payload)).toBe(true)
  await expect(cancel()).rejects.toMatchObject({ code: -32009 })
})

test("校验失败和目标版本冲突均不覆盖原件, 取消可重试", async () => {
  const version = await original()
  await start(version)
  await put(0, Buffer.alloc(payload.length))
  await expect(complete()).rejects.toMatchObject({ code: -32009 })
  await expect(request("DELETE", { id })).rejects.toMatchObject({ code: -32001 })
  expect((await cancel()).json().state).toBe("cancelled")
  expect((await cancel()).json().state).toBe("cancelled")
  expect(await fs.readFile(target, "utf8")).toBe("old")

  id = randomUUID()
  await start(version)
  await put(0, payload)
  // 在获取普通文件写锁以后才发生变化, 必须在锁内重新检查版本.
  ctx = {
    ...ctx,
    exclusive: async (run) => {
      const current = await fs.lstat(target)
      expect(current.isFile() && sameFile(current, owned.get("demo.zip")!)).toBe(true)
      await fs.appendFile(target, "-changed")
      return run()
    },
  }
  await expect(complete()).rejects.toMatchObject({ code: -32009 })
  await cancel()
  expect(await fs.readFile(target, "utf8")).toBe("old-changed")
})

test("空文件可发布, 非法参数、越界路径与并发写入被拒绝", async () => {
  await expect(request("GET", { path: "/outside" })).rejects.toMatchObject({ code: -32001 })
  await expect(request("POST", { action: "start", id, path: target })).rejects.toMatchObject({ code: -32001 })
  await expect(request("GET", { id: "../demo.zip" })).rejects.toMatchObject({ code: -32602 })
  await start("new", Buffer.alloc(0))
  await complete()
  owned.set("demo.zip", await fs.lstat(target))
  expect((await request("GET", { path: target })).body.length).toBe(0)
  id = randomUUID()
  await expect(start()).rejects.toMatchObject({ code: -32009 })
  await start(fileVersion(owned.get("demo.zip")!))
  const input = new PassThrough()
  const writing = put(0, payload, input)
  input.write(payload.subarray(0, 1))
  await waitForOffset(1)
  await expect(put(0, payload)).rejects.toMatchObject({ code: -32009 })
  input.end()
  await expect(writing).rejects.toMatchObject({ code: -32009 })
  expect((await status()).offset).toBe(1)
  await cancel()
  expect((await fs.stat(target)).size).toBe(0)
})

test("请求中断后用新上下文重发重叠区间, 取消正在等待数据的上传不会发布", async () => {
  await start()
  const input = new PassThrough()
  const sent = put(0, payload, input)
  const aborted = expect(sent).rejects.toThrow()
  input.write(payload.subarray(0, 7000))
  await waitForOffset(7000)
  controller.abort()
  await aborted

  // 新请求经入口重新授权. 同一 id 不得复用旧连接的 signal.
  ctx = mobileContext(root, new AbortController().signal, true, [root])
  expect((await start()).json().offset).toBe(7000)
  const overlap = payload.subarray(3000, 11000)
  const second = new PassThrough()
  const pending = expect(put(3000, payload.subarray(3000), second)).rejects.toThrow()
  second.write(overlap)
  await waitForOffset(11000)
  await Promise.all([cancel(), cancel()])
  await pending
  expect((await status()).state).toBe("cancelled")
  await expect(complete()).rejects.toMatchObject({ code: -32009 })
  expect(await fs.readdir(root)).toEqual([])
})

test("分段下载支持 HEAD、尾段、版本保护、不可满足的范围及独立 SHA-256", async () => {
  const version = await original()
  const query = { path: target }
  const head = await request("HEAD", query)
  expect(head.headers).toMatchObject({ "accept-ranges": "bytes", "content-length": "3", "cache-control": "no-store" })
  expect(head.body.length).toBe(0)
  await expect(request("GET", { ...query, version: "stale" })).rejects.toMatchObject({ code: -32009 })
  const range = await request("GET", query, { range: "bytes=0-1", "if-range": head.headers.etag })
  expect(range.status).toBe(206)
  expect(range.headers["content-range"]).toBe("bytes 0-1/3")
  expect(range.body.toString()).toBe("ol")
  expect((await request("GET", query, { range: "bytes=-2" })).body.toString()).toBe("ld")
  const changed = await request("GET", query, { range: "bytes=1-", "if-range": '"old"' })
  expect(changed.status).toBe(200)
  expect(changed.body.toString()).toBe("old")
  for (const range of ["bytes=3-", "bytes=2-1", "bytes=0-1,2-2", "bytes=-0"]) {
    const invalid = await request("GET", query, { range })
    expect(invalid.status).toBe(416)
    expect(invalid.headers["content-range"]).toBe("bytes */3")
  }
  expect((await request("GET", { ...query, action: "checksum" })).json()).toMatchObject({
    sha256: digest(Buffer.from("old")),
    size: 3,
    version,
  })
  controller.abort()
  await expect(request("GET", query)).rejects.toThrow()
})

test("跨越 4 GiB 的 Range 使用完整字节偏移, 不读取整个稀疏文件", async () => {
  const position = 2 ** 32 + 5
  const file = await fs.open(target, "wx")
  try {
    owned.set("demo.zip", await file.stat())
    await file.write(Buffer.from("end"), 0, 3, position)
  } finally {
    await file.close()
  }
  const part = await request("GET", { path: pathToFileURL(target).href }, { range: "bytes=" + position + "-" })
  expect(part.status).toBe(206)
  expect(part.headers["content-length"]).toBe("3")
  expect(part.body.toString()).toBe("end")
})

test("新建上传与其他写入竞争时保留对方的文件, 不发布未授权的新目标", async () => {
  await start()
  await put(0, payload)
  await original()
  await expect(complete()).rejects.toMatchObject({ code: -32009 })
  await cancel()
  expect(await fs.readFile(target, "utf8")).toBe("old")
})
