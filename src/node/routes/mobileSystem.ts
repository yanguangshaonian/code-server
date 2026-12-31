import { execFile, spawn } from "child_process"
import { createHmac, randomBytes } from "crypto"
import { constants } from "fs"
import * as fs from "fs/promises"
import * as path from "path"
import { setTimeout as delay } from "timers/promises"
import { promisify } from "util"
import { MobileContext, MobileError, toUri, within } from "./mobileBoundary"

// 仅本次服务生命周期内的项目进程可复核. 调用方不必接触命令行或猜测进程启动时刻.
const identityKey = randomBytes(32)
const run = promisify(execFile)
const python = "/usr/bin/python3"
const cgroupRoot = "/sys/fs/cgroup"

// 只读当前命名空间中可见的数据. 缺少控制器时不能用 os.totalmem() 或宿主负载冒充容器值.
async function optional(file: string): Promise<string | undefined> {
  return fs.readFile(file, "utf8").catch(() => undefined)
}

function counter(value?: string): number | null {
  return value && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null
}

async function resources(signal: AbortSignal) {
  const group = (await optional("/proc/self/cgroup"))?.match(/^0::(\/.*)$/m)?.[1]
  if (!group) {
    return { cpu: null, memory: null }
  }
  // 容器可能只挂载了当前组, 也可能保留完整的层级. 通过成员关系确定实际挂载, 不向上遍历.
  const dirs = new Set([cgroupRoot])
  if (group !== "/" && path.normalize(group) === group) {
    dirs.add(path.join(cgroupRoot, group))
  }
  for (const dir of dirs) {
    if (!(await optional(dir + "/cgroup.procs"))?.split("\n").includes(String(process.pid))) {
      continue
    }
    const readUsage = async () => counter((await optional(dir + "/cpu.stat"))?.match(/^usage_usec (\d+)$/m)?.[1])
    const [used, limit, quota] = await Promise.all(
      ["memory.current", "memory.max", "cpu.max"].map((name) => optional(dir + "/" + name)),
    )
    const usedBytes = counter(used?.trim())
    const memory = usedBytes === null ? null : { scope: "cgroup-v2", usedBytes, limitBytes: counter(limit?.trim()) }
    const [amount, period] = quota?.trim().split(/\s+/).map(counter) ?? []
    const before = await readUsage()
    if (before === null) {
      return { cpu: null, memory }
    }
    const start = performance.now()
    await delay(150, undefined, { signal })
    const after = await readUsage()
    const sampleMs = performance.now() - start
    const cpu =
      after !== null && after >= before && sampleMs > 0
        ? {
            scope: "cgroup-v2",
            percent: (after - before) / (sampleMs * 10),
            limitCores: amount && period ? amount / period : null,
            sampleMs,
          }
        : null
    return { cpu, memory }
  }
  return { cpu: null, memory: null }
}

async function networkUsage() {
  const text = await optional("/proc/self/net/dev")
  let rxBytes = 0
  let txBytes = 0
  let found = false
  for (const line of text?.split("\n") ?? []) {
    const [name, data] = line.split(":")
    if (!data || name.trim() === "lo") {
      continue
    }
    const fields = data.trim().split(/\s+/)
    const rx = counter(fields[0])
    const tx = counter(fields[8])
    if (rx !== null && tx !== null) {
      found = true
      rxBytes += rx
      txBytes += tx
    }
  }
  return found ? { scope: "network-namespace", rxBytes, txBytes } : null
}

async function gpuUsage(signal: AbortSignal) {
  // 仅使用容器已映射的设备. 不暴露显卡标识、其他进程、环境变量或驱动错误.
  const devices: { percent: number | null; usedBytes: number | null; totalBytes: number | null }[] = []
  if ((await fs.readdir("/dev").catch(() => [])).some((name) => /^nvidia\d+$/.test(name))) {
    const result = await run(
      "/usr/bin/nvidia-smi",
      ["--query-gpu=utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"],
      { env: {}, cwd: "/", timeout: 1500, maxBuffer: 8192, signal },
    ).catch(() => undefined)
    for (const line of result?.stdout.trim().split("\n") ?? []) {
      const [percent = null, used = null, total = null] = line.split(/,\s*/).map(counter)
      if ((percent !== null && percent <= 100) || (used !== null && total !== null)) {
        devices.push({
          percent: percent !== null && percent <= 100 ? percent : null,
          usedBytes: used === null ? null : used * 1048576,
          totalBytes: total === null ? null : total * 1048576,
        })
      }
    }
  }
  for (const name of await fs.readdir("/dev/dri").catch(() => [])) {
    if (/^renderD\d+$/.test(name)) {
      const percent = counter((await optional("/sys/class/drm/" + name + "/device/gpu_busy_percent"))?.trim())
      if (percent !== null && percent <= 100) {
        devices.push({ percent, usedBytes: null, totalBytes: null })
      }
    }
  }
  return devices.length ? { scope: "visible-device", devices } : null
}

