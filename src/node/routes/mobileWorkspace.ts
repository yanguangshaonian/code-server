import { createHash, randomUUID } from "crypto"
import * as path from "path"
import type { MobileConnection } from "./mobile"
import { mobileContext, MobileContext, MobileError, mobilePath, toUri } from "./mobileBoundary"
import { mobileBuild, runningBuilds } from "./mobileBuild"
import { mobileGit } from "./mobileGit"
import { fileMethods, fileMutations, isVirtualRead, mobileResource, workspaceError } from "./mobileResources"
import { mobilePreview } from "./mobilePreview"
import { mobileSearch } from "./mobileSearch"
import { mobileSnapshots } from "./mobileSnapshots"
import { mobileSystem } from "./mobileSystem"

type Params = Record<string, unknown>
type Reply = { result: unknown } | { error: ReturnType<typeof workspaceError> }
type Operation = { signature: string; pending: Promise<Reply>; reply?: Reply; bytes: number }
const operations = new Map<string, Operation>()
const maxRetainedBytes = 8 * 1024 * 1024
let retainedBytes = 0
const epoch = randomUUID()
const invalid = () => new MobileError(-32602, "工作台请求参数无效")
const full = () => new MobileError(-32013, "工作台请求过多, 请稍后重试")
const mutations: Record<string, readonly string[]> = {
  "vscode/workspaceGit": [
    "stage",
    "unstage",
    "createBranch",
    "switchBranch",
    "commit",
    "push",
    "pull",
    "addWorktree",
    "removeWorktree",
  ],
  "vscode/workspaceBuild": ["save", "remove", "start", "stop", "restart", "rerun"],
  "vscode/workspaceSystem": ["stop"],
  "vscode/workspaceSnapshots": ["create", "restore", "remove"],
}
const local = new Set([
  ...Object.keys(mutations),
  "vscode/workspaceFiles",
  "vscode/workspaceSearch",
  "vscode/workspacePreview",
  "vscode/workspaceState",
  "vscode/workspaceOperation",
  "vscode/workspaceCancel",
  "vscode/sessionGroups",
])
const capabilities = "vscode/workspaceCapabilities"

// 以进程为边界, 跨重连保留最近的变更结果. 进行中条目不能淘汰, 避免并发重放.
function trim(limit: number) {
  for (const [key, item] of operations) {
    if (operations.size <= limit && retainedBytes <= maxRetainedBytes) break
    if (item.reply) {
      retainedBytes -= item.bytes
      operations.delete(key)
    }
  }
}

function operationKey(ctx: MobileContext, id: unknown) {
  if (typeof id !== "string" || !id.trim() || id.length > 256) throw invalid()
  return JSON.stringify([ctx.dataDir, id])
}

function failure(method: string, error: unknown): Reply {
  const detail = workspaceError(error)
  // 官方资源方法保留 AHP 错误码. 工作台扩展沿用自己的错误码.
  if (fileMethods.has(method)) {
    const code = detail.code
    if (code === -32004) detail.code = -32008
    if (code === -32001) detail.code = -32009
    if (code === -32009) detail.code = detail.message.startsWith("目标已存在") ? -32010 : -32011
  }
  return { error: detail }
}

// 读取和重连后的等待可以独立取消. 首次写入仍由实际执行方决定能否停止和最终回执.
async function waitForReply(signal: AbortSignal, pending: Promise<Reply>): Promise<Reply> {
  let cancel: () => void
  const stopped = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason)
    signal.addEventListener("abort", cancel, { once: true })
    if (signal.aborted) cancel()
  })
  try {
    return await Promise.race([pending, stopped])
  } finally {
    signal.removeEventListener("abort", cancel!)
  }
}

