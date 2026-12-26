import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { openDatabase } from '../lib/backend/sqlite.mjs'
import { migrate } from '../lib/backend/schema.mjs'
import {
  appSyncConfig,
  exchangeWithApp,
  exportPluginChanges,
  mergeFromApp,
  nextSince,
  pluginDeviceId,
  saveAppSyncConfig
} from '../lib/backend/app-memory-sync.mjs'
import { createEmbeddedBackend } from '../lib/backend/embedded.mjs'
import { resetEndpointCache } from '../lib/endpoint.mjs'
import { workPath } from './helpers.mjs'

const mockLlm = {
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

function all(db, sql, ...params) {
  return db.prepare(sql).all(...params)
}

async function newDb() {
  const db = await openDatabase(':memory:')
  migrate(db)
  return db
}

function remoteMemory(overrides = {}) {
  return {
    uid: 'remote-uid-1',
    kind: 'decision',
    content: '应用侧决策：记忆同步走本地 MCP',
    source: 'agent:mcp',
    status: 'active',
    locked: 0,
    scope: 'global',
    tier: 'recall',
    topicKey: null,
    agentType: 'zcode',
    tags: null,
    confidence: 1,
    deleted: 0,
    createdAt: 1000,
    updatedAt: 2000,
    deviceId: 'dev-app',
    projectPath: null,
    projectName: null,
    ...overrides
  }
}

function remoteHandoff(overrides = {}) {
  return {
    uid: 'handoff-uid-1',
    projectHint: 'Alpha',
    done: '应用侧交接：协议已定',
    nextSteps: '写测试',
    blockers: null,
    touchedFiles: '["src/a.ts"]',
    agentType: 'zcode',
    source: 'agent:mcp:log_progress',
    deleted: 0,
    createdAt: 1000,
    updatedAt: 2000,
    deviceId: 'dev-app',
    projectPath: workPath('Alpha'),
    projectName: 'Alpha',
    ...overrides
  }
}

async function fakeApp() {
  const requests = []
  const api = {
    port: 0,
    requests,
    baseUrl: '',
    replyMemories: [],
    replyHandoffs: [],
    close: null
  }
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            server: 'memorysql-mcp',
            port: api.port,
            version: '0.8.2-test',
            tools: 9,
            memorySync: 1
          })
        )
        return
      }
      if (req.method === 'POST' && req.url === '/memory-sync') {
        let body = null
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          res.writeHead(400).end()
          return
        }
        requests.push(body)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            version: 1,
            now: 1_700_000_000_000,
            applied: { memories: 0, handoffs: 0 },
            memories: api.replyMemories,
            handoffs: api.replyHandoffs
          })
        )
        return
      }
      res.writeHead(404).end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  api.port = server.address().port
  api.baseUrl = `http://127.0.0.1:${api.port}`
  api.close = () => new Promise((resolve) => server.close(() => resolve()))
  return api
}

