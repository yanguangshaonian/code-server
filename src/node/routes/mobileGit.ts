import { execFile } from "child_process"
import { createHash } from "crypto"
import { promises as fs } from "fs"
import * as path from "path"
import { fileVersion, MobileContext, MobileError, mobilePath, toUri, within } from "./mobileBoundary"

type Params = Record<string, unknown>
type Repo = { dir: string; common: string; gitDir: string; identity: string }
const changes: Record<string, string[]> = {
  stage: ["paths"],
  unstage: ["paths"],
  createBranch: ["branch"],
  switchBranch: ["branch"],
  commit: ["message"],
  push: ["remote"],
  pull: ["remote"],
  addWorktree: ["path", "branch"],
  removeWorktree: ["path"],
}
const queries: Record<string, string[]> = {
  list: ["directories"],
  status: [],
  conflicts: [],
  diff: ["path", "staged"],
  log: ["limit", "skip"],
  show: ["commit"],
  branches: [],
  worktrees: [],
}
const patchOptions = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-renames"]
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

function invalid(message: string): never {
  throw new MobileError(-32602, message)
}

function conflict(message: string): never {
  throw new MobileError(-32009, message)
}

function denied(message: string): never {
  throw new MobileError(-32001, message)
}

// 不继承启动进程的仓库指向、索引、外部 diff 或交互式凭据入口. 只有已核对的远端操作才开放传输.
function git(ctx: MobileContext, cwd: string, args: string[], protocol = ""): Promise<string> {
  if (ctx.signal.aborted) {
    conflict("Git 请求已取消")
  }
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        key === "GIT_CONFIG_GLOBAL" ||
        key === "GIT_CONFIG_NOSYSTEM" ||
        (!key.startsWith("GIT_") && key !== "SSH_ASKPASS"),
    ),
  )
  Object.assign(env, {
    LC_ALL: "C",
    GIT_ALLOW_PROTOCOL: protocol,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/bin/false",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes",
    GIT_EDITOR: "false",
    GCM_INTERACTIVE: "never",
  })
  const command = [
    "-k",
    "5s",
    protocol ? "60s" : "15s",
    "git",
    "--no-pager",
    "--literal-pathspecs",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=",
    "-c",
    "core.quotePath=false",
    "-c",
    "submodule.recurse=false",
    "-c",
    "maintenance.auto=false",
    ...args,
  ]
  // timeout 管理整组进程, 包括 SSH. 不将可能含凭据、远端 URL 的 stderr 转给客户端.
  return new Promise((resolve, reject) => {
    const child = execFile(
      "timeout",
      command,
      { cwd, env, signal: ctx.signal, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (!error || (error.code === 1 && args[0] === "diff" && args[1] === "--no-index")) {
          resolve(stdout)
        } else if (ctx.signal.aborted) {
          reject(new MobileError(-32009, "Git 请求已取消, 请刷新状态"))
        } else if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" || error.code === 124 || error.code === 137) {
          reject(new MobileError(-32013, "Git 输出超限或执行超时, 请刷新状态"))
        } else if (error.code === "ENOENT" || error.code === 127) {
          reject(new MobileError(-32017, "服务端缺少 Git 或 timeout"))
        } else if (args[0] === "check-ref-format") {
          reject(new MobileError(-32602, "分支名不合法"))
        } else if (args[0] === "cat-file") {
          reject(new MobileError(-32004, "提交不存在"))
        } else {
          reject(new MobileError(-32009, "Git 操作失败, 请检查仓库状态、权限和远端配置"))
        }
      },
    )
    child.stdin?.end()
  })
}

async function pointer(ctx: MobileContext, file: string): Promise<string> {
  const info = await fs.lstat(await ctx.path(file))
  if (!info.isFile() || info.size > 8192) {
    denied("Git 工作树指针无效")
  }
  return (await fs.readFile(file, "utf8")).replace(/\r?\n$/, "")
}