async function metrics(ctx: MobileContext, runningBuilds: number) {
  const disks = ctx.roots.map(async (root) => {
    const dir = await ctx.path(root, "directory")
    const stat = await fs.statfs(dir)
    return {
      scope: "filesystem",
      rootUri: toUri(dir),
      totalBytes: stat.blocks * stat.bsize,
      usedBytes: (stat.blocks - stat.bfree) * stat.bsize,
      availableBytes: stat.bavail * stat.bsize,
    }
  })
  const [usage, network, gpu, storage] = await Promise.all([
    resources(ctx.signal),
    networkUsage(),
    gpuUsage(ctx.signal),
    Promise.allSettled(disks),
  ])
  ctx.signal.throwIfAborted()
  return {
    sampledAt: Date.now(),
    ...usage,
    network,
    gpu,
    runningBuilds,
    disks: storage.flatMap((item) => (item.status === "fulfilled" ? [item.value] : [])),
  }
}

interface ProjectProcess {
  pid: number
  identity: string
  name: string
  cwdUri: string
  projectUri: string
  uptimeMs: number
  cpuMs: number
  cpuPercent: number | null
  memoryBytes: number | null
  canStop: boolean
}

// stat 第 2 列 comm 可以含空格、括号和换行. 从最后的右括号后开始, 第 3 列是状态.
function statFields(stat: string): string[] {
  return stat
    .slice(stat.lastIndexOf(")") + 2)
    .trim()
    .split(/\s+/)
}

async function scope() {
  const uid = process.getuid?.()
  const [group, namespace, uptime, hasHelper] = await Promise.all([
    optional("/proc/self/cgroup"),
    fs.readlink("/proc/self/ns/net").catch(() => undefined),
    optional("/proc/uptime"),
    fs.access(python, constants.X_OK).then(
      () => true,
      () => false,
    ),
  ])
  const uptimeMs = Number(uptime?.split(" ")[0]) * 1000
  if (uid === undefined || !group || !namespace || !Number.isFinite(uptimeMs)) {
    throw new MobileError(-32017, "无法识别工作台进程范围")
  }
  // 排除工作台、守护进程及其上级启动链, 即使它们恰好从项目目录启动.
  const protectedPids = new Set([1, process.pid])
  let parent = process.ppid
  while (parent > 1 && !protectedPids.has(parent)) {
    protectedPids.add(parent)
    const stat = await optional("/proc/" + parent + "/stat")
    if (!stat) {
      throw new MobileError(-32017, "无法核实工作台启动链")
    }
    parent = Number(statFields(stat)[1])
  }
  return { uid, group, namespace, uptimeMs, hasHelper, protectedPids }
}

type Scope = Awaited<ReturnType<typeof scope>>

// 仅用固定名称识别开发工具, 不将命令行、环境、可执行文件路径或可修改的进程标题返回给客户端.
function classify(executable: string, args: string) {
  const name = path.basename(executable)
  if (
    !/^[\w.+-]{1,64}$/.test(name) ||
    /(?:\bcode-server(?:\0|$)|bootstrap-fork|agenthost|extensionhost|ptyhost|server-main\.js|language-server|tsserver(?:library)?\.js|typingsInstaller\.js|copilot|codex|--inspect)/i.test(
      args,
    )
  ) {
    return undefined
  }
  const runtime =
    /^(?:node(?:js)?|bun|deno|python(?:\d+(?:\.\d+)?)?|php|ruby|java|dotnet|go|cargo|make|rustc|vite|uvicorn)$/.test(
      name,
    )
  if (runtime && /(?:^|[/\0])vite(?:\.js)?(?:\0|$)/.test(args)) {
    return { name: "Vite", runtime }
  }
  if (runtime && /(?:^|[/\0])next(?:\0|$)/.test(args)) {
    return { name: "Next.js", runtime }
  }
  return { name, runtime }
}

