import { constants, promises as fs, Stats } from "fs"
import * as path from "path"
import { fileURLToPath, pathToFileURL } from "url"

export class MobileError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message)
  }
}

export interface MobileContext {
  readonly roots: readonly string[]
  readonly dataDir: string
  readonly proxy: boolean
  readonly signal: AbortSignal
  path(value: unknown, mode?: "read" | "write" | "create" | "directory"): Promise<string>
  exclusive<T>(run: () => Promise<T>): Promise<T>
}

export function toUri(filename: string): string {
  return pathToFileURL(filename).href
}

export function fileVersion(s: Stats): string {
  return [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join("-")
}

export function within(dir: string, filename: string): boolean {
  const relative = path.relative(dir, filename)
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep)
}

// URI 在解析前检查一次, 避免 URL 自动折叠点段或接受网络主机.
export function mobilePath(value: unknown): string {
  if (typeof value !== "string" || !value || /[\0\ud800-\udfff]/u.test(value)) {
    throw new MobileError(-32602, "需要绝对路径或本地文件 URI")
  }
  let filename = value
  if (value.startsWith("file:")) {
    try {
      if (
        !/^file:\/(?:\/{2})?[^/]/.test(value) ||
        /[?#\\\r\n\t]/.test(value) ||
        value.charCodeAt(value.length - 1) <= 32 ||
        decodeURIComponent(value.slice(5))
          .split("/")
          .some((p) => p === ".." || p === ".")
      ) {
        throw new Error()
      }
      filename = fileURLToPath(value)
    } catch {
      throw new MobileError(-32602, "文件 URI 无效")
    }
  }
  if (
    !path.isAbsolute(filename) ||
    filename.includes("\0") ||
    filename.split(path.sep).some((p) => p === ".." || p === ".")
  ) {
    throw new MobileError(-32602, "路径必须是绝对路径, 不允许点段")
  }
  return path.resolve(filename)
}

// Linux 的同设备绑定挂载也可能指向授权根外. O_PATH 只定位目录项, 不打开设备或阻塞在管道上.
const pathFlags = 0x200000 | constants.O_NOFOLLOW
async function mountId(fd: number) {
  const info = await fs.readFile("/proc/self/fdinfo/" + fd, "utf8")
  const id = /^mnt_id:\s*(\d+)$/m.exec(info)?.[1]
  if (!id) throw new MobileError(-32001, "无法核实挂载边界")
  return id
}

// 单用户的多个移动连接与 HTTP 上传共用短写临界区. 大文件内容传输不占用它.
let tail = Promise.resolve()
function exclusive<T>(run: () => Promise<T>): Promise<T> {
  const result = tail.then(run)
  tail = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

export function mobileContext(
  dataDir: string,
  signal: AbortSignal,
  proxy: boolean,
  configured = process.env.CODE_SERVER_IOS_ROOTS?.split(path.delimiter) ?? ["/root/workspace", "/root/files"],
): MobileContext {
  const roots = Array.from(
    new Set(
      configured.filter(
        (root) => root && path.isAbsolute(root) && path.resolve(root) === root && path.dirname(root) !== root,
      ),
    ),
  )
  return {
    roots,
    dataDir,
    signal,
    proxy,
    exclusive: (run) =>
      exclusive(async () => {
        signal.throwIfAborted()
        return run()
      }),
    async path(value, mode = "read") {
      signal.throwIfAborted()
      const filename = mobilePath(value)
      const root = roots.find((candidate) => within(candidate, filename))
      const deny = () => new MobileError(-32001, "路径不在授权目录内或文件类型不允许")
      if (!root || ((mode === "write" || mode === "create") && roots.includes(filename))) throw deny()
      try {
        // 根必须实际存在. 逐段核对目录项, 拒绝链接、设备和嵌套挂载, 不把不存在的上级当成目标.
        let handle = await fs.open(root, pathFlags | constants.O_DIRECTORY)
        let stat: Stats
        try {
          if ((await fs.readlink("/proc/self/fd/" + handle.fd)) !== root) throw deny()
          const mount = await mountId(handle.fd)
          stat = await handle.stat()
          const device = stat.dev
          let current = root
          // 在已核实的目录句柄下找下一项. 即使父路径被换成链接, 也不能据此检查根外的文件.
          for (const part of path.relative(root, filename).split(path.sep).filter(Boolean)) {
            signal.throwIfAborted()
            if (!stat.isDirectory()) throw deny()
            const previous = handle
            current = path.join(current, part)
            try {
              handle = await fs.open("/proc/self/fd/" + previous.fd + "/" + part, pathFlags)
            } catch (error) {
              if (
                current === filename &&
                (mode === "write" || mode === "create") &&
                (error as NodeJS.ErrnoException).code === "ENOENT"
              ) {
                if ((await fs.readlink("/proc/self/fd/" + previous.fd)) !== path.dirname(current)) throw deny()
                return current
              }
              throw error
            }
            await previous.close()
            stat = await handle.stat()
            if (
              stat.dev !== device ||
              (!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1)) ||
              (await mountId(handle.fd)) !== mount
            )
              throw deny()
          }
          if ((await fs.readlink("/proc/self/fd/" + handle.fd)) !== filename) throw deny()
        } finally {
          await handle.close()
        }
        if (mode === "create") throw new MobileError(-32009, "目标已存在")
        if ((mode === "directory" && !stat.isDirectory()) || (mode === "write" && !stat.isFile())) throw deny()
        return filename
      } catch (err) {
        signal.throwIfAborted()
        if (err instanceof MobileError) throw err
        if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new MobileError(-32004, "目录或文件不存在")
        throw deny()
      }
    },
  }
}
