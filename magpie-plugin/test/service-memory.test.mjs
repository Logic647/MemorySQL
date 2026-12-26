import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startService, stopService } from '../service.mjs'
import { resetBackend, getBackend } from '../lib/backend/index.mjs'
import { openDatabase } from '../lib/backend/sqlite.mjs'
import { workPath } from './helpers.mjs'

const llm = {
  async resolveModel() {
    return 'test/model'
  },
  async models() {
    return [{ id: 'test/model', name: 'Test Model', provider: 'test' }]
  },
  async chat() {
    return { model: 'test/model', content: '[]' }
  }
}

test('记忆页 API：token + 新增/列表/设置/蒸馏状态', async (t) => {
  resetBackend()
  const pagePort = 0 // 系统分配，不抢并行测试的端口（#2445）
  const svc = startService({ pagePort, backend: 'embedded', dataDir: ':memory:', llm })
  t.after(() => {
    stopService()
    resetBackend()
  })
  const port = await svc.ready
  const base = `http://127.0.0.1:${port}`

  const html = await (await fetch(`${base}/`)).text()
  const token = html.match(/name="memorysql-token" content="([^"]+)"/)?.[1]
  assert.ok(token)
  const auth = { 'x-memorysql-token': token, 'content-type': 'application/json' }

  // 新增
  const created = await (
    await fetch(`${base}/api/memories`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ text: '用户偏好中文注释', kind: 'preference', scope: 'global' })
    })
  ).json()
  assert.equal(created.ok, true)
  assert.ok(created.id > 0)

  // 列表（状态分段）
  const list = await (await fetch(`${base}/api/memories?status=active`, { headers: auth })).json()
  assert.equal(list.ok, true)
  assert.equal(list.memories.length, 1)
  assert.equal(list.memories[0].text, '用户偏好中文注释')
  assert.equal(list.counts.active, 1)

  // 归档 / 恢复 / 删除
  const archived = await (
    await fetch(`${base}/api/memories/status`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ ids: [created.id], status: 'archived' })
    })
  ).json()
  assert.equal(archived.ok, true)
  const archivedList = await (
    await fetch(`${base}/api/memories?status=archived`, { headers: auth })
  ).json()
  assert.equal(archivedList.memories.length, 1)
  const removed = await (
    await fetch(`${base}/api/memories/remove`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ ids: [created.id] })
    })
  ).json()
  assert.equal(removed.ok, true)
  const gone = await (await fetch(`${base}/api/memories?status=archived`, { headers: auth })).json()
  assert.equal(gone.memories.length, 0)

  // 蒸馏状态 / 设置
  const state = await (await fetch(`${base}/api/distill`, { headers: auth })).json()
  assert.equal(state.ok, true)
  assert.equal(state.models[0].id, 'test/model')
  assert.equal(state.inject, false)
  assert.deepEqual(state.injectAgents, [])
  assert.equal(state.injectAll, true)
  assert.ok(Array.isArray(state.agents))
  const patched = await (
    await fetch(`${base}/api/distill`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ on: true, model: 'test/model', days: 30, autoDigest: true })
    })
  ).json()
  assert.equal(patched.on, true)
  assert.equal(patched.days, 30)
  assert.equal(patched.autoDigest, true)

  // 记忆注入：默认关，可开并指定 agent
  const injecting = await (
    await fetch(`${base}/api/distill`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ inject: true, injectAgents: ['zcode', 'claudecode'] })
    })
  ).json()
  assert.equal(injecting.inject, true)
  assert.deepEqual(injecting.injectAgents, ['zcode', 'claudecode'])
  assert.equal(injecting.injectAll, false)

  // 不带 token 的 POST 被拒
  const unauthorized = await fetch(`${base}/api/memories`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'x', kind: 'fact' })
  })
  assert.equal(unauthorized.status, 401)
})

