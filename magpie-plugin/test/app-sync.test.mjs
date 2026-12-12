import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEmbeddedBackend } from '../lib/backend/embedded.mjs'
import { openDatabase } from '../lib/backend/sqlite.mjs'
import { appDbCandidates, resolveAppDbPath } from '../lib/backend/app-sync.mjs'

function tempDir(prefix = 'msql-appsync-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  } catch {
    /* Windows 上 WAL 句柄偶尔晚一拍释放 */
  }
}

const FULL_SESSION_SCHEMA = `
CREATE TABLE sessions (
  id               INTEGER PRIMARY KEY,
  agent_type       TEXT NOT NULL,
  external_id      TEXT NOT NULL,
  project_id       INTEGER REFERENCES projects(id),
  cwd              TEXT,
  started_at       INTEGER,
  ended_at         INTEGER,
  last_message_at  INTEGER,
  title            TEXT,
  summary          TEXT,
  raw_path         TEXT,
  content_hash     TEXT NOT NULL,
  title_locked     INTEGER NOT NULL DEFAULT 0,
  archived         INTEGER NOT NULL DEFAULT 0,
  similar_to       INTEGER,
  sort_key         REAL,
  is_subagent      INTEGER NOT NULL DEFAULT 0,
  parent_external_id TEXT,
  parent_session_id INTEGER,
  message_count    INTEGER NOT NULL DEFAULT 0,
  tool_call_count  INTEGER NOT NULL DEFAULT 0,
  updated_at       INTEGER NOT NULL,
  device_id        TEXT,
  deleted          INTEGER NOT NULL DEFAULT 0,
  UNIQUE (agent_type, external_id)
);
`

// 应用库的最小可写形状（v9）。legacy=true 时模拟旧版应用：只有 v1 的列。
async function makeAppDb(dir, { legacy = false } = {}) {
  const file = path.join(dir, 'data', 'memory.db')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = await openDatabase(file)
  db.exec(`
    CREATE TABLE projects (
      id INTEGER PRIMARY KEY, path TEXT UNIQUE, name TEXT NOT NULL,
      tech_stack TEXT, updated_at INTEGER NOT NULL, device_id TEXT,
      deleted INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE schema_migrations (
      plugin TEXT NOT NULL, version INTEGER NOT NULL, applied_at INTEGER NOT NULL,
      PRIMARY KEY (plugin, version)
    );
    CREATE TABLE session_messages (
      id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, ts INTEGER,
      tool_name TEXT, meta TEXT, UNIQUE (session_id, seq)
    );
    CREATE VIRTUAL TABLE sessions_fts USING fts5(title, summary, tokenize='trigram');
    CREATE VIRTUAL TABLE messages_fts USING fts5(content, tokenize='trigram');
  `)
  if (legacy) {
    db.exec(`
      CREATE TABLE sessions (
        id INTEGER PRIMARY KEY,
        agent_type TEXT NOT NULL,
        external_id TEXT NOT NULL,
        project_id INTEGER REFERENCES projects(id),
        cwd TEXT,
        started_at INTEGER,
        ended_at INTEGER,
        title TEXT,
        summary TEXT,
        raw_path TEXT,
        content_hash TEXT NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0,
        tool_call_count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        device_id TEXT,
        deleted INTEGER NOT NULL DEFAULT 0,
        UNIQUE (agent_type, external_id)
      );
    `)
    db.prepare("INSERT INTO schema_migrations VALUES ('core-schema', 1, ?)").run(Date.now())
  } else {
    db.exec(FULL_SESSION_SCHEMA)
    db.prepare("INSERT INTO schema_migrations VALUES ('core-schema', 9, ?)").run(Date.now())
  }
  db.close()
  return file
}

function importOne(backend, { externalId, cwd, title, messages }) {
  return backend.call('memory_import_session', {
    agent: 'zcode',
    externalId,
    title,
    cwd,
    startedAt: 1000,
    endedAt: 2000,
    messages
  })
}