test('schema v6：自愈补 memory_uid/device_id 与 handoff_uid/device_id，触发器补 UID 且 FTS 正常', async (t) => {
  const db = await newDb()
  t.after(() => db.close())
  const version = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value
  assert.equal(version, '6')
  const memCols = new Set(all(db, 'PRAGMA table_info(memories)').map((r) => r.name))
  assert.ok(memCols.has('memory_uid') && memCols.has('device_id'))
  const hoCols = new Set(all(db, 'PRAGMA table_info(project_handoffs)').map((r) => r.name))
  assert.ok(hoCols.has('handoff_uid') && hoCols.has('device_id'))

  // 裸插入（旧代码路径不传 memory_uid）由触发器补齐
  const id = Number(
    db
      .prepare(
        `INSERT INTO memories (kind, content, status, scope, created_at, updated_at)
         VALUES ('fact', '裸插入的记忆', 'active', 'global', 1, 1)`
      )
      .run().lastInsertRowid
  )
  const row = db.prepare('SELECT memory_uid FROM memories WHERE id = ?').get(id)
  assert.match(String(row.memory_uid), /^[0-9a-f]{32}$/)

  const hid = Number(
    db
      .prepare(
        `INSERT INTO project_handoffs (done, created_at, updated_at) VALUES ('裸插入的交接', 1, 1)`
      )
      .run().lastInsertRowid
  )
  const handoff = db.prepare('SELECT handoff_uid FROM project_handoffs WHERE id = ?').get(hid)
  assert.match(String(handoff.handoff_uid), /^[0-9a-f]{32}$/)

  // 更新 memory_uid 不触发 FTS 触发器；更新 content 仍重建 FTS（trigram 需 ≥3 字符）
  db.prepare('UPDATE memories SET memory_uid = ? WHERE id = ?').run('manual-uid', id)
  db.prepare('UPDATE memories SET content = ?, updated_at = ? WHERE id = ?').run('更新后的乌贼记忆', 2, id)
  const fts = all(db, "SELECT rowid FROM memories_fts WHERE memories_fts MATCH '乌贼记忆'")
  assert.deepEqual(
    fts.map((r) => r.rowid),
    [id]
  )
  // 旧内容已被替换（FTS 删除旧行+插入新行，不残留重复命中）
  const stale = all(db, "SELECT rowid FROM memories_fts WHERE memories_fts MATCH '裸插入的记忆'")
  assert.equal(stale.length, 0)
})

test('插件导出：包含墓碑、状态归一、交接卡与设备 ID 兜底；since 游标过滤', async (t) => {
  const db = await newDb()
  t.after(() => db.close())
  const projectId = Number(
    db
      .prepare('INSERT INTO projects (path, name, updated_at) VALUES (?, ?, ?)')
      .run(workPath('Alpha'), 'Alpha', 100).lastInsertRowid
  )
  const memId = Number(
    db
      .prepare(
        `INSERT INTO memories (kind, content, source, status, scope, project_id, tier, topic_key,
                               created_at, updated_at, deleted)
         VALUES ('fact', '项目记忆', 'agent:mcp', 'active', 'project', ?, 'core', 'demo', 1000, 2000, 0)`
      )
      .run(projectId).lastInsertRowid
  )
  db.prepare('UPDATE memories SET memory_uid = ? WHERE id = ?').run('u-1', memId)
  const goneId = Number(
    db
      .prepare(
        `INSERT INTO memories (kind, content, source, status, scope, created_at, updated_at, deleted)
         VALUES ('fact', '已删除记忆', 'user', 'archived', 'global', 1000, 3000, 1)`
      )
      .run().lastInsertRowid
  )
  db.prepare('UPDATE memories SET memory_uid = ? WHERE id = ?').run('u-2', goneId)
  const supersededId = Number(
    db
      .prepare(
        `INSERT INTO memories (kind, content, source, status, scope, created_at, updated_at, deleted)
         VALUES ('fact', '被取代记忆', 'agent:mcp', 'superseded', 'global', 1000, 3500, 0)`
      )
      .run().lastInsertRowid
  )
  db.prepare('UPDATE memories SET memory_uid = ? WHERE id = ?').run('u-3', supersededId)
  const handoffId = Number(
    db
      .prepare(
        `INSERT INTO project_handoffs (project_id, project_hint, done, next_steps, touched_files,
                                       agent_type, source, created_at, updated_at, deleted)
         VALUES (?, 'Alpha', '完成导出', '继续', '["a.ts"]', 'zcode', 'agent:mcp:log_progress', 1000, 2500, 0)`
      )
      .run(projectId).lastInsertRowid
  )
  db.prepare('UPDATE project_handoffs SET handoff_uid = ? WHERE id = ?').run('h-1', handoffId)

  const dev = pluginDeviceId(db)
  assert.match(dev, /^magpie-[0-9a-f]{8}$/)
  assert.equal(pluginDeviceId(db), dev, '设备 ID 首次生成后固定')

  const allChanges = exportPluginChanges(db, 0, dev)
  assert.equal(allChanges.memories.length, 3)
  assert.equal(allChanges.handoffs.length, 1)
  const active = allChanges.memories.find((m) => m.uid === 'u-1')
  assert.equal(active.status, 'active')
  assert.equal(active.tier, 'core')
  assert.equal(active.topicKey, 'demo')
  assert.equal(active.deviceId, dev)
  assert.equal(active.projectPath, workPath('Alpha'))
  assert.equal(active.projectName, 'Alpha')
  const gone = allChanges.memories.find((m) => m.uid === 'u-2')
  assert.equal(gone.deleted, 1)
  assert.equal(gone.status, 'archived')
  const superseded = allChanges.memories.find((m) => m.uid === 'u-3')
  assert.equal(superseded.status, 'archived')
  assert.equal(allChanges.handoffs[0].uid, 'h-1')
  assert.equal(allChanges.handoffs[0].done, '完成导出')
  assert.equal(allChanges.handoffs[0].deviceId, dev)
  assert.equal(allChanges.handoffs[0].projectName, 'Alpha')

  // since 过滤：只导 updated_at > since
  const after = exportPluginChanges(db, 2600, dev)
  assert.deepEqual(
    after.memories.map((m) => m.uid).sort(),
    ['u-2', 'u-3']
  )
  assert.equal(after.handoffs.length, 0)
  assert.equal(nextSince(0), 0)
  assert.equal(nextSince(70_000), 10_000)
})

