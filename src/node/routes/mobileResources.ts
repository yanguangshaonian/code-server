import { isUtf8 } from "buffer"
import { spawn } from "child_process"
import { randomUUID } from "crypto"
import { constants, promises as fs, Stats } from "fs"
import type { FileHandle } from "fs/promises"
import * as path from "path"
import { fileVersion, MobileContext, MobileError, mobilePath, toUri, within } from "./mobileBoundary"

type Params = Record<string, unknown>
const maxBytes = 4 * 1024 * 1024
const invalid = () => new MobileError(-32602, "文件请求参数无效")
const exists = () => new MobileError(-32009, "目标已存在")
const stale = () => new MobileError(-32009, "文件已变化, 请刷新后重试")
const large = () => new MobileError(-32013, "请缩小范围或使用 HTTP 文件传输")
const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino

export const fileMethods = new Set([
  "resourceRead",
  "resourceWrite",
  "resourceList",
  "resourceResolve",
  "resourceCopy",
  "resourceMove",
  "resourceMkdir",
  "resourceDelete",
  "resourceRequest",
  "createResourceWatch",
])
export const fileMutations = new Set([
  "resourceWrite",
  "resourceCopy",
  "resourceMove",
  "resourceMkdir",
  "resourceDelete",
])

// 只把本地文件交给移动文件接口. 宿主提供的工具输出、会话附件等保留自己的访问控制.
export function isVirtualRead(method: string, params: Params): boolean {
  return (
    (method === "resourceRead" || method === "resourceResolve") &&
    typeof params.uri === "string" &&
    /^(session-db|session-db-resource|agent-edit-attribution|mcp-resource|git-blob|pending-edit-content|agent-builtin-skill|agent-builtin|copilot-builtin|vscode-codex-profile-image):/.test(
      params.uri,
    )
  )
}

function offset(value: unknown, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw invalid()
  return value
}

export function workspaceError(error: unknown): { code: number; message: string; data?: unknown } {
  if (error instanceof MobileError)
    return { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) }
  const err = error as NodeJS.ErrnoException
  if (err?.name === "AbortError") return { code: -32800, message: "操作已取消" }
  if (err?.code === "ENOENT") return { code: -32004, message: "文件不存在" }
  if (err?.code === "EEXIST") return { code: -32009, message: "目标已存在" }
  if (["ENOTEMPTY", "EISDIR"].includes(err?.code ?? "")) return { code: -32009, message: "目标已存在或目录非空" }
  if (["EACCES", "EPERM", "ELOOP", "ENOTDIR"].includes(err?.code ?? ""))
    return { code: -32001, message: "无法访问目标路径" }
  return { code: -32603, message: "工作台操作失败" }
}

// 本地文件用已核实的目录描述符操作, 父级在检查后被改名不能将写入重定向到另一位置.
async function inDirectory<T>(
  ctx: MobileContext,
  dir: string,
  fn: (base: string, fd: number) => Promise<T>,
): Promise<T> {
  await ctx.path(dir, "directory")
  const handle = await fs.open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const base = "/proc/self/fd/" + handle.fd
    if ((await fs.realpath(base)) !== dir || !same(await handle.stat(), await fs.lstat(dir))) throw stale()
    ctx.signal.throwIfAborted()
    return await fn(base, handle.fd)
  } finally {
    await handle.close()
  }
}
export async function openFile(ctx: MobileContext, filename: string, expected: Stats): Promise<FileHandle> {
  const file = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const actual = await file.stat()
    if (
      !actual.isFile() ||
      actual.nlink !== 1 ||
      fileVersion(actual) !== fileVersion(expected) ||
      (await fs.realpath("/proc/self/fd/" + file.fd)) !== filename
    )
      throw stale()
    ctx.signal.throwIfAborted()
    return file
  } catch (err) {
    await file.close()
    throw err
  }
}
async function readBytes(ctx: MobileContext, filename: string, s: Stats, start: number, length: number) {
  if (length > maxBytes) throw large()
  const file = await openFile(ctx, filename, s)
  try {
    const buf = Buffer.alloc(length)
    let count = 0
    while (count < length) {
      ctx.signal.throwIfAborted()
      const result = await file.read(buf, count, length - count, start + count)
      if (!result.bytesRead) throw stale()
      count += result.bytesRead
    }
    if (fileVersion(await file.stat()) !== fileVersion(s)) throw stale()
    return buf
  } finally {
    await file.close()
  }
}