test('页面搜索返回结构化命中；会话可从页面删除', async (t) => {
  resetBackend()
  const pagePort = 0 // 系统分配，不抢并行测试的端口（#2445）
  const svc = startService({ pagePort, backend: 'embedded', dataDir: ':memory:', llm })
  t.after(() => {
    stopService()
    resetBackend()
  })
  const port = await svc.ready
  const base = `http://127.0.0.1:${port}`
  const html = await (await fetch(`${base}/`)).text()
  const token = html.match(/name="memorysql-token" content="([^"]+)"/)?.[1]
  const auth = { 'x-memorysql-token': token, 'content-type': 'application/json' }

  // 页面服务与测试共用同一个 embedded 后端实例（getBackend 的缓存 key 相同）
  const backend = await getBackend({ backend: 'embedded', dataDir: ':memory:', llm })
  const imported = JSON.parse(
    await backend.call('memory_import_session', {
      agent: 'zcode',
      externalId: 'svc-del',
      cwd: workPath('demo'),
      title: '页面里的搜索和删除',
      messages: [
        { role: 'user', content: '搜索框输入插件没有结果' },
        { role: 'assistant', content: '因为 token 过期，页面重载即可。' }
      ]
    })
  )

  const search = await (
    await fetch(`${base}/api/search?q=${encodeURIComponent('搜索')}`, { headers: auth })
  ).json()
  assert.equal(search.ok, true)
  assert.ok(Array.isArray(search.hits))
  assert.ok(search.hits.some((hit) => hit.sessionId === imported.id && hit.kind === 'message'))

  const removed = await (
    await fetch(`${base}/api/sessions/remove`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ ids: [imported.id] })
    })
  ).json()
  assert.equal(removed.ok, true)
  assert.equal(removed.count, 1)

  const sessions = await (await fetch(`${base}/api/sessions?limit=10`, { headers: auth })).json()
  assert.equal(sessions.sessions.length, 0)
  const after = await (
    await fetch(`${base}/api/search?q=${encodeURIComponent('搜索')}`, { headers: auth })
  ).json()
  assert.equal(after.hits.length, 0)
})

