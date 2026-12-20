// 包级冒烟：不启动页面服务、不碰网络，确认内置存储能导入/检索且注入默认关。
// 用 node:test（Bun 也实现了它），这样 `npm test`（node --test）和 CI 的
// `bun test` 都能跑 —— 之前用 bun:test，Node 下会报 ERR_UNSUPPORTED_ESM_URL_SCHEME。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEmbeddedBackend } from '../lib/backend/embedded.mjs'

test('embedded store imports a session, searches it, and injects nothing by default', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'msql-smoke-'))
  const fetchCalls = []
  const realFetch = globalThis.fetch
  let backend
  // fetch 的替换必须在 finally 里恢复：bun test 一个进程跑所有文件，
  // 这个用例失败会把后面的 service.test 也带红。
  globalThis.fetch = async (url) => {
    fetchCalls.push(String(url))
    throw new Error(`network call in test: ${url}`)
  }
  try {
    const llm = {
      async models() {
        return [{ id: 'test/model', name: 'Test Model' }]
      },
      async resolveModel() {
        return 'test/model'
      },
      async chat() {
        return { model: 'test/model', content: '{}' }
      }
    }
    backend = await createEmbeddedBackend({ memory: true, llm })
    assert.deepEqual(backend.recallConfig(), { inject: false, all: true, agents: [] })
    const imported = JSON.parse(
      await backend.call('memory_import_session', {
        agent: 'zcode',
        externalId: 'smoke-1',
        cwd: work,
        title: '登录排查',
        messages: [
          { role: 'user', content: '登录一直失败怎么办？' },
          { role: 'assistant', content: '先看 session 过期时间。' }
        ]
      })
    )
    assert.equal(imported.outcome, 'imported')

    const hits = JSON.parse(await backend.call('memory_search', { query: '登录', format: 'json' }))
    assert.ok(hits.length > 0)
    assert.ok(hits.some((hit) => hit.sessionId === imported.id))

    await backend.ui.setDistill({ inject: true, injectAll: false, injectAgents: [] })
    assert.deepEqual(backend.recallConfig(), { inject: true, all: false, agents: [] })
    assert.deepEqual(fetchCalls, [])
  } finally {
    globalThis.fetch = realFetch
    try {
      backend?.close()
    } catch {
      /* already closed */
    }
    try {
      fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      /* temp dir left for the OS */
    }
  }
})