// 本地仓库只是工作区数据, 不能让它提供 Git 子命令、外部过滤器或重定向配置.
// 仍使用用户已有的全局身份、凭据和 SSH 配置.
async function metadata(ctx: MobileContext, dir: string, common: string, gitDir: string) {
  await ctx.path(path.join(gitDir, "HEAD"))
  await ctx.path(path.join(common, "objects"), "directory")
  await ctx.path(path.join(common, "refs"), "directory")
  for (const file of [
    path.join(common, "config"),
    path.join(gitDir, "config.worktree"),
    path.join(gitDir, "index"),
    path.join(common, "commondir"),
  ]) {
    try {
      await ctx.path(file)
    } catch (error) {
      if (error instanceof MobileError && error.code === -32004) {
        continue
      }
      throw error
    }
    if (path.basename(file) === "commondir") {
      denied("不支持重定向 Git 公共目录")
    }
    if (path.basename(file) === "index") {
      continue
    }
    const keys = await git(ctx, dir, ["config", "--file", file, "--no-includes", "--name-only", "--list", "-z"])
    if (
      keys
        .split("\0")
        .some((key) =>
          /^(?:include(?:if)?\.|filter\..*\.(?:clean|smudge|process)$|credential(?:\..*)?\.helper$|core\.(?:worktree|askpass|gitproxy)$|branch\..*\.mergeoptions$|remote\..*\.(?:uploadpack|receivepack|vcs|mirror)$|gpg(?:\..*)?\.program$|merge\..*\.driver$|diff\..*\.(?:command|textconv)$)/i.test(
            key,
          ),
        )
    ) {
      denied("不支持仓库级外部命令或重定向配置")
    }
  }
}

// 只接受精确的非裸仓库根, 不允许 Git 沿父目录发现另一个仓库. 链接工作树必须双向登记且共用根内元数据.
async function repository(ctx: MobileContext, dir: string): Promise<Repo> {
  const marker = path.join(dir, ".git")
  const info = await fs.lstat(await ctx.path(marker))
  let common = marker
  let gitDir = marker
  if (info.isFile()) {
    const link = await pointer(ctx, marker)
    if (!link.startsWith("gitdir: ")) {
      denied("Git 工作树指针无效")
    }
    gitDir = await ctx.path(path.resolve(dir, link.slice(8)), "directory")
    common = path.dirname(path.dirname(gitDir))
    if (
      path.basename(common) !== ".git" ||
      path.basename(path.dirname(gitDir)) !== "worktrees" ||
      path.resolve(gitDir, await pointer(ctx, path.join(gitDir, "gitdir"))) !== marker ||
      path.resolve(gitDir, await pointer(ctx, path.join(gitDir, "commondir"))) !== common
    ) {
      denied("Git 工作树不是已登记的本地工作树")
    }
  } else if (!info.isDirectory()) {
    denied("仓库元数据不可用")
  }
  await metadata(ctx, dir, common, gitDir)
  const actual = await git(ctx, dir, [
    "rev-parse",
    "--show-toplevel",
    "--absolute-git-dir",
    "--path-format=absolute",
    "--git-common-dir",
  ])
  if (actual !== [dir, gitDir, common, ""].join("\n")) {
    denied("Git 工作区或元数据指向其他目录")
  }
  // fetch 会更新目录时间, 用工作树、登记目录和公共目录各自的对象身份识别替换.
  const identities = await Promise.all(
    [...new Set([dir, gitDir, common])].map(async (name) => {
      const stat = await fs.lstat(name)
      if (!stat.isDirectory()) conflict("仓库目录已变化")
      return [name, stat.dev, stat.ino]
    }),
  )
  return { dir, common, gitDir, identity: JSON.stringify(identities) }
}