async function existing(filename: string) {
  try {
    return await fs.lstat(filename)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
    return undefined
  }
}

async function write(ctx: MobileContext, p: Params) {
  if (
    typeof p.data !== "string" ||
    (p.encoding !== "utf-8" && p.encoding !== "base64") ||
    (p.mode !== undefined && p.mode !== "truncate" && p.mode !== "append" && p.mode !== "insert")
  )
    throw invalid()
  if (p.data.length > maxBytes * 2) throw large()
  const bytes = Buffer.from(p.data, p.encoding === "base64" ? "base64" : "utf8")
  if (p.encoding === "base64" && bytes.toString("base64") !== p.data) throw invalid()
  if (bytes.length > maxBytes) throw large()
  const name = await ctx.path(p.uri, "write")
  return inDirectory(ctx, path.dirname(name), async (base) => {
    const target = path.join(base, path.basename(name))
    const before = await existing(target)
    if (before && p.createOnly === true) throw exists()
    if (before ? !before.isFile() || fileVersion(before) !== p.ifMatch : p.ifMatch !== undefined) throw stale()
    const at = offset(p.position, 0)
    let data = bytes
    if (before && (at || p.mode === "append" || p.mode === "insert")) {
      const old = await readBytes(ctx, name, before, 0, before.size)
      const split = p.mode === "append" ? Math.max(0, old.length - at) : Math.min(at, old.length)
      data = Buffer.concat([
        old.subarray(0, split),
        bytes,
        ...(p.mode === "append" || p.mode === "insert" ? [old.subarray(split)] : []),
      ])
      if (data.length > maxBytes) throw large()
    }
    // 先写同目录临时文件. 新建使用硬链接独占发布, 条件更新在发布前再次校验版本.
    const temp = path.join(base, ".studio-" + randomUUID())
    const f = await fs.open(temp, "wx", 0o600)
    const identity = await f.stat()
    let published = false
    try {
      await f.writeFile(data)
      if (before) await f.chmod(before.mode & 0o777)
      await f.sync()
      await ctx.path(name, "write")
      const now = await existing(target)
      if (
        (await fs.readlink(base)) !== path.dirname(name) ||
        !same(identity, await fs.lstat(temp)) ||
        (now ? fileVersion(now) : undefined) !== (before ? fileVersion(before) : undefined)
      )
        throw stale()
      ctx.signal.throwIfAborted()
      if (before) {
        await fs.rename(temp, target)
        published = true
      } else await fs.link(temp, target)
      return {}
    } finally {
      await f.close()
      if (!published) {
        const current = await existing(temp)
        if (current && current.isFile() && same(identity, current) && (await fs.readlink(base)) === path.dirname(name))
          await fs.unlink(temp)
      }
    }
  })
}

// Node 的 rename 会覆盖在检查后出现的目标. 仅使用 Linux 原子 RENAME_NOREPLACE,
// 继承两个已绑定的目录, 不让子进程解析客户端提供的完整路径或回退到跨设备复制.
async function moveExclusive(from: number, to: number, source: string, destination: string, expected: Stats) {
  const name = path.basename(source),
    target = path.basename(destination)
  const src = "/proc/self/fd/" + from + "/" + name
  const stat = await fs.lstat(src, { bigint: true })
  if (fileVersion(await fs.lstat(src)) !== fileVersion(expected)) throw stale()
  const script = [
    "import ctypes,errno,os,sys",
    "a,b,src,dst,*identity=sys.argv[1:]",
    "if any(n in ('','.','..') or '/' in n for n in (a,b)): sys.exit(1)",
    "if os.readlink('/proc/self/fd/3')!=src or os.readlink('/proc/self/fd/4')!=dst: sys.exit(11)",
    "rename=getattr(ctypes.CDLL(None,use_errno=True),'renameat2',None)",
    "if not rename: sys.exit(17)",
    "s=os.stat(a,dir_fd=3,follow_symlinks=False)",
    "if [s.st_dev,s.st_ino,s.st_mode,s.st_size,s.st_mtime_ns,s.st_ctime_ns]!=list(map(int,identity)): sys.exit(11)",
    "if rename(3,os.fsencode(a),4,os.fsencode(b),1):",
    " e=ctypes.get_errno()",
    " sys.exit(10 if e==errno.EEXIST else 17 if e in (errno.EXDEV,errno.ENOSYS,errno.EINVAL,errno.EOPNOTSUPP) else 1)",
  ].join("\n")
  const identity = [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].map(String)
  return new Promise<void>((resolve, reject) => {
    const unsupported = new MobileError(-32017, "当前环境不支持安全移动或目标跨文件系统")
    const child = spawn(
      "/usr/bin/python3",
      ["-I", "-B", "-S", "-c", script, name, target, path.dirname(source), path.dirname(destination), ...identity],
      {
        cwd: "/",
        env: {},
        stdio: ["ignore", "ignore", "ignore", from, to],
        timeout: 3000,
      },
    )
    child.once("error", () => reject(unsupported))
    child.once("exit", (code) => {
      if (code === 0) resolve()
      else if (code === 10) reject(exists())
      else if (code === 11) reject(stale())
      else if (code === 17) reject(unsupported)
      else reject(new MobileError(-32001, "无法移动目标"))
    })
  })
}

