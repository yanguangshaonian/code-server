import { strict as assert } from "assert"
import { promises as fs } from "fs"
import { tmpdir } from "os"
import * as path from "path"
import { pathToFileURL } from "url"
import { mobileContext } from "../../../../src/node/routes/mobileBoundary"
import { mobileBuild, runningBuilds } from "../../../../src/node/routes/mobileBuild"

// 只使用临时目录和合成子进程. 不执行仓库构建, 不打开端口.
type Params = Record<string, unknown>
const wait = () => new Promise((resolve) => setTimeout(resolve, 20))

function target({ taskId, revision }: { taskId: string; revision: string }) {
  return { taskId, revision }
}

async function fixture() {
  const base = await fs.realpath(tmpdir())
  const dir = await fs.mkdtemp(path.join(base, "mobile-build-"))
  const identity = await fs.lstat(dir)
  assert.equal(await fs.realpath(dir), dir)
  const abort = new AbortController()
  let ctx = mobileContext(dir, abort.signal, false, [dir])
  const call = async (action: string, p: Params = {}) => (await mobileBuild(ctx, { action, ...p })) as any
  const change = (action: string, p: Params = {}) => call(action, { confirm: true, ...p })
  const save = (source: string, p: Params = {}) =>
    change("save", {
      taskId: "demo",
      name: "合成构建",
      command: process.execPath,
      args: ["-e", source],
      cwd: dir,
      timeoutSeconds: 3,
      ...p,
    })
  const poll = async (runId: string, action = "status") => {
    const end = Date.now() + 4500
    while (Date.now() < end) {
      const result = await call(action, { runId })
      if (action === "logs" ? result.text : result.finishedAt) return result
      await wait()
    }
    throw new Error("等待合成任务超时")
  }
  const dispose = async () => {
    // 仅清理本次创建的目录和预期文件, 先完整核验再逐项删除.
    const end = Date.now() + 4500
    while (runningBuilds() && Date.now() < end) await wait()
    assert.equal(runningBuilds(), 0)
    const verify = async () => {
      assert.equal(path.dirname(dir), base)
      assert.equal(await fs.realpath(dir), dir)
      const now = await fs.lstat(dir)
      assert.ok(now.isDirectory() && now.dev === identity.dev && now.ino === identity.ino)
    }
    await verify()
    const files = await Promise.all(
      (await fs.readdir(dir)).map(async (name) => {
        assert.ok(["mobile-build.json", "package.json", "result.txt"].includes(name))
        const file = path.join(dir, name)
        const info = await fs.lstat(file)
        assert.ok(info.isFile() && info.nlink === 1 && info.dev === identity.dev && (await fs.realpath(file)) === file)
        return { file, info }
      }),
    )
    for (const { file, info } of files) {
      await verify()
      const now = await fs.lstat(file)
      assert.ok(now.isFile() && now.dev === info.dev && now.ino === info.ino)
      await fs.unlink(file)
    }
    await verify()
    await fs.rmdir(dir)
  }
  return {
    dir,
    disconnect: () => {
      abort.abort()
      ctx = mobileContext(dir, new AbortController().signal, false, [dir])
    },
    call,
    change,
    save,
    poll,
    dispose,
  }
}

