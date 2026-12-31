import { execFile, spawn } from "child_process"
import { EventEmitter } from "events"
import * as fs from "fs/promises"
import { MobileContext, MobileError } from "../../../../src/node/routes/mobileBoundary"
import { mobileSystem } from "../../../../src/node/routes/mobileSystem"

// 进程目录、监听表、GPU 和信号接收端全部为合成对象, 即便断言失败也不操作真实进程.
jest.mock("fs/promises", () => ({
  readFile: jest.fn(),
  readdir: jest.fn(),
  readlink: jest.fn(),
  stat: jest.fn(),
  statfs: jest.fn(),
  open: jest.fn(),
  access: jest.fn(),
}))
jest.mock("child_process", () => ({ execFile: jest.fn(), spawn: jest.fn() }))

const pid = 4012345
const uid = process.getuid?.() ?? 0
const cwd = "/projects/demo/src"
const proc = "/proc/self/fd/55"
const group = "/sys/fs/cgroup"
const identity = "0".repeat(64)
const meta = { runningBuilds: 2 }
const close = jest.fn()
let ctx: MobileContext
let files: Record<string, string>
let dirs: Record<string, string[]>
let completion: number
let controller: AbortController

function stat(start = 200) {
  const fields = Array(24).fill("0")
  fields[0] = "S"
  fields[1] = "1"
  fields[11] = "30"
  fields[12] = "20"
  fields[19] = String(start)
  return pid + " (name ) private) " + fields.join(" ")
}

function socket(inode: string, host = "0100007F", port = "1435", state = "0A") {
  return ["0:", host + ":" + port, "00000000:0000", state, "0:0", "0:0", 0, uid, 0, inode].join(" ")
}

beforeEach(() => {
  jest.resetAllMocks()
  completion = 0
  controller = new AbortController()
  ctx = {
    roots: ["/projects"],
    dataDir: "/state",
    signal: controller.signal,
    proxy: true,
    exclusive: (run) => run(),
    async path(value, mode) {
      if (mode !== "directory" || (value !== "/projects" && value !== cwd)) {
        throw new MobileError(-32001, "拒绝")
      }
      return value
    },
  }
  files = {
    "/proc/self/cgroup": "0::/\n",
    "/proc/self/ns/net": "net:[1]",
    "/proc/uptime": "12.00 8.00",
    ["/proc/" + process.ppid + "/stat"]: stat(),
    [proc + "/cgroup"]: "0::/\n",
    [proc + "/ns/net"]: "net:[1]",
    [proc + "/cwd"]: cwd,
    [proc + "/exe"]: "/bin/node",
    [proc + "/cmdline"]: "node\0/project/node_modules/vite/bin/vite.js\0--token=private\0",
    [proc + "/status"]: "Uid:\t" + [uid, uid, uid, uid].join("\t") + "\nVmRSS:\t100 kB\n",
    [proc + "/stat"]: stat(),
    [proc + "/fd/1"]: "socket:[123]",
    [proc + "/fd/2"]: "socket:[123]",
    "/proc/self/net/tcp": socket("123") + "\n" + socket("567", "0100007F", "8888"),
  }
  dirs = { "/proc": ["1", String(process.pid), String(process.ppid), "self", String(pid)], [proc + "/fd"]: ["1", "2"] }
  const read = async (key: string) => {
    if (!(key in files)) throw new Error("private")
    return files[key]
  }
  ;(fs.readlink as jest.Mock).mockImplementation(read)
  ;(fs.readFile as jest.Mock).mockImplementation(read)
  ;(fs.readdir as jest.Mock).mockImplementation(async (key: string) => dirs[key] ?? [])
  ;(fs.stat as jest.Mock).mockResolvedValue({ dev: 9, ino: 99 })
  ;(fs.access as jest.Mock).mockResolvedValue(undefined)
  ;(fs.open as jest.Mock).mockImplementation(async (key: string) => {
    if (key !== "/proc/" + pid) throw Object.assign(new Error("private"), { code: "ENOENT" })
    return { fd: 55, close }
  })
  ;(spawn as jest.Mock).mockImplementation(() => {
    const child = new EventEmitter()
    process.nextTick(() => child.emit("exit", completion))
    return child
  })
})

const call = (action: string, args = {}) => mobileSystem(ctx, { action, ...args }, meta)

async function current() {
  const result = await call("processes")
  if (!("processes" in result) || !result.processes) throw new Error("未返回进程列表")
  return result.processes[0]
}