function run(ctx: MobileContext, method: string, p: Params, fn: () => Promise<unknown>): Promise<Reply> {
  const execute = async (): Promise<Reply> => {
    try {
      return { result: await fn() }
    } catch (error) {
      return failure(method, error)
    }
  }
  // 旧版 AHP 单项写入不带去重号, 但仍必须等待执行方确认是否已发布.
  if (fileMutations.has(method) && p.operationId === undefined) return execute()
  const change =
    method === "vscode/workspaceFiles" ||
    (method === "vscode/workspaceState" && (p.action ?? "get") !== "get") ||
    mutations[method]?.includes(p.action as string) ||
    fileMutations.has(method)
  if (!change) return waitForReply(ctx.signal, execute())
  const key = operationKey(ctx, p.operationId)
  const signature = createHash("sha256")
    .update(
      JSON.stringify([method, p], (_key, value) => {
        // 不同平台序列化字典的字段顺序可能不同. 数组的先后顺序仍具有业务含义.
        if (!value || typeof value !== "object" || Array.isArray(value)) return value
        return Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((k) => [k, value[k]]),
        )
      }),
    )
    .digest("hex")
  const prior = operations.get(key)
  if (prior) {
    if (prior.signature !== signature) throw new MobileError(-32009, "operationId 已用于其他请求")
    return waitForReply(ctx.signal, prior.pending)
  }
  trim(255)
  if (operations.size >= 256) throw full()
  const item: Operation = { signature, pending: execute(), bytes: 0 }
  operations.set(key, item)
  void item.pending.then((reply) => {
    item.reply = reply
    item.bytes = Buffer.byteLength(JSON.stringify(reply))
    // 按完成而非发起顺序保留回执. 单条已超预算时不驱逐其他操作.
    operations.delete(key)
    if (item.bytes > maxRetainedBytes) return
    operations.set(key, item)
    retainedBytes += item.bytes
    trim(256)
  })
  return item.pending
}

// 消息快照在工作区外. 仅接受宿主生成的单个附件 URI, 仍走本地逐段和文件描述符校验.
function attachmentRoots(dir: string, uri: string): string[] | undefined {
  const root = path.join(path.dirname(dir), "agentSessionData")
  const relative = path.relative(root, mobilePath(uri))
  if (relative.startsWith("../")) return undefined
  return /^[a-zA-Z0-9_.-]+\/attachments\/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\/[^/]+$/.test(relative)
    ? [root]
    : undefined
}

export class MobileWorkspace {
  private readonly active = new Map<number, AbortController>()
  private readonly discoveries = new Set<number>()
  private readonly forwarded = new Set<number>()
  private closed = false

  constructor(
    private readonly upstream: MobileConnection,
    private readonly send: (frame: string) => void,
    private readonly dir: string,
    private readonly proxy: boolean,
  ) {}

  dispose() {
    this.closed = true
    for (const controller of this.active.values()) controller.abort()
    this.active.clear()
    this.discoveries.clear()
    this.forwarded.clear()
  }

  // 宿主声明自己的能力, 入口只在对应的成功响应上追加实际接入的模块.
  response(frame: string): string {
    if (!this.discoveries.size && !this.forwarded.size) return frame
    let message
    try {
      message = JSON.parse(frame)
    } catch {
      return frame
    }
    // 宿主也可能用同一编号发起反向请求, 只有响应才释放客户端请求编号.
    if (!message || message.method !== undefined || (message.result === undefined && message.error === undefined))
      return frame
    this.forwarded.delete(message.id)
    if (!this.discoveries.delete(message.id) || message.result?.version !== 1) return frame
    const ctx = mobileContext(this.dir, new AbortController().signal, this.proxy)
    const linux = process.platform === "linux"
    const result = message.result
    result.gatewayEpoch = epoch
    result.roots = ctx.roots.map(toUri)
    result.transferPath = "/api/agent-host/files"
    result.features = {
      ...result.features,
      fileManagement: linux,
      fileTransfer: linux,
      git: linux,
      build: linux,
      systemMetrics: linux,
      portPreview: linux && ctx.proxy,
      processes: linux,
      fileSearch: linux,
      preview: linux,
      snapshots: linux,
      state: !!this.upstream.workspaceState,
    }
    return JSON.stringify(message)
  }

  private async dispatch(ctx: MobileContext, method: string, p: Params): Promise<unknown> {
    switch (method) {
      case "vscode/sessionGroups":
        if (Object.keys(p).length) throw invalid()
        if (this.upstream.readSessionGroups) {
          try {
            return sessionGroups(await this.upstream.readSessionGroups())
          } catch {
            throw new MobileError(-32603, "无法读取共享分组")
          }
        }
        break
      case "vscode/workspaceState":
        if (this.upstream.workspaceState) {
          try {
            return await this.upstream.workspaceState(p)
          } catch (error) {
            const problem = error as { code?: number; message?: string; data?: unknown }
            if (typeof problem?.code === "number" && typeof problem.message === "string")
              throw new MobileError(problem.code, problem.message, problem.data)
            throw error
          }
        }
        break
      case "vscode/workspaceOperation": {
        const op = operations.get(operationKey(ctx, p.operationId))
        return op?.reply ? { state: "completed", ...op.reply } : { state: op ? "pending" : "unknown" }
      }
      case "vscode/workspaceActivity":
        return mobileBuild(ctx, { action: "events", cursor: p.cursor })
      case "vscode/workspaceGit":
        return mobileGit(ctx, p)
      case "vscode/workspaceBuild":
        return mobileBuild(ctx, p)
      case "vscode/workspacePreview":
        return mobilePreview(ctx, p)
      case "vscode/workspaceSearch":
        return mobileSearch(ctx, p)
      case "vscode/workspaceSnapshots":
        return mobileSnapshots(ctx, p)
      case "vscode/workspaceSystem":
        return mobileSystem(ctx, p, { runningBuilds: runningBuilds() })
      default:
        return mobileResource(ctx, method, p)
    }
    throw new MobileError(-32601, "工作台不支持此方法")
  }

