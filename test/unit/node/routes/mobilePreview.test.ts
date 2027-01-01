import { strict as assert } from "assert"
import { spawnSync } from "child_process"
import { promises as fs } from "fs"
import * as os from "os"
import * as path from "path"
import { mobileContext } from "../../../../src/node/routes/mobileBoundary"
import { mobilePreview } from "../../../../src/node/routes/mobilePreview"

async function fixture(
  content: Buffer,
  check: (read: (p?: Record<string, unknown>) => Promise<Record<string, unknown>>) => Promise<void>,
) {
  const base = await fs.realpath(os.tmpdir())
  const root = await fs.mkdtemp(path.join(base, "studio-preview-"))
  const dir = await fs.lstat(root)
  assert.ok(dir.isDirectory() && path.dirname(root) === base && (await fs.realpath(root)) === root)
  const uri = path.join(root, "sample")
  const file = await fs.open(uri, "wx")
  const saved = await file.stat()
  try {
    await file.writeFile(content)
    const ctx = mobileContext(root, new AbortController().signal, false, [root])
    await check((p) => mobilePreview(ctx, { uri, ...p }))
  } finally {
    await file.close()
    const current = await fs.lstat(root)
    assert.ok(
      current.isDirectory() && current.dev === dir.dev && current.ino === dir.ino && (await fs.realpath(root)) === root,
    )
    const item = await fs.lstat(uri)
    assert.ok(item.isFile() && item.dev === saved.dev && item.ino === saved.ino && (await fs.realpath(uri)) === uri)
    await fs.unlink(uri)
    await fs.rmdir(root)
  }
}

test("移动预览: 截断不拆开多字节字符, 非 UTF-8 不当文本展示", async () => {
  const prefix = "a".repeat(65535)
  await fixture(Buffer.from(prefix + "测试"), async (read) => {
    const page = await read()
    assert.equal(page.truncated, true)
    assert.ok(page.text === prefix)
  })
  await fixture(Buffer.from([0xff, 0xfe, 0xfa]), async (read) => {
    assert.equal((await read()).kind, "binary")
  })
})

const python = spawnSync("/usr/bin/python3", ["-I", "-B", "-c", "import zipfile"]).status === 0
const pillow = python && spawnSync("/usr/bin/python3", ["-I", "-B", "-c", "import PIL.Image"]).status === 0

test("移动预览: ZIP 仅读目录, 翻页绑定文件版本, 拒绝损坏的归档", async () => {
  const zip =
    "UEsDBBQAAAAAAAImIV5H3dx5AgAAAAIAAAAKAAAAcmVhZG1lLnR4dG9rUEsBAhQDFAAAAAAAAiYhXkfd3HkCAAAAAgAAAAoAAAAAAAAAAAAAAIABAAAAAHJlYWRtZS50eHRQSwUGAAAAAAEAAQA4AAAAKgAAAAAA"
  await fixture(Buffer.from(zip, "base64"), async (read) => {
    const { kind, version } = await read()
    assert.equal(kind, "archive")
    const action = "archive"
    await assert.rejects(read({ action, offset: 1 }), { code: -32602 })
    await assert.rejects(read({ action, offset: 1, version: "old" }), { code: -32009 })
    if (!python) return assert.rejects(read({ action }), { code: -32017 })
    const page = await read({ action, version })
    assert.deepEqual(page.entries, [{ name: "readme.txt", size: 2, directory: false }])
    assert.equal(page.total, 1)
    assert.deepEqual((await read({ action, offset: 1, version })).entries, [])
  })
  await fixture(Buffer.from([80, 75, 3, 4]), (read) => assert.rejects(read({ action: "archive" }), { code: -32017 }))
})

test("移动预览: 按内容识别图片, 返回等比的 PNG 缩略图或明确的缺少解码器错误", async () => {
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAoAAAAAoCAIAAADhf9zeAAAAuklEQVR4nO3VQQEAEADAQATRP4VsWtjDXYL9Ns/YAwB4a9UBAPAjAwaAgAEDQMCAASBgwAAQMGAACBgwAAQMGAACBgwAAQMGgIABA0DAgAEgYMAAEDBgAAgYMAAEDBgAAgYMAAEDBoCAAQNAwIABIGDAABAwYAAIGDAABAwYAAIGDAABAwaAgAEDQMCAASBgwAAQMGAACBgwAAQMGAACBgwAAQMGgIABA0DAgAEgYMAAEDBgAAgYMAAELhWeASwS9IJuAAAAAElFTkSuQmCC"
  await fixture(Buffer.from(png, "base64"), async (read) => {
    assert.equal((await read()).kind, "image")
    const action = "thumbnail"
    if (!pillow) return assert.rejects(read({ action }), { code: -32017 })
    const image = Buffer.from((await read({ action })).png as string, "base64")
    assert.equal(image.toString("hex", 0, 8), "89504e470d0a1a0a")
    assert.equal(image.readUInt32BE(16), 320)
    assert.equal(image.readUInt32BE(20), 20)
  })
})