test("仅返回授权工作目录的同身份进程, 不泄漏参数或标题, stat 使用最后的右括号", async () => {
  const item = await current()
  expect(item).toMatchObject({
    pid,
    name: "Vite",
    canStop: true,
    cwdUri: "file:///projects/demo/src",
    projectUri: "file:///projects/demo",
    uptimeMs: 10000,
    cpuMs: 500,
    cpuPercent: 5,
    memoryBytes: 102400,
  })
  expect(JSON.stringify(item)).not.toContain("private")
  expect(fs.open).toHaveBeenCalledTimes(1)
  expect(close).toHaveBeenCalledTimes(1)
})

test.each([
  ["/cwd", "/projects-other/demo"],
  ["/cwd", "/projects/symlink"],
  ["/status", "Uid:\t0 1 2 3\n"],
  ["/cgroup", "0::/other"],
  ["/ns/net", "net:[2]"],
  ["/cmdline", "node\0/out/bootstrap-fork\0--type=agentHost"],
])("隐藏不属于项目的进程和关联端口, 重新核实停止权限: %s", async (file, value) => {
  const item = await current()
  files[proc + file] = value
  expect(await call("processes")).toEqual({ processes: [], truncated: false })
  expect(await call("ports")).toEqual({ ports: [], truncated: false })
  await expect(call("stop", { pid, identity: item.identity, confirm: true })).rejects.toMatchObject({ code: -32001 })
  expect(spawn).not.toHaveBeenCalled()
})

test("按套接字归属关联监听者, 去重, 更新监听状态, 不开放任意代理或凭据", async () => {
  const result = await call("ports")
  expect(result).toEqual({
    ports: [
      expect.objectContaining({
        pid,
        port: 5173,
        name: "Vite",
        running: true,
        previewPath: "/proxy/5173/",
        basePath: "/absproxy/5173/",
      }),
    ],
    truncated: false,
  })
  expect(JSON.stringify(result)).not.toContain("private")
  ctx = { ...ctx, proxy: false }
  expect(await call("ports")).toMatchObject({ ports: [{ previewPath: null, basePath: null }] })
  ctx = { ...ctx, proxy: true }
  files["/proc/self/net/tcp"] = socket("123") + "\n" + socket("456", "00000000")
  expect(await call("ports")).toMatchObject({ ports: [{ previewPath: null, basePath: null }] })
  files["/proc/self/net/tcp"] = socket("123", "0100007F", "1435", "01")
  expect(await call("ports")).toEqual({ ports: [], truncated: false })
  files["/proc/self/net/tcp6"] = socket("123", "00000000000000000000000001000000")
  expect(await call("ports")).toMatchObject({ ports: [{ port: 5173, previewPath: null }] })
  expect(execFile).not.toHaveBeenCalled()
  files["/proc/self/net/tcp6"] = socket("123", "0".repeat(32))
  const flags = (s: string) =>
    (execFile as unknown as jest.Mock).mockImplementationOnce((file, args, opts, callback) =>
      callback(null, { stdout: s }),
    )
  flags("LISTEN ino:1234 v6only:0\nLISTEN ino:123 sk:1 v6only:1")
  expect(await call("ports")).toMatchObject({ ports: [{ port: 5173, previewPath: null }] })
  flags("LISTEN ino:123 sk:1 v6only:0")
  expect(await call("ports")).toMatchObject({ ports: [{ port: 5173, previewPath: "/proxy/5173/" }] })
  await expect(call("ports", { target: "http://example.invalid/" })).rejects.toMatchObject({ code: -32602 })
  expect(spawn).not.toHaveBeenCalled()
  expect(execFile).toHaveBeenCalledTimes(2)
})

