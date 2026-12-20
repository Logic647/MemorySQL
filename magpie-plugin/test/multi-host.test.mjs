import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEmbeddedBackend } from '../lib/backend/embedded.mjs'

function tempDir(prefix = 'msql-multihost-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  } catch {
    /* temp dir left for the OS */
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate, timeoutMs = 3000) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (await predicate()) return
    await sleep(10)
  }
  throw new Error('condition not met in time')
}

async function waitIdle(backend) {
  for (let i = 0; i < 300; i += 1) {
    const state = await backend.ui.distillState()
    if (!state.running) return state
    await sleep(10)
  }
  throw new Error('job did not finish')
}

function countingLlm(calls, { content = '{}' } = {}) {
  return {
    async models() {
      return [{ id: 'ref-model', name: 'Ref Model', provider: 'test' }]
    },
    async resolveModel(preferred) {
      return preferred || 'ref-model'
    },
    async chat(_messages, opts = {}) {
      calls.push({ model: opts.model ?? '' })
      return { model: opts.model ?? 'ref-model', content, finishReason: 'stop' }
    }
  }
}

async function seedMemories(dir) {
  const seed = await createEmbeddedBackend({ dataDir: dir, llm: countingLlm([]) })
  await seed.call('memory_write', { kind: 'fact', content: '登录先查 session 过期' })
  await seed.call('memory_write', { kind: 'fact', content: '登录问题优先查 session 过期' })
  seed.close()
}

test('多宿主：页面改的模型不被旧宿主整份写回覆盖（#2617）', async (t) => {
  const dir = tempDir()
  const hosts = []
  t.after(() => {
    for (const host of hosts) {
      try {
        host.close()
      } catch {
        /* already closed */
      }
    }
    cleanup(dir)
  })
  const make = async () => {
    const host = await createEmbeddedBackend({ dataDir: dir, llm: countingLlm([]) })
    hosts.push(host)
    return host
  }
  const a = await make()
  const b = await make() // 启动时磁盘还是空的：b 内存里 model 为 ''
  await a.ui.setDistill({ model: 'model-A' })
  await b.ui.setDistill({ dream: true, dreamEveryHours: 6 })

  const disk = JSON.parse(fs.readFileSync(path.join(dir, 'distill.json'), 'utf8'))
  assert.equal(disk.model, 'model-A')
  assert.equal(disk.dream, true)
  const seen = await a.ui.distillState()
  assert.equal(seen.model, 'model-A')
  assert.equal(seen.dream, true)
})

test('多宿主：调度租约只让一个宿主整理，开跑前同步页面最新模型（#2617）', async (t) => {
  const dir = tempDir()
  const hosts = []
  const calls = []
  t.after(() => {
    for (const host of hosts) {
      try {
        host.close()
      } catch {
        /* already closed */
      }
    }
    cleanup(dir)
  })
  await seedMemories(dir)
  // dreamt=0 / dreamSince=0 视为到期（dueDream 返回 true）
  fs.writeFileSync(
    path.join(dir, 'distill.json'),
    JSON.stringify({ model: 'model-A', dream: true, dreamEveryHours: 1 })
  )
  for (let i = 0; i < 4; i += 1) {
    hosts.push(await createEmbeddedBackend({ dataDir: dir, llm: countingLlm(calls) }))
  }
  // 页面宿主把模型改成 B：其他宿主内存里仍是 A
  await hosts[1].ui.setDistill({ model: 'model-B' })
  for (const host of hosts) host.schedulerTick()
  await waitFor(() => calls.length >= 1)
  await waitIdle(hosts[0])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].model, 'model-B')
  const disk = JSON.parse(fs.readFileSync(path.join(dir, 'distill.json'), 'utf8'))
  assert.equal(disk.model, 'model-B')
  assert.equal(disk.dreamError, '')
  assert.ok(disk.dreamt > 0)
  assert.equal(disk.changes.length, 0)

  // 下一轮到期：四个宿主都 tick，仍只整理一次
  fs.writeFileSync(path.join(dir, 'distill.json'), JSON.stringify({ ...disk, dreamt: 0 }))
  for (const host of hosts) host.schedulerTick()
  await waitFor(() => calls.length >= 2)
  await waitIdle(hosts[0])
  assert.equal(calls.length, 2)
  for (const call of calls) assert.equal(call.model, 'model-B')
})

test('多宿主：调度租约持有者关闭后其他宿主可接管（#2617）', async (t) => {
  const dir = tempDir()
  const calls = []
  let first = null
  let second = null
  t.after(() => {
    for (const host of [first, second]) {
      try {
        host?.close()
      } catch {
        /* already closed */
      }
    }
    cleanup(dir)
  })
  await seedMemories(dir)
  fs.writeFileSync(
    path.join(dir, 'distill.json'),
    JSON.stringify({ model: 'model-A', dream: true, dreamEveryHours: 1 })
  )
  first = await createEmbeddedBackend({ dataDir: dir, llm: countingLlm(calls) })
  second = await createEmbeddedBackend({ dataDir: dir, llm: countingLlm(calls) })

  first.schedulerTick()
  await waitFor(() => calls.length >= 1)
  await waitIdle(first)
  assert.equal(calls.length, 1)

  // 持有者正常关闭会释放租约；另一宿主 tick 可接管
  first.close()
  first = null
  const disk = JSON.parse(fs.readFileSync(path.join(dir, 'distill.json'), 'utf8'))
  fs.writeFileSync(path.join(dir, 'distill.json'), JSON.stringify({ ...disk, dreamt: 0 }))
  second.schedulerTick()
  await waitFor(() => calls.length >= 2)
  await waitIdle(second)
  assert.equal(calls.length, 2)
})

test('多宿主：任务租约阻止两个宿主同时整理（#2617）', async (t) => {
  const dir = tempDir()
  let release = null
  let firstRunning = false
  const slowLlm = () => ({
    async models() {
      return [{ id: 'ref-model', name: 'Ref Model', provider: 'test' }]
    },
    async resolveModel(preferred) {
      return preferred || 'ref-model'
    },
    async chat() {
      firstRunning = true
      await new Promise((resolve) => {
        release = resolve
      })
      return { model: 'ref-model', content: '{}', finishReason: 'stop' }
    }
  })
  const hosts = []
  t.after(() => {
    release?.()
    for (const host of hosts) {
      try {
        host.close()
      } catch {
        /* already closed */
      }
    }
    cleanup(dir)
  })
  await seedMemories(dir)
  const a = await createEmbeddedBackend({ dataDir: dir, llm: slowLlm() })
  const b = await createEmbeddedBackend({ dataDir: dir, llm: countingLlm([]) })
  hosts.push(a, b)

  assert.equal(a.ui.runDream().ok, true)
  await waitFor(() => firstRunning)
  const second = b.ui.runDream()
  assert.equal(second.ok, false)
  assert.match(second.error, /另一个宿主/)
  release()
  const state = await waitIdle(a)
  assert.equal(state.dreamError, '')
})