async function inspect(ctx: MobileContext, env: Scope, pid: number, dir: string): Promise<ProjectProcess | undefined> {
  const cwd = await fs.readlink(dir + "/cwd")
  const root = ctx.roots.find((p) => within(p, cwd))
  if (!root || cwd.endsWith(" (deleted)") || (await ctx.path(cwd, "directory")) !== cwd) {
    return
  }
  const [status, group, namespace, proc, actual, expected] = await Promise.all([
    fs.readFile(dir + "/status", "utf8"),
    fs.readFile(dir + "/cgroup", "utf8"),
    fs.readlink(dir + "/ns/net"),
    fs.stat(dir, { bigint: true }),
    fs.stat(dir + "/cwd", { bigint: true }),
    fs.stat(cwd, { bigint: true }),
  ])
  const uids = status.match(/^Uid:\s*(\d+\s+\d+\s+\d+\s+\d+)$/m)?.[1].split(/\s+/)
  if (
    !uids?.every((value) => Number(value) === env.uid) ||
    group !== env.group ||
    namespace !== env.namespace ||
    actual.dev !== expected.dev ||
    actual.ino !== expected.ino
  ) {
    return
  }
  const [exe, cmd, stat] = await Promise.all([
    fs.readlink(dir + "/exe"),
    fs.readFile(dir + "/cmdline", "utf8"),
    fs.readFile(dir + "/stat", "utf8"),
  ])
  const kind = cmd && classify(exe, cmd)
  const fields = statFields(stat)
  const start = counter(fields[19])
  const cpuTicks = Number(fields[11]) + Number(fields[12])
  if (!kind || start === null || !Number.isSafeInteger(cpuTicks) || !/^[RSDTI]$/.test(fields[0])) {
    return
  }
  // Linux procfs 按 USER_HZ (100) 输出时钟计数. 工作目录及程序也参与身份检查, exec 或换目录后需重新确认.
  const uptimeMs = Math.max(0, Math.round(env.uptimeMs - start * 10))
  const cpuMs = cpuTicks * 10
  const rss = counter(status.match(/^VmRSS:\s*(\d+) kB$/m)?.[1])
  const project = path.join(root, path.relative(root, cwd).split(path.sep)[0])
  const identity = createHmac("sha256", identityKey)
    .update([pid, proc.ino, start, cwd, actual.dev, actual.ino, exe, cmd].join("\0"))
    .digest("hex")
  return {
    pid,
    identity,
    name: kind.name,
    cwdUri: toUri(cwd),
    projectUri: toUri(project),
    uptimeMs,
    cpuMs,
    cpuPercent: uptimeMs > 0 ? (cpuMs * 100) / uptimeMs : null,
    memoryBytes: rss === null ? null : rss * 1024,
    canStop: kind.runtime && env.hasHelper,
  }
}

// 固定脚本只对继承的 /proc/<pid> 目录描述符发一次 SIGTERM. Linux pidfd_send_signal
// 支持这种描述符, PID 复用也不会切换目标. 不支持时不能退回有竞争窗口的 kill(pid).
function terminate(fd: number): Promise<void> {
  const script = [
    "import signal,sys",
    "try: signal.pidfd_send_signal(3,signal.SIGTERM)",
    "except ProcessLookupError: sys.exit(4)",
    "except PermissionError: sys.exit(1)",
    "except (AttributeError,OSError): sys.exit(17)",
  ].join("\n")
  return new Promise((resolve, reject) => {
    const child = spawn(python, ["-I", "-B", "-S", "-c", script], {
      cwd: "/",
      env: {},
      stdio: ["ignore", "ignore", "ignore", fd],
      timeout: 2000,
    })
    child.once("error", () => reject(new MobileError(-32017, "当前环境不支持安全停止")))
    child.once("exit", (code) => {
      if (code === 0) {
        resolve()
      } else if (code === 4) {
        reject(new MobileError(-32004, "进程已退出"))
      } else if (code === 1) {
        reject(new MobileError(-32001, "无权停止该进程"))
      } else {
        reject(new MobileError(-32017, "无法确认停止请求, 请重新查询"))
      }
    })
  })
}

