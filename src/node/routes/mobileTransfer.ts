import { spawn } from "child_process"
import { createHash, randomUUID } from "crypto"
import type * as express from "express"
import { constants, promises as fs, Stats } from "fs"
import type { FileHandle } from "fs/promises"
import path from "path"
import { pipeline } from "stream/promises"
import { fileVersion, MobileContext, MobileError, toUri } from "./mobileBoundary"

interface Upload {
  target: string
  size: number
  sha256: string
  expected: string
  offset: number
  state: "uploading" | "complete" | "cancelled"
  version?: string
  directory: FileHandle
  file: FileHandle
  stop: AbortController
  active?: Promise<void>
  cancelling?: Promise<void>
  expiry?: NodeJS.Timeout
}

// 同一个 id 的并发 start 共用建档结果. 不把连接或请求信号保存在会话里.
const uploads = new Map<string, Promise<Upload>>()
const conflict = (message: string) => new MobileError(-32009, message)

function numberField(value: unknown): number {
  if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new MobileError(-32602, "需要非负安全整数字节数")
  }
  return Number(value)
}

function json(res: express.Response, data: object): void {
  res.setHeader("Content-Type", "application/json; charset=utf-8")
  res.end(JSON.stringify(data))
}

// 固定内存, 用分段异步读取让出事件循环. 上传完成时校验落盘内容而非只校验网络输入.
async function checksum(file: FileHandle, size: number, signal: AbortSignal): Promise<string> {
  const hash = createHash("sha256")
  const buffer = Buffer.allocUnsafe(256 * 1024)
  let offset = 0
  while (offset < size) {
    signal.throwIfAborted()
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - offset), offset)
    if (!bytesRead) {
      throw conflict("校验时文件长度发生变化")
    }
    hash.update(buffer.subarray(0, bytesRead))
    offset += bytesRead
  }
  signal.throwIfAborted()
  return hash.digest("hex")
}

// 只接收单个闭区间、开放尾端或后缀范围. 无效或不可满足的范围返回 416.
function byteRange(header: string, size: number): [number, number] | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header)
  if (!match || !size || (!match[1] && !match[2])) {
    return
  }
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1
  return start <= end ? [start, end] : undefined
}

async function download(req: express.Request, res: express.Response, ctx: MobileContext): Promise<void> {
  const source = await ctx.path(req.query.path, "read")
  const file = await fs.open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile()) {
      throw new MobileError(-32602, "仅支持下载普通文件")
    }
    // 核对打开的句柄和入口检查的路径. 后续读、校验和 Range 全部使用这一个句柄.
    if ((await fs.realpath(source)) !== source || !same(stat, await fs.lstat(source))) {
      throw conflict("下载文件已被替换")
    }
    const version = fileVersion(stat)
    const etag = '"' + createHash("sha256").update(version).digest("hex") + '"'
    if (req.query.version !== undefined && req.query.version !== version) {
      throw conflict("下载版本已变化")
    }
    if (req.query.action === "checksum") {
      const sha256 = await checksum(file, stat.size, ctx.signal)
      if (fileVersion(await file.stat()) !== version) {
        throw conflict("校验期间文件已变化")
      }
      return json(res, { uri: toUri(source), size: stat.size, version, sha256 })
    }
    // If-Range 不匹配必须从头返回, 不能把新文件尾部接到旧文件上.
    const { range, "if-range": ifRange } = req.headers
    let start = 0
    let end = stat.size - 1
    res.setHeader("ETag", etag)
    res.setHeader("Accept-Ranges", "bytes")
    res.setHeader("X-File-Version", version)
    if (range && req.method === "GET" && (ifRange === undefined || ifRange === etag)) {
      const interval = byteRange(range, stat.size)
      if (!interval) {
        res.statusCode = 416
        res.setHeader("Content-Range", "bytes */" + stat.size)
        res.end()
        return
      }
      start = interval[0]
      end = interval[1]
      res.statusCode = 206
      res.setHeader("Content-Range", "bytes " + start + "-" + end + "/" + stat.size)
    }
    res.setHeader("Content-Type", "application/octet-stream")
    res.setHeader("Content-Disposition", "attachment")
    res.setHeader("Content-Length", end - start + 1)
    if (req.method === "HEAD" || !stat.size) {
      res.end()
      return
    }
    await pipeline(file.createReadStream({ start, end, autoClose: false }), res, { signal: ctx.signal })
  } finally {
    await file.close()
  }
}