test('应用导入 API：状态/配置校验/列出与导入', async (t) => {
  resetBackend()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'msql-appapi-'))
  const missing = path.join(tmp, 'missing')
  const appDir = path.join(tmp, 'appdata')
  fs.mkdirSync(appDir, { recursive: true })
  const app = await openDatabase(path.join(appDir, 'memory.db'))
  app.exec(`
    CREATE TABLE projects (
      id INTEGER PRIMARY KEY, path TEXT UNIQUE, name TEXT NOT NULL,
      tech_stack TEXT, updated_at INTEGER NOT NULL, device_id TEXT,
      deleted INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE sessions (
      id INTEGER PRIMARY KEY, agent_type TEXT NOT NULL, external_id TEXT NOT NULL,
      project_id INTEGER REFERENCES projects(id), cwd TEXT, started_at INTEGER,
      ended_at INTEGER, last_message_at INTEGER, title TEXT, summary TEXT,
      raw_path TEXT, content_hash TEXT NOT NULL, message_count INTEGER NOT NULL DEFAULT 0,
      tool_call_count INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
      device_id TEXT, deleted INTEGER NOT NULL DEFAULT 0,
      UNIQUE (agent_type, external_id)
    );
    CREATE TABLE session_messages (
      id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL, seq INTEGER NOT NULL,
      role TEXT NOT NULL, content TEXT NOT NULL, ts INTEGER, tool_name TEXT, meta TEXT,
      UNIQUE (session_id, seq)
    );
  `)
  const projectId = Number(
    app
      .prepare('INSERT INTO projects (path, name, updated_at) VALUES (?, ?, ?)')
      .run('H:/demo/api', 'api', Date.now()).lastInsertRowid
  )
  const appSessionId = Number(
    app
      .prepare(
        `INSERT INTO sessions (agent_type, external_id, project_id, cwd, started_at, ended_at,
           last_message_at, title, summary, raw_path, content_hash, message_count, tool_call_count,
           updated_at, deleted)
         VALUES ('zcode', 'api-1', ?, 'H:/demo/api', 100, 200, 200, 'API 导入', '', '', 'h1', 2, 0, ?, 0)`
      )
      .run(projectId, Date.now()).lastInsertRowid
  )
  app
    .prepare(
      "INSERT INTO session_messages (session_id, seq, role, content, ts, tool_name, meta) VALUES (?, 0, 'user', '来自应用', 100, NULL, NULL)"
    )
    .run(appSessionId)
  app
    .prepare(
      "INSERT INTO session_messages (session_id, seq, role, content, ts, tool_name, meta) VALUES (?, 1, 'assistant', '应用里的回复', 200, NULL, NULL)"
    )
    .run(appSessionId)
  app.close()

  const pagePort = 0 // 系统分配，不抢并行测试的端口（#2445）
  const svc = startService({ pagePort, backend: 'embedded', dataDir: ':memory:', llm })
  t.after(() => {
    stopService()
    resetBackend()
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      /* temp dir left for the OS */
    }
  })
  const port = await svc.ready
  const base = `http://127.0.0.1:${port}`
  const html = await (await fetch(`${base}/`)).text()
  const token = html.match(/name="memorysql-token" content="([^"]+)"/)?.[1]
  assert.ok(token)
  const auth = { 'x-memorysql-token': token, 'content-type': 'application/json' }

  assert.equal((await fetch(`${base}/api/app/status`)).status, 401)

  // 明确指定一个不存在的绝对路径：状态可读但 available=false
  const configured = await (
    await fetch(`${base}/api/app/config`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ dataDir: missing })
    })
  ).json()
  assert.equal(configured.ok, true)
  assert.equal(configured.dataDir, missing)

  const status = await (await fetch(`${base}/api/app/status`, { headers: auth })).json()
  assert.equal(status.ok, true)
  assert.equal(status.enabled, false)
  // 导入关闭时完全不碰应用库，也不探测它
  assert.equal(status.available, null)
  assert.equal(status.error, '')

  const relative = await (
    await fetch(`${base}/api/app/config`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ dataDir: 'relative/dir' })
    })
  ).json()
  assert.equal(relative.ok, false)
  assert.match(relative.error, /绝对路径/)

  // 未开启时列出/导入都会被拒绝
  const disabledList = await (
    await fetch(`${base}/api/app/sessions`, { headers: auth })
  ).json()
  assert.equal(disabledList.ok, false)
  assert.match(disabledList.error, /开启/)
  const disabledImport = await (
    await fetch(`${base}/api/app/import`, { method: 'POST', headers: auth, body: '{"ids":[1]}' })
  ).json()
  assert.equal(disabledImport.ok, false)
  assert.match(disabledImport.error, /开启/)

  // 开启但库不存在：错误直接指到路径
  await fetch(`${base}/api/app/config`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ enabled: true })
  })
  const enabledStatus = await (await fetch(`${base}/api/app/status`, { headers: auth })).json()
  assert.equal(enabledStatus.enabled, true)
  assert.equal(enabledStatus.available, false)
  assert.ok(enabledStatus.error)
  const noDb = await (await fetch(`${base}/api/app/sessions`, { headers: auth })).json()
  assert.equal(noDb.ok, false)
  assert.match(noDb.error, /路径|不存在|没有找到/)

  // 指向真实的应用库：列出 → 导入 → 插件会话列表里出现
  await fetch(`${base}/api/app/config`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ dataDir: appDir, enabled: true })
  })
  const listed = await (await fetch(`${base}/api/app/sessions?limit=10`, { headers: auth })).json()
  assert.equal(listed.ok, true)
  assert.equal(listed.sessions.length, 1)
  assert.equal(listed.sessions[0].imported, false)

  const importedResult = await (
    await fetch(`${base}/api/app/import`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ ids: [appSessionId] })
    })
  ).json()
  assert.equal(importedResult.ok, true)
  assert.equal(importedResult.imported, 1)

  const sessions = await (await fetch(`${base}/api/sessions?limit=10`, { headers: auth })).json()
  assert.equal(sessions.sessions.length, 1)
  assert.equal(sessions.sessions[0].title, 'API 导入')

  // 会话标题重命名：只改插件库，列表与搜索跟着更新
  const renamed = await (
    await fetch(`${base}/api/sessions/rename`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ id: sessions.sessions[0].id, title: '  改名 后 ' })
    })
  ).json()
  assert.equal(renamed.ok, true)
  assert.equal(renamed.title, '改名 后')
  const relisted = await (await fetch(`${base}/api/sessions?limit=10`, { headers: auth })).json()
  assert.equal(relisted.sessions[0].title, '改名 后')
  const emptyTitle = await (
    await fetch(`${base}/api/sessions/rename`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ id: sessions.sessions[0].id, title: '  ' })
    })
  ).json()
  assert.equal(emptyTitle.ok, false)
  assert.match(emptyTitle.error, /不能为空/)

  const after = await (await fetch(`${base}/api/app/sessions?limit=10`, { headers: auth })).json()
  assert.equal(after.sessions[0].imported, true)
})

