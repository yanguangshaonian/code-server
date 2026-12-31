import { strict as assert } from "assert"
import { execFileSync } from "child_process"
import { Stats } from "fs"
import { link, lstat, mkdir, mkdtemp, open, realpath, rmdir, symlink, unlink } from "fs/promises"
import { tmpdir } from "os"
import { dirname, join, resolve, sep } from "path"
import { mobileContext, MobileContext, toUri } from "../../../../src/node/routes/mobileBoundary"
import { mobileSearch } from "../../../../src/node/routes/mobileSearch"

// 只操作本次生成的合成目录. 删除前核对父目录、类型和创建时记录的身份, 不递归删除.
async function fixture(run: (ctx: MobileContext, root: string, controller: AbortController) => Promise<void>) {
  const parent = await realpath(tmpdir())
  const base = await mkdtemp(join(parent, "mobile-search-"))
  const root = join(base, "workspace")
  const created = new Map<string, Stats>()
  const remember = async (path: string) => {
    created.set(path, await lstat(path))
  }
  await remember(base)
  const check = async (path: string) => {
    const expected = created.get(path)
    const actual = await lstat(path)
    assert.ok(expected && actual.dev === expected.dev && actual.ino === expected.ino && actual.mode === expected.mode)
    assert.equal(dirname(base), parent)
    assert.equal(resolve(path), path)
    assert.ok(path === base || path.startsWith(base + sep))
    assert.equal(await realpath(dirname(path)), dirname(path))
    return actual
  }
  const make = async (path: string, fn: () => Promise<unknown>) => {
    assert.ok((await check(dirname(path))).isDirectory())
    await fn()
    await remember(path)
  }
  const file = async (path: string, text: string) => {
    assert.ok((await check(dirname(path))).isDirectory())
    const handle = await open(path, "wx")
    try {
      created.set(path, await handle.stat())
      await handle.writeFile(text)
    } finally {
      await handle.close()
    }
  }
  try {
    const sub = join(root, "lib")
    const outside = join(base, "outside.ts")
    await make(root, () => mkdir(root))
    await make(sub, () => mkdir(sub))
    await file(outside, "needle outside")
    await file(join(root, "a #.ts"), "before\r\n🚀 NEEdle needle\r\nafter\r\nneedle\r\nend")
    await file(join(root, "readme.md"), "needle markdown")
    await file(join(sub, "index.TS"), "zero\nneedle lib\nlast")
    await file(join(sub, "z.txt"), "no matches")
    await file(join(root, ".hidden.log"), "🚀".repeat(300) + "--literal=x" + "b".repeat(500))
    await file(join(root, "raw.bin"), "needle\0binary")
    await file(join(root, "large.dat"), "needle" + "x".repeat(2 * 1024 * 1024))
    await make(join(root, "trap-dir"), () => symlink(base, join(root, "trap-dir")))
    await make(join(root, "trap-symlink"), () => symlink(outside, join(root, "trap-symlink")))
    await make(join(root, "trap-hardlink"), () => link(outside, join(root, "trap-hardlink")))
    const pipe = join(root, "trap-pipe")
    await make(pipe, async () =>
      execFileSync("/usr/bin/timeout", ["-k", "5s", "2s", "/usr/bin/mkfifo", "--", pipe], { timeout: 8000 }),
    )
    const controller = new AbortController()
    const ctx = mobileContext(base, controller.signal, false, [root])
    await run(ctx, root, controller)
  } finally {
    const paths = Array.from(created.keys()).reverse()
    for (const path of paths) {
      await check(path)
    }
    for (const path of paths) {
      const info = await check(path)
      if (info.isDirectory()) {
        await rmdir(path)
      } else {
        await unlink(path)
      }
    }
  }
}

test("workspaceSearch: scope, literal filename, extensions and directly reusable URI", async () => {
  await fixture(async (ctx, root) => {
    const query = { action: "files", directory: toUri(root), query: ".ts", extensions: ["TS"] }
    const first = await mobileSearch(ctx, { ...query, limit: 1 })
    const uri = toUri(join(root, "a #.ts"))
    assert.deepEqual(first.items, [
      { relativePath: "a #.ts", uri, reference: { type: "resource", uri, label: "a #.ts", displayKind: "document" } },
    ])
    assert.ok(first.nextCursor)
    const last = await mobileSearch(ctx, { ...query, cursor: first.nextCursor })
    assert.deepEqual(
      last.items.map((i) => i.relativePath),
      ["lib/index.TS"],
    )
    assert.equal(last.nextCursor, undefined)
    assert.equal((await mobileSearch(ctx, { ...query, query: "*.ts" })).items.length, 0)
    assert.equal((await mobileSearch(ctx, { ...query, caseSensitive: true })).items.length, 1)
    assert.equal(
      (await mobileSearch(ctx, { ...query, directory: join(root, "lib") })).items[0].relativePath,
      "index.TS",
    )
    await assert.rejects(mobileSearch(ctx, { ...query, cursor: first.nextCursor, query: "different" }), {
      code: -32009,
    })
  })
})

