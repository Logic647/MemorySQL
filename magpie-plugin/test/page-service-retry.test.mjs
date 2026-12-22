import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { startService, stopService } from '../service.mjs'

// startService 的第三个参数只用于在此处缩短重试间隔：
// 生产默认仍是 20 次 × 500ms 快重试，之后每 5s 后台重试。
const fastRetry = { fastMs: 15, fastLimit: 3, slowMs: 40 }

function occupy(port = 0) {
  return new Promise((resolve, reject) => {
    const blocker = net.createServer()
    blocker.once('error', reject)
    blocker.listen(port, '127.0.0.1', () => {
      let closed = false
      resolve({
        port: blocker.address().port,
        release: () =>
          closed
            ? Promise.resolve()
            : new Promise((done) => {
                closed = true
                blocker.close(() => done())
              })
      })
    })
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function withTimeout(promise, ms, label) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

async function waitFor(check, ms = 2000) {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`condition not met within ${ms}ms`)
    await sleep(5)
  }
}

function captureConsole(t) {
  const original = { log: console.log, warn: console.warn, error: console.error }
  const recorded = { log: [], warn: [], error: [] }
  for (const name of Object.keys(original)) {
    console[name] = (...args) => {
      recorded[name].push(args.join(' '))
    }
  }
  t.after(() => Object.assign(console, original))
  return recorded
}

test('页面服务：快重试耗尽后转后台重试，端口释放后接管', async (t) => {
  const blocker = await occupy()
  const out = captureConsole(t)
  const svc = startService({ pagePort: blocker.port }, Promise.resolve({}), fastRetry)
  t.after(async () => {
    stopService()
    await blocker.release()
  })
  let settled = null
  svc.ready.then(
    (port) => {
      settled = { port }
    },
    (error) => {
      settled = { error }
    }
  )

  // 等快重试耗尽并进入后台重试（旧实现此时已经 reject 并永久停止监听）
  await waitFor(() => out.warn.length === 1)
  assert.match(
    out.warn[0],
    new RegExp(`page service: port ${blocker.port} is busy, retrying in background`)
  )

  // 后台重试期间 ready 仍未结算；提示只打一次，不按重试间隔刷日志
  await sleep(80)
  assert.equal(settled, null)
  assert.equal(out.warn.length, 1)
  assert.equal(out.error.length, 0)

  // 占用者退出、端口释放后，后台重试自动接管
  await blocker.release()
  const port = await withTimeout(svc.ready, 2000, 'ready after port release')
  assert.equal(port, blocker.port)

  const page = await fetch(`http://127.0.0.1:${port}/`)
  assert.equal(page.status, 200)
  assert.match(await page.text(), /name="memorysql-token" content="[^"]+"/)
  assert.equal(out.warn.length, 1)
  assert.equal(out.error.length, 0)
})

test('页面服务：后台重试期间 stopService 取消重试且不复活', async (t) => {
  const blocker = await occupy()
  const out = captureConsole(t)
  const svc = startService(
    { pagePort: blocker.port },
    Promise.resolve({}),
    { fastMs: 15, fastLimit: 2, slowMs: 40 }
  )
  t.after(async () => {
    stopService()
    await blocker.release()
  })

  await waitFor(() => out.warn.length === 1)
  stopService()
  assert.equal(await withTimeout(svc.ready, 1000, 'ready after stopService'), 0)

  const port = blocker.port
  await blocker.release()
  // 越过原定的后台重试时刻，端口不应被重新占用
  await sleep(120)
  const probe = await occupy(port)
  await probe.release()
  assert.equal(out.warn.length, 1)
  assert.equal(out.error.length, 0)
})