test('插件合并来自应用：新增/LWW/同毫秒破平/墓碑保护/内容认领 uid/项目路径归并', async (t) => {
  const db = await newDb()
  t.after(() => db.close())
  const applied = mergeFromApp(db, {
    device: 'dev-app',
    memories: [
      remoteMemory({
        uid: 'm-1',
        content: '应用新增记忆',
        tier: 'core',
        topicKey: 'Sync/Design',
        locked: 1,
        tags: ['app'],
        scope: 'project',
        projectPath: workPath('Alpha'),
        projectName: 'Alpha',
        updatedAt: 5000
      })
    ],
    handoffs: [remoteHandoff({ uid: 'h-1', updatedAt: 6000 })]
  })
  assert.deepEqual(applied, { memories: 1, handoffs: 1 })
  const row = db.prepare("SELECT * FROM memories WHERE memory_uid = 'm-1'").get()
  assert.equal(row.content, '应用新增记忆')
  assert.equal(row.tier, 'core')
  assert.equal(row.topic_key, 'sync/design')
  assert.equal(row.locked, 1)
  assert.equal(row.scope, 'project')
  assert.equal(row.status, 'active')
  assert.equal(row.device_id, 'dev-app')
  assert.equal(JSON.parse(row.tags).join(','), 'app')
  assert.ok(row.project_id > 0)
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(row.project_id)
  assert.equal(project.path, workPath('Alpha'))
  // FTS 可搜到新并入的记忆
  const hit = all(db, "SELECT rowid FROM memories_fts WHERE memories_fts MATCH '应用新增'")
  assert.ok(hit.length >= 1)

  // 较旧活跃回包不覆盖
  mergeFromApp(db, {
    device: 'dev-b',
    memories: [remoteMemory({ uid: 'm-1', content: '旧内容', updatedAt: 4000, deviceId: 'dev-b' })]
  })
  assert.equal(db.prepare("SELECT content FROM memories WHERE memory_uid = 'm-1'").get().content, '应用新增记忆')
  // 同毫秒 deviceId 字典序更大者胜出
  mergeFromApp(db, {
    device: 'dev-z',
    memories: [remoteMemory({ uid: 'm-1', content: '同毫秒后写', updatedAt: 5000, deviceId: 'dev-z' })]
  })
  assert.equal(db.prepare("SELECT content FROM memories WHERE memory_uid = 'm-1'").get().content, '同毫秒后写')
  // 较新归档更新状态
  mergeFromApp(db, {
    device: 'dev-b',
    memories: [
      remoteMemory({ uid: 'm-1', content: '应用归档了', status: 'archived', updatedAt: 7000, deviceId: 'dev-b' })
    ]
  })
  const archived = db.prepare("SELECT status, content FROM memories WHERE memory_uid = 'm-1'").get()
  assert.equal(archived.status, 'archived')
  // 墓碑传播
  mergeFromApp(db, {
    device: 'dev-c',
    memories: [
      remoteMemory({
        uid: 'm-1',
        content: '应用删除了',
        status: 'archived',
        deleted: 1,
        updatedAt: 8000,
        deviceId: 'dev-c'
      })
    ]
  })
  assert.equal(db.prepare("SELECT deleted FROM memories WHERE memory_uid = 'm-1'").get().deleted, 1)
  // 较旧活跃不能复活墓碑
  mergeFromApp(db, {
    device: 'dev-d',
    memories: [remoteMemory({ uid: 'm-1', content: '想复活', updatedAt: 7500, deviceId: 'dev-d' })]
  })
  assert.equal(db.prepare("SELECT deleted FROM memories WHERE memory_uid = 'm-1'").get().deleted, 1)

  // 内容相同（同范围/项目）认领远端 uid：应用侧旧 uid 换成远端 uid，但较旧字段不覆盖
  const localId = Number(
    db
      .prepare(
        `INSERT INTO memories (kind, content, source, status, scope, tier, created_at, updated_at, deleted)
         VALUES ('fact', '两边都有的事实', 'manual', 'active', 'global', 'recall', 9000, 9000, 0)`
      )
      .run().lastInsertRowid
  )
  db.prepare('UPDATE memories SET memory_uid = ? WHERE id = ?').run('local-uid', localId)
  const res = mergeFromApp(db, {
    device: 'dev-app',
    memories: [remoteMemory({ uid: 'app-uid', content: '两边都有的事实', updatedAt: 8500 })]
  })
  assert.equal(res.memories, 1)
  const claimed = db.prepare('SELECT * FROM memories WHERE id = ?').get(localId)
  assert.equal(claimed.memory_uid, 'app-uid')
  assert.equal(claimed.source, 'manual')
  assert.equal(claimed.updated_at, 9000)

  // 相对路径项目记忆回退为全局
  mergeFromApp(db, {
    device: 'dev-app',
    memories: [
      remoteMemory({
        uid: 'm-bad-path',
        content: '相对路径项目记忆',
        scope: 'project',
        projectPath: 'relative/path',
        updatedAt: 9500
      })
    ]
  })
  const bad = db.prepare("SELECT scope, project_id FROM memories WHERE memory_uid = 'm-bad-path'").get()
  assert.equal(bad.scope, 'global')
  assert.equal(bad.project_id, null)

  // 交接卡：旧不覆盖、新更新、墓碑
  mergeFromApp(db, {
    device: 'dev-b',
    handoffs: [remoteHandoff({ uid: 'h-1', done: '旧交接', updatedAt: 5500, deviceId: 'dev-b' })]
  })
  assert.equal(db.prepare("SELECT done FROM project_handoffs WHERE handoff_uid = 'h-1'").get().done, '应用侧交接：协议已定')
  mergeFromApp(db, {
    device: 'dev-b',
    handoffs: [remoteHandoff({ uid: 'h-1', done: '新交接', nextSteps: null, updatedAt: 7000, deviceId: 'dev-b' })]
  })
  const h = db.prepare("SELECT done, next_steps, device_id FROM project_handoffs WHERE handoff_uid = 'h-1'").get()
  assert.equal(h.done, '新交接')
  assert.equal(h.next_steps, null)
  assert.equal(h.device_id, 'dev-b')
  mergeFromApp(db, {
    device: 'dev-c',
    handoffs: [remoteHandoff({ uid: 'h-1', done: '', deleted: 1, updatedAt: 8000, deviceId: 'dev-c' })]
  })
  assert.equal(db.prepare("SELECT deleted FROM project_handoffs WHERE handoff_uid = 'h-1'").get().deleted, 1)
})

