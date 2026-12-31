import { ChildProcess, spawn } from "child_process"
import { randomUUID } from "crypto"
import { constants, promises as fs, Stats } from "fs"
import * as path from "path"
import { fileVersion, mobileContext, MobileContext, MobileError, toUri } from "./mobileBoundary"

type Params = Record<string, unknown>
interface Task {
  taskId: string
  revision: string
  name: string
  kind: "task" | "service"
  cwd: string
  command: string
  args: string[]
  timeoutSeconds: number
  artifacts: string[]
}

interface Run extends Pick<Task, "taskId" | "revision" | "name" | "kind" | "cwd"> {
  runId: string
  sessionUri?: string
  startedAt: number
  finishedAt?: number
  state: "running" | "stopping" | "stopped" | "succeeded" | "failed" | "timedOut" | "interrupted"
  exitCode: number | null
  signal: NodeJS.Signals | null
  artifacts: string[]
  log: string
  offset: number
}

interface Snapshot {
  tasks: Task[]
  runs: Run[]
}

interface Live {
  dir: string
  run: Run
  child: ChildProcess
  finished: Promise<void>
}

// 只有本进程直接启动的任务有可停止的句柄. 不从持久化记录恢复 PID.
const active = new Map<string, Live>()
export function runningBuilds(): number {
  return active.size
}

function check(ok: unknown, code: number, message: string): asserts ok {
  if (!ok) throw new MobileError(code, message)
}

function text(value: unknown, max: number): string {
  check(
    typeof value === "string" && value.trim() && value.length <= max && !value.includes("\0"),
    -32602,
    "字符串参数无效",
  )
  return value
}

function integer(value: unknown, min: number, max: number): number {
  check(
    typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max,
    -32602,
    "数值参数越界",
  )
  return value
}

function sameFile(a: Stats, b: Stats): boolean {
  return fileVersion(a) === fileVersion(b)
}

async function inspect(file: string) {
  try {
    return await fs.lstat(file)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw err
  }
}

async function read(file: string, expected: Stats, limit: number, target = file): Promise<unknown> {
  check(expected.isFile() && expected.nlink === 1, -32001, "只允许独立的普通文件")
  const fd = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    check(
      sameFile(expected, await fd.stat()) && (await fs.realpath("/proc/self/fd/" + fd.fd)) === target,
      -32009,
      "文件已变化",
    )
    check(expected.size <= limit, -32013, "文件超出大小限制")
    const data = Buffer.alloc(expected.size)
    let pos = 0
    while (pos < data.length) {
      const { bytesRead } = await fd.read(data, pos, data.length - pos, pos)
      check(bytesRead, -32009, "文件已变化")
      pos += bytesRead
    }
    check(sameFile(expected, await fd.stat()), -32009, "文件已变化")
    try {
      return JSON.parse(data.toString("utf8"))
    } catch {
      throw new MobileError(-32009, "JSON 文件损坏")
    }
  } finally {
    await fd.close()
  }
}