function same(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

// 目录句柄限定发布和清理的真实落点. 不通过被移动或替换的原路径执行修改.
async function directoryPath(directory: FileHandle, target: string): Promise<string> {
  const parent = path.dirname(target)
  const current = await fs.lstat(parent)
  if (!current.isDirectory() || (await fs.realpath(parent)) !== parent || !same(current, await directory.stat())) {
    throw conflict("目标目录已变化")
  }
  return "/proc/self/fd/" + directory.fd
}

async function checkTarget(directory: FileHandle, target: string, expected: string): Promise<Stats | undefined> {
  const dest = path.join(await directoryPath(directory, target), path.basename(target))
  const current = await fs.lstat(dest).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") {
      throw error
    }
    return undefined
  })
  if (current ? !current.isFile() || fileVersion(current) !== expected : expected !== "new") {
    throw conflict("目标文件与指定版本不符")
  }
  return current
}

// Linux 的 O_TMPFILE 位在 Node 的 fs.constants 中未导出. 未校验的内容不进工作目录,
// 断线可以继续持有句柄, 进程异常退出则由内核随最后一个句柄回收.
const anonymousFile = 0x400000 | constants.O_DIRECTORY | constants.O_RDWR

async function stage(upload: Upload, name: string) {
  // fs.link 不跟随 proc 的描述符链接. 交给 coreutils 按句柄 linkat, 不传用户目录或 shell 命令.
  // 不加 -f, 即使有外部写入者抢先占用了目标名称, 也不能覆盖.
  const child = spawn("/usr/bin/ln", ["-LT", "--", "/proc/self/fd/3", "/proc/self/fd/4/" + name], {
    stdio: ["ignore", "ignore", "ignore", upload.file.fd, upload.directory.fd],
    timeout: 10000,
    killSignal: "SIGKILL",
    env: {},
  })
  await new Promise<void>((resolve, reject) => {
    child.once("error", () => reject(new MobileError(-32017, "当前环境不支持匿名文件发布")))
    child.once("close", (code) => (code === 0 ? resolve() : reject(conflict("目标已存在或无法发布文件"))))
  })
}

async function verifyLink(upload: Upload, filename: string) {
  const stat = await fs.lstat(filename)
  if (!stat.isFile() || !same(stat, await upload.file.stat())) throw conflict("发布文件已被替换")
  return stat
}

async function createUpload(target: string, size: number, sha256: string, expected: string): Promise<Upload> {
  const directory = await fs.open(
    path.dirname(target),
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  )
  try {
    await checkTarget(directory, target, expected)
    const dir = await directoryPath(directory, target)
    const file = await fs.open(dir, anonymousFile, 0o600).catch((error: NodeJS.ErrnoException) => {
      if (["EOPNOTSUPP", "EINVAL", "EISDIR"].includes(error.code ?? ""))
        throw new MobileError(-32017, "目标文件系统不支持匿名临时文件")
      throw error
    })
    return {
      target,
      size,
      sha256,
      expected,
      offset: 0,
      state: "uploading",
      directory,
      file,
      stop: new AbortController(),
    }
  } catch (error) {
    await directory.close()
    throw error
  }
}

async function release(upload: Upload): Promise<void> {
  await Promise.all([upload.file.close(), upload.directory.close()])
}

async function discard(upload: Upload): Promise<void> {
  upload.stop.abort()
  // 先让接收或校验退出. 若发布已成功, 不撤销已完成的写入.
  await upload.active?.catch(() => undefined)
  if (upload.state === "complete") {
    throw conflict("上传已发布, 不能取消")
  }
  if (upload.state === "uploading") {
    upload.state = "cancelled"
    await release(upload)
  }
}