test('页面 API（v0.9.0）：tier 分段与升降、L0 工作台交接、task 续接包与 before_seq 分页', async (t) => {
  resetBackend()
  const svc = startService({ pagePort: 0, backend: 'embedded', dataDir: ':memory:', llm })
  t.after(() => {
    stopService()
    resetBackend()
  })
  const port = await svc.ready
  const base = `http://127.0.0.1:${port}`
  const html = await (await fetch(`${base}/`)).text()
  const token = html.match(/name="memorysql-token" content="([^"]+)"/)?.[1]
  assert.ok(token)
  const auth = { 'x-memorysql-token': token, 'content-type': 'application/json' }

  // 1) 新增 pitfall + tier=recall + topicKey，然后用 /api/memories/tier 升为核心
  const created = await (
    await fetch(`${base}/api/memories`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        text: 'FTS5 trigram 小于 3 字要走 LIKE 回退',
        kind: 'pitfall',
        tier: 'recall',
        topicKey: 'fts5-short-query',
        scope: 'global'
      })
    })
  ).json()
  assert.equal(created.ok, true)

  const recallOnly = await (
    await fetch(`${base}/api/memories?status=active&tier=recall`, { headers: auth })
  ).json()
  assert.equal(recallOnly.memories.length, 1)
  assert.equal(recallOnly.memories[0].kind, 'pitfall')
  assert.equal(recallOnly.memories[0].tier, 'recall')
  assert.equal(recallOnly.memories[0].topicKey, 'fts5-short-query')
  assert.equal(recallOnly.counts.recall, 1)
  assert.equal(recallOnly.counts.core, 0)

  const promoted = await (
    await fetch(`${base}/api/memories/tier`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ id: created.id, tier: 'core' })
    })
  ).json()
  assert.equal(promoted.ok, true)
  const coreOnly = await (
    await fetch(`${base}/api/memories?status=active&tier=core`, { headers: auth })
  ).json()
  assert.equal(coreOnly.memories.length, 1)
  assert.equal(coreOnly.counts.core, 1)

  // 2) L0 工作台交接 CRUD
  const backend = await getBackend({ backend: 'embedded', dataDir: ':memory:', llm })
  const imported = JSON.parse(
    await backend.call('memory_import_session', {
      agent: 'claudecode',
      externalId: 'svc-v090',
      cwd: workPath('v090'),
      title: '分层记忆联调',
      messages: [
        { role: 'user', content: '消息 0：检查 schema' },
        { role: 'assistant', content: '消息 1：schema 正常' },
        { role: 'user', content: '消息 2：检查 FTS5' },
        { role: 'assistant', content: '消息 3：FTS5 已加 topic_key' }
      ]
    })
  )

  const savedHandoff = await (
    await fetch(`${base}/api/handoffs`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        projectId: 1,
        done: '完成三层记忆表迁移',
        next: '补齐页面测试',
        issues: '无阻塞',
        files: ['lib/backend/schema.mjs']
      })
    })
  ).json()
  assert.equal(savedHandoff.ok, true)
  const handoffs = await (await fetch(`${base}/api/handoffs`, { headers: auth })).json()
  assert.equal(handoffs.ok, true)
  assert.equal(handoffs.handoffs.length, 1)
  assert.deepEqual(handoffs.handoffs[0].touchedFiles, ['lib/backend/schema.mjs'])

  // 3) /api/context?task=... 与 /api/session?before_seq=...
  const ctx = await (
    await fetch(`${base}/api/context?project=v090&task=${encodeURIComponent('trigram')}`, { headers: auth })
  ).json()
  assert.equal(ctx.ok, true)
  assert.match(ctx.text, /当前工作台交接/)
  assert.match(ctx.text, /完成三层记忆表迁移/)

  const paged = await (
    await fetch(`${base}/api/session?id=${imported.id}&tail=2&before_seq=2`, { headers: auth })
  ).json()
  assert.equal(paged.ok, true)
  assert.match(paged.text, /消息 0/)
  assert.match(paged.text, /消息 1/)
  assert.doesNotMatch(paged.text, /消息 3/)

  // 4) 删除交接卡
  const delHandoff = await (
    await fetch(`${base}/api/handoffs/remove`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ id: savedHandoff.id })
    })
  ).json()
  assert.equal(delHandoff.ok, true)
  const handoffsAfter = await (await fetch(`${base}/api/handoffs`, { headers: auth })).json()
  assert.equal(handoffsAfter.handoffs.length, 0)
})