// 同一进程串行提交短快照. 锁内不等待任务退出, 也不把任务排队执行.
let writing = Promise.resolve()
function transaction<T>(
  dir: string,
  work: (state: Snapshot, commit: () => Promise<void>) => Promise<T>,
  create = false,
): Promise<T> {
  const result = writing.then(async () => {
    check(path.isAbsolute(dir) && path.resolve(dir) !== "/", -32001, "无效的构建数据目录")
    if (!(await inspect(dir))) {
      if (!create)
        return work({ tasks: [], runs: [] }, async () => {
          throw new MobileError(-32009, "构建记录已变化")
        })
      const parentDir = path.dirname(dir)
      check((await fs.realpath(parentDir)) === parentDir && path.resolve(dir) === dir, -32001, "无效的构建数据父目录")
      const base = await fs.open(parentDir, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const bound = "/proc/self/fd/" + base.fd
        check((await fs.realpath(bound)) === parentDir, -32009, "构建数据父目录已变化")
        await fs.mkdir(path.join(bound, path.basename(dir)), { mode: 0o700 }).catch((error) => {
          if (error.code !== "EEXIST") throw error
        })
      } finally {
        await base.close()
      }
    }
    check((await fs.realpath(dir)) === dir, -32001, "构建数据目录不允许符号链接")
    const parent = await fs.open(dir, constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY)
    try {
      // 固定父目录, 名称不含任何客户端输入. 旧文件被替换或损坏时不覆盖.
      const root = "/proc/self/fd/" + parent.fd
      check((await fs.realpath(root)) === dir, -32009, "构建数据目录已变化")
      const file = path.join(root, "mobile-build.json")
      const original = await inspect(file)
      const state = original
        ? ((await read(file, original, 24 * 1024 * 1024, path.join(dir, "mobile-build.json"))) as Snapshot)
        : { tasks: [], runs: [] }
      check(
        Array.isArray(state?.tasks) &&
          Array.isArray(state.runs) &&
          state.tasks.every(
            (t) =>
              typeof t?.taskId === "string" &&
              typeof t.revision === "string" &&
              typeof t.name === "string" &&
              typeof t.command === "string" &&
              t.command.length > 0 &&
              !t.command.includes("\0") &&
              typeof t.cwd === "string" &&
              (t.kind === "task" || t.kind === "service") &&
              Number.isSafeInteger(t.timeoutSeconds) &&
              t.timeoutSeconds > 0 &&
              t.timeoutSeconds <= 86400 &&
              Array.isArray(t.args) &&
              t.args.every((a) => typeof a === "string" && !a.includes("\0")) &&
              Array.isArray(t.artifacts) &&
              t.artifacts.every((a) => typeof a === "string"),
          ) &&
          state.runs.every(
            (r) =>
              typeof r?.runId === "string" &&
              typeof r.taskId === "string" &&
              typeof r.log === "string" &&
              Number.isSafeInteger(r.offset) &&
              Number.isSafeInteger(r.startedAt) &&
              Array.isArray(r.artifacts),
          ),
        -32009,
        "构建记录损坏",
      )
      const commit = async () => {
        const data = JSON.stringify(state)
        check(Buffer.byteLength(data) <= 24 * 1024 * 1024, -32013, "构建存储超限")
        const temp = file + "." + randomUUID()
        const next = await fs.open(temp, "wx", 0o600)
        try {
          await next.writeFile(data)
          await next.sync()
          const source = await fs.lstat(temp)
          const current = await inspect(file)
          check(
            (await fs.realpath(root)) === dir &&
              source.isFile() &&
              source.nlink === 1 &&
              sameFile(source, await next.stat()) &&
              (original ? current && sameFile(original, current) : !current),
            -32009,
            "构建记录已变化",
          )
          if (original) {
            await fs.rename(temp, file)
          } else {
            // 首次发布也不能覆盖并发创建的文件.
            await fs.link(temp, file)
            const linked = await fs.lstat(temp)
            check(
              (await fs.realpath(root)) === dir &&
                linked.isFile() &&
                linked.nlink === 2 &&
                sameFile(linked, await next.stat()),
              -32009,
              "创建构建存储冲突",
            )
            await fs.unlink(temp)
          }
        } catch (err) {
          const info = await inspect(temp)
          if (
            info?.isFile() &&
            info.nlink === 1 &&
            sameFile(info, await next.stat()) &&
            (await fs.realpath(root)) === dir
          )
            await fs.unlink(temp)
          throw err
        } finally {
          await next.close()
        }
      }
      return await work(state, commit)
    } finally {
      await parent.close()
    }
  })
  writing = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

// 只发现脚本, 不运行包管理器、生命周期钩子或解释 VS Code 任务变量.
async function discover(ctx: MobileContext, params: Params) {
  const cwd = await ctx.path(params.cwd, "directory")
  const file = await ctx.path(path.join(cwd, "package.json"), "read")
  const pkg = (await read(file, await fs.lstat(file), 512 * 1024)) as {
    packageManager?: string
    scripts?: Record<string, unknown>
  }
  const manager = typeof pkg?.packageManager === "string" ? pkg.packageManager.split("@")[0] : ""
  const command = ["npm", "pnpm", "yarn", "bun"].includes(manager) ? manager : "npm"
  const scripts = Object.entries(pkg?.scripts ?? {}).filter(
    ([key, script]) => /^[\w][\w:./-]{0,127}$/.test(key) && typeof script === "string",
  )
  check(scripts.length <= 128, -32013, "项目脚本过多")
  return { cwd: toUri(cwd), scripts: scripts.map(([name, script]) => ({ name, command, args: ["run", name], script })) }
}

async function definition(ctx: MobileContext, p: Params, taskId: string): Promise<Task> {
  const { kind = "task", args = [], artifacts = [] } = p
  check(kind === "task" || kind === "service", -32602, "任务类型无效")
  check(
    Array.isArray(args) &&
      args.length <= 64 &&
      args.every((a) => typeof a === "string" && !a.includes("\0")) &&
      JSON.stringify(args).length <= 8192,
    -32602,
    "任务参数无效",
  )
  check(Array.isArray(artifacts) && artifacts.length <= 16, -32602, "产物路径无效")
  const cwd = toUri(await ctx.path(p.cwd, "directory"))
  const files = await Promise.all(artifacts.map(async (file) => toUri(await ctx.path(file, "write"))))
  const task = {
    taskId,
    revision: randomUUID(),
    name: text(p.name, 128),
    kind,
    cwd,
    command: text(p.command, 1024),
    args,
    timeoutSeconds: integer(
      p.timeoutSeconds === undefined ? (kind === "service" ? 86400 : 1800) : p.timeoutSeconds,
      1,
      86400,
    ),
    artifacts: [...new Set(files)],
  } satisfies Task
  check(Buffer.byteLength(JSON.stringify(task)) <= 32768, -32013, "任务定义过大")
  return task
}

function summary(run: Run) {
  const { log, offset, ...info } = run
  return {
    ...info,
    durationMs: run.state === "interrupted" ? null : Math.max(0, (run.finishedAt ?? Date.now()) - run.startedAt),
  }
}

function logs(run: Run, p: Params) {
  const end = run.offset + run.log.length
  const requested = integer(p.offset === undefined ? 0 : p.offset, 0, Number.MAX_SAFE_INTEGER)
  check(requested <= end, -32009, "日志游标超出范围")
  const offset = Math.max(requested, run.offset)
  const start = offset - run.offset
  let next = Math.min(start + 16384, run.log.length)
  if (next < run.log.length && /[\uD800-\uDBFF]/.test(run.log[next - 1])) next -= 1
  return {
    runId: run.runId,
    offset,
    nextOffset: run.offset + next,
    text: run.log.slice(start, next),
    truncated: requested < offset,
    done: run.state !== "running" && run.state !== "stopping" && next === run.log.length,
  }
}

function append(run: Run, data: string) {
  run.log += data
  if (run.log.length > 65536) {
    let cut = run.log.length - 65536
    if (/[\uDC00-\uDFFF]/.test(run.log[cut])) cut += 1
    run.log = run.log.slice(cut)
    run.offset += cut
  }
}

async function changedFiles(ctx: MobileContext, files: Map<string, Stats | undefined>): Promise<string[]> {
  const urls: string[] = []
  for (const [file, before] of files) {
    try {
      const after = await inspect(await ctx.path(file, "read"))
      if (
        after?.isFile() &&
        after.nlink === 1 &&
        (await fs.realpath(file)) === file &&
        (!before || !sameFile(before, after))
      )
        urls.push(toUri(file))
    } catch {
      // 无法复核的产物不登记. 任务的退出状态仍按子进程报告.
    }
  }
  return urls
}

// 此处只接收已经确认并重新校验过的定义. timeout 管理进程组和宽限时间, 与客户端的请求信号无关.
function launch(ctx: MobileContext, task: Task, run: Run, cwd: string, files: Map<string, Stats | undefined>) {
  const dir = ctx.dataDir
  const env: NodeJS.ProcessEnv = {}
  for (const key of ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TMPDIR", "SHELL"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  const child = spawn("/usr/bin/timeout", ["-k", "5s", "--", task.timeoutSeconds + "s", task.command, ...task.args], {
    cwd,
    env,
    detached: true,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  })
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8")
    stream.on("data", (data: string) => append(run, data))
    stream.on("error", () => append(run, "\n读取构建日志失败\n"))
  }
  child.once("error", () => append(run, "\n构建进程启动或控制失败\n"))
  // 脚本后台派生的进程可能继续持有管道. 不让这些描述符无限拖住停止或重启.
  child.once("exit", () => {
    const drain = setTimeout(() => {
      child.stdout.destroy()
      child.stderr.destroy()
    }, 1000)
    child.once("close", () => clearTimeout(drain))
  })
  const finished = new Promise<void>((resolve, reject) => {
    child.once("close", (code, signal) => {
      const finishedAt = Date.now()
      transaction(dir, async (state, commit) => {
        const index = state.runs.findIndex((r) => r.runId === run.runId)
        check(index !== -1, -32009, "运行记录已变化")
        // 终态、产物和活动计数在同一临界区发布. 不能先让查询看到 finishedAt.
        const timedOut =
          (code === 124 || signal === "SIGKILL") && finishedAt - run.startedAt >= task.timeoutSeconds * 1000
        state.runs[index] = {
          ...run,
          artifacts: await changedFiles(ctx, files),
          finishedAt,
          exitCode: code,
          signal,
          state: run.state === "stopping" ? "stopped" : timedOut ? "timedOut" : code === 0 ? "succeeded" : "failed",
        }
        await commit()
        active.delete(run.runId)
      }).then(resolve, reject)
    })
  })
  active.set(run.runId, { dir, run, child, finished })
  finished.catch(() => {
    active.delete(run.runId)
    console.error("构建结果保存失败:", run.runId)
  })
}

