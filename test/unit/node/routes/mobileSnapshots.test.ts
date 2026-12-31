import { strict as assert } from "assert"
import { execFile } from "child_process"
import { Stats } from "fs"
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rmdir, symlink, unlink } from "fs/promises"
import { tmpdir } from "os"
import { dirname, join, resolve, sep } from "path"
import { promisify } from "util"
import { mobileContext } from "../../../../src/node/routes/mobileBoundary"
import { mobileSnapshots } from "../../../../src/node/routes/mobileSnapshots"

// 只记录本次创建的临时对象. 断言失败时也不递归清扫目录或跟随链接.
async function fixture() {
  const root = await mkdtemp(join(await realpath(tmpdir()), "mobile-snapshots-"))
  const identities = new Map<string, Stats>()
  const remember = async (path: string) => {
    const stat = await lstat(path)
    identities.set(path, stat)
    return stat
  }
  await remember(root)
  const check = async (path: string) => {
    const saved = identities.get(path)
    const current = await lstat(path)
    assert(saved && saved.dev === current.dev && saved.ino === current.ino && saved.mode === current.mode)
    assert(path === root || (path.startsWith(root + sep) && resolve(path) === path))
    assert.equal(await realpath(dirname(path)), dirname(path))
    return current
  }
  const directory = async (path: string) => {
    await check(dirname(path))
    await mkdir(path)
    await remember(path)
    return path
  }
  const workspace = await directory(join(root, "workspace"))
  const dataDir = await directory(join(root, "data"))
  const create = async (path: string, text: string) => {
    await check(dirname(path))
    const handle = await open(path, "wx", 0o600)
    try {
      identities.set(path, await handle.stat())
      await handle.writeFile(text)
    } finally {
      await handle.close()
    }
  }
  const drop = async (path: string) => {
    const stat = await check(path)
    if (stat.isDirectory()) {
      await rmdir(path)
    } else {
      await unlink(path)
    }
    identities.delete(path)
  }
  const signal = new AbortController()
  const ctx = mobileContext(dataDir, signal.signal, false, [workspace])
  const ids = new Map<string, unknown>()
  const rpc = async (action: string, params: Record<string, unknown> = {}): Promise<any> => {
    const result: any = await mobileSnapshots(ctx, { workspace, action, ...params })
    if (action === "create") {
      ids.set(result.id, params.workspace ?? workspace)
    } else if (action === "remove") {
      ids.delete(result.id)
    }
    return result
  }
  return {
    workspace,
    dataDir,
    directory,
    create,
    drop,
    remember,
    rpc,
    check,
    async cleanup() {
      for (const [id, owner] of ids) {
        await rpc("remove", { workspace: owner, id, confirm: true })
      }
      for (const path of Array.from(identities.keys()).reverse()) {
        await drop(path)
      }
    },
  }
}

test("快照文件的父目录被删除后仍能比较其他文件, 不对消失的父目录签发恢复版本", async () => {
  const f = await fixture()
  try {
    const folder = await f.directory(join(f.workspace, "nested"))
    const lost = join(folder, "a")
    await f.create(lost, "a")
    await f.create(join(f.workspace, "b"), "b")
    const { id } = await f.rpc("create", { confirm: true, paths: ["nested/a", "b"] })
    await f.drop(lost)
    await f.drop(folder)
    const { files } = await f.rpc("compare", { id })
    const removed = files.find((file: { path: string }) => file.path === "nested/a")
    assert.equal(removed.status, "deleted")
    assert.equal(removed.version, undefined)
    assert.equal(files.find((file: { path: string }) => file.path === "b").status, "unchanged")
  } finally {
    await f.cleanup()
  }
})