test('exchangeWithApp：POST /memory-sync 推插件变更并并入应用回包；404 报版本过旧', async (t) => {
  const db = await newDb()
  t.after(() => db.close())
  const fake = await fakeApp()
  t.after(() => fake.close())
  const memId = Number(
    db
      .prepare(
        `INSERT INTO memories (kind, content, source, status, scope, tier, created_at, updated_at, deleted)
         VALUES ('fact', '插件本地新增', 'agent:mcp', 'active', 'global', 'recall', 1000, 4000, 0)`
      )
      .run().lastInsertRowid
  )
  db.prepare('UPDATE memories SET memory_uid = ? WHERE id = ?').run('plugin-uid-1', memId)
  fake.replyMemories = [remoteMemory({ uid: 'app-uid-2', content: '应用回包记忆', updatedAt: 5000 })]
  fake.replyHandoffs = [remoteHandoff({ uid: 'app-handoff', updatedAt: 5000 })]

  const result = await exchangeWithApp(db, { baseUrl: fake.baseUrl, version: '0.8.2-test' }, { sinceMs: 0 })
  assert.equal(result.ok, true)
  assert.equal(result.now, 1_700_000_000_000)
  assert.deepEqual(result.pushed, { memories: 1, handoffs: 0 })
  assert.deepEqual(result.pulled, { memories: 1, handoffs: 1 })
  assert.deepEqual(result.applied, { memories: 1, handoffs: 1 })
  const sent = fake.requests[0]
  assert.equal(sent.version, 1)
  assert.equal(sent.since, 0)
  assert.equal(sent.memories.length, 1)
  assert.equal(sent.memories[0].uid, 'plugin-uid-1')
  assert.equal(sent.memories[0].content, '插件本地新增')
  assert.match(sent.device, /^magpie-[0-9a-f]{8}$/)
  // 回包已并入插件库
  assert.ok(db.prepare("SELECT 1 FROM memories WHERE memory_uid = 'app-uid-2'").get())
  assert.ok(db.prepare("SELECT 1 FROM project_handoffs WHERE handoff_uid = 'app-handoff'").get())

  // 应用不支持路由（404）给明确提示
  const old = http.createServer((req, res) => {
    res.writeHead(404).end()
  })
  await new Promise((resolve) => old.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => old.close(() => resolve())))
  await assert.rejects(
    () =>
      exchangeWithApp(
        db,
        { baseUrl: `http://127.0.0.1:${old.address().port}`, version: '0.7.0' },
        { sinceMs: 0 }
      ),
    /版本过旧/
  )
})