async function start(ctx: MobileContext, state: Snapshot, commit: () => Promise<void>, task: Task, source: unknown) {
  const sessionUri = source === undefined ? undefined : text(source, 2048)
  check(!sessionUri || /^[a-z][a-z0-9+.-]*:[^\s]+$/i.test(sessionUri), -32602, "会话 URI 无效")
  const duplicate = state.tasks.some(
    (t) =>
      t.cwd === task.cwd &&
      t.command === task.command &&
      JSON.stringify(t.args) === JSON.stringify(task.args) &&
      state.runs.some((r) => r.taskId === t.taskId && active.has(r.runId)),
  )
  check(!duplicate, -32009, "该任务或相同命令正在运行")
  check(active.size < 4, -32013, "同时运行的任务已达上限")
  const files = new Map<string, Stats | undefined>()
  for (const uri of task.artifacts) {
    const file = await ctx.path(uri, "write")
    files.set(file, await inspect(file))
  }
  const cwd = await ctx.path(task.cwd, "directory")
  const { taskId, name, revision, kind } = task
  const run: Run = {
    taskId,
    name,
    revision,
    kind,
    cwd: task.cwd,
    runId: randomUUID(),
    sessionUri,
    state: "running",
    startedAt: Date.now(),
    exitCode: null,
    signal: null,
    artifacts: [],
    log: "",
    offset: 0,
  }
  // 先落盘再执行, 保留活跃项. 服务进程重启后只报告中断, 不擅自重放.
  state.runs.unshift(run)
  if (state.runs.length > 40) {
    const oldest = [...state.runs].reverse().find((r) => !active.has(r.runId))!
    state.runs.splice(state.runs.indexOf(oldest), 1)
  }
  const folder = await fs.open(cwd, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const bound = "/proc/self/fd/" + folder.fd
    check((await fs.realpath(bound)) === cwd, -32009, "构建工作目录已变化")
    await commit()
    // 落盘期间目录可能被移走或替换. 断线不撤销已确认的任务, 但启动前必须重新验证路径和目录句柄.
    const background = backgroundContext(ctx)
    const current = await fs.lstat(await background.path(cwd, "directory"))
    const held = await folder.stat()
    check(
      current.dev === held.dev && current.ino === held.ino && (await fs.realpath(bound)) === cwd,
      -32009,
      "构建工作目录已变化",
    )
    launch(background, task, run, bound, files)
  } finally {
    await folder.close()
  }
  return summary(run)
}

