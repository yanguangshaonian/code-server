import { isUtf8 } from "buffer"
import { execFile } from "child_process"
import { createHash } from "crypto"
import { constants, Dirent, Stats } from "fs"
import { FileHandle, lstat, open, opendir, realpath } from "fs/promises"
import { join, relative } from "path"
import { promisify } from "util"
import { vsRootPath } from "../constants"
import { fileVersion, MobileContext, MobileError, toUri } from "./mobileBoundary"

const maxFileBytes = 2 * 1024 * 1024
const batchBytes = 2 * 1024 * 1024
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const run = promisify(execFile)
const rg = join(vsRootPath, "node_modules/@vscode/ripgrep-universal/bin", process.platform + "-" + process.arch, "rg")

interface Candidate {
  path: string
  bound: string
  stat: Stats
  key: string
}

interface Position {
  line: number
  character: number
}

interface Item {
  uri: string
  relativePath: string
  reference: {
    type: "resource"
    uri: string
    label: string
    displayKind: "document" | "selection"
    selection?: { range: { start: Position; end: Position } }
  }
  lineNumber?: number
  column?: number
  context?: { lineNumber: number; startColumn: number; lineLength: number; text: string; truncated: boolean }[]
}

function cancelled(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new MobileError(-32800, "文件搜索已取消")
  }
}

function integer(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) {
    return fallback
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new MobileError(-32602, "分页或上下文行数无效")
  }
  return value
}

