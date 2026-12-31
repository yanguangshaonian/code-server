import { strict as assert } from "assert"
import { promises as fs } from "fs"
import * as os from "os"
import * as path from "path"
import { mobileContext, toUri } from "../../../../src/node/routes/mobileBoundary"
import { mobileResource } from "../../../../src/node/routes/mobileResources"

test("mobile: partial read, stale writes, no-clobber, recursive rejection and per-item batch results", async () => {
  const base = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "studio-resource-"))
  const id = await fs.stat(base)
  const ctx = mobileContext(base, new AbortController().signal, false, [base])
  const uri = toUri(path.join(base, "a"))
  const call = (method: string, args: Record<string, unknown>) =>
    mobileResource(ctx, method, { channel: "ahp-root://", uri, ...args })
  try {
    await call("resourceWrite", { createOnly: true, data: "abcdef", encoding: "utf-8" })
    const { etag } = (await call("resourceResolve", {})) as { etag: string }
    assert.deepEqual(await call("resourceRead", { position: 2, length: 2, encoding: "base64" }), {
      size: 6,
      data: "Y2Q=",
      encoding: "base64",
    })
    await assert.rejects(call("resourceRead", { length: -1 }))
    await assert.rejects(call("resourceWrite", { data: "bad", encoding: "utf-8" }))
    const updates = await Promise.allSettled(
      ["g", "h"].map((data) => call("resourceWrite", { data, encoding: "utf-8", mode: "append", ifMatch: etag })),
    )
    assert.equal(updates.filter((x) => x.status === "fulfilled").length, 1)
    assert.equal(((await call("resourceRead", {})) as { data: string }).data.length, 7)
    await assert.rejects(call("resourceCopy", { source: uri, destination: uri }))
    await assert.rejects(call("resourceDelete", { uri: toUri(base), confirm: true, recursive: true }))
    const result = (await call("vscode/workspaceFiles", {
      items: [
        { method: "resourceCopy", source: uri, destination: uri + "2" },
        { method: "resourceMkdir", uri: uri + "2" },
      ],
    })) as { items: { error?: unknown }[] }
    assert.equal(result.items.length, 2)
    assert(!result.items[0].error && result.items[1].error)
    const info2 = (await call("resourceResolve", { uri: uri + "2" })) as { etag: string }
    await call("resourceWrite", { uri: uri + "2", data: "/w==", encoding: "base64", ifMatch: info2.etag })
    assert.deepEqual(await call("resourceRead", { uri: uri + "2" }), { data: "/w==", encoding: "base64" })
    await assert.rejects(call("resourceWrite", { uri: uri + "3", data: "/w==", encoding: ["base64"] }), {
      code: -32602,
    })
    const dir = uri + "3"
    await call("resourceMkdir", { uri: dir })
    await fs.symlink(base, path.join(base, "a3/link"))
    const info = (await call("resourceResolve", { uri: dir })) as { etag: string }
    await assert.rejects(call("resourceDelete", { uri: dir, ifMatch: info.etag, recursive: true, confirm: true }))
    assert.equal(await fs.readlink(path.join(base, "a3/link")), base)
  } finally {
    const cur = await fs.lstat(base)
    assert(cur.isDirectory() && id.dev === cur.dev && id.ino === cur.ino && (await fs.realpath(base)) === base)
    const plan = await Promise.all(
      ["a3/link", "a3", "a2", "a"].map(async (name) => {
        const p = path.join(base, name)
        const st = await fs.lstat(p).catch(() => undefined)
        if (!st) return
        assert.equal(await fs.realpath(path.dirname(p)), path.dirname(p))
        assert.equal(st.dev, id.dev)
        assert(
          name === "a3/link"
            ? st.isSymbolicLink() && (await fs.readlink(p)) === base
            : name === "a3"
              ? st.isDirectory()
              : st.isFile(),
        )
        return { p, st }
      }),
    )
    for (const item of plan)
      if (item) {
        assert.equal((await fs.lstat(item.p)).ino, item.st.ino)
        if (item.st.isDirectory()) await fs.rmdir(item.p)
        else await fs.unlink(item.p)
      }
    await fs.rmdir(base)
  }
})

