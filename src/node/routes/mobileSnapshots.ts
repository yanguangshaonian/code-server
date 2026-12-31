import { isUtf8 } from "buffer"
import { execFile } from "child_process"
import { createHash, randomUUID } from "crypto"
import { constants, Stats } from "fs"
import { link, lstat, mkdir, open, readdir, realpath, rename, unlink } from "fs/promises"
import { basename, dirname, isAbsolute, join, sep } from "path"
import { promisify } from "util"
import { fileVersion, MobileContext, MobileError, toUri } from "./mobileBoundary"

// 私有快照只保存选中文件的字节, 不改工作区的索引、对象库或引用.
const maxFiles = 512
const maxBytes = 16 * 1024 * 1024
const maxSnapshots = 32
const idPattern = /^[a-f0-9]{64}$/
type Entry = { path: string; data: string; executable: boolean }
type Snapshot = { id: string; scope: string; files: Entry[] }
type Folder = { path: string; fdPath: string; stat: Stats }

function digest(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex")
}

function conflict(): never {
  throw new MobileError(-32009, "快照或目标已变化, 请重新比较")
}

function invalid(): never {
  throw new MobileError(-32602, "快照参数无效")
}

function checkPath(path: unknown): string {
  if (typeof path !== "string" || Buffer.byteLength(path) > 4096 || path.includes("\0") || path.includes("\\")) {
    invalid()
  }
  if (path.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
    invalid()
  }
  return path
}

function sameObject(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

async function lookup(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined
    }
    throw error
  }
}

// 将文件操作固定到已验证的父目录, 避免检查后因父路径被替换而访问其他目录.
async function inFolder<T>(path: string, run: (folder: Folder) => Promise<T>): Promise<T> {
  if (!isAbsolute(path) || (await realpath(path)) !== path) {
    throw new MobileError(-32001, "目录路径未授权")
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const folder = { path, fdPath: "/proc/self/fd/" + handle.fd, stat: await handle.stat() }
    await verifyFolder(folder)
    return await run(folder)
  } finally {
    await handle.close()
  }
}

async function verifyFolder(folder: Folder) {
  if ((await realpath(folder.fdPath)) !== folder.path || !sameObject(folder.stat, await lstat(folder.path))) {
    conflict()
  }
}

async function regular(path: string, stat: Stats) {
  const current = await lookup(path)
  if (
    !current ||
    !current.isFile() ||
    current.nlink !== 1 ||
    !sameObject(current, stat) ||
    fileVersion(current) !== fileVersion(stat)
  ) {
    conflict()
  }
}

async function readBound(path: string, stat: Stats, limit: number, signal: AbortSignal) {
  if (!stat.isFile() || stat.nlink !== 1) {
    throw new MobileError(-32001, "快照只处理无链接的普通文件")
  }
  if (stat.size > limit) {
    throw new MobileError(-32013, "快照内容超出限额")
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await handle.stat()
    if (!sameObject(stat, before) || fileVersion(stat) !== fileVersion(before)) {
      conflict()
    }
    // 按已核实的长度读取, 并发增长时也不能突破内存上限.
    const data = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < data.length) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset)
      if (!bytesRead) {
        conflict()
      }
      offset += bytesRead
    }
    await regular(path, stat)
    if (fileVersion(await handle.stat()) !== fileVersion(stat)) {
      conflict()
    }
    return data
  } finally {
    await handle.close()
  }
}

// 同目录独占创建临时对象. 只清理自己持有的对象, 缺失目标用 link 发布, 不覆盖并发创建的文件.
async function publish(
  folder: Folder,
  name: string,
  data: Buffer,
  mode: number,
  validate: () => Promise<Stats | undefined>,
) {
  const tmp = join(folder.fdPath, ".snapshot-" + randomUUID())
  const target = join(folder.fdPath, name)
  const handle = await open(tmp, "wx", 0o600)
  try {
    const stat = await handle.stat()
    let moved = false
    try {
      await handle.writeFile(data)
      await handle.chmod(mode)
      await handle.sync()
      const written = await handle.stat()
      const original = await validate()
      await verifyFolder(folder)
      await regular(tmp, written)
      if (original) {
        await regular(target, original)
        await rename(tmp, target)
        moved = true
      } else {
        await link(tmp, target)
      }
    } finally {
      if (!moved) {
        const current = await lstat(tmp)
        if (!current.isFile() || !sameObject(current, stat)) {
          conflict()
        }
        await unlink(tmp)
      }
    }
  } finally {
    await handle.close()
  }
}

