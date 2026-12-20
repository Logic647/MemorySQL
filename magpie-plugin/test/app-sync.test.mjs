import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEmbeddedBackend } from '../lib/backend/embedded.mjs'
import { openDatabase } from '../lib/backend/sqlite.mjs'
import { appDbCandidates, resolveAppDbPath } from '../lib/backend/app-sync.mjs'

function tempDir(prefix = 'msql-appimport-') {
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

const LEGACY_SESSION_SCHEMA = `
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
`

// 应用库的最小可读形状（v9）。legacy=true 时模拟旧版应用：只有 v1 的列。
async function makeAppDb(dir, { legacy = false, journalMode } = {}) {
  const file = path.join(dir, 'data', 'memory.db')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = await openDatabase(file, journalMode ? { journalMode } : {})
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
  `)
  db.exec(legacy ? LEGACY_SESSION_SCHEMA : FULL_SESSION_SCHEMA)
  db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run('core-schema', legacy ? 1 : 9, Date.now())
  db.close()
  return file
}

/** 直接往应用库塞一场会话（模拟桌面应用全量扫描的结果）。 */
async function addAppSession(file, data, { journalMode } = {}) {
  const db = await openDatabase(file, journalMode ? { journalMode } : {})
  const projectPath = data.projectPath || null
  let projectId = null
  if (projectPath) {
    const hit = db.prepare('SELECT id FROM projects WHERE path = ?').get(projectPath)
    if (hit) {
      projectId = Number(hit.id)
    } else {
      const result = db
        .prepare('INSERT INTO projects (path, name, updated_at, device_id) VALUES (?, ?, ?, ?)')
        .run(projectPath, data.projectName || path.basename(projectPath), Date.now(), 'local')
      projectId = Number(result.lastInsertRowid)
    }
  }
  const messages = Array.isArray(data.messages) ? data.messages : []
  const cols = new Set(db.prepare('PRAGMA table_info(sessions)').all().map((row) => row.name))
  const fields = {
    agent_type: data.agent || 'zcode',
    external_id: data.externalId,
    project_id: projectId,
    cwd: data.cwd || projectPath,
    started_at: data.startedAt ?? 1000,
    ended_at: data.endedAt ?? 2000,
    last_message_at: data.lastMessageAt ?? 2000,
    title: data.title || '',
    summary: data.summary || '',
    raw_path: data.rawPath || '',
    content_hash: `hash-${data.externalId}-${messages.length}`,
    message_count: messages.length,
    tool_call_count: messages.filter((m) => m.role === 'tool').length,
    updated_at: Date.now(),
    device_id: 'local',
    deleted: 0,
    archived: 0,
    is_subagent: data.isSubagent ? 1 : 0,
    parent_external_id: null
  }
  const keys = Object.keys(fields).filter((key) => cols.has(key))
  const result = db
    .prepare(
      `INSERT INTO sessions (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`
    )
    .run(...keys.map((key) => fields[key]))
  const id = Number(result.lastInsertRowid)
  const messageCols = new Set(
    db.prepare('PRAGMA table_info(session_messages)').all().map((row) => row.name)
  )
  const insert = db.prepare(
    `INSERT INTO session_messages (session_id, seq, role, content, ts, tool_name${messageCols.has('meta') ? ', meta' : ''})
     VALUES (?, ?, ?, ?, ?, ?${messageCols.has('meta') ? ', NULL' : ''})`
  )
  messages.forEach((message, index) => {
    insert.run(
      id,
      Number.isInteger(message.seq) ? message.seq : index,
      message.role,
      message.content,
      message.ts ?? 1000 + index,
      message.toolName ?? null
    )
  })
  db.close()
  return id
}

async function configure(backend, dir) {
  const configured = backend.ui.setAppImport({ dataDir: dir })
  assert.equal(configured.ok, true)
  backend.ui.setAppImport({ enabled: true })
}

test('从应用导入：按项目列出、勾选导入后可在插件里检索/列会话', async (t) => {
  const dir = tempDir()
  t.after(() => cleanup(dir))
  const appFile = await makeAppDb(dir)
  const projectDir = path.join(dir, 'proj', 'memorysql')
  const appId = await addAppSession(appFile, {
    externalId: 'app-sess-1',
    projectPath: projectDir,
    title: '应用里的登录排查',
    summary: '应用生成的会话总结',
    messages: [
      { role: 'user', content: '登录一直失败，帮我看看' },
      { role: 'assistant', content: '先看 session 过期逻辑' },
      { role: 'tool', content: 'grep login', toolName: 'grep' }
    ]
  })
  const otherId = await addAppSession(appFile, {
    externalId: 'app-sess-2',
    projectPath: path.join(dir, 'proj', 'other'),
    title: '别的项目',
    messages: [{ role: 'user', content: '不应该按项目筛进来' }]
  })
  assert.notEqual(appId, otherId)

  const backend = await createEmbeddedBackend({ memory: true })
  t.after(() => backend.close())
  await configure(backend, dir)

  const status = await backend.ui.appImportStatus()
  assert.equal(status.enabled, true)
  assert.equal(status.available, true)
  assert.equal(status.total, 0, '插件库一开始没有会话')

  const listed = await backend.ui.listAppImportSessions({ project: projectDir, limit: 50 })
  assert.equal(listed.ok, true)
  assert.equal(listed.filteredBy, 'project')
  assert.equal(listed.sessions.length, 1, '按项目路径只列出对应的会话')
  assert.equal(listed.sessions[0].appId, appId)
  assert.equal(listed.sessions[0].imported, false)
  assert.equal(listed.sessions[0].messageCount, 3)

  const out = await backend.ui.importAppSessions({ ids: [appId] })
  assert.equal(out.ok, true)
  assert.equal(out.imported, 1)
  assert.equal(out.failed, 0)
  assert.equal(out.results[0].outcome, 'imported')

  const sessions = JSON.parse(
    await backend.call('memory_list_sessions', { project: 'memorysql', format: 'json', limit: 10 })
  )
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].title, '应用里的登录排查')
  assert.equal(sessions[0].messageCount, 3)
  assert.equal(sessions[0].agent, 'zcode')

  const search = JSON.parse(
    await backend.call('memory_search', { query: '登录一直失败', format: 'json' })
  )
  assert.ok(search.some((hit) => hit.sessionId === sessions[0].id))

  const projects = JSON.parse(await backend.call('memory_list_projects', { format: 'json' }))
  assert.equal(projects.length, 1)
  assert.equal(projects[0].name, 'memorysql')

  const after = await backend.ui.listAppImportSessions({ project: projectDir })
  assert.equal(after.sessions[0].imported, true)
  assert.equal(after.sessions[0].pluginId, sessions[0].id)
  assert.equal(after.sessions[0].pluginMessages, 3)
})

test('从应用导入：重复导入幂等；应用更全时补尾部；插件更全时不删历史', async (t) => {
  const dir = tempDir()
  t.after(() => cleanup(dir))
  const appFile = await makeAppDb(dir)
  const projectDir = path.join(dir, 'proj', 'merge')
  const appId = await addAppSession(appFile, {
    externalId: 'merge-1',
    projectPath: projectDir,
    title: '合并测试',
    messages: [
      { role: 'user', content: '第一轮' },
      { role: 'assistant', content: '第一轮回复' },
      { role: 'user', content: '第二轮' }
    ]
  })
  const backend = await createEmbeddedBackend({ memory: true })
  t.after(() => backend.close())
  await configure(backend, dir)
  assert.equal((await backend.ui.importAppSessions({ ids: [appId] })).results[0].outcome, 'imported')

  // 重复导入：内容没变 → kept，不重复追加
  const again = await backend.ui.importAppSessions({ ids: [appId] })
  assert.equal(again.results[0].outcome, 'kept')
  assert.equal(again.results[0].messages, 3)

  // 应用侧新增一条（全量扫描更全）→ 只追加尾部
  const app = await openDatabase(appFile)
  app
    .prepare(
      "INSERT INTO session_messages (session_id, seq, role, content, ts, tool_name, meta) VALUES (?, 3, 'assistant', '第三轮回复', 3000, NULL, NULL)"
    )
    .run(appId)
  app.prepare('UPDATE sessions SET message_count = 4 WHERE id = ?').run(appId)
  app.close()
  const merged = await backend.ui.importAppSessions({ ids: [appId] })
  assert.equal(merged.results[0].outcome, 'merged')
  assert.equal(merged.results[0].messages, 4)

  // 插件侧又经网关多了一条（应用没有）→ 再导入时保留插件更全的副本
  await backend.call('memory_import_session', {
    agent: 'zcode',
    externalId: 'merge-1',
    cwd: projectDir,
    messages: [
      { role: 'user', content: '第一轮', ts: 1000 },
      { role: 'assistant', content: '第一轮回复', ts: 1001 },
      { role: 'user', content: '第二轮', ts: 1002 },
      { role: 'assistant', content: '第三轮回复', ts: 3000 },
      { role: 'user', content: '网关独有的第五轮', ts: 4000 }
    ]
  })
  const kept = await backend.ui.importAppSessions({ ids: [appId] })
  assert.equal(kept.results[0].outcome, 'kept')
  assert.equal(kept.results[0].messages, 5)

  const search = JSON.parse(
    await backend.call('memory_search', { query: '网关独有的第五轮', format: 'json' })
  )
  assert.ok(search.length > 0, '插件更全的内容不能被导入删掉')
})

test('从应用导入：内容分叉时保留插件原文（不删历史）', async (t) => {
  const dir = tempDir()
  t.after(() => cleanup(dir))
  const appFile = await makeAppDb(dir)
  const appId = await addAppSession(appFile, {
    externalId: 'diverge-1',
    projectPath: path.join(dir, 'proj', 'diverge'),
    messages: [
      { role: 'user', content: '原始 A' },
      { role: 'assistant', content: '原始 B' }
    ]
  })
  const backend = await createEmbeddedBackend({ memory: true })
  t.after(() => backend.close())
  await configure(backend, dir)
  await backend.ui.importAppSessions({ ids: [appId] })

  // 应用内容被替换成完全不同、但更长的历史
  const app = await openDatabase(appFile)
  app.prepare("UPDATE session_messages SET content = '改写后的内容' WHERE session_id = ?").run(appId)
  app
    .prepare(
      "INSERT INTO session_messages (session_id, seq, role, content, ts, tool_name, meta) VALUES (?, 2, 'assistant', '额外一条', 4000, NULL, NULL)"
    )
    .run(appId)
  app.prepare('UPDATE sessions SET message_count = 3 WHERE id = ?').run(appId)
  app.close()

  const out = await backend.ui.importAppSessions({ ids: [appId] })
  assert.equal(out.results[0].outcome, 'kept-divergent')
  assert.equal(out.results[0].messages, 2)
  const search = JSON.parse(await backend.call('memory_search', { query: '原始 A', format: 'json' }))
  assert.ok(search.length > 0, '分叉时保留插件已有原文')
})

test('从应用导入：旧版应用库（缺后加的列）也能列出/导入', async (t) => {
  const dir = tempDir()
  t.after(() => cleanup(dir))
  const appFile = await makeAppDb(dir, { legacy: true })
  const appId = await addAppSession(appFile, {
    externalId: 'legacy-1',
    projectPath: path.join(dir, 'legacy-project'),
    title: '旧库也能导入',
    messages: [
      { role: 'user', content: '旧版应用' },
      { role: 'assistant', content: '可以读取' }
    ]
  })
  const backend = await createEmbeddedBackend({ memory: true })
  t.after(() => backend.close())
  await configure(backend, dir)

  const listed = await backend.ui.listAppImportSessions({ project: path.join(dir, 'legacy-project') })
  assert.equal(listed.ok, true)
  assert.equal(listed.sessions.length, 1)
  assert.equal(listed.sessions[0].title, '旧库也能导入')

  const out = await backend.ui.importAppSessions({ ids: [appId] })
  assert.equal(out.ok, true)
  assert.equal(out.imported, 1)
  const sessions = JSON.parse(
    await backend.call('memory_list_sessions', { project: 'legacy-project', format: 'json' })
  )
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].messageCount, 2)
})

test('从应用导入：未开启/缺库/无匹配项目都给明确结果', async (t) => {
  const dir = tempDir()
  t.after(() => cleanup(dir))
  const backend = await createEmbeddedBackend({ memory: true })
  t.after(() => backend.close())

  const disabled = await backend.ui.listAppImportSessions({})
  assert.equal(disabled.ok, false)
  assert.match(disabled.error, /开启/)
  const disabledImport = await backend.ui.importAppSessions({ ids: [1] })
  assert.equal(disabledImport.ok, false)
  assert.match(disabledImport.error, /开启/)

  backend.ui.setAppImport({ dataDir: path.join(dir, 'missing'), enabled: true })
  const missing = await backend.ui.listAppImportSessions({})
  assert.equal(missing.ok, false)
  assert.match(missing.error, /没有找到|路径|不存在/)

  const status = await backend.ui.appImportStatus()
  assert.equal(status.available, false)
  assert.ok(status.error)

  const emptyDir = tempDir('msql-appimport-empty-')
  t.after(() => cleanup(emptyDir))
  backend.ui.setAppImport({ dataDir: emptyDir })
  const empty = await backend.ui.listAppImportSessions({})
  assert.equal(empty.ok, false)
  assert.match(empty.error, /memory\.db/)

  const relative = backend.ui.setAppImport({ dataDir: 'relative/dir' })
  assert.equal(relative.ok, false)
  assert.match(relative.error, /绝对路径/)

  // 项目没匹配到：返回空列表而不是报错
  const appDir = tempDir('msql-appimport-app-')
  t.after(() => cleanup(appDir))
  await makeAppDb(appDir)
  backend.ui.setAppImport({ dataDir: appDir, enabled: true })
  const none = await backend.ui.listAppImportSessions({ project: path.join(dir, 'no-such-project') })
  assert.equal(none.ok, true)
  assert.equal(none.sessions.length, 0)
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

async function appSnapshot(file) {
  const data = fs.readFileSync(file)
  // 直接读 SQLite 头的 read/write format version，避免为了查 journal mode
  // 再开一次连接（只读连接本身可能在 WAL 库旁创建 -wal/-shm）。
  const journal = data[18] === 2 && data[19] === 2 ? 'wal' : 'delete'
  return {
    sha: crypto.createHash('sha256').update(data).digest('hex'),
    mtime: fs.statSync(file).mtimeMs,
    journal,
    files: fs.readdirSync(path.dirname(file)).sort()
  }
}

test('应用库只读：导入关闭时完全不碰；开启后 status/list/import 也不改文件', async (t) => {
  const dir = tempDir()
  t.after(() => cleanup(dir))
  // 应用收工后是 WAL 模式但没有 -wal/-shm；任何 sidecar 都会被立刻发现。
  const appFile = await makeAppDb(dir)
  const appId = await addAppSession(appFile, {
    externalId: 'readonly-1',
    projectPath: path.join(dir, 'proj', 'readonly'),
    messages: [{ role: 'user', content: '只读测试' }]
  })
  // Bun 的 close 可能留下 -wal/-shm（Node 会收敛成单文件）：两种情况都接受，
  // 只要求 status/list/import 不新增文件、不改主库字节/mtime/journal。
  const before = await appSnapshot(appFile)
  assert.equal(before.journal, 'wal')

  const backend = await createEmbeddedBackend({ memory: true })
  t.after(() => backend.close())
  backend.ui.setAppImport({ dataDir: dir })
  const disabled = await backend.ui.appImportStatus()
  assert.equal(disabled.enabled, false)
  assert.equal(disabled.available, null)
  assert.deepEqual(await appSnapshot(appFile), before, '导入关闭时应用库不应被打开/修改')

  backend.ui.setAppImport({ enabled: true })
  const status = await backend.ui.appImportStatus()
  assert.equal(status.available, true)
  const listed = await backend.ui.listAppImportSessions({})
  assert.equal(listed.ok, true)
  const imported = await backend.ui.importAppSessions({ ids: [appId] })
  assert.equal(imported.imported, 1)

  const after = await appSnapshot(appFile)
  assert.equal(after.sha, before.sha, '主库字节不变')
  assert.equal(after.mtime, before.mtime, '主库 mtime 不变')
  assert.equal(after.journal, before.journal, 'journal mode 不变')
  assert.deepEqual(after.files, before.files, '应用目录文件集合不变')
  assert.deepEqual(
    after.files.filter((name) => !before.files.includes(name)),
    [],
    '不应新增 -wal/-shm 等文件'
  )
})

test('从应用导入后经网关续写：不重复追加历史', async (t) => {
  const dir = tempDir()
  t.after(() => cleanup(dir))
  const appFile = await makeAppDb(dir)
  const projectDir = path.join(dir, 'proj', 'uuid-c')
  const appId = await addAppSession(appFile, {
    externalId: 'uuid-C',
    projectPath: projectDir,
    title: '续写不重复',
    messages: [
      { role: 'user', content: 'old chat only the app saw', ts: 1000 },
      { role: 'assistant', content: 'ok', ts: 1001 },
      { role: 'tool', content: 'ls -> a b c', ts: 1002, toolName: 'ls' },
      { role: 'assistant', content: 'listed', ts: 1003 }
    ]
  })
  const backend = await createEmbeddedBackend({ memory: true })
  t.after(() => backend.close())
  await configure(backend, dir)
  const out = await backend.ui.importAppSessions({ ids: [appId] })
  assert.equal(out.results[0].messages, 4)

  // 用户接着在同一会话里经 magpie 继续：客户端历史没有 tool 行、也没有 ts。
  const next = JSON.parse(
    await backend.call('memory_import_session', {
      agent: 'zcode',
      externalId: 'uuid-C',
      cwd: projectDir,
      messages: [
        { role: 'user', content: 'old chat only the app saw' },
        { role: 'assistant', content: 'ok' },
        { role: 'assistant', content: 'listed' },
        { role: 'user', content: 'continue' },
        { role: 'assistant', content: 'continued' }
      ]
    })
  )
  assert.equal(next.messages, 6, '只追加新的一轮，不重复历史')

  const oldHits = JSON.parse(
    await backend.call('memory_search', { query: 'old chat only the app saw', format: 'json' })
  )
  assert.equal(oldHits.length, 1, '旧消息不能出现两份')
  const toolHits = JSON.parse(
    await backend.call('memory_search', { query: 'ls -> a b c', format: 'json' })
  )
  assert.equal(toolHits.length, 1, '导入时的 tool 行保留')
})

test('从应用导入：跳过 v10+ session_messages.deleted=1 的行并提取文件产出物', async (t) => {
  const dir = tempDir()
  t.after(() => cleanup(dir))
  const appFile = await makeAppDb(dir)
  // 升级到 v10+：session_messages 增加 deleted 列
  const app = await openDatabase(appFile)
  app.exec('ALTER TABLE session_messages ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0')
  const projectDir = path.join(dir, 'proj', 'v10app')
  const projectId = Number(
    app
      .prepare('INSERT INTO projects (path, name, updated_at, device_id) VALUES (?, ?, ?, ?)')
      .run(projectDir, 'v10app', Date.now(), 'local').lastInsertRowid
  )
  const appId = Number(
    app
      .prepare(
        `INSERT INTO sessions (agent_type, external_id, project_id, cwd, started_at, ended_at,
           last_message_at, title, summary, raw_path, content_hash, message_count, tool_call_count,
           updated_at, device_id, deleted)
         VALUES ('claudecode', 'v10-sess', ?, ?, 1000, 2000, 2000, 'v10 会话', '', '', 'h-v10', 3, 1, ?, 'local', 0)`
      )
      .run(projectId, projectDir, Date.now()).lastInsertRowid
  )
  app
    .prepare(
      "INSERT INTO session_messages (session_id, seq, role, content, ts, tool_name, meta, deleted) VALUES (?, 0, 'user', '修一下登录中间件', 1000, NULL, NULL, 0)"
    )
    .run(appId)
  app
    .prepare(
      `INSERT INTO session_messages (session_id, seq, role, content, ts, tool_name, meta, deleted) VALUES (?, 1, 'tool', '{"file_path":"src/middleware/auth.ts"}', 1001, 'edit_file', NULL, 0)`
    )
    .run(appId)
  app
    .prepare(
      "INSERT INTO session_messages (session_id, seq, role, content, ts, tool_name, meta, deleted) VALUES (?, 2, 'assistant', '这条已在应用软删，不应导入', 1002, NULL, NULL, 1)"
    )
    .run(appId)
  app.close()

  const backend = await createEmbeddedBackend({ memory: true })
  t.after(() => backend.close())
  await configure(backend, dir)
  const out = await backend.ui.importAppSessions({ ids: [appId] })
  assert.equal(out.imported, 1)
  assert.equal(out.results[0].messages, 2, '软删的消息不应被导入')

  const deletedHits = JSON.parse(
    await backend.call('memory_search', { query: '这条已在应用软删', format: 'json' })
  )
  assert.equal(deletedHits.length, 0)

  const artifactHits = JSON.parse(
    await backend.call('memory_search', { query: 'auth.ts', format: 'json' })
  )
  assert.ok(artifactHits.some((hit) => hit.kind === 'artifact' && hit.path.includes('auth.ts')))
})