test("构建: 显式确认、版本冲突、工作目录和已有脚本", async () => {
  const f = await fixture()
  try {
    for (const action of ["save", "remove", "start", "stop", "rerun", "restart"]) {
      await assert.rejects(f.call(action, { confirm: "true" }), { code: -32001 })
    }
    await assert.rejects(f.save("", { cwd: path.dirname(f.dir) }), { code: -32001 })
    await assert.rejects(f.save("", { args: [123] }), { code: -32602 })
    await assert.rejects(f.save("", { timeoutSeconds: 0 }), { code: -32602 })
    await assert.rejects(f.save("", { artifacts: [path.dirname(f.dir)] }), { code: -32001 })
    assert.equal((await f.call("list")).tasks.length, 0)
    await fs.writeFile(
      path.join(f.dir, "package.json"),
      JSON.stringify({ scripts: { test: "node --version" }, packageManager: "pnpm@12.0.0" }),
      { flag: "wx" },
    )
    const { scripts } = await f.call("discover", { cwd: f.dir })
    assert.deepEqual(scripts[0].args, ["run", "test"])
    assert.equal(scripts[0].command, "pnpm")
    const task = await f.save("process.exit(0)")
    await assert.rejects(f.save(""), { code: -32009 })
    const updated = await f.save("process.exit(3)", { revision: task.revision })
    await assert.rejects(f.change("start", target(task)), { code: -32009 })
    await assert.rejects(f.change("remove", target(task)), { code: -32009 })
    await assert.rejects(f.change("start", { ...target(updated), command: "other" }), { code: -32602 })
    const run = await f.change("start", target(updated))
    const status = await f.poll(run.runId)
    assert.equal(status.state, "failed")
    assert.equal(status.exitCode, 3)
    await f.change("remove", target(updated))
    assert.equal((await f.call("list")).tasks.length, 0)
    await assert.rejects(f.change("rerun", { runId: run.runId }), { code: -32004 })
  } finally {
    await f.dispose()
  }
}, 10000)

test("构建: 断线继续、实时日志和游标、产物及来源会话、重跑", async () => {
  const f = await fixture()
  try {
    const result = path.join(f.dir, "result.txt")
    const source = `const fs=require('fs')
      console.log("开始")
      setTimeout(()=>{
        if(fs.realpathSync(".")!==${JSON.stringify(f.dir)}) throw new Error("目录变化")
        if(!fs.existsSync("result.txt")) fs.writeFileSync("result.txt","ok",{flag:"wx"})
        console.error("结束")
      },350)`
    const task = await f.save(source, { artifacts: [result] })
    const sessionUri = "ahp-session:/demo"
    const { runId } = await f.change("start", { ...target(task), sessionUri })
    f.disconnect()
    const first = await f.poll(runId, "logs")
    assert.match(first.text, /开始/)
    assert.equal(first.done, false)
    const status = await f.poll(runId)
    assert.equal(status.state, "succeeded")
    assert.equal(status.exitCode, 0)
    assert.ok(status.durationMs > 0)
    assert.deepEqual(status.artifacts, [pathToFileURL(result).href])
    const end = await f.call("logs", { runId, offset: first.nextOffset })
    assert.equal(end.text, "结束\n")
    assert.equal(end.done, true)
    await assert.rejects(f.call("logs", { runId, offset: end.nextOffset + 1 }), { code: -32009 })
    const events = await f.call("events")
    assert.equal(events.kind, "snapshot")
    assert.equal(events.upserts[0].runId, runId)
    assert.deepEqual((await f.call("events", { cursor: events.cursor })).upserts, [])
    const rerun = await f.change("rerun", { runId })
    assert.notEqual(rerun.runId, runId)
    const repeated = await f.poll(rerun.runId)
    assert.equal(repeated.state, "succeeded")
    assert.deepEqual(repeated.artifacts, [])
    const delta = await f.call("events", { cursor: events.cursor })
    assert.equal(delta.kind, "delta")
    assert.deepEqual(
      delta.upserts.map((event: { id: string }) => event.id),
      ["build:" + rerun.runId],
    )
    const { runs } = await f.call("history", { sessionUri })
    assert.deepEqual(
      runs.map((run: any) => run.runId),
      [rerun.runId, runId],
    )
    assert.equal(runs[0].sessionUri, sessionUri)
    assert.equal(await fs.readFile(result, "utf8"), "ok")
    assert.equal(JSON.parse(await fs.readFile(path.join(f.dir, "mobile-build.json"), "utf8")).runs.length, 2)
  } finally {
    await f.dispose()
  }
}, 10000)