// 超时只释放本进程的句柄, 不扫描工作目录.
function expire(key: string, upload: Upload): void {
  clearTimeout(upload.expiry)
  const ttl = upload.state === "uploading" ? 24 * 60 * 60 * 1000 : 10 * 60 * 1000
  upload.expiry = setTimeout(() => {
    uploads.delete(key)
    if (upload.state === "uploading") {
      void discard(upload).catch(() => console.warn("过期上传清理失败, 未继续删除"))
    }
  }, ttl).unref()
}

async function append(req: express.Request, upload: Upload, signal: AbortSignal): Promise<void> {
  if (req.headers["content-type"] !== "application/octet-stream" || req.headers["content-encoding"]) {
    throw new MobileError(-32017, "仅支持未编码的二进制上传")
  }
  const start = numberField(req.query.offset)
  const length = numberField(req.headers["content-length"])
  if (start > upload.offset || length > upload.size - start || !length) {
    throw conflict("上传偏移或长度不符")
  }
  if ((await upload.file.stat()).size !== upload.offset) {
    throw conflict("临时文件长度已变化")
  }

  // 允许后台任务从较早的偏移重发. 已接收部分只比较, 不回写或重复追加.
  let position = start
  const abort = () => req.destroy()
  signal.throwIfAborted()
  signal.addEventListener("abort", abort, { once: true })
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      signal.throwIfAborted()
      if (position + chunk.length > start + length) {
        throw conflict("请求体超过声明长度")
      }
      const overlap = Math.min(upload.offset - position, chunk.length)
      if (overlap) {
        const previous = Buffer.allocUnsafe(overlap)
        const { bytesRead } = await upload.file.read(previous, 0, overlap, position)
        if (bytesRead !== overlap || !previous.equals(chunk.subarray(0, overlap))) {
          throw conflict("重复提交的文件内容不一致")
        }
      }
      let cursor = overlap
      while (cursor < chunk.length) {
        signal.throwIfAborted()
        const { bytesWritten } = await upload.file.write(chunk, cursor, chunk.length - cursor, upload.offset)
        if (!bytesWritten) {
          throw conflict("未写入文件内容")
        }
        cursor += bytesWritten
        upload.offset += bytesWritten
      }
      position += chunk.length
    }
    if (position !== start + length) {
      throw conflict("请求体不完整, 请查询续传偏移")
    }
  } finally {
    signal.removeEventListener("abort", abort)
  }
}

async function publish(ctx: MobileContext, upload: Upload, signal: AbortSignal): Promise<void> {
  const before = await upload.file.stat()
  if (upload.offset !== upload.size || before.size !== upload.size) {
    throw conflict("文件尚未传完")
  }
  await upload.file.sync()
  if ((await checksum(upload.file, upload.size, signal)) !== upload.sha256) {
    throw conflict("SHA-256 不符, 请取消后重新上传")
  }

  // 耗时的同步和哈希均已完成. 在普通写入共用的锁内复查路径、版本和临时文件身份.
  await ctx.exclusive(async () => {
    const target = await ctx.path(upload.target, "write")
    const current = await checkTarget(upload.directory, target, upload.expected)
    if (fileVersion(await upload.file.stat()) !== fileVersion(before)) throw conflict("校验期间文件已变化")
    const folder = await directoryPath(upload.directory, target)
    signal.throwIfAborted()
    if (current) {
      // 仅在最后的替换步骤需要短暂的同目录名称. 等待发布工具后再核对源文件和目标版本.
      const name = ".cloud-upload-" + randomUUID() + ".part"
      const staged = path.join(folder, name)
      await stage(upload, name)
      try {
        await upload.file.chmod(current.mode & 0o777)
        await checkTarget(upload.directory, target, upload.expected)
        // 建链和 chmod 会更新 ctime, 不应改变校验过的长度、修改时间或发布目标的身份.
        const ready = await verifyLink(upload, staged)
        if (ready.nlink !== 1 || ready.size !== before.size || ready.mtimeMs !== before.mtimeMs) {
          throw conflict("发布前文件已变化")
        }
        signal.throwIfAborted()
        await fs.rename(staged, path.join(folder, path.basename(target)))
      } catch (error) {
        await verifyLink(upload, staged)
        await fs.unlink(staged)
        throw error
      }
    } else {
      await stage(upload, path.basename(target))
    }
    // rename/link 已提交, 刷盘或读取版本失败也不能重复发布.
    upload.state = "complete"
    try {
      upload.version = fileVersion(await upload.file.stat())
      await upload.directory.sync()
    } finally {
      await release(upload)
    }
  })
}