async function gitPaths(ctx: MobileContext, workspace: string) {
  const git = join(workspace, ".git")
  if (!(await lookup(git))?.isDirectory()) {
    throw new MobileError(-32017, "工作区不是普通 Git 仓库根目录, 请显式指定 paths")
  }
  await ctx.path(git, "directory")
  for (const name of ["index", "config", "HEAD", "commondir", "objects", "refs"]) {
    const file = join(git, name)
    if (await lookup(file)) {
      await ctx.path(file)
    }
  }
  // 只读索引中的文件名, 不执行过滤器、钩子或工作区配置的文件系统监视程序.
  const { stdout } = await promisify(execFile)(
    "timeout",
    [
      "-k",
      "5s",
      "10s",
      "git",
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=",
      "-c",
      "core.hooksPath=/dev/null",
      "ls-files",
      "--cached",
      "-z",
    ],
    {
      cwd: workspace,
      encoding: "buffer",
      maxBuffer: 2 * 1024 * 1024,
      signal: ctx.signal,
      env: {
        PATH: process.env.PATH,
        GIT_DIR: git,
        GIT_WORK_TREE: workspace,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    },
  ).catch((error) => {
    ctx.signal.throwIfAborted()
    if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" || error.code === 124 || error.code === 137) {
      throw new MobileError(-32013, "Git 清单过大或扫描超时, 请指定 paths")
    }
    throw new MobileError(-32017, "无法读取 Git 索引, 请指定 paths")
  })
  if (!isUtf8(stdout)) {
    throw new MobileError(-32017, "Git 清单包含非 UTF-8 路径")
  }
  return stdout.toString().split("\0").slice(0, -1)
}

async function current(ctx: MobileContext, workspace: string, path: string, folder: Folder, limit: number) {
  ctx.signal.throwIfAborted()
  const full = join(workspace, path)
  if (full === ctx.dataDir || full.startsWith(ctx.dataDir + sep) || (await ctx.path(full, "write")) !== full) {
    throw new MobileError(-32001, "目标未授权")
  }
  await verifyFolder(folder)
  const target = join(folder.fdPath, basename(full))
  const stat = await lookup(target)
  const data = stat ? await readBound(target, stat, limit, ctx.signal) : undefined
  // 即使同名目标不存在, 版本也绑定其原父目录, 不将先前确认套用到另一个目录上.
  const version = digest(
    JSON.stringify([
      full,
      folder.stat.dev,
      folder.stat.ino,
      stat && [stat.dev, stat.ino, stat.mode, fileVersion(stat)],
      data && digest(data),
    ]),
  )
  return { data, stat, version }
}

async function capture(ctx: MobileContext, workspace: string, scope: string, requested: unknown) {
  const paths = requested === undefined ? await gitPaths(ctx, workspace) : requested
  if (!Array.isArray(paths) || !paths.length || new Set(paths).size !== paths.length) {
    invalid()
  }
  if (paths.length > maxFiles) {
    throw new MobileError(-32013, "文件超过 512 个, 请缩小 paths 范围")
  }
  const files: Entry[] = []
  let remaining = maxBytes
  for (const path of paths.map(checkPath).sort()) {
    const full = join(workspace, path)
    await ctx.path(full, "read")
    const { data, stat } = await inFolder(dirname(full), (folder) => current(ctx, workspace, path, folder, remaining))
    if (!data || !stat) {
      throw new MobileError(-32004, "待保存的文件不存在")
    }
    remaining -= data.length
    files.push({ path, data: data.toString("base64"), executable: !!(stat.mode & 0o100) })
  }
  const raw = Buffer.from(JSON.stringify({ scope, files }))
  if (raw.length > maxBytes * 2) {
    throw new MobileError(-32013, "编码后的快照超出限额")
  }
  return raw
}

function describe(data: Buffer | undefined, preview: boolean) {
  if (!data) {
    return null
  }
  const text = preview && data.length <= 32768 && isUtf8(data) && !data.includes(0) ? data.toString() : undefined
  return { size: data.length, sha256: digest(data), text }
}