test('应用同步：勾选写入应用库，重复同步不再追加', async (t) => {
  const dir = tempDir()
  t.after(() => cleanup(dir))
  const appFile = await makeAppDb(dir)
  const backend = await createEmbeddedBackend({ memory: true })
  t.after(() => backend.close())

  const projectDir = path.join(dir, 'proj', 'memorysql')
  const first = JSON.parse(
    await importOne(backend, {
      externalId: 'sess-1',
      cwd: projectDir,
      title: '修复登录 bug',
      messages: [
        { role: 'user', content: '登录一直失败，帮我看看' },
        { role: 'assistant', content: '先看 session 过期逻辑' },
        { role: 'tool', content: 'grep login', toolName: 'grep' }
      ]
    })
  )
  await importOne(backend, {
    externalId: 'sess-2',
    cwd: projectDir,
    title: '另一个会话',
    messages: [{ role: 'user', content: '这个不应该被同步' }]
  })

  const configured = backend.ui.setAppSync({ dataDir: dir })
  assert.equal(configured.ok, true)
  backend.ui.setAppSync({ enabled: true })
  const status = await backend.ui.appSyncStatus()
  assert.equal(status.enabled, true)
  assert.equal(status.available, true)
  assert.equal(status.selected, 0)
  assert.equal(status.total, 2)

  const picked = backend.ui.setSessionSync({ ids: [first.id], selected: true })
  assert.equal(picked.ok, true)
  assert.equal(picked.ids.length, 1)

  const out = await backend.ui.syncAppSessions()
  assert.equal(out.ok, true)
  assert.equal(out.synced, 1)
  assert.equal(out.failed, 0)

  let app = await openDatabase(appFile)
  try {
    const sessions = app.prepare('SELECT * FROM sessions').all()
    assert.equal(sessions.length, 1, '只同步勾选的会话')
    assert.equal(sessions[0].external_id, 'sess-1')
    assert.equal(sessions[0].title, '修复登录 bug')
    assert.equal(sessions[0].message_count, 3)
    assert.equal(sessions[0].tool_call_count, 1)
    assert.equal(sessions[0].last_message_at, 2000)
    // 时间口径跟应用一致：sessions 是秒，updated_at 是毫秒
    assert.ok(sessions[0].updated_at > 1e12)

    const project = app.prepare('SELECT * FROM projects').get()
    assert.equal(project.path, projectDir)
    assert.equal(project.name, 'memorysql')

    const messages = app
      .prepare('SELECT seq, role, content FROM session_messages ORDER BY seq')
      .all()
    assert.deepEqual(
      messages.map((m) => m.role),
      ['user', 'assistant', 'tool']
    )
    assert.equal(messages[0].content, '登录一直失败，帮我看看')

    const fts = app.prepare("SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH 'login'").get()
    assert.equal(fts.n, 1, '消息 FTS 也要写，应用里能搜到')
    const sfts = app.prepare("SELECT count(*) AS n FROM sessions_fts WHERE sessions_fts MATCH '修复登录'").get()
    assert.equal(sfts.n, 1)
  } finally {
    app.close()
  }

  // 重复同步：内容没变 → unchanged，不追加消息
  const again = await backend.ui.syncAppSessions()
  assert.equal(again.ok, true)
  assert.equal(again.synced, 1)
  assert.equal(again.results[0].outcome, 'unchanged')
  app = await openDatabase(appFile)
  try {
    assert.equal(app.prepare('SELECT count(*) AS n FROM sessions').get().n, 1)
    assert.equal(app.prepare('SELECT count(*) AS n FROM session_messages').get().n, 3)
  } finally {
    app.close()
  }

  // 勾选状态在库里，列表 JSON 一并带出；同步时间记在 app_synced_at
  const listed = JSON.parse(
    await backend.call('memory_list_sessions', { project: 'memorysql', format: 'json', limit: 10 })
  )
  const row = listed.find((item) => item.id === first.id)
  assert.equal(row.appSync, true)
  assert.ok(row.appSyncedAt > 0)
  const other = listed.find((item) => item.id !== first.id)
  assert.equal(other.appSync, false)
})