// AHP 的 mkdir 是幂等的 mkdir -p. 逐层从已配置且真实存在的根开始, 不使用递归 mkdir 穿过链接.
async function mkdir(ctx: MobileContext, uri: unknown) {
  const name = mobilePath(uri)
  const root = ctx.roots.find((candidate) => within(candidate, name))
  if (!root) throw new MobileError(-32001, "目录不在授权范围内")
  let dir = await ctx.path(root, "directory")
  for (const part of path.relative(root, name).split(path.sep).filter(Boolean)) {
    const child = path.join(dir, part)
    await inDirectory(ctx, dir, async (base) => {
      try {
        await fs.mkdir(path.join(base, part))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
        if (!(await fs.lstat(path.join(base, part))).isDirectory()) throw exists()
      }
    })
    dir = await ctx.path(child, "directory")
  }
  return {}
}

async function tree(ctx: MobileContext, filename: string, recursive: boolean) {
  const plan: { name: string; stat: Stats }[] = []
  const visit = async (name: string): Promise<void> => {
    if (plan.length >= 10000) throw large()
    await ctx.path(name)
    const stat = await fs.lstat(name)
    if (!stat.isDirectory() && !stat.isFile()) throw invalid()
    plan.push({ name, stat })
    if (stat.isDirectory() && recursive) {
      const names = await inDirectory(ctx, name, (base) => fs.readdir(base, { encoding: "buffer" }))
      if (plan.length + names.length > 10000) throw large()
      for (const child of names) {
        // 不将不可解码的文件名替换成另一个实际存在的同名字符.
        if (!isUtf8(child)) throw invalid()
        await visit(path.join(name, child.toString()))
      }
    }
  }
  await visit(filename)
  return plan
}
async function change(ctx: MobileContext, method: string, p: Params) {
  if (method === "resourceWrite") return write(ctx, p)
  if (method === "resourceMkdir") return mkdir(ctx, p.uri)
  const deleting = method === "resourceDelete"
  const filename = await ctx.path(deleting ? p.uri : p.source)
  if (ctx.roots.some((root) => within(filename, root))) throw new MobileError(-32001, "不能操作授权根目录")
  const plan = await tree(ctx, filename, !deleting || p.recursive === true)
  const first = plan[0].stat
  if (method !== "resourceCopy" && (p.confirm !== true || !p.ifMatch))
    throw new MobileError(-32001, "请确认操作并提供当前版本")
  if (p.ifMatch !== undefined && p.ifMatch !== fileVersion(first)) throw stale()
  if (deleting) {
    // 在修改前完成整棵树的核对. 子项删除后父目录的时间会改变, 所以目录按身份和空目录语义删除.
    for (const item of plan.reverse()) {
      await inDirectory(ctx, path.dirname(item.name), async (base) => {
        const target = path.join(base, path.basename(item.name))
        const stat = await fs.lstat(target)
        if (!same(item.stat, stat) || (!stat.isDirectory() && fileVersion(stat) !== fileVersion(item.stat)))
          throw stale()
        if (stat.isDirectory()) await fs.rmdir(target)
        else await fs.unlink(target)
      })
    }
    return {}
  }
  const dest = await ctx.path(p.destination, "create")
  if (within(filename, dest)) throw invalid()
  if (method === "resourceMove") {
    return inDirectory(ctx, path.dirname(filename), (_, from) =>
      inDirectory(ctx, path.dirname(dest), async (base, to) => {
        if (await existing(path.join(base, path.basename(dest)))) throw exists()
        ctx.signal.throwIfAborted()
        await moveExclusive(from, to, filename, dest, first)
        return {}
      }),
    )
  }
  // 只允许新目标. 源目录中任一链接、特殊文件或挂载越界都在复制前拒绝.
  for (const item of plan) {
    const target = path.join(dest, path.relative(filename, item.name))
    await ctx.path(target, "create")
    await inDirectory(ctx, path.dirname(target), async (base) => {
      const out = path.join(base, path.basename(target))
      if (item.stat.isDirectory()) {
        if (!same(await fs.lstat(item.name), item.stat)) throw stale()
        await fs.mkdir(out, { mode: 0o700 })
      } else {
        const file = await openFile(ctx, item.name, item.stat)
        try {
          await fs.copyFile("/proc/self/fd/" + file.fd, out, constants.COPYFILE_EXCL)
          if (fileVersion(await file.stat()) !== fileVersion(item.stat)) throw stale()
        } finally {
          await file.close()
        }
      }
    })
  }
  return {}
}