async function status(ctx: MobileContext, dir: string) {
  // 不合并重命名, 让客户端可以分别操作源和目标. -z 保留路径中的空格和换行.
  const raw = await git(ctx, dir, [
    "status",
    "--porcelain=v2",
    "--branch",
    "--no-renames",
    "--untracked-files=all",
    "--ignore-submodules=dirty",
    "-z",
  ])
  let branch: string | null = null
  let head: string | null = null
  let upstream: string | null = null
  const files = []
  for (const line of raw.split("\0")) {
    if (!line) {
      continue
    }
    if (line.startsWith("# ")) {
      const [, key, value] = line.split(" ")
      if (key === "branch.head" && value !== "(detached)") {
        branch = value
      } else if (key === "branch.oid" && value !== "(initial)") {
        head = value
      } else if (key === "branch.upstream") {
        upstream = value
      }
      continue
    }
    // 普通条目在路径前有 8 个字段, 未合并条目有 10 个, 未跟踪条目只有 ?.
    const kind = line[0]
    const name = line
      .split(" ")
      .slice(kind === "?" ? 1 : kind === "u" ? 10 : 8)
      .join(" ")
    if (!name || !["?", "u", "1"].includes(kind) || name.includes("\ufffd")) {
      throw new MobileError(-32017, "Git 文件状态或编码不支持")
    }
    const xy = kind === "?" ? "??" : line.slice(2, 4)
    files.push({ path: name, uri: toUri(path.join(dir, name)), index: xy[0], worktree: xy[1], conflict: kind === "u" })
  }
  return { raw, summary: { uri: toUri(dir), branch, head, upstream }, files }
}

async function list(ctx: MobileContext, directories: unknown) {
  const values = directories === undefined ? ctx.roots : directories
  if (!Array.isArray(values) || values.length > 32) {
    invalid("directories 最多包含 32 个仓库目录")
  }
  const seen = new Set<string>()
  const repositories = []
  for (const value of values) {
    const dir = await ctx.path(value, "directory")
    if (seen.has(dir)) {
      continue
    }
    seen.add(dir)
    // 普通目录不是错误, 但越界或损坏的仓库不能当作空仓库继续操作.
    try {
      await ctx.path(path.join(dir, ".git"))
    } catch (error) {
      if (error instanceof MobileError && error.code === -32004) {
        continue
      }
      throw error
    }
    await repository(ctx, dir)
    repositories.push((await status(ctx, dir)).summary)
  }
  return { repositories }
}

async function worktrees(ctx: MobileContext, repo: Repo) {
  const output = await git(ctx, repo.dir, ["worktree", "list", "--porcelain"])
  const blocks = output.trimEnd().split("\n\n")
  if (blocks.length > 128) {
    throw new MobileError(-32013, "工作树超过 128 个")
  }
  const items = []
  for (const block of blocks) {
    if (!block.startsWith("worktree ")) {
      continue
    }
    const dir = block.split("\n")[0].slice(9)
    // 不暴露其他授权根之外的工作树, 也不返回已失效的登记.
    try {
      const target = await repository(ctx, await ctx.path(dir, "directory"))
      if (target.common === repo.common) {
        items.push({
          uri: toUri(dir),
          primary: dir === path.dirname(repo.common),
          locked: /^locked(?: |$)/m.test(block),
          head: /^HEAD ([0-9a-f]+)$/m.exec(block)?.[1] ?? null,
          branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] ?? null,
        })
      }
    } catch (error) {
      if (!(error instanceof MobileError) || ![-32001, -32004].includes(error.code)) {
        throw error
      }
    }
  }
  return items
}

async function filePath(ctx: MobileContext, repo: Repo, value: unknown) {
  // write 允许已删除的文件, 但不允许目录、符号链接或把 .git 自身当作文件.
  const file = mobilePath(value)
  const name = path.relative(repo.dir, file)
  if (!name || !within(repo.dir, file) || name.split("/").includes(".git")) {
    denied("文件不在指定仓库工作区")
  }
  try {
    await ctx.path(file, "write")
  } catch (error) {
    // 删除最后一个文件时父目录也可能已消失. 路径已逐段检查至首个缺失项, 调用方仍须精确匹配 Git 状态.
    if (!(error instanceof MobileError) || error.code !== -32004) {
      throw error
    }
  }
  return name
}