async function openProcess(pid: number) {
  return fs.open("/proc/" + pid, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
}

async function stop(ctx: MobileContext, pid: number, identity: string) {
  const env = await scope()
  if (env.protectedPids.has(pid)) {
    throw new MobileError(-32001, "不允许停止工作台进程")
  }
  const handle = await openProcess(pid).catch((error) => {
    if (error.code === "ENOENT") {
      throw new MobileError(-32004, "进程不存在")
    }
    throw new MobileError(-32001, "无法访问进程")
  })
  try {
    const item = await inspect(ctx, env, pid, "/proc/self/fd/" + handle.fd).catch(() => undefined)
    ctx.signal.throwIfAborted()
    if (!item) {
      throw new MobileError(-32001, "不允许停止该进程")
    }
    if (item.identity !== identity) {
      throw new MobileError(-32009, "进程已变化, 请重新确认")
    }
    if (!env.hasHelper) {
      throw new MobileError(-32017, "当前环境不支持安全停止")
    }
    if (!item.canStop) {
      throw new MobileError(-32001, "该进程仅支持查看")
    }
    await terminate(handle.fd)
    return { pid, identity, requested: true }
  } finally {
    await handle.close()
  }
}

interface Listener {
  port: number
  preview: boolean
}

// 只解析当前网络命名空间的 TCP LISTEN, 不探测网络. 代理实际连接 IPv4 本机, 不能把
// 仅绑定其他地址或 ::1 的监听误指到同端口的另一服务.
async function listeners(uid: number, signal: AbortSignal) {
  const byInode = new Map<string, Listener>()
  const reachable = new Map<number, number>()
  const tables = await Promise.all([optional("/proc/self/net/tcp"), optional("/proc/self/net/tcp6")])
  // /proc 的 IPv6 通配地址不能区分双栈和 v6only. 只在存在通配监听时按同一个 socket 的 inode 补查.
  const dual = new Set<string>()
  if (/\s0{32}:[0-9a-f]+\s+\S+\s+0A\s/i.test(tables[1] ?? "")) {
    const info = await run("/usr/bin/ss", ["-Hltne6"], {
      env: {},
      cwd: "/",
      timeout: 1500,
      maxBuffer: 1024 * 1024,
      signal,
    }).catch(() => undefined)
    signal.throwIfAborted()
    for (const line of info?.stdout.split("\n") ?? []) {
      const id = /\bino:(\d+)\b/.exec(line)?.[1]
      if (id && /\bv6only:0\b/.test(line)) dual.add(id)
    }
  }
  if (tables.every((table) => table === undefined)) {
    throw new MobileError(-32017, "当前环境不支持端口发现")
  }
  for (const table of tables) {
    for (const line of table?.split("\n") ?? []) {
      const fields = line.trim().split(/\s+/)
      if (fields[3] !== "0A" || !/^\d+$/.test(fields[9])) {
        continue
      }
      const [address, hex] = fields[1].split(":")
      const port = parseInt(hex, 16)
      if (!(port >= 1 && port <= 65535)) {
        continue
      }
      const preview =
        /^(?:00000000|0100007F|0{16}FFFF00000100007F)$/.test(address) ||
        (/^0{32}$/.test(address) && dual.has(fields[9]))
      if (preview) {
        reachable.set(port, (reachable.get(port) ?? 0) + 1)
      }
      if (Number(fields[7]) === uid) {
        byInode.set(fields[9], { port, preview })
      }
    }
  }
  for (const listener of byInode.values()) {
    listener.preview &&= reachable.get(listener.port) === 1
  }
  return byInode
}

async function processPorts(dir: string, sockets: Map<string, Listener>, signal: AbortSignal) {
  const fds = await fs.readdir(dir + "/fd")
  const ports = new Map<number, boolean>()
  for (let i = 0; i < Math.min(fds.length, 2048); i += 32) {
    signal.throwIfAborted()
    const links = await Promise.all(fds.slice(i, i + 32).map((fd) => fs.readlink(dir + "/fd/" + fd).catch(() => "")))
    for (const link of links) {
      const socket = sockets.get(link.match(/^socket:\[(\d+)\]$/)?.[1] ?? "")
      if (socket) {
        ports.set(socket.port, socket.preview || !!ports.get(socket.port))
      }
    }
  }
  return { ports, truncated: fds.length > 2048 }
}

async function list(ctx: MobileContext, withPorts: boolean) {
  const env = await scope()
  const sockets = withPorts ? await listeners(env.uid, ctx.signal) : undefined
  const pids = (
    await fs.readdir("/proc").catch(() => {
      throw new MobileError(-32017, "无法访问进程目录")
    })
  )
    .filter((name) => /^[1-9]\d*$/.test(name))
    .map(Number)
    .filter((pid) => !env.protectedPids.has(pid))
  const processes: ProjectProcess[] = []
  const ports: (Pick<ProjectProcess, "pid" | "identity" | "name" | "cwdUri" | "projectUri"> & {
    port: number
    running: boolean
    previewPath: string | null
    basePath: string | null
  })[] = []
  let truncated = pids.length > 4096
  // 有界并发, 进程退出或不可见时只跳过该项. 目录描述符绑定本次核对的对象, 扫描结束立即关闭.
  async function collect(pid: number) {
    const handle = await openProcess(pid)
    try {
      const dir = "/proc/self/fd/" + handle.fd
      const item = await inspect(ctx, env, pid, dir)
      if (!item) {
        return
      }
      if (!sockets) {
        processes.push(item)
        return
      }
      const result = await processPorts(dir, sockets, ctx.signal)
      truncated ||= result.truncated
      const { name, identity, cwdUri, projectUri } = item
      for (const [port, preview] of result.ports) {
        const enabled = ctx.proxy && preview && port >= 1024 && port !== 9229
        ports.push({
          pid,
          identity,
          name,
          cwdUri,
          projectUri,
          port,
          running: true,
          previewPath: enabled ? "/proxy/" + port + "/" : null,
          basePath: enabled ? "/absproxy/" + port + "/" : null,
        })
      }
    } finally {
      await handle.close()
    }
  }
  for (let i = 0; i < Math.min(pids.length, 4096); i += 8) {
    ctx.signal.throwIfAborted()
    if (processes.length >= 256 || ports.length >= 256) {
      truncated = true
      break
    }
    await Promise.allSettled(pids.slice(i, i + 8).map(collect))
  }
  ctx.signal.throwIfAborted()
  truncated ||= processes.length > 256 || ports.length > 256
  return withPorts
    ? { ports: ports.sort((a, b) => a.port - b.port || a.pid - b.pid).slice(0, 256), truncated }
    : { processes: processes.sort((a, b) => a.pid - b.pid).slice(0, 256), truncated }
}

export async function mobileSystem(
  ctx: MobileContext,
  params: Record<string, unknown>,
  info: { runningBuilds: number },
) {
  ctx.signal.throwIfAborted()
  if (process.platform !== "linux") {
    throw new MobileError(-32017, "工作台系统信息需要 Linux")
  }
  const { action, pid, identity, confirm } = params
  const allowed = action === "stop" ? ["action", "pid", "identity", "confirm", "operationId"] : ["action"]
  if (Object.keys(params).some((key) => !allowed.includes(key))) {
    throw new MobileError(-32602, "不支持的系统参数")
  }
  switch (action) {
    case "metrics":
      return metrics(ctx, info.runningBuilds)
    case "processes":
    case "ports":
      return list(ctx, action === "ports")
    case "stop":
      if (
        typeof pid !== "number" ||
        !Number.isSafeInteger(pid) ||
        pid <= 1 ||
        pid > 4194304 ||
        typeof identity !== "string" ||
        !/^[a-f0-9]{64}$/.test(identity)
      ) {
        throw new MobileError(-32602, "需要列表中的 pid 和 identity")
      }
      if (confirm !== true) {
        throw new MobileError(-32001, "请确认停止目标进程")
      }
      return stop(ctx, pid, identity)
    default:
      throw new MobileError(-32602, "不支持的工作台系统操作")
  }
}
