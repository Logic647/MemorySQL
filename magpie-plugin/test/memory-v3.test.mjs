// v0.9.0 三层认知记忆架构（对齐 MemorySQL 桌面应用 v0.8.0）测试：
// L0 工作台交接 / L1 核心约束 / L2 按需经验与文件产出物 / memory_manage / 多词检索 / before_seq / 11 工具契约。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createEmbeddedBackend } from '../lib/backend/embedded.mjs'
import { resetBackend } from '../lib/backend/index.mjs'
import { stopService } from '../service.mjs'
import * as pluginEntry from '../index.mjs'
import { workPath } from './helpers.mjs'

async function fresh() {
  return createEmbeddedBackend({ memory: true })
}

test('三层记忆：pitfall + topic_key 自动替代链 + supersedes_id + 人工锁定保护 + 仅对 active 去重', async (t) => {
  const backend = await fresh()
  t.after(() => backend.close())
  const call = (name, args = {}) => backend.call(name, args)

  await call('memory_import_session', {
    agent: 'claudecode',
    externalId: 's-tier',
    cwd: workPath('demo'),
    messages: [{ role: 'user', content: '启动 demo 项目' }]
  })

  // 1) pitfall 写入 + topic_key 规范化（保留 / 作为命名空间分隔符）
  const first = await call('memory_write', {
    kind: 'pitfall',
    content: 'PowerShell 5.1 不支持 && 连接命令',
    tier: 'core',
    topic_key: 'Shell / PowerShell!!',
    cwd: workPath('demo')
  })
  assert.match(first, /已写入记忆 #1.*tier=core.*topic=shell\/powershell/)

  // 同作用域 active 重复内容 → 去重
  const dup = await call('memory_write', {
    kind: 'pitfall',
    content: 'PowerShell 5.1 不支持 && 连接命令',
    cwd: workPath('demo')
  })
  assert.match(dup, /已存在相同内容的记忆/)

  // 2) 同 topic_key 写入新结论 → 自动替代旧行并记 superseded_by
  const second = await call('memory_write', {
    kind: 'pitfall',
    content: 'PowerShell 5.1 不支持 && 与 ||，须用分号并检查 $LASTEXITCODE',
    tier: 'core',
    topic_key: 'shell/powershell',
    cwd: workPath('demo')
  })
  assert.match(second, /已写入记忆.*superseded=#1/)

  const active = backend.ui.listMemories({ status: 'active' }).memories
  assert.equal(active.length, 1)
  assert.equal(active[0].kind, 'pitfall')
  assert.equal(active[0].tier, 'core')
  assert.equal(active[0].topicKey, 'shell/powershell')

  const archived = backend.ui.listMemories({ status: 'archived' }).memories
  assert.equal(archived.length, 1)
  assert.equal(archived[0].id, 1)
  assert.equal(archived[0].supersededBy, active[0].id)

  // 3) 归档过的原文可重新写入（仅对 active 去重，不被旧归档挡住）
  const rewriteOld = await call('memory_write', {
    kind: 'pitfall',
    content: 'PowerShell 5.1 不支持 && 连接命令',
    tier: 'recall',
    cwd: workPath('demo')
  })
  assert.match(rewriteOld, /已写入记忆/)

  // 4) supersedes_id / topic_key 均保护用户界面手写锁定的记忆
  const manual = backend.ui.saveMemory({
    text: '用户手写铁律：永远不要直接 push main',
    kind: 'preference',
    tier: 'core',
    topicKey: 'git/push',
    scope: 'project',
    projectId: 1
  })
  assert.equal(manual.ok, true)

  // 显式 supersedes_id 指向用户手写锁定记忆 → 直接拒绝写入
  const blocked = await call('memory_write', {
    kind: 'decision',
    content: '强行覆盖手写记忆',
    supersedes_id: manual.id,
    cwd: workPath('demo')
  })
  assert.match(blocked, /用户在界面手写锁定/)

  // 仅同 topic_key 写入 → 写入新行但保留手写锁定旧行不归档
  const coexisted = await call('memory_write', {
    kind: 'decision',
    content: '补充建议：PR 合入前先 squash',
    topic_key: 'git/push',
    cwd: workPath('demo')
  })
  assert.match(coexisted, /保留手写锁定=#/)
  const manualRow = backend.ui.listMemories({ status: 'active' }).memories.find((m) => m.id === manual.id)
  assert.ok(manualRow, '用户手写锁定记忆不能被 topic_key 覆盖')
})

test('memory_manage：update / archive / restore / pin / unpin 与人工手写保护', async (t) => {
  const backend = await fresh()
  t.after(() => backend.close())
  const call = (name, args = {}) => backend.call(name, args)

  await call('memory_write', {
    kind: 'fact',
    content: '测试使用 node --test',
    tier: 'recall',
    topic_key: 'test-runner'
  })
  const initial = backend.ui.listMemories({ status: 'active' }).memories[0]
  assert.equal(initial.tier, 'recall')

  // pin → 升为 core
  assert.match(await call('memory_manage', { action: 'pin', id: initial.id }), /设为 core/)
  let row = backend.ui.listMemories({ status: 'active' }).memories.find((m) => m.id === initial.id)
  assert.equal(row.tier, 'core')

  // unpin → 降回 recall
  assert.match(await call('memory_manage', { action: 'unpin', id: initial.id }), /设为 recall/)
  row = backend.ui.listMemories({ status: 'active' }).memories.find((m) => m.id === initial.id)
  assert.equal(row.tier, 'recall')

  // update → 新建演进后的记忆并把旧行标为 superseded
  const updated = await call('memory_manage', {
    action: 'update',
    id: initial.id,
    kind: 'decision',
    content: '测试同时兼容 node --test 和 bun test',
    topic_key: 'test-matrix'
  })
  assert.match(updated, /已更新记忆:新建 #\d+ 取代旧 #1/)
  const activeAfterUpdate = backend.ui.listMemories({ status: 'active' }).memories
  assert.equal(activeAfterUpdate.length, 1)
  const evolved = activeAfterUpdate[0]
  assert.equal(evolved.kind, 'decision')
  assert.equal(evolved.topicKey, 'test-matrix')
  assert.match(evolved.text, /bun test/)
  const oldSuperseded = backend.ui.listMemories({ status: 'archived' }).memories.find((m) => m.id === initial.id)
  assert.equal(oldSuperseded.supersededBy, evolved.id)

  // archive & restore
  assert.match(await call('memory_manage', { action: 'archive', id: evolved.id }), /已归档记忆/)
  assert.equal(backend.ui.listMemories({ status: 'active' }).memories.length, 0)
  assert.match(await call('memory_manage', { action: 'restore', id: evolved.id }), /已恢复记忆/)
  assert.equal(backend.ui.listMemories({ status: 'active' }).memories.length, 1)

  // 保护用户手写锁定记忆
  const manual = backend.ui.saveMemory({ text: '人工手写偏好', kind: 'preference', scope: 'global' })
  const blocked = await call('memory_manage', { action: 'archive', id: manual.id })
  assert.match(blocked, /用户在界面手写锁定/)
  assert.ok(backend.ui.listMemories({ status: 'active' }).memories.some((m) => m.id === manual.id))
})

test('确定性产出物 + L0 快照回退 + L2 task 动态召回 + before_seq 分页', async (t) => {
  const backend = await fresh()
  t.after(() => backend.close())
  const call = (name, args = {}) => backend.call(name, args)

  const nowSec = Math.floor(Date.now() / 1000)
  const imported = JSON.parse(
    await call('memory_import_session', {
      agent: 'claudecode',
      externalId: 's-artifacts',
      cwd: workPath('demo'),
      title: '修复 SQLite FTS5 查询',
      startedAt: nowSec - 120,
      endedAt: nowSec - 60,
      messages: [
        { role: 'user', content: '请排查 FTS5 检索中文短词漏召回的问题', ts: nowSec - 120 },
        {
          role: 'tool',
          toolName: 'read_file',
          content: JSON.stringify({ file_path: 'src/search/fts.ts' }),
          ts: nowSec - 110
        },
        {
          role: 'tool',
          toolName: 'edit_file',
          content: JSON.stringify({ Path: 'src/search/fts.ts', Replacement: 'LIKE fallback' }),
          ts: nowSec - 100
        },
        {
          role: 'tool',
          toolName: 'write_file',
          content: JSON.stringify({ filePath: 'test/fts-short.test.ts', Content: 'test()' }),
          ts: nowSec - 90
        },
        { role: 'assistant', content: '已经为 1-2 字短词补上 LIKE 回退，并新增单测通过。', ts: nowSec - 60 }
      ]
    })
  )
  assert.equal(imported.outcome, 'imported')

  const stats = JSON.parse(await call('memory_stats'))
  assert.equal(stats.artifacts, 2, '同一文件 read + edit 合并为一条，共 2 条文件产出物')

  // L1 核心 + L2 按需经验
  await call('memory_write', {
    kind: 'decision',
    tier: 'core',
    topic_key: 'storage-engine',
    content: '内置存储使用 SQLite WAL 模式',
    cwd: workPath('demo')
  })
  await call('memory_write', {
    kind: 'pitfall',
    tier: 'recall',
    topic_key: 'fts5-trigram',
    content: 'FTS5 trigram 索引对少于 3 个字符的查询词不会命中，需要回退 LIKE 检索',
    cwd: workPath('demo')
  })

  // 无显式 handoff 时，L0 回退到最近会话的确定性快照（含触达文件）；同时带上 task 触发 L2 动态召回
  const ctx = await call('memory_get_context', {
    cwd: workPath('demo'),
    task: 'fts.ts trigram 短词检索'
  })
  assert.match(ctx, /最近工作台快照/)
  assert.match(ctx, /fts\.ts/)
  assert.match(ctx, /\[#\d+ · storage-engine\]/)
  assert.match(ctx, /当前任务相关经验与产出物/)
  assert.match(ctx, /trigram|fts\.ts/)

  // memory_get_session：显示触达文件头 + before_seq 向前翻页
  const latestPage = await call('memory_get_session', { id: imported.id, tail: 2 })
  assert.match(latestPage, /触达文件:.*fts\.ts/)
  assert.match(latestPage, /before_seq=3/)

  const prevPage = await call('memory_get_session', { id: imported.id, tail: 2, before_seq: 3 })
  assert.match(prevPage, /read_file|edit_file|fts\.ts/)
  assert.doesNotMatch(prevPage, /已经为 1-2 字短词补上/)
})

test('多词检索、topic_key 检索与文件产出物检索', async (t) => {
  const backend = await fresh()
  t.after(() => backend.close())
  const call = (name, args = {}) => backend.call(name, args)

  await call('memory_import_session', {
    agent: 'codex',
    externalId: 's-search',
    cwd: workPath('demo'),
    title: '迁移数据库脚本',
    messages: [
      { role: 'user', content: '调整迁移脚本' },
      { role: 'tool', toolName: 'edit_file', content: JSON.stringify({ path: 'lib/backend/schema.mjs' }) },
      { role: 'assistant', content: '已完成 schema.mjs 调整' }
    ]
  })
  await call('memory_write', {
    kind: 'pitfall',
    tier: 'recall',
    topic_key: 'wal-permissions',
    content: 'SQLite WAL 模式下记得同时把 -wal 与 -shm 的权限收紧到 0600',
    cwd: workPath('demo')
  })

  // 多词空格分隔（原文里不是连续短语，靠分词回退命中）
  const multi = await call('memory_search', { query: 'SQLite 0600 权限' })
  assert.match(multi, /同时把 -wal 与 -shm/)

  // 按 topic_key 检索
  const byTopic = await call('memory_search', { query: 'wal-permissions' })
  assert.match(byTopic, /wal-permissions/)

  // 按文件名检索文件产出物（文本 + JSON）
  const fileText = await call('memory_search', { query: 'schema.mjs' })
  assert.match(fileText, /会话触达文件[\s\S]*schema\.mjs/)
  const fileJson = JSON.parse(await call('memory_search', { query: 'schema.mjs', format: 'json' }))
  assert.ok(fileJson.some((hit) => hit.kind === 'artifact' && hit.path.includes('schema.mjs')))
})

test('插件入口与 11 工具契约：默认仅导出 default，readOnly 隐藏写工具', async (t) => {
  resetBackend()
  t.after(() => {
    stopService()
    resetBackend()
  })

  assert.deepEqual(Object.keys(pluginEntry), ['default'], 'index.mjs 只能导出 default')
  assert.equal(pluginEntry.default.id, 'memorysql')
  assert.equal(typeof pluginEntry.default.server, 'function')

  const full = await pluginEntry.default.server(null, {
    backend: 'embedded',
    dataDir: ':memory:',
    pagePort: 0,
    readOnly: false
  })
  const fullNames = Object.keys(full.tool).sort()
  assert.equal(fullNames.length, 11)
  assert.ok(fullNames.includes('manage'))
  assert.ok(fullNames.includes('write'))
  assert.ok(fullNames.includes('log_progress'))
  for (const [name, def] of Object.entries(full.tool)) {
    assert.match(name, /^[A-Za-z0-9_-]{1,48}$/)
    assert.equal(typeof def.description, 'string')
    assert.ok(def.description.length > 0)
    assert.equal(typeof def.args, 'object')
    assert.equal(typeof def.execute, 'function')
  }

  // 通过 MCP 工具壳直接跑一轮 write → manage → get_context
  const written = await full.tool.write.execute({
    kind: 'pitfall',
    tier: 'core',
    topic_key: 'tool-contract',
    content: '工具壳测试记忆'
  })
  assert.match(written, /已写入/)
  const ctx = await full.tool.get_context.execute({ task: 'tool-contract' })
  assert.match(ctx, /工具壳测试记忆/)
  const archived = await full.tool.manage.execute({ action: 'archive', id: 1 })
  assert.match(archived, /已归档记忆/)

  stopService()
  resetBackend()
  const ro = await pluginEntry.default.server(null, {
    backend: 'embedded',
    dataDir: ':memory:',
    pagePort: 0,
    readOnly: true
  })
  const roNames = Object.keys(ro.tool).sort()
  assert.equal(roNames.length, 8)
  assert.equal(roNames.includes('write'), false)
  assert.equal(roNames.includes('manage'), false)
  assert.equal(roNames.includes('log_progress'), false)
})
