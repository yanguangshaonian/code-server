import { strict as assert } from "assert"
import { promises as fs } from "fs"
import * as os from "os"
import * as path from "path"
import { mobileContext, mobilePath, toUri } from "../../../../src/node/routes/mobileBoundary"

test("mobile: only canonical children of configured roots, no symlinks or root replacement", async () => {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "studio-boundary-"))
  const identity = await fs.stat(dir)
  const root = path.join(dir, "project")
  const signal = new AbortController().signal
  try {
    await fs.mkdir(root)
    await fs.symlink(dir, path.join(root, "link"))
    const ctx = mobileContext(dir, signal, false, [root])
    assert.equal(await ctx.path(toUri(root), "directory"), root)
    assert.equal(await ctx.path(path.join(root, "new"), "create"), path.join(root, "new"))
    for (const target of [
      dir,
      root + "-other",
      root + "/link",
      root + "/link/new",
      root + "/../project/file",
      "file://other" + root,
      toUri(root) + "/%2e%2e/x",
      "relative",
    ]) {
      await assert.rejects(ctx.path(target, "write"))
    }
    await assert.rejects(ctx.path(root, "write"))
    await assert.rejects(ctx.path(root, "create"))
    await assert.rejects(ctx.path(root + "/missing"))
  } finally {
    const current = await fs.lstat(dir)
    assert.equal(await fs.realpath(dir), dir)
    assert.equal(current.dev, identity.dev)
    assert.equal(current.ino, identity.ino)
    if (
      await fs.lstat(root + "/link").then(
        (s) => s.isSymbolicLink(),
        () => false,
      )
    ) {
      assert.equal(await fs.realpath(root), root)
      assert.equal(await fs.readlink(root + "/link"), dir)
      await fs.unlink(root + "/link")
    }
    if (
      await fs.lstat(root).then(
        (s) => s.isDirectory(),
        () => false,
      )
    )
      await fs.rmdir(root)
    await fs.rmdir(dir)
  }
})

test("路径解析不接受会被 URL 或 UTF-8 静默改写的文件名", () => {
  assert.equal(mobilePath("file:///project/a%20"), "/project/a ")
  for (const value of [
    "file:///project/a ",
    "file:///project/a\u001f",
    "file:///project/a\tb",
    "/project/\ud800",
    "file:///project/%00",
  ]) {
    assert.throws(() => mobilePath(value), { code: -32602 })
  }
})

test("已有文件不能通过授权目录内的额外硬链接被访问", async () => {
  const base = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "studio-links-"))
  const id = await fs.lstat(base)
  const root = path.join(base, "root")
  const outside = path.join(base, "outside")
  const alias = path.join(root, "alias")
  await fs.mkdir(root)
  const dir = await fs.lstat(root)
  await fs.writeFile(outside, "synthetic", { flag: "wx" })
  const file = await fs.lstat(outside)
  try {
    await fs.link(outside, alias)
    const ctx = mobileContext(base, new AbortController().signal, false, [root])
    await assert.rejects(ctx.path(alias), { code: -32001 })
    await assert.rejects(ctx.path(alias, "write"), { code: -32001 })
  } finally {
    const plan = [
      [alias, file],
      [outside, file],
      [root, dir],
      [base, id],
    ] as const
    for (const [name, expected] of plan) {
      const entry = await fs.lstat(name)
      assert.equal(await fs.realpath(name), name)
      assert(entry.dev === id.dev && entry.ino === expected.ino && entry.isDirectory() === expected.isDirectory())
    }
    for (const [name, expected] of plan) {
      assert.equal((await fs.lstat(name)).ino, expected.ino)
      if (expected.isDirectory()) await fs.rmdir(name)
      else await fs.unlink(name)
    }
  }
})