async function diff(ctx: MobileContext, repo: Repo, params: Params) {
  if (params.staged !== undefined && typeof params.staged !== "boolean") {
    invalid("staged 必须是布尔值")
  }
  const name = await filePath(ctx, repo, params.path)
  const file = (await status(ctx, repo.dir)).files.find((item) => item.path === name)
  if (!file) {
    throw new MobileError(-32004, "没有对应的文件改动")
  }
  const args =
    !params.staged && file.index === "?"
      ? ["diff", "--no-index", ...patchOptions, "--", "/dev/null", "./" + name]
      : ["diff", ...patchOptions, ...(params.staged ? ["--cached"] : []), "--", name]
  return { patch: await git(ctx, repo.dir, args) }
}

async function history(ctx: MobileContext, repo: Repo, params: Params) {
  const limit = params.limit === undefined ? 30 : params.limit
  const skip = params.skip === undefined ? 0 : params.skip
  if (
    typeof limit !== "number" ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    typeof skip !== "number" ||
    !Number.isInteger(skip) ||
    skip < 0 ||
    skip > 10000
  ) {
    invalid("limit 为 1 到 100, skip 为 0 到 10000")
  }
  if (!(await status(ctx, repo.dir)).summary.head) {
    return { commits: [] }
  }
  const log = await git(ctx, repo.dir, [
    "log",
    "--no-show-signature",
    "-z",
    "--format=%H%x00%an%x00%aI%x00%s",
    "-n",
    String(limit),
    "--skip=" + skip,
    "HEAD",
    "--",
  ])
  const fields = log.split("\0")
  const commits = []
  for (let i = 0; i + 3 < fields.length; i += 4) {
    commits.push({ id: fields[i], author: fields[i + 1], date: fields[i + 2], subject: fields[i + 3] })
  }
  return { commits }
}

async function branches(ctx: MobileContext, repo: Repo) {
  const rows = await git(ctx, repo.dir, ["for-each-ref", "--format=%(refname:strip=2) %(objectname)", "refs/heads/"])
  return new Map(
    rows
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [branch, id] = line.split(" ")
        return [branch, id] as const
      }),
  )
}

async function checkBranch(ctx: MobileContext, repo: Repo, value: unknown): Promise<string> {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 255 ||
    value.startsWith("-") ||
    value.includes("\0") ||
    value === "HEAD" ||
    value === "@"
  ) {
    invalid("需要本地分支名")
  }
  await git(ctx, repo.dir, ["check-ref-format", "refs/heads/" + value])
  return value
}

// Git 的干净检查不包含所有忽略文件和空目录. 删除前逐项核对登记、索引、真实目录及挂载边界.
async function removable(ctx: MobileContext, repo: Repo, dir: string) {
  if (
    within(dir, path.dirname(repo.common)) ||
    within(dir, repo.dir) ||
    within(dir, ctx.dataDir) ||
    ctx.roots.some((root) => within(dir, root))
  ) {
    denied("不能删除主工作树、当前工作树或授权根")
  }
  const entry = (await worktrees(ctx, repo)).find((item) => item.uri === toUri(dir))
  if (!entry || entry.locked || entry.primary) {
    denied("只能移除本仓库已登记且未锁定的链接工作树")
  }
  const state = await status(ctx, dir)
  if (state.files.length || state.summary.head !== entry.head || state.summary.branch !== entry.branch) {
    conflict("目标工作树有改动或已切换分支")
  }
  const entries = (await git(ctx, dir, ["ls-files", "-v", "-z"])).split("\0").filter(Boolean)
  if (entries.some((entry) => !entry.startsWith("H "))) {
    conflict("索引含跳过检查的条目, 不能移除")
  }
  const tracked = new Set(entries.map((entry) => entry.slice(2)))
  const folders = new Set<string>()
  for (const file of tracked) {
    for (let parent = path.dirname(file); parent !== "."; parent = path.dirname(parent)) {
      folders.add(parent)
    }
  }
  const root = await fs.lstat(dir)
  const pending = [dir]
  while (pending.length) {
    const parent = pending.pop()!
    for (const name of await fs.readdir(parent)) {
      ctx.signal.throwIfAborted()
      const file = path.join(parent, name)
      const info = await fs.lstat(file)
      const key = path.relative(dir, file)
      if (info.dev !== root.dev || info.isSymbolicLink()) {
        denied("工作树包含挂载或符号链接")
      }
      if (info.isDirectory() && folders.has(key)) {
        pending.push(file)
      } else if (!info.isFile() || (key !== ".git" && !tracked.has(key))) {
        conflict("工作树含索引外文件或目录, 不能移除")
      }
    }
  }
  return { ...entry, count: tracked.size, identity: fileVersion(root) }
}