function backgroundContext(ctx: MobileContext) {
  return mobileContext(ctx.dataDir, new AbortController().signal, ctx.proxy, [...ctx.roots])
}

function current(dir: string, run: Run): Run {
  const live = active.get(run.runId)
  if (live?.dir === dir) return live.run
  return run.state === "running" ? { ...run, state: "interrupted" } : run
}

// 不接受启动时覆盖命令、按 PID 操作等与已确认目标不一致的字段.
const fields = new Map<string, string[]>([
  ["list", []],
  ["discover", ["cwd"]],
  ["save", ["taskId", "revision", "name", "kind", "cwd", "command", "args", "timeoutSeconds", "artifacts"]],
  ["remove", ["taskId", "revision"]],
  ["start", ["taskId", "revision", "sessionUri"]],
  ["stop", ["runId"]],
  ["restart", ["runId"]],
  ["rerun", ["runId", "sessionUri"]],
  ["status", ["runId"]],
  ["history", ["taskId", "sessionUri"]],
  ["events", ["cursor"]],
  ["logs", ["runId", "offset"]],
])

export async function mobileBuild(ctx: MobileContext, p: Params): Promise<unknown> {
  const action = p.action
  check(process.platform === "linux", -32017, "构建服务需要 Linux")
  check(typeof action === "string", -32602, "需要构建操作")
  const allowed = fields.get(action)
  check(
    allowed &&
      Object.keys(p).every(
        (key) => key === "action" || key === "confirm" || key === "operationId" || allowed.includes(key),
      ),
    -32602,
    "构建操作或字段无效",
  )
  if (action === "discover") return discover(ctx, p)
  if (["save", "remove", "start", "stop", "rerun", "restart"].includes(action)) {
    check(p.confirm === true, -32001, "请明确确认操作")
  }
  // 日志轮询不反复解析整份历史. 终态提交前继续返回活动记录.
  if (action === "status" || action === "logs") {
    const live = active.get(text(p.runId, 64))
    if (live?.dir === ctx.dataDir) return action === "status" ? summary(live.run) : logs(live.run, p)
  }
  // 重启仅针对正在运行的已注册服务. 等待旧进程退出后再按原版本重跑.
  let restart: Live | undefined
  const result = await transaction(
    ctx.dataDir,
    async (state, commit) => {
      const runs = state.runs.map((run) => current(ctx.dataDir, run))
      if (action === "list")
        return { tasks: state.tasks, active: runs.filter((run) => active.has(run.runId)).map(summary) }
      if (action === "events") {
        // 游标只记录上次可见的终态运行 ID. 任务可以乱序结束, 不能仅用最后一次启动时间.
        const previous = p.cursor
        check(
          previous === undefined ||
            (Array.isArray(previous) &&
              previous.length <= 40 &&
              previous.every((id) => typeof id === "string" && /^build:[0-9a-f-]{36}$/.test(id))),
          -32602,
          "构建游标无效",
        )
        const done = runs.filter((r) => r.state !== "running" && r.state !== "stopping")
        const cursor = done.map((r) => "build:" + r.runId)
        const upserts = done.flatMap((r, index) =>
          previous?.includes(cursor[index])
            ? []
            : [{ ...summary(r), id: cursor[index], kind: "build", at: r.finishedAt }],
        )
        return {
          kind: previous ? "delta" : "snapshot",
          cursor,
          upserts,
          removed: previous?.filter((id) => !cursor.includes(id)) ?? [],
        }
      }
      if (action === "history") {
        if (p.taskId !== undefined) text(p.taskId, 64)
        if (p.sessionUri !== undefined) text(p.sessionUri, 2048)
        const filtered = runs.filter(
          (r) =>
            (p.taskId === undefined || r.taskId === p.taskId) &&
            (p.sessionUri === undefined || r.sessionUri === p.sessionUri),
        )
        return { runs: filtered.map(summary) }
      }
      if (action === "save" || action === "remove" || action === "start") {
        const id = text(p.taskId, 64)
        check(/^[a-zA-Z0-9][\w.-]*$/.test(id), -32602, "任务标识无效")
        const task = state.tasks.find((t) => t.taskId === id)
        check(task || action === "save", -32004, "找不到任务")
        check(p.revision === task?.revision, -32009, "任务版本已变化")
        check(!runs.some((r) => r.taskId === id && active.has(r.runId)), -32009, "任务仍在运行")
        if (action === "start" && task) return start(ctx, state, commit, task, p.sessionUri)
        if (task) state.tasks.splice(state.tasks.indexOf(task), 1)
        if (action === "remove") {
          await commit()
          return { removed: id }
        }
        check(state.tasks.length < 64, -32013, "已达任务数量上限")
        const saved = await definition(ctx, p, id)
        state.tasks.push(saved)
        await commit()
        return saved
      }
      const id = text(p.runId, 64)
      const run = runs.find((r) => r.runId === id)
      check(run, -32004, "找不到运行记录")
      if (action === "status") return summary(run)
      if (action === "logs") return logs(run, p)
      if (action === "rerun") {
        const task = state.tasks.find((t) => t.taskId === run.taskId)
        check(task, -32004, "找不到任务")
        check(task.revision === run.revision && !active.has(id), -32009, "任务已变化或仍在运行")
        return start(ctx, state, commit, task, p.sessionUri === undefined ? run.sessionUri : p.sessionUri)
      }
      check(action === "stop" || action === "restart", -32602, "未知进程操作")
      const live = active.get(id)
      check(live && live.dir === ctx.dataDir && run.state === "running", -32009, "该运行已结束或正在停止")
      if (action === "restart") {
        check(run.kind === "service", -32017, "仅已注册服务支持重启")
        restart = live
      }
      check(live.child.kill("SIGTERM"), -32009, "进程已退出")
      run.state = "stopping"
      return summary(run)
    },
    action === "save",
  )
  if (restart) {
    await restart.finished
    // 已确认的重启不因原请求断线中断. 新进程沿用原根目录并重新执行路径检查.
    return mobileBuild(backgroundContext(ctx), { action: "rerun", confirm: p.confirm, runId: restart.run.runId })
  }
  return result
}