  async receive(frame: string): Promise<void> {
    if (this.closed) return
    let request
    try {
      request = JSON.parse(frame)
    } catch {
      this.upstream.send(frame)
      return
    }
    if (Array.isArray(request)) {
      this.send(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "不支持批量帧" } }))
      return
    }
    const { id, method, params = {} } = request ?? {}
    const buildFeed = method === "vscode/workspaceActivity" && params?.op === "builds"
    const handled = buildFeed || local.has(method) || fileMethods.has(method) || method === capabilities
    // 资源方法不允许通过通知、转义方法名或省略 ID 绕过目录检查. 反向响应和普通通知原样转发.
    if (typeof method !== "string" || request.jsonrpc !== "2.0" || !Number.isSafeInteger(id)) {
      if (!handled) this.upstream.send(frame)
      return
    }
    const reply = (body: Reply) => {
      if (!this.closed) this.send(JSON.stringify({ jsonrpc: "2.0", id, ...body }))
    }
    let controller: AbortController | undefined
    try {
      if (this.active.has(id) || this.discoveries.has(id)) throw invalid()
      if (!handled) {
        // 纯宿主请求间的编号管理仍归宿主, 不允许入口抢用进行中的宿主编号.
        this.forwarded.add(id)
        this.upstream.send(frame)
        return
      }
      if (this.forwarded.has(id)) throw invalid()
      if (method === capabilities) {
        if (this.discoveries.size >= 16) throw full()
        this.discoveries.add(id)
        this.upstream.send(frame)
        return
      }
      if (!params || Array.isArray(params) || typeof params !== "object") throw invalid()
      if (method === "vscode/workspaceCancel") {
        if (!Number.isSafeInteger(params.id)) throw invalid()
        const target = this.active.get(params.id)
        target?.abort()
        reply({ result: { requested: !!target } })
        return
      }
      const readUri =
        (method === "resourceRead" || method === "resourceResolve") && typeof params.uri === "string"
          ? params.uri
          : undefined
      if (isVirtualRead(method, params)) {
        this.forwarded.add(id)
        this.upstream.send(frame)
        return
      }
      if (this.active.size >= 16) throw full()
      controller = new AbortController()
      this.active.set(id, controller)
      const roots = readUri?.startsWith("file:") ? attachmentRoots(this.dir, readUri) : undefined
      const ctx = mobileContext(this.dir, controller.signal, this.proxy, roots)
      if (method === "createResourceWatch") {
        params.uri = toUri(await ctx.path(params.uri))
        ctx.signal.throwIfAborted()
        this.forwarded.add(id)
        this.upstream.send(JSON.stringify(request))
        return
      }
      const body = await run(ctx, method, params, () => this.dispatch(ctx, method, params))
      // 迁移聊天的原附件可能已随旧会话删除. 只有宿主知道副本, 不把权限拒绝当缺失重试.
      if (roots && readUri && method === "resourceRead" && "error" in body && body.error.code === -32008) {
        ctx.signal.throwIfAborted()
        this.forwarded.add(id)
        this.upstream.send(JSON.stringify({ ...request, params: { ...params, uri: toUri(mobilePath(readUri)) } }))
        return
      }
      reply(body)
    } catch (error) {
      reply(failure(method, error))
    } finally {
      if (controller) this.active.delete(id)
    }
  }
}

// 仅在尚未保存分组时返回空目录. 存储损坏不能让客户端误以为用户删除了分组.
function sessionGroups(raw: string | undefined): unknown {
  if (raw === undefined) {
    return { groups: [], placements: {} }
  }
  const value = JSON.parse(raw)
  if (
    !Array.isArray(value?.groups) ||
    !value.placements ||
    typeof value.placements !== "object" ||
    Array.isArray(value.placements) ||
    (value.rootOrder !== undefined && !Array.isArray(value.rootOrder))
  ) {
    throw new Error("共享分组格式错误")
  }
  return value
}