test('embedded 后端：开启后自动同步状态与手动同步、写入记忆后推给应用', async (t) => {
  resetEndpointCache()
  const fake = await fakeApp()
  t.after(() => fake.close())
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msql-appsync-'))
  t.after(() => {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  })
  fake.replyMemories = [remoteMemory({ uid: 'app-pull-1', content: '开启时拉到的应用记忆', updatedAt: 5000 })]
  const backend = await createEmbeddedBackend({ dataDir, port: fake.port, llm: mockLlm })
  t.after(() => backend.close())

  // 默认关闭
  let st = await backend.ui.appSyncStatus()
  assert.equal(st.enabled, false)
  assert.equal(st.available, null)
  // 未开启时 runAppSync 不发请求
  const offRun = await backend.ui.runAppSync()
  assert.equal(offRun.ok, false)
  assert.equal(fake.requests.length, 0)

  // 开启立即同步：拉到应用回包记忆并推送空变更
  const enabled = await backend.ui.setAppSync({ enabled: true })
  assert.equal(enabled.enabled, true)
  assert.equal(enabled.run.ok, true)
  assert.ok(fake.requests.length >= 1)
  const listed = backend.ui.listMemories({ status: 'active', limit: 100 })
  assert.ok(listed.memories.some((m) => m.text === '开启时拉到的应用记忆'))

  // 插件写入 → 手动 runAppSync 会把新记忆放上请求
  const before = fake.requests.length
  const saved = backend.ui.saveMemory({ text: '插件新增一条', kind: 'fact', scope: 'global' })
  assert.equal(saved.ok, true)
  const run = await backend.ui.runAppSync()
  assert.equal(run.ok, true)
  assert.ok(fake.requests.length > before)
  const last = fake.requests[fake.requests.length - 1]
  assert.ok(last.memories.some((m) => m.content === '插件新增一条'))
})