function options(params: Record<string, unknown>) {
  const { action, query, caseSensitive = false, extensions = [], cursor } = params
  const fields = ["action", "directory", "query", "caseSensitive", "extensions", "limit", "cursor"]
  if (action === "text") {
    fields.push("contextLines")
  }
  if (
    (action !== "files" && action !== "text") ||
    Object.keys(params).some((key) => !fields.includes(key)) ||
    typeof query !== "string" ||
    !query ||
    query.length > 256 ||
    /[\r\n\0]/.test(query) ||
    typeof caseSensitive !== "boolean" ||
    !Array.isArray(extensions) ||
    extensions.length > 32 ||
    extensions.some(
      (ext) =>
        typeof ext !== "string" || ext.length > 64 || !/^\.?[\p{L}\p{N}_+#-]+(?:\.[\p{L}\p{N}_+#-]+)*$/u.test(ext),
    ) ||
    (cursor !== undefined && (typeof cursor !== "string" || !/^[\w-]{43}:\d{1,7}$/.test(cursor)))
  ) {
    throw new MobileError(-32602, "文件搜索参数无效")
  }
  const suffixes = Array.from(
    new Set(extensions.map((ext: string) => "." + ext.replace(/^\./, "").toLowerCase())),
  ).sort()
  return {
    action,
    query,
    caseSensitive,
    suffixes,
    cursor,
    limit: integer(params.limit, 30, 1, 100),
    contextLines: integer(params.contextLines, 1, 0, 3),
  }
}

function descriptor(handle: FileHandle): string {
  return "/proc/self/fd/" + handle.fd
}

// 所有子项通过已打开的父目录定位. 再次比对真实路径和对象身份, 不用校验前的路径重新打开内容.
async function checkedOpen(path: string, bound: string, expected: Stats): Promise<FileHandle> {
  const handle = await open(bound, readFlags | (expected.isDirectory() ? constants.O_DIRECTORY : 0))
  try {
    const stat = await handle.stat()
    if (
      fileVersion(stat) !== fileVersion(expected) ||
      stat.isDirectory() !== expected.isDirectory() ||
      stat.isFile() !== expected.isFile() ||
      (await realpath(descriptor(handle))) !== path
    ) {
      throw new MobileError(-32009, "搜索目标已变化, 请重新搜索")
    }
    return handle
  } catch (error) {
    await handle.close()
    throw error
  }
}

// 不把目录、通配符或忽略文件交给子进程. 每次只打开当前目录链, 按文件名排序后深度优先遍历.
async function* candidates(
  ctx: MobileContext,
  root: string,
  opts: ReturnType<typeof options>,
): AsyncGenerator<Candidate> {
  const scope = JSON.stringify([root, opts.action, opts.query, opts.caseSensitive, opts.suffixes, opts.contextLines])
  const needle = opts.caseSensitive ? opts.query : opts.query.toLowerCase()
  let visited = 0
  async function* walk(path: string, bound: string, info: Stats, depth: number): AsyncGenerator<Candidate> {
    cancelled(ctx.signal)
    if (depth > 64) {
      throw new MobileError(-32013, "目录层级过深, 请缩小搜索范围")
    }
    const parent = await checkedOpen(path, bound, info)
    try {
      const entries: Dirent[] = []
      for await (const entry of await opendir(descriptor(parent))) {
        cancelled(ctx.signal)
        visited += 1
        if (visited > 100000) {
          throw new MobileError(-32013, "目录项过多, 请缩小搜索范围")
        }
        if (entry.isDirectory() ? ![".git", "node_modules"].includes(entry.name) : entry.isFile()) {
          entries.push(entry)
        }
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      for (const entry of entries) {
        cancelled(ctx.signal)
        const name = entry.name
        if (
          entry.isFile() &&
          ((opts.suffixes.length && !opts.suffixes.some((ext) => name.toLowerCase().endsWith(ext))) ||
            (opts.action === "files" && !(opts.caseSensitive ? name : name.toLowerCase()).includes(needle)))
        ) {
          continue
        }
        const full = join(path, name)
        const child = join(descriptor(parent), name)
        const stat = await lstat(child)
        if (stat.dev !== info.dev || stat.isSymbolicLink()) {
          continue
        }
        if (entry.isDirectory() && stat.isDirectory()) {
          await ctx.path(full, "directory")
          yield* walk(full, child, stat, depth + 1)
        } else if (entry.isFile() && stat.isFile() && stat.nlink === 1) {
          await ctx.path(full, "read")
          // 游标只作匹配, 永远不把客户端提交的游标解释成文件名.
          const key = createHash("sha256")
            .update(JSON.stringify([scope, full, fileVersion(stat)]))
            .digest("base64url")
          yield { path: full, bound: child, stat, key }
        }
      }
    } finally {
      await parent.close()
    }
  }
  const info = await lstat(root)
  if (!info.isDirectory()) {
    throw new MobileError(-32001, "搜索范围不是目录")
  }
  yield* walk(root, root, info, 0)
}

async function textLines(file: Candidate, signal: AbortSignal): Promise<string[] | undefined> {
  if (file.stat.size > maxFileBytes) {
    return undefined
  }
  const handle = await checkedOpen(file.path, file.bound, file.stat)
  try {
    // 固定读取上限, 并发增长的文件不扩充本次缓冲区.
    const bytes = Buffer.alloc(file.stat.size)
    let offset = 0
    while (offset < bytes.length) {
      cancelled(signal)
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) {
        break
      }
      offset += bytesRead
    }
    if (offset !== bytes.length || fileVersion(await handle.stat()) !== fileVersion(file.stat)) {
      throw new MobileError(-32009, "文件在搜索期间发生变化")
    }
    if (bytes.includes(0) || !isUtf8(bytes)) {
      return undefined
    }
    const lines = bytes
      .toString("utf8")
      .replace(/^\uFEFF/, "")
      .split(/\r\n?|\n/, 100001)
    return lines.length > 100000 ? undefined : lines
  } finally {
    await handle.close()
  }
}

interface BatchFile {
  file: Candidate
  lines: string[]
  start: number
}

// 同 VS Code 一样使用内置 ripgrep. 只搜索拼好的有限标准输入, 避免 rg 自行读取配置、链接或设备.
async function matches(batch: BatchFile[], opts: ReturnType<typeof options>, limit: number, signal: AbortSignal) {
  const input = batch.map(({ lines, start }) => lines.slice(start).join("\n")).join("\n")
  const args = [
    "--no-config",
    "--fixed-strings",
    "--no-filename",
    "--no-heading",
    "--color=never",
    "--line-number",
    "--column",
    "--max-columns=1",
    "--max-count=" + limit,
    opts.caseSensitive ? "--case-sensitive" : "--ignore-case",
    "--regexp=" + opts.query,
    "--",
    "-",
  ]
  for (const binary of [rg, "/usr/bin/rg"]) {
    cancelled(signal)
    try {
      const child = run(binary, args, { signal, timeout: 10000, maxBuffer: 65536, env: {} })
      // 达到匹配上限后 rg 可以先关闭输入管道.
      child.child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") {
          child.child.kill()
        }
      })
      child.child.stdin?.end(input)
      const { stdout } = await child
      return Array.from(stdout.matchAll(/^(\d+):(\d+):/gm), (match) => ({
        line: Number(match[1]),
        byte: Number(match[2]),
      }))
    } catch (error) {
      cancelled(signal)
      const code = (error as { code?: number | string }).code
      if (code === 1) {
        return []
      }
      if (code !== "ENOENT") {
        throw new MobileError(-32013, "搜索进程失败或超时, 请缩小范围")
      }
    }
  }
  throw new MobileError(-32017, "无法使用 ripgrep")
}