// 独立私有目录, 每项只允许测试点名的普通文件或目录. 先核对全部对象再从叶子清理.
async function fixture(
  names: string[],
  run: (base: string, call: (method: string, params: Record<string, unknown>) => Promise<unknown>) => Promise<void>,
) {
  const base = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "studio-ahp-"))
  const id = await fs.lstat(base)
  const ctx = mobileContext(base, new AbortController().signal, false, [base])
  try {
    await run(base, (method, p) => mobileResource(ctx, method, { channel: "ahp-root://", ...p }))
  } finally {
    const cur = await fs.lstat(base)
    assert(cur.isDirectory() && cur.dev === id.dev && cur.ino === id.ino && (await fs.realpath(base)) === base)
    const plan = []
    for (const name of names) {
      const dir = name.endsWith("/")
      const target = path.resolve(base, name)
      assert(target.startsWith(base + path.sep))
      const st = await fs.lstat(target).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e
        return undefined
      })
      if (!st) continue
      assert(st.dev === id.dev && (dir ? st.isDirectory() : st.isFile()) && (await fs.realpath(target)) === target)
      plan.push({ target, st })
    }
    for (const { target, st } of plan) {
      const check = await fs.lstat(target)
      assert(check.dev === st.dev && check.ino === st.ino && (await fs.realpath(target)) === target)
      if (st.isDirectory()) await fs.rmdir(target)
      else await fs.unlink(target)
    }
    assert.equal((await fs.lstat(base)).ino, id.ino)
    await fs.rmdir(base)
  }
}

test("AHP mkdir 逐层创建并且幂等, 同名文件不能覆盖", async () => {
  await fixture(["top/sub/f", "top/sub/", "top/"], async (base, call) => {
    const uri = toUri(path.join(base, "top/sub"))
    assert.deepEqual(await call("resourceMkdir", { uri }), {})
    assert.deepEqual(await call("resourceMkdir", { uri }), {})
    await fs.writeFile(path.join(base, "top/sub/f"), "x", { flag: "wx" })
    await assert.rejects(call("resourceMkdir", { uri: uri + "/f" }), { code: -32009, message: "目标已存在" })
    assert.equal(await fs.readFile(path.join(base, "top/sub/f"), "utf8"), "x")
  })
})

test("AHP resourceRequest 区分读和写, 不能把只读根当作可写目标", async () => {
  await fixture([], async (base, call) => {
    const uri = toUri(path.join(base, "new"))
    assert.deepEqual(await call("resourceRequest", { uri, write: true }), {})
    await assert.rejects(call("resourceRequest", { uri }), { code: -32004 })
    await assert.rejects(call("resourceRequest", { uri: toUri(base), write: true }), { code: -32001 })
    await assert.rejects(call("resourceRequest", { uri: toUri(base), read: "true" }), { code: -32602 })
  })
})

test("AHP 参数类型错误不能触发写入和删除", async () => {
  await fixture(["file"], async (base, call) => {
    const uri = toUri(path.join(base, "file"))
    await assert.rejects(call("resourceWrite", { uri, data: "a", encoding: "utf-8", createOnly: "true" }), {
      code: -32602,
    })
    await call("resourceWrite", { uri, data: "a", encoding: "utf-8", createOnly: true })
    const { etag } = (await call("resourceResolve", { uri })) as { etag: string }
    await assert.rejects(call("resourceDelete", { uri, ifMatch: etag, confirm: true, recursive: "false" }), {
      code: -32602,
    })
    assert.equal(await fs.readFile(path.join(base, "file"), "utf8"), "a")
  })
})

test("移动目标在最后一次检查后出现, 不得覆盖", async () => {
  await fixture(["source", "target"], async (base, call) => {
    const source = path.join(base, "source"),
      destination = path.join(base, "target")
    await fs.writeFile(source, "one", { flag: "wx" })
    const { etag } = (await call("resourceResolve", { uri: source })) as { etag: string }
    // 在描述符对应的目标查无此项时, 模拟另一个客户端独占创建同名文件.
    const lstat = fs.lstat
    let injected = false
    fs.lstat = (async (name: string, ...args: []) => {
      try {
        return await lstat(name, ...args)
      } catch (error) {
        if (
          !injected &&
          (error as NodeJS.ErrnoException).code === "ENOENT" &&
          /^\/proc\/self\/fd\/\d+\/target$/.test(name) &&
          (await fs.realpath(path.dirname(name))) === base
        ) {
          injected = true
          await fs.writeFile(destination, "two", { flag: "wx" })
        }
        throw error
      }
    }) as typeof fs.lstat
    try {
      await assert.rejects(
        call("resourceMove", { source, destination, confirm: true, ifMatch: etag, failIfExists: true }),
        { code: -32009, message: "目标已存在" },
      )
    } finally {
      fs.lstat = lstat
    }
    assert(injected)
    assert.equal(await fs.readFile(destination, "utf8"), "two")
    assert.equal(await fs.readFile(source, "utf8"), "one")
  })
})