async function startUpload(ctx: MobileContext, key: string, params: express.Request["query"]): Promise<Upload> {
  const target = await ctx.path(params.path, "write")
  const size = numberField(params.size)
  const { sha256, version } = params
  if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256) || typeof version !== "string" || !version) {
    throw new MobileError(-32602, "需要 SHA-256 和目标版本")
  }
  const existing = uploads.get(key)
  if (existing) {
    const upload = await existing
    if (upload.target !== target || upload.size !== size || upload.sha256 !== sha256 || upload.expected !== version) {
      throw conflict("上传 id 已绑定其他参数")
    }
    return upload
  }
  if (uploads.size >= 128) {
    throw new MobileError(-32013, "上传会话数量已达上限")
  }
  const pending = createUpload(target, size, sha256, version)
  uploads.set(key, pending)
  try {
    const upload = await pending
    expire(key, upload)
    return upload
  } catch (error) {
    uploads.delete(key)
    throw error
  }
}

export async function mobileTransfer(req: express.Request, res: express.Response, ctx: MobileContext): Promise<void> {
  res.setHeader("Cache-Control", "no-store")
  res.setHeader("X-Content-Type-Options", "nosniff")
  ctx.signal.throwIfAborted()
  const { method, query } = req
  const { id, action } = query
  if (
    (method === "GET" && (action === "checksum" || (!action && id === undefined))) ||
    (method === "HEAD" && !action)
  ) {
    return download(req, res, ctx)
  }
  if (typeof id !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) {
    throw new MobileError(-32602, "上传 id 必须为小写 UUID")
  }
  if (method !== "GET" && query.confirm !== "true") {
    throw new MobileError(-32001, "变更操作需要明确确认")
  }
  const key = ctx.dataDir + ":" + id
  let upload: Upload
  if (method === "POST" && action === "start") {
    upload = await startUpload(ctx, key, query)
  } else {
    const found = await uploads.get(key)
    if (!found) {
      throw new MobileError(-32004, "上传会话不存在或已过期")
    }
    upload = found
    await ctx.path(path.dirname(upload.target), "directory")
    if (method === "DELETE" && !action) {
      if (upload.state === "complete") {
        throw conflict("上传已发布, 不能取消")
      }
      clearTimeout(upload.expiry)
      upload.cancelling ??= discard(upload)
      try {
        await upload.cancelling
      } finally {
        expire(key, upload)
      }
    } else if ((method === "PUT" && !action) || (method === "POST" && action === "complete")) {
      if (upload.active || (upload.state === "complete" ? method === "PUT" : upload.stop.signal.aborted)) {
        throw conflict("上传正在处理或已经结束")
      }
      if (upload.state === "uploading") {
        clearTimeout(upload.expiry)
        const signal = AbortSignal.any([ctx.signal, upload.stop.signal])
        upload.active = method === "PUT" ? append(req, upload, signal) : publish(ctx, upload, signal)
        try {
          await upload.active
        } finally {
          upload.active = undefined
          expire(key, upload)
        }
      }
    } else if (method !== "GET" || action) {
      throw new MobileError(-32017, "不支持的传输操作")
    }
  }
  json(res, {
    id,
    uri: toUri(upload.target),
    size: upload.size,
    offset: upload.offset,
    sha256: upload.sha256,
    state: upload.state,
    version: upload.version,
  })
}
