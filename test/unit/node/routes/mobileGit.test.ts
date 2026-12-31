import { strict as assert } from "assert"
import childProcess, { execFileSync } from "child_process"
import { promises as fs } from "fs"
import { tmpdir } from "os"
import * as path from "path"
import { MobileContext, mobileContext, toUri } from "../../../../src/node/routes/mobileBoundary"
import { mobileGit } from "../../../../src/node/routes/mobileGit"

// 只在本次独占创建的目录内构造仓库, 不使用宿主身份、钩子或网络.
async function fixture(run: (root: string, repo: string, ctx: MobileContext) => Promise<void>): Promise<void> {
  const base = await fs.realpath(tmpdir())
  const root = await fs.mkdtemp(path.join(base, "mobile-git-"))
  const original = await fs.lstat(root)
  const repo = path.join(root, "repo")
  const ctx = mobileContext(root, new AbortController().signal, true, [root])
  const globals = {
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  }
  process.env.GIT_CONFIG_GLOBAL = "/dev/null"
  process.env.GIT_CONFIG_NOSYSTEM = "1"
  try {
    await fs.mkdir(repo)
    git(repo, "init", "-q", "-b", "main")
    git(repo, "config", "user.name", "Test")
    git(repo, "config", "user.email", "test@example.invalid")
    await run(root, repo, ctx)
  } finally {
    for (const [key, value] of Object.entries(globals)) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
    // 拒绝替换过的根、挂载点和非测试对象. rm 对符号链接只删除链接本身.
    const current = await fs.lstat(root)
    assert.equal(path.dirname(root), base)
    assert.match(path.basename(root), /^mobile-git-[a-zA-Z0-9]{6}$/)
    assert.equal(await fs.realpath(root), root)
    assert(current.isDirectory() && current.dev === original.dev && current.ino === original.ino)
    async function checkTree(dir: string): Promise<void> {
      for (const name of await fs.readdir(dir)) {
        const file = path.join(dir, name)
        const info = await fs.lstat(file)
        assert.equal(info.dev, original.dev)
        if (info.isDirectory()) {
          await checkTree(file)
        } else {
          assert(info.isFile() || info.isSymbolicLink())
        }
      }
    }
    await checkTree(root)
    await fs.rm(root, { recursive: true })
  }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("timeout", ["-k", "5s", "10s", "git", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ALLOW_PROTOCOL: "file",
    },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
}

function client(ctx: MobileContext, repo: string) {
  const call = (action: string, fields: Record<string, unknown> = {}): Promise<any> =>
    mobileGit(ctx, action === "list" ? { action, ...fields } : { repo: toUri(repo), action, ...fields })
  const preview = (change: string, fields: Record<string, unknown>) => call("preview", { change, ...fields })
  const write = async (action: string, fields: Record<string, unknown>) => {
    const { version } = await preview(action, fields)
    const result = await call(action, { ...fields, version, confirm: true })
    assert.equal(result.ok, true)
  }
  return { call, preview, write }
}

test("Git: 仓库边界、精确路径、初始提交和预览过期", async () => {
  await fixture(async (root, repo, ctx) => {
    const { call, preview, write } = client(ctx, repo)
    const file = path.join(repo, "a[*]\nb")
    const other = path.join(repo, "a*\nb")
    await fs.writeFile(file, "one\n", { flag: "wx" })
    await fs.writeFile(other, "other\n", { flag: "wx" })
    const { repositories } = await call("list", { directories: [root, repo, toUri(repo)] })
    assert.deepEqual(
      repositories.map((item: any) => [item.uri, item.branch, item.head]),
      [[toUri(repo), "main", null]],
    )
    assert.equal((await call("status")).files.length, 2)
    await assert.rejects(call("log", { limit: 101 }), { code: -32602 })
    await assert.rejects(call("diff", { path: file, staged: "false" }), { code: -32602 })
    await assert.rejects(preview("unstage", { paths: [file] }), { code: -32009 })
    assert.match((await call("diff", { path: toUri(file) })).patch, /\+one/)
    const stage = { paths: [toUri(file)] }
    await assert.rejects(call("stage", stage), { code: -32001 })
    await assert.rejects(preview("stage", { ...stage, force: true }), { code: -32602 })
    await assert.rejects(call("status", { args: ["--help"] }), { code: -32602 })
    await assert.rejects(preview("status", {}), { code: -32602 })
    const { version } = await preview("stage", stage)
    await assert.rejects(call("stage", { paths: [other], version, confirm: true }), { code: -32009 })
    await fs.appendFile(file, "two\n")
    await assert.rejects(call("stage", { ...stage, version, confirm: true }), { code: -32009 })
    assert.equal(git(repo, "ls-files"), "")
    await write("stage", stage)
    assert.equal(git(repo, "ls-files", "-z"), path.basename(file) + "\0")
    assert.match((await call("diff", { path: file, staged: true })).patch, /\+two/)
    await write("unstage", stage)
    assert.equal(git(repo, "ls-files"), "")
    await write("stage", stage)
    await write("commit", { message: "first" })
    const { commits } = await call("log", { limit: 1 })
    assert.equal(commits[0].subject, "first")
    assert.match((await call("show", { commit: commits[0].id })).patch, /\+one/)
    assert.equal((await call("status")).files[0].uri, toUri(other))
    await assert.rejects(call("show", { commit: "--output=bad" }), { code: -32602 })
    await assert.rejects(preview("createBranch", { branch: "-f" }), { code: -32602 })
    await assert.rejects(preview("stage", { paths: [path.join(repo, ".git", "config")] }), { code: -32001 })
    await assert.rejects(preview("stage", { paths: [path.join(root, "elsewhere")] }), { code: -32001 })
    await assert.rejects(call("status", { repo: root }), { code: -32004 })
    const link = path.join(repo, "link")
    await fs.symlink(other, link)
    await assert.rejects(preview("stage", { paths: [link] }), { code: -32001 })
    const nested = path.join(repo, "nested")
    await fs.mkdir(nested)
    await assert.rejects(call("status", { repo: nested }), { code: -32004 })
    await fs.writeFile(path.join(nested, ".git"), "gitdir: " + path.dirname(root) + "\n", { flag: "wx" })
    await assert.rejects(call("status", { repo: nested }), { code: -32001 })
    const aborted = new AbortController()
    aborted.abort()
    await assert.rejects(mobileGit({ ...ctx, signal: aborted.signal }, { repo, action: "status" }), { code: -32009 })
  })
})

test("Git: 分支、冲突文件和脏工作树保护", async () => {
  await fixture(async (root, repo, ctx) => {
    const { call, preview, write } = client(ctx, repo)
    const file = path.join(repo, "file")
    await fs.writeFile(file, "base\n", { flag: "wx" })
    git(repo, "add", "file")
    git(repo, "commit", "-qm", "base")
    await write("createBranch", { branch: "feature/test" })
    assert((await call("branches")).branches.includes("feature/test"))
    const target = path.join(root, "work tree")
    await write("addWorktree", { path: target, branch: "feature/test" })
    assert.equal((await call("worktrees")).worktrees.length, 2)
    assert.equal((await call("status", { repo: target })).branch, "feature/test")
    await assert.rejects(preview("removeWorktree", { path: repo }), { code: -32001 })
    const remove = { path: target }
    const before = await preview("removeWorktree", remove)
    git(target, "update-index", "--assume-unchanged", "file")
    await assert.rejects(preview("removeWorktree", remove), { code: -32009 })
    git(target, "update-index", "--no-assume-unchanged", "file")
    assert.equal(before.impact.path, toUri(target))
    await fs.appendFile(path.join(target, "file"), "feature\n")
    await assert.rejects(call("removeWorktree", { ...remove, version: before.version, confirm: true }), {
      code: -32009,
    })
    git(target, "commit", "-qam", "feature")
    await write("removeWorktree", remove)
    await assert.rejects(fs.stat(target), { code: "ENOENT" })
    await write("switchBranch", { branch: "feature/test" })
    assert.equal((await call("status")).branch, "feature/test")
    await write("switchBranch", { branch: "main" })
    await fs.appendFile(file, "main\n")
    await assert.rejects(preview("switchBranch", { branch: "feature/test" }), { code: -32009 })
    git(repo, "commit", "-qam", "main")
    assert.throws(() => git(repo, "merge", "feature/test"))
    const { files } = await call("conflicts")
    assert.deepEqual(
      files.map((item: any) => item.uri),
      [toUri(file)],
    )
    await assert.rejects(preview("commit", { message: "unresolved" }), { code: -32009 })
    await write("stage", { paths: [file] })
    assert.equal((await call("conflicts")).files.length, 0)
  })
})

test("Git: 只向已配置的同名分支推送和快进拉取, 远端使用本地样例", async () => {
  await fixture(async (root, repo, ctx) => {
    const { preview, write } = client(ctx, repo)
    await fs.writeFile(path.join(repo, "f"), "a\n", { flag: "wx" })
    git(repo, "add", "f")
    git(repo, "commit", "-qm", "base")
    const remote = path.join(root, "bare")
    git(root, "init", "-q", "-b", "main", "--bare", remote)
    git(repo, "remote", "add", "origin", remote)
    const fields = { remote: "origin" }
    await assert.rejects(preview("push", { remote: "--mirror" }), { code: -32602 })
    await assert.rejects(preview("push", { remote: remote }), { code: -32602 })
    await write("push", fields)
    assert.equal(git(remote, "rev-parse", "HEAD"), git(repo, "rev-parse", "HEAD"))
    const peer = path.join(root, "peer")
    git(root, "clone", "-q", remote, peer)
    await fs.appendFile(path.join(peer, "f"), "b\n")
    git(peer, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qam", "next")
    git(peer, "push", "-q", "origin", "main")
    await write("pull", fields)
    assert.equal(git(repo, "rev-parse", "HEAD"), git(peer, "rev-parse", "HEAD"))
    await fs.appendFile(path.join(repo, "f"), "local\n")
    git(repo, "commit", "-qam", "local")
    await fs.appendFile(path.join(peer, "f"), "remote\n")
    git(peer, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qam", "remote")
    git(peer, "push", "-q", "origin", "main")
    const local = git(repo, "rev-parse", "HEAD")
    await assert.rejects(write("push", fields), { code: -32009 })
    await assert.rejects(write("pull", fields), { code: -32009 })
    assert.equal(git(repo, "rev-parse", "HEAD"), local)
    assert.equal(git(remote, "rev-parse", "HEAD"), git(peer, "rev-parse", "HEAD"))
  })
})

test("Git: 已删除目录中的文件仍可按原路径比较和暂存", async () => {
  await fixture(async (root, repo, ctx) => {
    const { call, write } = client(ctx, repo)
    const dir = path.join(repo, "src")
    const file = path.join(dir, "gone")
    await fs.mkdir(dir)
    await fs.writeFile(file, "gone\n", { flag: "wx" })
    git(repo, "add", "--", "src/gone")
    git(repo, "commit", "-qm", "base")
    // 此命令只移除合成仓库中已提交且未修改的单个文件.
    assert.equal(await ctx.path(file, "write"), file)
    assert.equal(await fs.readFile(file, "utf8"), "gone\n")
    git(repo, "rm", "--", "src/gone")
    git(repo, "reset", "-q", "--", "src/gone")
    assert.match((await call("diff", { path: file })).patch, /-gone/)
    await write("stage", { paths: [file] })
    assert.equal((await call("status")).files[0].index, "D")
    await write("unstage", { paths: [file] })
    assert.equal((await call("status")).files[0].worktree, "D")
  })
})

test("Git: 拒绝仓库级外部过滤命令和越界链接元数据", async () => {
  await fixture(async (root, repo, ctx) => {
    const { call } = client(ctx, repo)
    git(repo, "config", "filter.example.clean", "false")
    await assert.rejects(call("status"), { code: -32001 })
    const second = path.join(root, "second")
    await fs.mkdir(second)
    await fs.symlink(path.join(repo, ".git"), path.join(second, ".git"))
    await assert.rejects(call("status", { repo: second }), { code: -32001 })
  })
})

test("Git: 被忽略文件不可被切换分支覆盖, 也不能随工作树移除", async () => {
  await fixture(async (root, repo, ctx) => {
    const { preview, write } = client(ctx, repo)
    await fs.writeFile(path.join(repo, ".gitignore"), "local.txt\n", { flag: "wx" })
    git(repo, "add", ".gitignore")
    git(repo, "commit", "-qm", "base")
    await write("createBranch", { branch: "feature" })
    const target = path.join(root, "other")
    await write("addWorktree", { path: target, branch: "feature" })
    await fs.writeFile(path.join(target, "local.txt"), "remote\n", { flag: "wx" })
    await assert.rejects(preview("removeWorktree", { path: target }), { code: -32009 })
    git(target, "add", "-f", "--", "local.txt")
    git(target, "commit", "-qm", "feature")
    await write("removeWorktree", { path: target })
    const ignored = path.join(repo, "local.txt")
    await fs.writeFile(ignored, "local\n", { flag: "wx" })
    await assert.rejects(write("switchBranch", { branch: "feature" }), { code: -32009 })
    assert.equal(await fs.readFile(ignored, "utf8"), "local\n")
    assert.equal(git(repo, "branch", "--show-current"), "main")
  })
})

test("Git: 预览不允许复用到新仓库, 不支持任意远端或非提交对象", async () => {
  await fixture(async (root, repo, ctx) => {
    const { call, preview, write } = client(ctx, repo)
    const file = path.join(repo, "regular")
    await fs.writeFile(file, "test", { flag: "wx" })
    await write("stage", { paths: [file] })
    const commit = await preview("commit", { message: "one" })
    await assert.rejects(call("commit", { message: "two", version: commit.version, confirm: true }), { code: -32009 })
    await write("commit", { message: "one" })
    await assert.rejects(call("show", { commit: git(repo, "rev-parse", "HEAD:regular") }), { code: -32602 })
    await assert.rejects(preview("push", { remote: "missing" }), { code: -32004 })
    git(repo, "remote", "add", "bad", path.dirname(root))
    await assert.rejects(preview("push", { remote: "bad" }), { code: -32001 })
    const other = path.join(root, "other")
    git(root, "clone", "-q", repo, other)
    const branch = { branch: "test" }
    const { version } = await preview("createBranch", branch)
    await assert.rejects(call("createBranch", { ...branch, repo: other, version, confirm: true }), { code: -32009 })
    assert(!git(other, "branch", "--list", "test"))
  })
})

// 合成传输与状态, 仅使用临时仓库的真实目录和元数据. 不接触网络, 不执行合并或提交.
test.each(["精确选择远端分支", "拉取后复核工作树", "提交绑定合并父项"])("Git: %s", async (scenario) => {
  await fixture(async (root, repo, ctx) => {
    const head = "1".repeat(40)
    const tip = "2".repeat(40)
    const other = "3".repeat(40)
    const suffix = other + "\trefs/heads/a/refs/heads/main\n"
    let refs = tip + "\trefs/heads/main\n"
    let staged = ""
    let replaced = false
    const commands: string[] = []
    const gitDir = path.join(repo, ".git")
    const lstat = fs.lstat
    const stat = jest.spyOn(fs, "lstat").mockImplementation((name) => lstat(replaced && name === repo ? root : name))
    const executor = jest.spyOn(childProcess, "execFile").mockImplementation((_file, args, _options, callback) => {
      const cmd = args!.slice(args!.indexOf("maintenance.auto=false") + 1)
      commands.push(cmd[0])
      const responses: Record<string, string> = {
        config: "",
        "rev-parse": [repo, gitDir, gitDir, ""].join("\n"),
        status: "# branch.oid " + head + "\0# branch.head main\0" + staged,
        "check-ref-format": "",
        remote: cmd.length === 1 ? "origin\n" : "https://example.invalid/demo\n",
        "ls-remote": refs,
        fetch: "",
        merge: "",
        commit: "",
      }
      assert.ok(cmd[0] in responses)
      if (cmd[0] === "fetch") replaced = true
      callback!(null, responses[cmd[0]], "")
      return { stdin: null } as childProcess.ChildProcess
    })
    try {
      const { call, preview } = client(ctx, repo)
      const field = { remote: "origin" }
      if (scenario === "精确选择远端分支") {
        refs = suffix + refs
        assert.equal((await preview("pull", field)).impact.target, tip)
        refs = suffix
        await assert.rejects(preview("pull", field), { code: -32004 })
        return
      }
      if (scenario === "拉取后复核工作树") {
        const { version } = await preview("pull", field)
        await assert.rejects(call("pull", { ...field, confirm: true, version }), { code: -32009 })
        assert.ok(commands.includes("fetch") && !commands.includes("merge"))
        return
      }
      staged = "1 M. N... 100644 100644 100644 " + head + " " + tip + " a.txt\0"
      const message = { message: "合成提交" }
      const ordinary = await preview("commit", message)
      assert.equal(await ctx.path(gitDir, "directory"), gitDir)
      await fs.writeFile(path.join(gitDir, "MERGE_HEAD"), other + "\n", { flag: "wx" })
      const merging = await preview("commit", message)
      assert.deepEqual(merging.impact.mergeHeads, [other])
      assert.notEqual(merging.version, ordinary.version)
      await assert.rejects(call("commit", { ...message, version: ordinary.version, confirm: true }), { code: -32009 })
      assert.ok(!commands.includes("commit"))
    } finally {
      executor.mockRestore()
      stat.mockRestore()
    }
  })
})