// 只接受已配置的单个远端. 本地传输只允许授权根内的裸仓库, 不能借 URL 读取任意本地目录.
async function remoteTarget(ctx: MobileContext, repo: Repo, remote: unknown, push: boolean) {
  if (typeof remote !== "string" || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(remote)) {
    invalid("需要已配置的远端名称")
  }
  if (!(await git(ctx, repo.dir, ["remote"])).split("\n").includes(remote)) {
    throw new MobileError(-32004, "远端不存在")
  }
  const urls = (await git(ctx, repo.dir, ["remote", "get-url", "--all", ...(push ? ["--push"] : []), remote]))
    .replace(/\n$/, "")
    .split("\n")
  if (urls.length !== 1) {
    denied("不支持多个远端地址")
  }
  const url = urls[0]
  if (path.isAbsolute(url)) {
    const dir = await ctx.path(url, "directory")
    await metadata(ctx, dir, dir, dir)
    if ((await git(ctx, dir, ["rev-parse", "--is-bare-repository", "--absolute-git-dir"])) !== "true\n" + dir + "\n") {
      denied("本地远端必须是裸仓库")
    }
    return { remote, url, protocol: "file" }
  }
  if (!/^(?:https:\/\/|ssh:\/\/|(?:[\w.-]+@)?[\w.-]+:[^:/])/.test(url)) {
    denied("远端仅允许 HTTPS、SSH 或授权根内的绝对路径")
  }
  return { remote, url, protocol: "https:ssh" }
}