export async function mobileResource(ctx: MobileContext, method: string, p: Params): Promise<unknown> {
  if (method === "vscode/workspaceFiles") {
    if (!Array.isArray(p.items) || !p.items.length || p.items.length > 100) throw invalid()
    const items = []
    for (const item of p.items) {
      ctx.signal.throwIfAborted()
      try {
        if (!item || typeof item.method !== "string" || !fileMutations.has(item.method)) throw invalid()
        items.push({ result: await mobileResource(ctx, item.method, item) })
      } catch (error) {
        items.push({ error: workspaceError(error) })
      }
    }
    return { items }
  }
  for (const key of ["createOnly", "recursive", "failIfExists", "followSymlinks", "read", "write"]) {
    if (p[key] !== undefined && typeof p[key] !== "boolean") throw invalid()
  }
  // 仅探测已授予的权限, 不扩展根. 写权限可用于新文件, 同时要求读则目标必须已存在.
  if (method === "resourceRequest") {
    if (p.write === true) await ctx.path(p.uri, "write")
    if (p.write !== true || p.read === true) await ctx.path(p.uri)
    return {}
  }
  if (fileMutations.has(method)) return ctx.exclusive(() => change(ctx, method, p))
  const name = await ctx.path(p.uri, method === "resourceList" ? "directory" : "read")
  if (method === "resourceList") {
    return inDirectory(ctx, name, async (base) => {
      const entries = []
      const dir = await fs.opendir(base)
      for await (const child of dir) {
        ctx.signal.throwIfAborted()
        if (!child.isFile() && !child.isDirectory()) continue
        try {
          await ctx.path(path.join(name, child.name))
        } catch (error) {
          if (error instanceof MobileError && (error.code === -32001 || error.code === -32004)) continue
          throw error
        }
        entries.push({ name: child.name, type: child.isFile() ? "file" : "directory" })
        if (entries.length > 25000) throw large()
      }
      return { entries }
    })
  }
  const s = await fs.lstat(name)
  if (method === "resourceResolve") {
    return {
      uri: toUri(name),
      type: s.isFile() ? "file" : "directory",
      size: s.size,
      mtime: s.mtime.toISOString(),
      ...(s.birthtimeMs > 0 ? { ctime: s.birthtime.toISOString() } : {}),
      etag: fileVersion(s),
      mode: s.mode & 0o777,
    }
  }
  if (
    method !== "resourceRead" ||
    !s.isFile() ||
    (p.encoding !== undefined && p.encoding !== "base64" && p.encoding !== "utf-8")
  )
    throw invalid()
  const start = Math.min(offset(p.position, 0), s.size)
  const length = Math.min(offset(p.length, s.size - start), s.size - start)
  const data = await readBytes(ctx, name, s, start, length)
  // 二进制或截断多字节字符的区间不能用替换字符回传.
  const encoding = p.encoding === "base64" || !isUtf8(data) ? "base64" : "utf-8"
  return {
    data: data.toString(encoding === "base64" ? "base64" : "utf8"),
    encoding,
    ...(p.position !== undefined || p.length !== undefined ? { size: s.size } : {}),
  }
}