test("工作区快照: Git 清单只选已跟踪文件, 比较两个快照并只恢复选中文件", async () => {
  const f = await fixture()
  try {
    const git = await f.directory(join(f.workspace, ".git"))
    await f.directory(join(git, "objects"))
    await f.directory(join(git, "refs"))
    await f.create(join(git, "HEAD"), "ref: refs/heads/main\n")
    const a = join(f.workspace, "一.txt")
    const b = join(f.workspace, "b")
    await f.create(a, "旧内容\n")
    await f.create(b, "未跟踪")
    // 只给本次独占新建的空仓库添加合成索引项, 不提交或接触真实仓库.
    const index = join(git, "index")
    await f.check(git)
    await assert.rejects(lstat(index), { code: "ENOENT" })
    await promisify(execFile)(
      "timeout",
      ["-k", "5s", "10s", "git", "update-index", "--add", "--cacheinfo", "100644", "1".repeat(40), "一.txt"],
      {
        cwd: f.workspace,
        env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_DIR: git },
      },
    )
    await f.remember(index)
    const original = await readFile(index)
    const { id } = await f.rpc("create", { confirm: true })
    assert.equal((await f.rpc("list")).items[0].id, id)
    await f.drop(a)
    await f.create(a, "新内容\n")
    const next = await f.rpc("create", { paths: ["一.txt", "b"], confirm: true })
    const comparison = await f.rpc("compare", { id, otherId: next.id })
    assert.deepEqual(comparison.files.map((row: any) => row.status).sort(), ["added", "modified"])
    const { files } = await f.rpc("compare", { id })
    assert.equal(files.length, 1)
    assert.equal(files[0].status, "modified")
    const preview = await f.rpc("compare", { id, path: "一.txt" })
    assert.equal(preview.files[0].before.text, "旧内容\n")
    assert.equal(preview.files[0].after.text, "新内容\n")
    const other = await f.rpc("compare", { id: next.id, path: "一.txt" })
    assert.notEqual(other.files[0].version, files[0].version)
    await assert.rejects(f.rpc("restore", { id: next.id, files, confirm: true }), { code: -32009 })
    await assert.rejects(f.rpc("restore", { id, files }), { code: -32001 })
    await f.rpc("restore", { id, files, confirm: true })
    await f.remember(a)
    assert.equal(await readFile(a, "utf8"), "旧内容\n")
    assert.equal(await readFile(b, "utf8"), "未跟踪")
    assert.deepEqual(await readFile(index), original)
    await assert.rejects(f.rpc("restore", { id, files, confirm: true }), { code: -32009 })
    await assert.rejects(f.rpc("remove", { id }), { code: -32001 })
    await f.rpc("remove", { id, confirm: true })
    await assert.rejects(f.rpc("compare", { id }), { code: -32004 })
  } finally {
    await f.cleanup()
  }
})

test("工作区快照: 整批预检冲突, 仅恢复缺失文件, 拒绝跨界路径和链接", async () => {
  const f = await fixture()
  try {
    const a = join(f.workspace, "a")
    const b = join(f.workspace, "b")
    await f.create(a, "a")
    await f.create(b, "b")
    const paths = ["a", "b"]
    await assert.rejects(f.rpc("create", { paths }), { code: -32001 })
    await assert.rejects(f.rpc("create", { paths: ["../data"], confirm: true }), { code: -32602 })
    await assert.rejects(f.rpc("create", { files: paths, confirm: true }), { code: -32602 })
    const { id } = await f.rpc("create", { paths, confirm: true })
    await f.drop(a)
    await f.drop(b)
    await f.create(b, "c")
    const { files } = await f.rpc("compare", { id })
    const restore = (files: unknown) => f.rpc("restore", { id, confirm: true, files })
    await assert.rejects(restore([{ path: "a" }]), { code: -32602 })
    await assert.rejects(restore([files[0], files[0]]), { code: -32602 })
    await f.drop(b)
    await f.create(b, "d")
    await assert.rejects(restore(files), { code: -32009 })
    await assert.rejects(lstat(a), { code: "ENOENT" })
    await restore([files[0]])
    await f.remember(a)
    assert.equal(await readFile(a, "utf8"), "a")
    assert.equal(await readFile(b, "utf8"), "d")
    const latest = await f.rpc("compare", { id })
    await f.drop(b)
    await f.check(f.workspace)
    await symlink(a, b)
    await f.remember(b)
    await assert.rejects(restore(latest.files.filter((row: any) => row.path === "b")), { code: -32001 })
    assert.equal(await readFile(a, "utf8"), "a")
    await assert.rejects(f.rpc("compare", { id: "../invalid" }), { code: -32602 })
    await assert.rejects(f.rpc("create", { paths, confirm: true }), { code: -32001 })
  } finally {
    await f.cleanup()
  }
})

test("工作区快照: 拒绝跨工作区、超额、隐藏 Git 元数据及父目录链接", async () => {
  const f = await fixture()
  try {
    const base = await f.directory(join(f.workspace, "project"))
    await f.create(join(base, "empty"), "")
    const paths = ["project/empty"]
    const { id } = await f.rpc("create", { paths, confirm: true })
    assert.equal((await f.rpc("create", { paths, confirm: true })).id, id)
    assert.equal((await f.rpc("compare", { id })).files[0].status, "unchanged")
    await assert.rejects(f.rpc("compare", { id, workspace: base }), { code: -32004 })
    await assert.rejects(f.rpc("create", { paths: [".git/config"], confirm: true }), { code: -32602 })
    await assert.rejects(f.rpc("create", { paths: Array.from({ length: 513 }, (_, i) => String(i)), confirm: true }), {
      code: -32013,
    })
    const linked = join(f.workspace, "linked")
    await f.check(f.workspace)
    await symlink(base, linked)
    await f.remember(linked)
    await assert.rejects(f.rpc("create", { paths: ["linked/empty"], confirm: true }), { code: -32001 })
    const git = await f.directory(join(f.workspace, ".git"))
    await f.create(join(git, "config"), "synthetic")
    await assert.rejects(f.rpc("create", { workspace: git, paths: ["config"], confirm: true }), { code: -32001 })
  } finally {
    await f.cleanup()
  }
})