// 预览和执行复用同一份校验. 版本绑定仓库、HEAD、索引状态、具体参数和受影响文件, 不把远端地址返回客户端.
async function plan(ctx: MobileContext, repo: Repo, action: string, params: Params) {
  const { dir } = repo
  const { summary, files, raw } = await status(ctx, dir)
  const impact: Params = { action, repo: summary.uri, branch: summary.branch, head: summary.head }
  const version = createHash("sha256").update(raw).update(repo.identity)
  const run = (args: string[]) => git(ctx, dir, args)
  let apply: () => Promise<string>
  if (action === "stage" || action === "unstage") {
    const paths = params.paths
    if (!Array.isArray(paths) || !paths.length || paths.length > 100) {
      invalid("paths 必须包含 1 到 100 个文件")
    }
    const names = new Set<string>()
    for (const value of paths) {
      const name = await filePath(ctx, repo, value)
      const file = files.find((item) => item.path === name)
      if (
        !file ||
        (action === "stage"
          ? file.worktree === "." && !file.conflict
          : [".", "?"].includes(file.index) || file.conflict)
      ) {
        conflict("目标文件没有对应的可操作改动")
      }
      if (names.has(name)) {
        invalid("文件路径重复")
      }
      names.add(name)
      // porcelain 的工作区标记不随再次编辑而改变, 单独核对实际文件版本.
      const stamp = await fs.lstat(path.join(dir, name)).then(fileVersion, (error) => {
        if (error.code !== "ENOENT") {
          throw error
        }
        return null
      })
      version.update(JSON.stringify(stamp))
    }
    impact.paths = [...names].map((name) => toUri(path.join(dir, name)))
    apply = () => run(action === "stage" ? ["add", "--", ...names] : ["reset", "-q", "--", ...names])
  } else if (action === "commit") {
    const message = params.message
    if (
      typeof message !== "string" ||
      !message.trim() ||
      message.includes("\0") ||
      Buffer.byteLength(message) > 16384
    ) {
      invalid("提交信息必须非空且不超过 16 KiB")
    }
    const staged = files.filter((file) => ![".", "?"].includes(file.index))
    if (!staged.length || files.some((file) => file.conflict)) {
      conflict("没有暂存内容或存在未解决冲突")
    }
    // 退出合并可以保留原索引和 HEAD, 但下一次提交的父项会变化. 合并状态属于当前工作树.
    try {
      const heads = (await pointer(ctx, path.join(repo.gitDir, "MERGE_HEAD"))).split("\n")
      if (!heads.every((id) => objectId.test(id))) conflict("合并父项无效")
      impact.mergeHeads = heads
    } catch (error) {
      if (!(error instanceof MobileError && error.code === -32004)) throw error
    }
    impact.paths = staged.map((file) => file.uri)
    impact.message = message
    apply = () => run(["commit", "-q", "-m", message])
  } else if (action === "removeWorktree") {
    const target = await ctx.path(params.path, "directory")
    const { identity, ...entry } = await removable(ctx, repo, target)
    version.update(identity)
    impact.path = entry.uri
    impact.worktree = entry
    apply = () => run(["worktree", "remove", "--", target])
  } else if (action === "pull" || action === "push") {
    if (!summary.branch || !summary.head || (action === "pull" && files.length)) {
      conflict("需要已提交的本地分支, 拉取前须保持工作区干净")
    }
    const branch = await checkBranch(ctx, repo, summary.branch)
    const { remote, url, protocol } = await remoteTarget(ctx, repo, params.remote, action === "push")
    const ref = "refs/heads/" + branch
    const head = summary.head
    version.update(url)
    impact.remote = remote
    impact.ref = ref
    if (action === "push") {
      // 固定提交和完整目标 ref, 不接受 refspec、强推、镜像或自动跟随标签.
      apply = () =>
        git(
          ctx,
          dir,
          ["push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no", "--", remote, head + ":" + ref],
          protocol,
        )
    } else {
      // 远端读取不占用文件写锁, 合并前在锁内再次验证本地状态, 不覆盖忽略文件.
      // ls-remote 将参数当作后缀模式, 不能将列表首项当作精确命中.
      const refs = await git(ctx, dir, ["ls-remote", "--refs", "--", remote, ref], protocol)
      const tip = refs
        .split("\n")
        .find((line) => line.endsWith("\t" + ref))
        ?.slice(0, -ref.length - 1)
      if (!tip || !objectId.test(tip)) {
        throw new MobileError(-32004, "远端没有同名分支")
      }
      impact.target = tip
      apply = async () => {
        await git(
          ctx,
          dir,
          [
            "fetch",
            "--no-tags",
            "--no-prune",
            "--no-recurse-submodules",
            "--no-write-fetch-head",
            "--refmap=",
            "--",
            remote,
            tip,
          ],
          protocol,
        )
        return ctx.exclusive(async () => {
          // 传输期间同一路径可能已换成相同 HEAD 的另一个仓库. 先复核授权和登记, 再比较状态.
          const current = await repository(ctx, await ctx.path(dir, "directory"))
          if (current.identity !== repo.identity || (await status(ctx, dir)).raw !== raw) {
            conflict("拉取期间本地状态已改变")
          }
          return run(["merge", "--ff-only", "--no-overwrite-ignore", "--no-autostash", "--no-edit", tip])
        })
      }
    }
  } else {
    const branch = await checkBranch(ctx, repo, params.branch)
    const id = (await branches(ctx, repo)).get(branch)
    impact.targetBranch = branch
    if (action === "createBranch") {
      if (!summary.head || id) {
        conflict("没有起点提交或分支已存在")
      }
      apply = () => run(["branch", "--no-track", "--", branch, "HEAD"])
    } else {
      if (!id) {
        throw new MobileError(-32004, "本地分支不存在")
      }
      impact.target = id
      if (action === "switchBranch") {
        if (files.length) {
          conflict("切换前请先处理本地改动")
        }
        apply = () => run(["switch", "--no-guess", "--no-overwrite-ignore", "--", branch])
      } else {
        const target = await ctx.path(params.path, "create")
        if (
          within(dir, target) ||
          within(path.dirname(repo.common), target) ||
          target.split(path.sep).includes(".git") ||
          /[\r\n]/.test(target)
        ) {
          denied("需要仓库外的新工作树目录")
        }
        impact.path = toUri(target)
        apply = () => run(["worktree", "add", "--", target, branch])
      }
    }
  }
  return { impact, version: version.update(JSON.stringify(impact)).digest("hex"), apply }
}