async function compare(
  ctx: MobileContext,
  workspace: string,
  source: Snapshot,
  other: Snapshot | undefined,
  path: unknown,
) {
  const base = new Map(source.files.map((entry) => [entry.path, entry]))
  const next = new Map(other?.files.map((entry) => [entry.path, entry]))
  const paths = path === undefined ? new Set([...base.keys(), ...next.keys()]) : [checkPath(path)]
  const files = []
  let remaining = maxBytes
  for (const name of paths) {
    ctx.signal.throwIfAborted()
    const a = base.get(name)
    const b = next.get(name)
    if (!a && !b) {
      throw new MobileError(-32004, "快照中没有该路径")
    }
    const full = join(workspace, name)
    const before = a && Buffer.from(a.data, "base64")
    let after: Buffer | undefined
    let version: string | undefined
    if (other) {
      after = b && Buffer.from(b.data, "base64")
    } else {
      // 父目录消失时可以比较, 但不能签发绑定父目录身份的恢复版本.
      const available = await ctx.path(full, "write").catch((error) => {
        if (error instanceof MobileError && error.code === -32004) return undefined
        throw error
      })
      if (available) {
        const live = await inFolder(dirname(full), (folder) => current(ctx, workspace, name, folder, remaining))
        after = live.data
        remaining -= after?.length ?? 0
        version = digest(source.id + live.version)
      }
    }
    const status = !before ? "added" : !after ? "deleted" : before.equals(after) ? "unchanged" : "modified"
    files.push({
      path: name,
      uri: toUri(full),
      status,
      version,
      before: describe(before, path !== undefined),
      after: describe(after, path !== undefined),
    })
  }
  return { files }
}

async function restore(ctx: MobileContext, workspace: string, source: Snapshot, files: unknown) {
  if (!Array.isArray(files) || !files.length || files.length > maxFiles) {
    invalid()
  }
  const selected = new Set<string>()
  const entries = files.map((file) => {
    const path = checkPath(file?.path)
    const entry = source.files.find((item) => item.path === path)
    if (!entry || selected.has(path) || typeof file.version !== "string" || !idPattern.test(file.version)) {
      invalid()
    }
    selected.add(path)
    return { entry, version: file.version as string, full: join(workspace, path) }
  })

  // 任何路径或版本不符时整批不动. 写入前再次检查, 避免先前的预检掩盖后续编辑.
  let remaining = maxBytes
  const plan = []
  for (const { entry, version, full } of entries) {
    await ctx.path(full, "write")
    const live = await inFolder(dirname(full), (folder) => current(ctx, workspace, entry.path, folder, remaining))
    if (digest(source.id + live.version) !== version) {
      conflict()
    }
    remaining -= live.data?.length ?? 0
    const mode = live.stat ? live.stat.mode & 0o777 : entry.executable ? 0o700 : 0o600
    plan.push({ entry, full, version, mode })
  }
  const restored: string[] = []
  for (const { entry, full, version, mode } of plan) {
    try {
      ctx.signal.throwIfAborted()
      await ctx.path(full, "write")
      await inFolder(dirname(full), async (folder) => {
        await publish(folder, basename(full), Buffer.from(entry.data, "base64"), mode, async () => {
          const live = await current(ctx, workspace, entry.path, folder, maxBytes)
          if (digest(source.id + live.version) !== version) {
            conflict()
          }
          ctx.signal.throwIfAborted()
          return live.stat
        })
      })
      restored.push(entry.path)
    } catch (error) {
      if (!restored.length) {
        throw error
      }
      throw new MobileError(-32009, "部分文件已恢复, 请重新比较", { restored, failed: entry.path })
    }
  }
  return { restored }
}