test('应用同步：换路径/未开启/没有勾选都给出明确结果', async (t) => {
  const dir = tempDir()
  t.after(() => cleanup(dir))
  const backend = await createEmbeddedBackend({ memory: true })
  t.after(() => backend.close())
  await importOne(backend, {
    externalId: 'sess-1',
    messages: [{ role: 'user', content: '你好' }]
  })

  const disabled = await backend.ui.syncAppSessions()
  assert.equal(disabled.ok, false)
  assert.match(disabled.error, /开启/)

  backend.ui.setAppSync({ dataDir: path.join(dir, 'missing'), enabled: true })
  const missing = await backend.ui.syncAppSessions()
  assert.equal(missing.ok, false)
  assert.match(missing.error, /没有找到|路径|不存在/)

  const status = await backend.ui.appSyncStatus()
  assert.equal(status.available, false)
  assert.ok(status.error)

  const emptyDir = tempDir('msql-appsync-empty-')
  t.after(() => cleanup(emptyDir))
  backend.ui.setAppSync({ dataDir: emptyDir })
  const empty = await backend.ui.syncAppSessions()
  assert.equal(empty.ok, false)
  assert.match(empty.error, /memory\.db/)

  const relative = backend.ui.setAppSync({ dataDir: 'relative/dir' })
  assert.equal(relative.ok, false)
  assert.match(relative.error, /绝对路径/)
})

test('应用同步：旧版应用库（缺后加的列）也能写', async (t) => {
  const dir = tempDir()
  t.after(() => cleanup(dir))
  const appFile = await makeAppDb(dir, { legacy: true })
  const backend = await createEmbeddedBackend({ memory: true })
  t.after(() => backend.close())
  const imported = JSON.parse(
    await importOne(backend, {
      externalId: 'legacy-1',
      cwd: path.join(dir, 'legacy-project'),
      title: '旧库也能同步',
      messages: [
        { role: 'user', content: '旧版应用' },
        { role: 'assistant', content: '可以写入' }
      ]
    })
  )
  backend.ui.setAppSync({ dataDir: dir, enabled: true })
  backend.ui.setSessionSync({ ids: [imported.id], selected: true })
  const out = await backend.ui.syncAppSessions()
  assert.equal(out.ok, true)
  assert.equal(out.synced, 1)
  const app = await openDatabase(appFile)
  try {
    const row = app.prepare('SELECT * FROM sessions').get()
    assert.equal(row.external_id, 'legacy-1')
    assert.equal(row.message_count, 2)
    assert.equal(app.prepare('SELECT count(*) AS n FROM session_messages').get().n, 2)
  } finally {
    app.close()
  }
})

test('应用同步：应用里 locked 标题和已有总结不被覆盖', async (t) => {
  const dir = tempDir()
  t.after(() => cleanup(dir))
  const appFile = await makeAppDb(dir)
  const backend = await createEmbeddedBackend({ memory: true })
  t.after(() => backend.close())
  const imported = JSON.parse(
    await importOne(backend, {
      externalId: 'sess-lock',
      cwd: path.join(dir, 'proj'),
      title: '插件标题',
      messages: [{ role: 'user', content: '第一轮' }]
    })
  )
  backend.ui.setAppSync({ dataDir: dir, enabled: true })
  backend.ui.setSessionSync({ ids: [imported.id], selected: true })
  await backend.ui.syncAppSessions()

  // 应用里用户锁了标题、LLM 也写了总结
  const app = await openDatabase(appFile)
  app
    .prepare("UPDATE sessions SET title = '应用里的标题', title_locked = 1, summary = '应用生成的总结'")
    .run()
  app.close()

  // 插件侧内容变化（追加一条），重新同步
  await importOne(backend, {
    externalId: 'sess-lock',
    cwd: path.join(dir, 'proj'),
    title: '插件标题',
    messages: [
      { role: 'user', content: '第一轮' },
      { role: 'assistant', content: '第二轮' }
    ]
  })
  const out = await backend.ui.syncAppSessions()
  assert.equal(out.synced, 1)

  const check = await openDatabase(appFile)
  try {
    const row = check.prepare('SELECT * FROM sessions').get()
    assert.equal(row.title, '应用里的标题', '用户锁定的标题不能被插件覆盖')
    assert.equal(row.summary, '应用生成的总结', '应用已有总结保留')
    assert.equal(row.message_count, 2, '内容变化照常合并')
    assert.equal(check.prepare('SELECT count(*) AS n FROM session_messages').get().n, 2)
  } finally {
    check.close()
  }
})

test('应用库路径：目录和 memory.db 文件都可以接受', async (t) => {
  const dir = tempDir()
  t.after(() => cleanup(dir))
  const file = await makeAppDb(dir)
  const byDir = resolveAppDbPath(dir)
  assert.equal(byDir.path, file)
  const byFile = resolveAppDbPath(file)
  assert.equal(byFile.path, file)
  assert.ok(appDbCandidates().length >= 1)
})