test("workspaceSearch: CRLF, Unicode column, one hit per line, context, pagination inside a file and across files", async () => {
  await fixture(async (ctx, root) => {
    const params = { action: "text", directory: root, query: "needle", extensions: [".ts"], limit: 1 }
    const first = await mobileSearch(ctx, params)
    const item = first.items[0]
    assert.equal(first.items.length, 1)
    assert.equal(item.column, 4)
    assert.deepEqual(item.reference, {
      type: "resource",
      uri: toUri(join(root, "a #.ts")),
      label: "a #.ts:2",
      displayKind: "selection",
      selection: { range: { start: { line: 1, character: 0 }, end: { line: 1, character: 16 } } },
    })
    assert.deepEqual(
      item.context?.map((row) => [row.lineNumber, row.text]),
      [
        [1, "before"],
        [2, "🚀 NEEdle needle"],
        [3, "after"],
      ],
    )
    assert.ok(first.nextCursor)
    const second = await mobileSearch(ctx, { ...params, cursor: first.nextCursor })
    assert.equal(second.items[0].lineNumber, 4)
    assert.ok(second.nextCursor)
    const third = await mobileSearch(ctx, { ...params, cursor: second.nextCursor })
    assert.deepEqual(
      third.items.map((i) => [i.relativePath, i.lineNumber]),
      [["lib/index.TS", 2]],
    )
    assert.equal(third.nextCursor, undefined)
    const scoped = await mobileSearch(ctx, { ...params, caseSensitive: true, contextLines: 0 })
    assert.equal(scoped.items[0].column, 11)
    assert.equal(scoped.items[0].context?.length, 1)
    assert.equal((await mobileSearch(ctx, { ...params, query: "--files" })).items.length, 0)
  })
})

test("workspaceSearch: a long line keeps full selection offsets even when the preview is cropped", async () => {
  await fixture(async (ctx, root) => {
    const result = await mobileSearch(ctx, {
      action: "text",
      directory: root,
      query: "--literal=x",
      extensions: [".log"],
    })
    assert.equal(result.items.length, 1)
    const match = result.items[0]
    assert.equal(match.column, 601)
    assert.equal(match.reference.selection?.range.end.character, 1111)
    assert.ok(match.context?.[0].truncated)
    assert.equal(match.context?.[0].lineLength, 1111)
    assert.ok(match.context?.[0].text.includes("--literal=x"))
    assert.ok(!match.context?.[0].text.includes("\ufffd"))
  })
})

test("workspaceSearch: links, special files, binary and oversized files cannot leak contents", async () => {
  await fixture(async (ctx, root) => {
    const text = { action: "text", directory: root, query: "needle" }
    const names = await mobileSearch(ctx, { ...text, action: "files", query: "trap" })
    assert.deepEqual(names.items, [])
    const result = await mobileSearch(ctx, text)
    assert.equal(result.items.length, 4)
    assert.equal(result.skipped, 2)
    await assert.rejects(mobileSearch(ctx, { ...text, directory: dirname(root) }), { code: -32001 })
    await assert.rejects(mobileSearch(ctx, { ...text, directory: join(root, "trap-dir") }), { code: -32001 })
    await assert.rejects(mobileSearch(ctx, { ...text, directory: join(root, "missing") }), { code: -32004 })
  })
})

test("workspaceSearch: invalid options and cancellation before or during traversal", async () => {
  await fixture(async (ctx, root, controller) => {
    const query = { action: "text", directory: root, query: "needle" }
    for (const invalid of [
      { action: "shell" },
      { query: "" },
      { query: "a\nb" },
      { query: "\0" },
      { limit: 0 },
      { limit: 101 },
      { contextLines: -1 },
      { extensions: ["../x"] },
      { cursor: "../x" },
      { caseSensitive: "0" },
      { follow: true },
    ]) {
      await assert.rejects(mobileSearch(ctx, { ...query, ...invalid }), { code: -32602 })
    }
    const path = ctx.path
    const cancelling = {
      ...ctx,
      async path(value: unknown, mode?: Parameters<MobileContext["path"]>[1]) {
        const result = await path(value, mode)
        if (mode === "read") {
          controller.abort()
        }
        return result
      },
    }
    await assert.rejects(mobileSearch(cancelling, query), { code: -32800 })
    await assert.rejects(mobileSearch(ctx, query), { code: -32800 })
  })
})