test("移动目录保留子项, 默认删除不递归, 显式递归才移除", async () => {
  await fixture(["a/file", "b/file", "a/", "b/"], async (base, call) => {
    const source = path.join(base, "a"),
      destination = path.join(base, "b")
    await fs.mkdir(source)
    await fs.writeFile(path.join(source, "file"), "x", { flag: "wx" })
    const version = async (uri: string) => ((await call("resourceResolve", { uri })) as { etag: string }).etag
    await call("resourceMove", { source, destination, ifMatch: await version(source), confirm: true })
    const params = { uri: destination, confirm: true, ifMatch: await version(destination) }
    await assert.rejects(call("resourceDelete", params))
    assert.equal(await fs.readFile(path.join(destination, "file"), "utf8"), "x")
    await call("resourceDelete", { ...params, recursive: true })
    assert.equal((await fs.readdir(base)).length, 0)
  })
})

test("目录清单和递归源必须排除同设备嵌套挂载", async () => {
  await fixture(["tree/item", "tree/"], async (base, call) => {
    const uri = path.join(base, "tree")
    const child = path.join(uri, "item")
    await fs.mkdir(uri)
    await fs.writeFile(child, "x", { flag: "wx" })
    const { etag } = (await call("resourceResolve", { uri })) as { etag: string }
    // 使用合成挂载标识, 不对测试环境执行挂载.
    const readFile = fs.readFile
    fs.readFile = (async (name: string, encoding: "utf8") => {
      if (
        typeof name === "string" &&
        /^\/proc\/self\/fdinfo\/\d+$/.test(name) &&
        (await fs.readlink("/proc/self/fd/" + path.basename(name))) === child
      )
        return "mnt_id:\t9999999999\n"
      return readFile(name, encoding)
    }) as typeof fs.readFile
    try {
      assert.deepEqual(await call("resourceList", { uri }), { entries: [] })
      await assert.rejects(call("resourceDelete", { uri, ifMatch: etag, confirm: true, recursive: true }), {
        code: -32001,
      })
    } finally {
      fs.readFile = readFile
    }
    assert.equal(await fs.readFile(child, "utf8"), "x")
  })
})

test("AHP 写入位置以字节计, 旧版本和同名冲突不能覆盖既有文件", async () => {
  await fixture(["source", "existing"], async (base, call) => {
    const uri = toUri(path.join(base, "source")),
      destination = toUri(path.join(base, "existing"))
    const write = (data: string, params: Record<string, unknown>) =>
      call("resourceWrite", { uri, encoding: "utf-8", data, ...params })
    const version = async () => ((await call("resourceResolve", { uri })) as { etag: string }).etag
    const read = async () => ((await call("resourceRead", { uri })) as { data: string }).data
    await write("文ab", { createOnly: true })
    const initial = await version()
    await write("x", { mode: "append", position: 1, ifMatch: initial })
    assert.equal(await read(), "文axb")
    await write("y", { mode: "insert", position: 3, ifMatch: await version() })
    assert.equal(await read(), "文yaxb")
    await write("z", { position: 4, ifMatch: await version() })
    assert.equal(await read(), "文yz")
    await assert.rejects(write("bad", { ifMatch: initial }), { code: -32009 })
    await assert.rejects(write("bad", { ifMatch: await version(), createOnly: true }), {
      code: -32009,
      message: "目标已存在",
    })
    await call("resourceCopy", { source: uri, destination, failIfExists: true })
    await write("changed", { ifMatch: await version() })
    for (const method of ["resourceMove", "resourceCopy"]) {
      await assert.rejects(
        call(method, { source: uri, destination, confirm: true, ifMatch: await version(), failIfExists: false }),
        { code: -32009, message: "目标已存在" },
      )
    }
    assert.equal(await read(), "changed")
    assert.equal(((await call("resourceRead", { uri: destination })) as { data: string }).data, "文yz")
  })
})