test('空库与未命中项目过滤：format=json 与页面 API 返回空数组而不是文本', async (t) => {
  resetBackend()
  const svc = startService({ pagePort: 0, backend: 'embedded', dataDir: ':memory:', llm })
  t.after(() => {
    stopService()
    resetBackend()
  })
  const port = await svc.ready
  const base = `http://127.0.0.1:${port}`
  const html = await (await fetch(`${base}/`)).text()
  const token = html.match(/name="memorysql-token" content="([^"]+)"/)?.[1]
  assert.ok(token)
  const auth = { 'x-memorysql-token': token }

  const projects = await (await fetch(`${base}/api/projects?limit=100`, { headers: auth })).json()
  assert.equal(projects.ok, true)
  assert.deepEqual(projects.projects, [])

  const sessions = await (
    await fetch(`${base}/api/sessions?project=nonexistent`, { headers: auth })
  ).json()
  assert.equal(sessions.ok, true)
  assert.deepEqual(sessions.sessions, [])

  const search = await (
    await fetch(`${base}/api/search?q=test&project=nonexistent`, { headers: auth })
  ).json()
  assert.equal(search.ok, true)
  assert.deepEqual(search.hits, [])

  // 文本格式仍返回可读提示
  const backend = await getBackend({ backend: 'embedded', dataDir: ':memory:', llm })
  assert.equal(await backend.call('memory_list_projects', {}), '知识库里还没有项目。')
  assert.equal(await backend.call('memory_list_projects', { format: 'json' }), '[]')
  assert.match(await backend.call('memory_list_sessions', { project: 'nonexistent' }), /未找到与/)
  assert.equal(await backend.call('memory_list_sessions', { project: 'nonexistent', format: 'json' }), '[]')
  assert.match(await backend.call('memory_search', { query: 'test', project: 'nonexistent' }), /未找到与/)
  assert.equal(await backend.call('memory_search', { query: 'test', project: 'nonexistent', format: 'json' }), '[]')
})

test('页面 API：与应用双向同步状态/开关路由（默认关闭，不触网）', async (t) => {
  resetBackend()
  const svc = startService({ pagePort: 0, backend: 'embedded', dataDir: ':memory:', llm })
  t.after(() => {
    stopService()
    resetBackend()
  })
  const port = await svc.ready
  const base = `http://127.0.0.1:${port}`
  const html = await (await fetch(`${base}/`)).text()
  const token = html.match(/name="memorysql-token" content="([^"]+)"/)?.[1]
  assert.ok(token)
  const auth = { 'x-memorysql-token': token, 'content-type': 'application/json' }

  const status = await (await fetch(`${base}/api/app/sync`, { headers: auth })).json()
  assert.equal(status.ok, true)
  assert.equal(status.backend, 'embedded')
  assert.equal(status.enabled, false)
  assert.equal(status.available, null)
  assert.match(status.deviceId, /^magpie-[0-9a-f]{8}$/)

  // 关闭状态下的 config/run：不发送任何网络请求
  const cfg = await (
    await fetch(`${base}/api/app/sync/config`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ enabled: false })
    })
  ).json()
  assert.equal(cfg.ok, true)
  assert.equal(cfg.enabled, false)
  const run = await (
    await fetch(`${base}/api/app/sync/run`, { method: 'POST', headers: auth, body: '{}' })
  ).json()
  assert.equal(run.ok, false)
  assert.equal(run.enabled, false)
  // 错误参数
  const bad = await (
    await fetch(`${base}/api/app/sync/config`, { method: 'POST', headers: auth, body: '{}' })
  ).json()
  assert.equal(bad.ok, false)
})