test("注册服务: 并发启动去重、按运行标识重启/停止、陈旧目标不影响新进程", async () => {
  const f = await fixture()
  try {
    const source =
      "process.on('SIGTERM',()=>setTimeout(()=>process.exit(0),200));console.log('ready');setInterval(()=>{},1000)"
    const task = await f.save(source, { kind: "service" })
    const duplicate = await f.save(source, { taskId: "another" })
    const attempts = await Promise.allSettled([f.change("start", target(task)), f.change("start", target(task))])
    assert.equal(attempts.filter((r) => r.status === "fulfilled").length, 1)
    assert.ok(attempts.some((r) => r.status === "rejected" && r.reason.code === -32009))
    await assert.rejects(f.change("start", target(duplicate)), { code: -32009 })
    assert.equal(runningBuilds(), 1)
    const { runId } = (await f.call("list")).active[0]
    await f.poll(runId, "logs")
    await assert.rejects(f.change("remove", target(task)), { code: -32009 })
    await assert.rejects(f.change("rerun", { runId }), { code: -32009 })
    await assert.rejects(f.change("stop", { pid: 1 }), { code: -32602 })
    await assert.rejects(f.change("stop", { runId, pid: 1 }), { code: -32602 })
    const restarting = f.change("restart", { runId })
    // 先观察停止请求已生效, 再模拟断线. 与重启并发发出的第一次查询可能仍显示 running.
    const until = Date.now() + 1500
    let old = await f.call("status", { runId })
    while (old.state === "running" && Date.now() < until) {
      await wait()
      old = await f.call("status", { runId })
    }
    assert.ok(["stopping", "stopped"].includes(old.state))
    f.disconnect()
    const next = await restarting
    assert.notEqual(next.runId, runId)
    assert.equal((await f.call("status", { runId })).state, "stopped")
    await assert.rejects(f.change("stop", { runId }), { code: -32009 })
    await f.change("stop", { runId: next.runId })
    assert.equal((await f.poll(next.runId)).state, "stopped")
    assert.equal(runningBuilds(), 0)
  } finally {
    await f.dispose()
  }
}, 11000)

test("构建: 超时终止、长日志截断后可恢复、损坏数据不可覆盖", async () => {
  const f = await fixture()
  try {
    const task = await f.save("process.stdout.write('a'.repeat(90000)+'尾');setInterval(()=>{},1000)", {
      timeoutSeconds: 1,
    })
    const { runId } = await f.change("start", target(task))
    await assert.rejects(f.change("restart", { runId }), { code: -32017 })
    assert.equal((await f.poll(runId)).state, "timedOut")
    const log = await f.call("logs", { runId, offset: 0 })
    assert.ok(log.truncated && log.offset > 0 && log.text.length <= 16384)
    assert.ok((await f.call("logs", { runId, offset: 90000 })).text === "尾")
    assert.equal(runningBuilds(), 0)
  } finally {
    await f.dispose()
  }
  const damaged = await fixture()
  try {
    const file = path.join(damaged.dir, "mobile-build.json")
    await fs.writeFile(file, "{", { flag: "wx" })
    await assert.rejects(damaged.save(""), { code: -32009 })
    assert.equal(await fs.readFile(file, "utf8"), "{")
  } finally {
    await damaged.dispose()
  }
}, 10000)

test("构建: 拒绝损坏的任务定义, 不执行或覆盖", async () => {
  const f = await fixture()
  try {
    const file = path.join(f.dir, "mobile-build.json")
    const body = JSON.stringify({
      tasks: [{ taskId: "incomplete", revision: "missing", args: [], artifacts: [] }],
      runs: [],
    })
    await fs.writeFile(file, body, { flag: "wx" })
    await assert.rejects(f.save("process.exit(0)"), { code: -32009 })
    assert.equal(await fs.readFile(file, "utf8"), body)
  } finally {
    await f.dispose()
  }
})

test("构建: 记录落盘期间工作目录移出授权根时不启动", async () => {
  const f = await fixture()
  try {
    const task = await f.save("process.exit(0)")
    const { rename, realpath } = fs
    let published = false
    // 只模拟持有的目录描述符改指向, 不移动真实目录.
    const publish = jest.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      await rename(from, to)
      published = true
    })
    const probe = jest.spyOn(fs, "realpath").mockImplementation(async (file) => {
      const value = await realpath(file)
      return published && value === f.dir && String(file).startsWith("/proc/self/fd/") ? "/outside" : value
    })
    try {
      await assert.rejects(f.change("start", target(task)), { code: -32009 })
      assert.ok(published)
      assert.equal(runningBuilds(), 0)
    } finally {
      probe.mockRestore()
      publish.mockRestore()
    }
    assert.equal((await f.call("history")).runs[0].state, "interrupted")
  } finally {
    await f.dispose()
  }
})