// 同一仓库的多个工作树共用 refs, 不能让两次确认在同一旧状态上同时生效.
const writers = new Set<string>()

export async function mobileGit(ctx: MobileContext, params: Params): Promise<unknown> {
  const { action } = params
  if (ctx.signal.aborted) {
    conflict("Git 请求已取消")
  }
  const change = action === "preview" ? params.change : action
  if (typeof change !== "string") {
    invalid("需要 Git 操作名称")
  }
  const mutating = Array.isArray(changes[change])
  const fields = mutating ? changes[change] : queries[change]
  if (!Array.isArray(fields) || (action === "preview" && !mutating)) {
    invalid("未知 Git 操作")
  }
  const allowed = ["action", ...fields]
  if (action !== "list") {
    allowed.push("repo")
  }
  if (mutating) {
    allowed.push(...(action === "preview" ? ["change"] : ["confirm", "version", "operationId"]))
  }
  if (Object.keys(params).some((key) => !allowed.includes(key))) {
    invalid("存在未支持的 Git 参数")
  }
  if (action === "list") {
    return list(ctx, params.directories)
  }
  const repo = await repository(ctx, await ctx.path(params.repo, "directory"))
  switch (action) {
    case "status":
    case "conflicts": {
      const { summary, files } = await status(ctx, repo.dir)
      return { ...summary, files: action === "status" ? files : files.filter((file) => file.conflict) }
    }
    case "diff":
      return diff(ctx, repo, params)
    case "log":
      return history(ctx, repo, params)
    case "show": {
      const commit = params.commit
      if (typeof commit !== "string" || !objectId.test(commit)) {
        invalid("需要完整提交 ID")
      }
      if ((await git(ctx, repo.dir, ["cat-file", "-t", commit])) !== "commit\n") {
        invalid("不是提交对象")
      }
      const patch = await git(ctx, repo.dir, [
        "show",
        ...patchOptions,
        "--no-show-signature",
        "--format=fuller",
        commit,
        "--",
      ])
      return { commit, patch }
    }
    case "branches":
      return { branches: [...(await branches(ctx, repo)).keys()] }
    case "worktrees":
      return { worktrees: await worktrees(ctx, repo) }
    case "preview": {
      const { impact, version } = await plan(ctx, repo, change, params)
      return { impact, version }
    }
  }

  if (params.confirm !== true) {
    denied("需要明确确认 Git 操作")
  }
  if (typeof params.version !== "string" || !/^[0-9a-f]{64}$/.test(params.version)) {
    invalid("需要预览返回的 version")
  }
  if (writers.has(repo.common)) {
    conflict("同一仓库有其他写入正在执行")
  }
  writers.add(repo.common)
  try {
    const execute = async () => {
      // 可能在等待其他移动写入时被替换. 重新核对仓库根与工作树的登记.
      const current = await repository(ctx, await ctx.path(params.repo, "directory"))
      if (current.identity !== repo.identity) {
        conflict("仓库已替换")
      }
      const { version, apply } = await plan(ctx, current, change, params)
      if (version !== params.version) {
        conflict("Git 状态或目标已改变, 请重新预览")
      }
      await apply()
      return { ok: true }
    }
    return await (action === "pull" || action === "push" ? execute() : ctx.exclusive(execute))
  } finally {
    writers.delete(repo.common)
  }
}