function context(lines: string[], index: number, column: number, radius: number) {
  const result: NonNullable<Item["context"]> = []
  for (let i = Math.max(0, index - radius); i <= Math.min(lines.length - 1, index + radius); i += 1) {
    const line = lines[i]
    let start = i === index ? Math.max(0, column - 81) : 0
    if (start && /[\uDC00-\uDFFF]/.test(line[start])) {
      start -= 1
    }
    let end = Math.min(line.length, start + 384)
    if (end < line.length && /[\uDC00-\uDFFF]/.test(line[end])) {
      end -= 1
    }
    result.push({
      lineNumber: i + 1,
      startColumn: start + 1,
      lineLength: line.length,
      text: line.slice(start, end),
      truncated: start > 0 || end < line.length,
    })
  }
  return result
}

export async function mobileSearch(ctx: MobileContext, params: Record<string, unknown>) {
  cancelled(ctx.signal)
  const opts = options(params)
  const root = await ctx.path(params.directory, "directory").catch((error) => {
    cancelled(ctx.signal)
    throw error
  })
  if (process.platform !== "linux") {
    throw new MobileError(-32017, "当前平台不支持安全的目录搜索")
  }
  const items: Item[] = []
  const batch: BatchFile[] = []
  let bytes = 0
  let rows = 0
  let scanned = 0
  let skipped = 0
  let last = ""
  let resume = opts.cursor
  const add = (file: Candidate, hit?: { lines: string[]; index: number; column: number }) => {
    const uri = toUri(file.path)
    const relativePath = relative(root, file.path)
    const reference: Item["reference"] = { type: "resource", uri, label: relativePath, displayKind: "document" }
    const item: Item = { uri, relativePath, reference }
    if (hit) {
      // AHP 的 selection 是文件内从零起算的半开范围. range 直接放在附件上则会指向消息正文.
      const { lines, index, column } = hit
      item.lineNumber = index + 1
      item.column = column
      item.context = context(lines, index, column, opts.contextLines)
      reference.label += ":" + item.lineNumber
      reference.displayKind = "selection"
      reference.selection = {
        range: { start: { line: index, character: 0 }, end: { line: index, character: lines[index].length } },
      }
    }
    items.push(item)
    last = file.key + ":" + (item.lineNumber ?? 0)
  }
  // 多取一条判定末页. 行号只在本批次中累加, 返回时还原为源文件坐标.
  const flush = async () => {
    if (!batch.length) {
      return false
    }
    const hits = await matches(batch, opts, opts.limit - items.length + 1, ctx.signal)
    cancelled(ctx.signal)
    let row = 0
    let offset = 0
    for (const hit of hits) {
      if (items.length === opts.limit) {
        return true
      }
      while (hit.line > offset + batch[row].lines.length - batch[row].start) {
        offset += batch[row].lines.length - batch[row].start
        row += 1
      }
      const { file, lines, start } = batch[row]
      const index = start + hit.line - offset - 1
      // ripgrep 列号以字节计, 工作台和移动端编辑器使用 UTF-16 列.
      const column =
        Buffer.from(lines[index])
          .subarray(0, hit.byte - 1)
          .toString().length + 1
      add(file, { lines, index, column })
    }
    batch.length = 0
    bytes = 0
    rows = 0
    return false
  }
  let budget = 0
  let checkpoint = ""
  const page = (nextCursor?: string) => {
    cancelled(ctx.signal)
    return { items, scanned, skipped, nextCursor }
  }
  try {
    for await (const file of candidates(ctx, root, opts)) {
      cancelled(ctx.signal)
      let start = 0
      if (resume) {
        if (!resume.startsWith(file.key + ":")) {
          continue
        }
        start = Number(resume.split(":")[1])
        resume = undefined
        if (!start) {
          continue
        }
      }
      if (opts.action === "files") {
        if (items.length === opts.limit) {
          return page(last)
        }
        scanned += 1
        add(file)
        continue
      }
      // 跳过的二进制文件也已读取, 同样占用本页预算.
      const cost = file.stat.size > maxFileBytes ? 0 : file.stat.size
      if (scanned >= 4096 || budget + cost > 32 * 1024 * 1024) {
        return page((await flush()) ? last : checkpoint)
      }
      scanned += 1
      budget += cost
      checkpoint = file.key + ":0"
      const lines = await textLines(file, ctx.signal)
      if (!lines) {
        skipped += 1
        continue
      }
      if (start >= lines.length) {
        continue
      }
      batch.push({ file, lines, start })
      bytes += file.stat.size
      rows += lines.length
      if ((batch.length >= 128 || bytes >= batchBytes || rows >= 100000) && (await flush())) {
        return page(last)
      }
    }
    cancelled(ctx.signal)
    if (resume) {
      throw new MobileError(-32009, "搜索游标已失效, 请从第一页重新搜索")
    }
    return page((await flush()) ? last : undefined)
  } catch (error) {
    cancelled(ctx.signal)
    if (error instanceof MobileError) {
      throw error
    }
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") {
      throw new MobileError(-32009, "搜索路径已变化, 请重新搜索")
    }
    throw new MobileError(-32001, "无法读取搜索范围")
  }
}
