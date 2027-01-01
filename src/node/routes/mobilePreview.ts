import { spawn } from "child_process"
import { promises as fs } from "fs"
import * as path from "path"
import { fileVersion, MobileContext, MobileError, toUri } from "./mobileBoundary"
import { openFile } from "./mobileResources"

const maxText = 64 * 1024
const unsupported = () => new MobileError(-32017, "无法预览此格式或当前环境缺少解码器")
const stale = () => new MobileError(-32009, "文件已变化, 请重新获取预览")
let decoding = 0

// 子进程只接收已校验的只读描述符. ZIP 不解压, 图片只解码首帧, 不保留定位等元数据.
const decoder = `
import io,json,os,resource,sys
resource.setrlimit(resource.RLIMIT_AS, (256 << 20, 256 << 20))
resource.setrlimit(resource.RLIMIT_CPU, (4,4))
with os.fdopen(3,'rb') as f:
    if sys.argv[1]=='archive':
        import zipfile
        with zipfile.ZipFile(f) as archive:
            items=archive.infolist()
            start=int(sys.argv[2])
            entries=[]
            for item in items[start:start+100]:
                if len(item.filename)>1024:
                    raise ValueError()
                entries.append(dict(name=item.filename,size=item.file_size,directory=item.is_dir()))
            print(json.dumps(dict(entries=entries,total=len(items)),ensure_ascii=False))
    else:
        from PIL import Image
        with Image.open(f,formats=['JPEG','PNG','GIF','WEBP']) as img:
            if img.width*img.height>24000000:
                raise ValueError()
            img.thumbnail((320,320))
            output=io.BytesIO()
            img=img.convert('RGBA')
            img.info.clear()
            img.save(output,format='PNG')
            sys.stdout.buffer.write(output.getvalue())
`

async function decode(ctx: MobileContext, fd: number, action: string, start: number) {
  if (decoding >= 2) throw new MobileError(-32013, "预览任务繁忙")
  decoding += 1
  try {
    const child = spawn("/usr/bin/python3", ["-I", "-B", "-c", decoder, action, String(start)], {
      stdio: ["ignore", "pipe", "ignore", fd],
      signal: ctx.signal,
      timeout: 6000,
      killSignal: "SIGKILL",
      cwd: "/",
      env: { LC_ALL: "C.UTF-8" },
    })
    return await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = []
      let bytes = 0
      child.stdout!.on("data", (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes <= 1024 * 1024) chunks.push(chunk)
        else child.kill("SIGKILL")
      })
      child.on("error", () => reject(ctx.signal.aborted ? ctx.signal.reason : unsupported()))
      child.on("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(unsupported())))
    })
  } finally {
    decoding -= 1
  }
}

function kindOf(data: Buffer, ext: string): string {
  if (
    data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
    data.subarray(0, 3).equals(Buffer.from([255, 216, 255])) ||
    /^GIF8[79]a|^RIFF[\s\S]{4}WEBP/.test(data.toString("latin1", 0, 12))
  )
    return "image"
  if (data.length >= 4 && [0x04034b50, 0x06054b50].includes(data.readUInt32LE(0))) return "archive"
  if (data.toString("latin1", 0, 5) === "%PDF-") return "pdf"
  if ([".mp4", ".mov", ".m4v", ".webm"].includes(ext)) return "video"
  if ([".mp3", ".m4a", ".wav", ".ogg", ".flac"].includes(ext)) return "audio"
  if (data.includes(0)) return "binary"
  if ([".md", ".markdown"].includes(ext)) return "markdown"
  if ([".html", ".htm"].includes(ext)) return "html"
  return "text"
}

export async function mobilePreview(ctx: MobileContext, params: Record<string, unknown>) {
  const { uri, action = "info", version, offset = 0 } = params
  if (
    (action !== "info" && action !== "archive" && action !== "thumbnail") ||
    typeof offset !== "number" ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    (action !== "archive" && offset !== 0) ||
    (version !== undefined && typeof version !== "string") ||
    (offset > 0 && !version)
  )
    throw new MobileError(-32602, "预览参数无效")

  const filename = await ctx.path(uri)
  const stat = await fs.lstat(filename)
  if (!stat.isFile()) throw unsupported()
  const current = fileVersion(stat)
  if (version !== undefined && version !== current) throw stale()
  const file = await openFile(ctx, filename, stat)
  try {
    const length = Math.min(maxText, stat.size)
    const data = Buffer.alloc(length)
    if ((await file.read(data, 0, length, 0)).bytesRead !== length) throw stale()
    const ext = path.extname(filename).toLowerCase()
    const kind = kindOf(data, ext)
    const result: Record<string, unknown> = {
      uri: toUri(filename),
      version: current,
      size: stat.size,
      kind,
      extension: ext,
    }
    if (action === "archive" && kind === "archive") {
      const page = JSON.parse((await decode(ctx, file.fd, action, offset)).toString("utf8"))
      Object.assign(result, page)
      const next = offset + page.entries.length
      if (next < page.total) result.nextOffset = next
    } else if (action === "thumbnail" && kind === "image") {
      if (stat.size > 32 * 1024 * 1024) throw new MobileError(-32013, "图片过大")
      result.png = (await decode(ctx, file.fd, action, 0)).toString("base64")
    } else if (action !== "info") {
      throw unsupported()
    } else if (kind === "text" || kind === "markdown" || kind === "html") {
      // 仅返回原文. 截断时不发送半个 UTF-8 字符, 不在认证源执行脚本.
      const truncated = stat.size > length
      try {
        result.text = new TextDecoder("utf-8", { fatal: true }).decode(data, { stream: truncated })
        result.truncated = truncated
      } catch {
        result.kind = "binary"
      }
    }
    ctx.signal.throwIfAborted()
    if (fileVersion(await file.stat()) !== current || fileVersion(await fs.lstat(filename)) !== current) throw stale()
    return result
  } finally {
    await file.close()
  }
}
