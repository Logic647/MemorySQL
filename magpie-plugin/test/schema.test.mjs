import test from 'node:test'
import assert from 'node:assert/strict'
import { openDatabase } from '../lib/backend/sqlite.mjs'
import { migrate } from '../lib/backend/schema.mjs'

test('migrate 自愈：版本号已是 2 但缺 v2 列时补齐', async (t) => {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
  db.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', '2')").run()
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY)')
  db.exec('CREATE TABLE memories (id INTEGER PRIMARY KEY)')
  migrate(db)
  const columns = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name)
  assert.ok(columns('sessions').includes('distilled_at'))
  assert.ok(columns('sessions').includes('distilled_count'))
  assert.ok(columns('memories').includes('source_session_id'))
  assert.ok(columns('memories').includes('why'))
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name='project_digests'").get())
})

test('migrate 幂等：新库跑两次不报错', async (t) => {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  migrate(db)
  migrate(db)
  assert.equal(
    db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value,
    '6'
  )
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name='memory_stats'").get())
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name='tidy_changes'").get())
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name='project_handoffs'").get())
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name='session_artifacts'").get())
  const memCols = db.prepare('PRAGMA table_info(memories)').all().map((r) => r.name)
  assert.ok(memCols.includes('tier'))
  assert.ok(memCols.includes('topic_key'))
  assert.ok(memCols.includes('superseded_by'))
  assert.ok(memCols.includes('memory_uid'))
  assert.ok(memCols.includes('device_id'))
  const ftsCols = db.prepare('PRAGMA table_info(memories_fts)').all().map((r) => r.name)
  assert.ok(ftsCols.includes('topic_key'))
  const since = db.prepare("SELECT value FROM meta WHERE key='stats_since'").get()
  assert.match(since.value, /^\d{4}-\d{2}-\d{2}$/)
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM meta WHERE key='stats_since'").get().n,
    1
  )
})

test('migrate 自愈：版本号已是 5 但缺 v5 列与表时补齐', async (t) => {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  db.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', '5')").run()
  db.exec('CREATE TABLE projects (id INTEGER PRIMARY KEY, name TEXT NOT NULL, path TEXT, updated_at INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0)')
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY)')
  db.exec('CREATE TABLE memories (id INTEGER PRIMARY KEY, kind TEXT NOT NULL DEFAULT \'fact\', content TEXT NOT NULL DEFAULT \'\', scope TEXT NOT NULL DEFAULT \'global\', project_id INTEGER, source TEXT NOT NULL DEFAULT \'agent\', status TEXT NOT NULL DEFAULT \'active\', locked INTEGER NOT NULL DEFAULT 0, access_count INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)')
  migrate(db)
  const memCols = db.prepare('PRAGMA table_info(memories)').all().map((r) => r.name)
  assert.ok(memCols.includes('tier'))
  assert.ok(memCols.includes('topic_key'))
  assert.ok(memCols.includes('superseded_by'))
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name='project_handoffs'").get())
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name='session_artifacts'").get())
})

test('migrate v4→v5 无损迁移：历史 log_progress 搬进 project_handoffs + core/recall 回填', async (t) => {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  migrate(db)
  const now = Date.now()
  const pid = Number(
    db.prepare('INSERT INTO projects(path, name, updated_at) VALUES (?, ?, ?)').run('H:/demo', 'demo', now).lastInsertRowid
  )
  // 模拟 v4 库状态：清掉 v5 回填结果，把 schema_version 设回 4
  db.exec("DELETE FROM project_handoffs; UPDATE meta SET value='4' WHERE key='schema_version'")
  const insert = db.prepare(
    `INSERT INTO memories(kind, content, scope, project_id, source, status, locked, access_count, tier, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'recall', ?, ?)`
  )
  // 1) 历史 log_progress candidate → 应搬入 project_handoffs 并归档原行
  insert.run(
    'fact',
    '完成: 修好登录\n下一步: 补单测\n遗留/风险: cookie 偶尔超时',
    'project',
    pid,
    'agent:mcp:log_progress',
    'candidate',
    0,
    0,
    now - 1000,
    now - 1000
  )
  // 2) user 手写 → core
  insert.run('fact', '手写事实', 'global', null, 'user', 'active', 1, 0, now, now)
  // 3) preference → core
  insert.run('preference', '偏好中文', 'global', null, 'agent:mcp', 'active', 0, 0, now, now)
  // 4) 高频 decision (access_count > 0) → core
  insert.run('decision', '走 SQLite', 'project', pid, 'agent:mcp', 'active', 0, 2, now, now)
  // 5) 普通 fact (未锁定、非 user、未频繁召回) → 维持 recall
  insert.run('fact', '普通细节', 'project', pid, 'agent:mcp', 'active', 0, 0, now, now)
  // 6) llm-distill 候选 → 保留 candidate 状态不丢失
  insert.run('fact', '蒸馏候选', 'project', pid, 'llm-distill:1', 'candidate', 0, 0, now, now)

  migrate(db)

  assert.equal(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, '6')
  const handoffs = db.prepare('SELECT * FROM project_handoffs').all()
  assert.equal(handoffs.length, 1)
  assert.equal(handoffs[0].project_id, pid)
  assert.equal(handoffs[0].done, '修好登录')
  assert.equal(handoffs[0].next_steps, '补单测')
  assert.equal(handoffs[0].blockers, 'cookie 偶尔超时')

  const byContent = new Map(
    db.prepare('SELECT content, status, tier FROM memories').all().map((r) => [r.content, r])
  )
  assert.equal(byContent.get('完成: 修好登录\n下一步: 补单测\n遗留/风险: cookie 偶尔超时').status, 'archived')
  assert.equal(byContent.get('手写事实').tier, 'core')
  assert.equal(byContent.get('偏好中文').tier, 'core')
  assert.equal(byContent.get('走 SQLite').tier, 'core')
  assert.equal(byContent.get('普通细节').tier, 'recall')
  assert.equal(byContent.get('蒸馏候选').status, 'candidate')
})