test("停止要求显式确认, 身份不变, 仅允许一次固定 SIGTERM, 不接收客户端信号", async () => {
  const item = await current()
  const args = { pid, identity: item.identity, operationId: "op", confirm: true }
  await expect(call("stop", { ...args, confirm: "true" })).rejects.toMatchObject({ code: -32001 })
  await expect(call("stop", { ...args, signal: "SIGKILL" })).rejects.toMatchObject({ code: -32602 })
  await expect(call("stop", { ...args, pid: -pid })).rejects.toMatchObject({ code: -32602 })
  await expect(call("stop", { ...args, pid: process.pid })).rejects.toMatchObject({
    code: process.pid === 1 ? -32602 : -32001,
  })
  await expect(call("stop", { ...args, pid: pid + 1 })).rejects.toMatchObject({ code: -32004 })
  files[proc + "/stat"] = stat(201)
  await expect(call("stop", args)).rejects.toMatchObject({ code: -32009 })
  files[proc + "/stat"] = stat()
  const initial = files[proc + "/cmdline"]
  files[proc + "/cmdline"] = "node\0different.js\0"
  await expect(call("stop", args)).rejects.toMatchObject({ code: -32009 })
  files[proc + "/cmdline"] = initial
  expect(spawn).not.toHaveBeenCalled()
  await expect(call("stop", args)).resolves.toEqual({ pid, identity: item.identity, requested: true })
  expect(spawn).toHaveBeenCalledTimes(1)
  expect(spawn).toHaveBeenCalledWith(
    "/usr/bin/python3",
    ["-I", "-B", "-S", "-c", expect.stringContaining("signal.pidfd_send_signal(3,signal.SIGTERM)")],
    expect.objectContaining({ cwd: "/", env: {}, stdio: ["ignore", "ignore", "ignore", 55] }),
  )
  expect(JSON.stringify((spawn as jest.Mock).mock.calls)).not.toContain("private")
  completion = 4
  await expect(call("stop", args)).rejects.toMatchObject({ code: -32004 })
})

test("不允许停止普通 shell, 缺少安全停止能力时不降级到数字 PID", async () => {
  files[proc + "/exe"] = "/bin/bash"
  const item = await current()
  expect(item.canStop).toBe(false)
  await expect(call("stop", { pid, identity: item.identity, confirm: true })).rejects.toMatchObject({ code: -32001 })
  files[proc + "/exe"] = "/bin/node"
  ;(fs.access as jest.Mock).mockRejectedValue(new Error())
  const disabled = await current()
  expect(disabled.canStop).toBe(false)
  await expect(call("stop", { pid, identity: disabled.identity, confirm: true })).rejects.toMatchObject({
    code: -32017,
  })
  expect(spawn).not.toHaveBeenCalled()
})

test("按 cgroup 实际成员关系取样, 网络排除回环, 磁盘和可见 GPU 分开标注", async () => {
  files["/proc/self/cgroup"] = "0::/work"
  files[group + "/cgroup.procs"] = "0\n"
  files[group + "/work/cgroup.procs"] = process.pid + "\n"
  files[group + "/work/memory.current"] = "100\n"
  files[group + "/work/memory.max"] = "max\n"
  files[group + "/work/cpu.max"] = "150000 100000\n"
  let sampled = false
  Object.defineProperty(files, group + "/work/cpu.stat", {
    get() {
      const value = sampled ? "usage_usec 150010\n" : "usage_usec 10\n"
      sampled = true
      return value
    },
  })
  files["/proc/self/net/dev"] = "lo: 9 0 0 0 0 0 0 0 9\neth0: 100 0 0 0 0 0 0 0 30\n"
  dirs["/dev/dri"] = ["renderD128"]
  files["/sys/class/drm/renderD128/device/gpu_busy_percent"] = "34\n"
  ;(fs.statfs as jest.Mock).mockResolvedValue({ blocks: 100, bsize: 4, bfree: 40, bavail: 30 })
  const result = await call("metrics")
  expect(result).toMatchObject({
    runningBuilds: 2,
    cpu: { scope: "cgroup-v2", limitCores: 1.5 },
    memory: { scope: "cgroup-v2", usedBytes: 100, limitBytes: null },
    network: { scope: "network-namespace", rxBytes: 100, txBytes: 30 },
    disks: [{ scope: "filesystem", rootUri: "file:///projects", totalBytes: 400, usedBytes: 240, availableBytes: 120 }],
    gpu: { scope: "visible-device", devices: [{ percent: 34 }] },
  })
  if (!("cpu" in result) || !result.cpu) throw new Error("缺少 CPU 样本")
  expect(result.cpu.percent * result.cpu.sampleMs).toBeCloseTo(15000)
})

test("无当前组数据不返回宿主统计, 拒绝未知操作, 取消不发起停止", async () => {
  files[group + "/cgroup.procs"] = "0\n"
  files[group + "/memory.current"] = "12345"
  ;(fs.statfs as jest.Mock).mockRejectedValue(new Error("private"))
  expect(await call("metrics")).toMatchObject({ cpu: null, memory: null, gpu: null, network: null, disks: [] })
  await expect(call("kill", { pid, identity })).rejects.toMatchObject({ code: -32602 })
  controller.abort()
  await expect(call("stop", { pid, identity, confirm: true })).rejects.toMatchObject({ name: "AbortError" })
  expect(spawn).not.toHaveBeenCalled()
})