async function snapshots(ctx: MobileContext, params: Record<string, unknown>) {
  const { action, id, otherId } = params
  const workspace = await ctx.path(params.workspace, "directory")
  if (workspace.split(sep).some((part) => part.toLowerCase() === ".git")) {
    throw new MobileError(-32001, "不允许对 Git 元数据创建工作区快照")
  }
  const root = await lstat(workspace)
  const scope = digest(JSON.stringify([workspace, root.dev, root.ino]))
  const prefix = "snapshot-" + scope + "-"
  // 目录归属与快照内容都参与标识, 不接受任意版本表达式或外部存储路径.
  const name = (key: unknown) => {
    if (typeof key !== "string" || !idPattern.test(key)) {
      invalid()
    }
    return prefix + key + ".json"
  }
  if (action !== "list" && action !== "create") {
    name(id)
  }
  if (action === "create" && !(await lookup(ctx.dataDir))) {
    await inFolder(dirname(ctx.dataDir), (parent) => mkdir(join(parent.fdPath, basename(ctx.dataDir)), { mode: 0o700 }))
  }
  if (action === "list" && !(await lookup(ctx.dataDir))) {
    return { items: [] }
  }
  return inFolder(ctx.dataDir, async (store) => {
    const load = async (key: unknown) => {
      const path = join(store.fdPath, name(key))
      const stat = await lookup(path)
      if (!stat) {
        throw new MobileError(-32004, "工作区快照不存在")
      }
      const raw = await readBound(path, stat, maxBytes * 2, ctx.signal)
      if (digest(raw) !== key) {
        conflict()
      }
      const snapshot: Snapshot = { ...JSON.parse(raw.toString()), id: key }
      if (snapshot.scope !== scope || !Array.isArray(snapshot.files) || snapshot.files.length > maxFiles) {
        conflict()
      }
      for (const file of snapshot.files) {
        checkPath(file.path)
      }
      return { snapshot, stat, path }
    }
    if (action === "list" || action === "create") {
      const items = []
      for (const file of await readdir(store.fdPath)) {
        const key = file.slice(prefix.length, -5)
        if (!file.startsWith(prefix) || !file.endsWith(".json") || !idPattern.test(key)) {
          continue
        }
        const stat = await lookup(join(store.fdPath, file))
        if (stat?.isFile() && stat.nlink === 1) {
          items.push({ id: key, createdAt: stat.mtime.toISOString(), size: stat.size })
        }
      }
      if (action === "list") {
        return { items: items.sort((a, b) => b.createdAt.localeCompare(a.createdAt)) }
      }
      const raw = await capture(ctx, workspace, scope, params.paths)
      const key = digest(raw)
      if (items.some((item) => item.id === key)) {
        await load(key)
        return { id: key }
      }
      if (items.length >= maxSnapshots) {
        throw new MobileError(-32013, "工作区快照数量已达上限")
      }
      await publish(store, name(key), raw, 0o600, async () => {
        ctx.signal.throwIfAborted()
        if (!sameObject(root, await lstat(await ctx.path(workspace, "directory")))) {
          conflict()
        }
        return undefined
      })
      return { id: key }
    }
    const { snapshot, stat, path } = await load(id)
    if (action === "remove") {
      await verifyFolder(store)
      await regular(path, stat)
      ctx.signal.throwIfAborted()
      await unlink(path)
      return { id }
    }
    if (action === "restore") {
      return restore(ctx, workspace, snapshot, params.files)
    }
    return compare(
      ctx,
      workspace,
      snapshot,
      otherId === undefined ? undefined : (await load(otherId)).snapshot,
      params.path,
    )
  })
}

export async function mobileSnapshots(ctx: MobileContext, params: Record<string, unknown>) {
  const { action } = params
  const mutating = action === "create" || action === "restore" || action === "remove"
  if (mutating && params.confirm !== true) {
    throw new MobileError(-32001, "请确认快照操作")
  }
  // 防止将 files 误用作 paths 等请求退化成整个仓库的默认操作.
  const fields = new Map<string, string[]>([
    ["list", []],
    ["create", ["paths"]],
    ["compare", ["id", "otherId", "path"]],
    ["restore", ["id", "files"]],
    ["remove", ["id"]],
  ])
  const allowed = typeof action === "string" ? fields.get(action) : undefined
  if (
    !allowed ||
    Object.keys(params).some((field) => !["action", "workspace", "operationId", "confirm", ...allowed].includes(field))
  ) {
    invalid()
  }
  try {
    return await (mutating ? ctx.exclusive(() => snapshots(ctx, params)) : snapshots(ctx, params))
  } catch (error) {
    if (error instanceof MobileError || ctx.signal.aborted) {
      throw error
    }
    switch ((error as NodeJS.ErrnoException).code) {
      case "ENOENT":
        throw new MobileError(-32004, "目录或文件不存在")
      case "ENOSPC":
      case "EDQUOT":
        throw new MobileError(-32013, "快照存储空间不足")
      case "EEXIST":
        return conflict()
      case "EACCES":
      case "EPERM":
      case "ELOOP":
      case "ENOTDIR":
        throw new MobileError(-32001, "无法访问目标")
      default:
        throw error
    }
  }
}
