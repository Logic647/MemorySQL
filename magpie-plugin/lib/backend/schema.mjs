// 内置知识库的 schema —— MemorySQL 核心表的一个子集，够插件独立使用：
// projects / sessions / session_messages / memories / project_handoffs /
// session_artifacts / project_digests / memory_stats / tidy_changes + FTS5。
//
// 时间口径与 MemorySQL 保持一致：sessions 的时间是 **unix 秒**，
// projects/memories/project_handoffs.updated_at 是 **毫秒**。
import { parseLegacyProgress } from './artifacts.mjs'

export const SCHEMA_VERSION = 6

const TABLES = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
  id         INTEGER PRIMARY KEY,
  path       TEXT UNIQUE,
  name       TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted    INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  id              INTEGER PRIMARY KEY,
  agent_type      TEXT NOT NULL,
  external_id     TEXT NOT NULL,
  project_id      INTEGER REFERENCES projects(id),
  cwd             TEXT,
  started_at      INTEGER,
  ended_at        INTEGER,
  last_message_at INTEGER,
  title           TEXT,
  summary         TEXT,
  raw_path        TEXT,
  message_count   INTEGER NOT NULL DEFAULT 0,
  tool_call_count INTEGER NOT NULL DEFAULT 0,
  distilled_at    INTEGER,
  distilled_count INTEGER,
  updated_at      INTEGER NOT NULL,
  deleted         INTEGER NOT NULL DEFAULT 0,
  UNIQUE (agent_type, external_id)
);
CREATE TABLE IF NOT EXISTS session_messages (
  id         INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq        INTEGER NOT NULL,
  role       TEXT NOT NULL,
  content    TEXT NOT NULL,
  ts         INTEGER,
  tool_name  TEXT,
  UNIQUE (session_id, seq)
);
CREATE TABLE IF NOT EXISTS memories (
  id                INTEGER PRIMARY KEY,
  kind              TEXT NOT NULL,
  content           TEXT NOT NULL,
  source            TEXT,
  agent_type        TEXT,
  status            TEXT NOT NULL DEFAULT 'active',
  scope             TEXT NOT NULL DEFAULT 'global',
  project_id        INTEGER REFERENCES projects(id),
  tags              TEXT,
  locked            INTEGER NOT NULL DEFAULT 0,
  tier              TEXT NOT NULL DEFAULT 'recall',
  topic_key         TEXT,
  superseded_by     INTEGER REFERENCES memories(id),
  confidence        REAL NOT NULL DEFAULT 1.0,
  access_count      INTEGER NOT NULL DEFAULT 0,
  last_access_at    INTEGER,
  source_session_id INTEGER,
  why               TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  deleted           INTEGER NOT NULL DEFAULT 0,
  memory_uid        TEXT,
  device_id         TEXT
);

CREATE INDEX IF NOT EXISTS idx_sessions_agent ON sessions(agent_type, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_session ON session_messages(session_id, seq);
CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope, project_id, status);
CREATE INDEX IF NOT EXISTS idx_memories_status ON memories(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_memories_content ON memories(content);
`

function createFts(db, name, columns, contentTable) {
  // trigram 对中文检索最好；老 SQLite 没有这个 tokenizer 就退回默认
  try {
    db.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS ${name} USING fts5(${columns}, content='${contentTable}', content_rowid='id', tokenize='trigram')`
    )
  } catch {
    db.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS ${name} USING fts5(${columns}, content='${contentTable}', content_rowid='id')`
    )
  }
}

const SESSION_AND_MESSAGE_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS sessions_ai AFTER INSERT ON sessions BEGIN
  INSERT INTO sessions_fts(rowid, title, summary) VALUES (new.id, new.title, new.summary);
END;
CREATE TRIGGER IF NOT EXISTS sessions_ad AFTER DELETE ON sessions BEGIN
  INSERT INTO sessions_fts(sessions_fts, rowid, title, summary) VALUES ('delete', old.id, old.title, old.summary);
END;
CREATE TRIGGER IF NOT EXISTS sessions_au AFTER UPDATE ON sessions BEGIN
  INSERT INTO sessions_fts(sessions_fts, rowid, title, summary) VALUES ('delete', old.id, old.title, old.summary);
  INSERT INTO sessions_fts(rowid, title, summary) VALUES (new.id, new.title, new.summary);
END;
CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON session_messages BEGIN
  INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON session_messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
END;
CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON session_messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
  INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
END;
`

const MEMORY_TRIGGERS_V5 = `
CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, content, topic_key) VALUES (new.id, new.content, new.topic_key);
END;
CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content, topic_key) VALUES ('delete', old.id, old.content, old.topic_key);
END;
CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content, topic_key) VALUES ('delete', old.id, old.content, old.topic_key);
  INSERT INTO memories_fts(rowid, content, topic_key) VALUES (new.id, new.content, new.topic_key);
END;
`

// v6：与应用双向记忆同步。FTS 更新触发器收窄到内容/主题列，避免
// memory_uid/device_id/updated_at 赋值触发无谓的 FTS 删除重建（也避免
// 「插入触发器补 uid → 触发更新触发器」的递归）。
const MEMORY_TRIGGERS_V6 = `
DROP TRIGGER IF EXISTS memories_ai;
DROP TRIGGER IF EXISTS memories_ad;
DROP TRIGGER IF EXISTS memories_au;
CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, content, topic_key) VALUES (new.id, new.content, new.topic_key);
END;
CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content, topic_key) VALUES ('delete', old.id, old.content, old.topic_key);
END;
CREATE TRIGGER memories_au AFTER UPDATE OF content, topic_key ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content, topic_key) VALUES ('delete', old.id, old.content, old.topic_key);
  INSERT INTO memories_fts(rowid, content, topic_key) VALUES (new.id, new.content, new.topic_key);
END;
CREATE TRIGGER IF NOT EXISTS memories_uid_ai AFTER INSERT ON memories
WHEN new.memory_uid IS NULL OR new.memory_uid = ''
BEGIN
  UPDATE memories SET memory_uid = lower(hex(randomblob(16))) WHERE id = new.id;
END;
CREATE TRIGGER IF NOT EXISTS handoffs_uid_ai AFTER INSERT ON project_handoffs
WHEN new.handoff_uid IS NULL OR new.handoff_uid = ''
BEGIN
  UPDATE project_handoffs SET handoff_uid = lower(hex(randomblob(16))) WHERE id = new.id;
END;
`

export function localDay(at = Date.now()) {
  const d = new Date(at)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

// 记忆活动：只存计数，从不存记忆正文。按本地日期逐日累加。
// metric: created / updated / cleaned / searches / found / recalled / injected
// origin: created 的由谁（user/agent/inferred）、cleaned 的由谁（you/agent/tidy/expiry）
const STATS = `
CREATE TABLE IF NOT EXISTS memory_stats (
  day    TEXT NOT NULL,
  metric TEXT NOT NULL,
  origin TEXT NOT NULL DEFAULT '',
  n      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, metric, origin)
);
CREATE INDEX IF NOT EXISTS idx_memory_stats_day ON memory_stats(day);
`

// 整理想做的每一步都记在库里，和合并/归档在同一个事务里提交。
// 这样后面的作用域失败、宿主重启、distill.json 损坏都不会丢掉「怎么撤」。
const TIDY = `
CREATE TABLE IF NOT EXISTS tidy_changes (
  id        INTEGER PRIMARY KEY,
  run_id    TEXT NOT NULL,
  action    TEXT NOT NULL,
  memory_id INTEGER,
  new_id    INTEGER,
  ids       TEXT,
  from_json TEXT,
  text      TEXT,
  why       TEXT,
  at        INTEGER NOT NULL,
  undone    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_tidy_run ON tidy_changes(run_id, undone);
`

const DIGESTS = `
CREATE TABLE IF NOT EXISTS project_digests (
  id               INTEGER PRIMARY KEY,
  project_id       INTEGER NOT NULL REFERENCES projects(id),
  summary          TEXT NOT NULL DEFAULT '',
  recent           TEXT NOT NULL DEFAULT '',
  todos            TEXT NOT NULL DEFAULT '[]',
  model            TEXT NOT NULL DEFAULT '',
  sessions_covered INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  deleted          INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_digests_project ON project_digests(project_id, created_at DESC);
`

// v5: L0 工作台交接卡（每项目最新一张 7 天内置顶注入续接包与项目简报）
const HANDOFFS = `
CREATE TABLE IF NOT EXISTS project_handoffs (
  id                INTEGER PRIMARY KEY,
  handoff_uid       TEXT,
  project_id        INTEGER REFERENCES projects(id),
  project_hint      TEXT,
  done              TEXT NOT NULL,
  next_steps        TEXT,
  blockers          TEXT,
  touched_files     TEXT,
  agent_type        TEXT,
  source            TEXT NOT NULL DEFAULT 'agent:mcp:log_progress',
  source_session_id INTEGER REFERENCES sessions(id),
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  deleted           INTEGER NOT NULL DEFAULT 0,
  device_id         TEXT
);
CREATE INDEX IF NOT EXISTS idx_handoffs_project ON project_handoffs(project_id, deleted, created_at DESC, id DESC);
`

// v5: 确定性会话触达文件索引（零 LLM 从 tool 消息提取，支持按文件名搜会话）
const ARTIFACTS = `
CREATE TABLE IF NOT EXISTS session_artifacts (
  id         INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  path       TEXT NOT NULL,
  basename   TEXT NOT NULL,
  action     TEXT NOT NULL DEFAULT 'touch',
  tool_name  TEXT,
  seq        INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  deleted    INTEGER NOT NULL DEFAULT 0,
  UNIQUE (session_id, path)
);
CREATE INDEX IF NOT EXISTS idx_artifacts_basename ON session_artifacts(basename COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_artifacts_path ON session_artifacts(path COLLATE NOCASE);
`

function hasColumn(db, table, column) {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((row) => row.name === column)
}

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(name))
}

function ensureMemoriesFtsV5(db) {
  if (!hasColumn(db, 'memories', 'content') || !hasColumn(db, 'memories', 'topic_key')) return
  const alreadyV5 = hasTable(db, 'memories_fts') && hasColumn(db, 'memories_fts', 'topic_key')
  if (alreadyV5) {
    db.exec(MEMORY_TRIGGERS_V5)
    return
  }
  db.exec(`
    DROP TRIGGER IF EXISTS memories_ai;
    DROP TRIGGER IF EXISTS memories_ad;
    DROP TRIGGER IF EXISTS memories_au;
    DROP TABLE IF EXISTS memories_fts;
  `)
  createFts(db, 'memories_fts', 'content, topic_key', 'memories')
  db.exec(MEMORY_TRIGGERS_V5)
  try {
    db.exec("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')")
  } catch {
    /* 空表或测试最小表跳过 */
  }
}

export function migrate(db) {
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()
  let current = row ? Number(row.value) : 0
  if (current < 1) {
    db.exec(TABLES)
    createFts(db, 'sessions_fts', 'title, summary', 'sessions')
    createFts(db, 'messages_fts', 'content', 'session_messages')
    createFts(db, 'memories_fts', 'content, topic_key', 'memories')
    db.exec(SESSION_AND_MESSAGE_TRIGGERS)
    db.exec(MEMORY_TRIGGERS_V5)
    current = 1
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '1')").run()
  }
  // v2 的补列/建表每次都检查（不只看版本号）：曾经有中间版本把版本写成 2
  // 却没有 ALTER，真库因此缺列；自愈比相信版本号可靠。
  if (!hasColumn(db, 'sessions', 'distilled_at')) {
    db.exec('ALTER TABLE sessions ADD COLUMN distilled_at INTEGER')
  }
  if (!hasColumn(db, 'sessions', 'distilled_count')) {
    db.exec('ALTER TABLE sessions ADD COLUMN distilled_count INTEGER')
  }
  if (!hasColumn(db, 'memories', 'source_session_id')) {
    db.exec('ALTER TABLE memories ADD COLUMN source_session_id INTEGER')
  }
  if (!hasColumn(db, 'memories', 'why')) {
    db.exec('ALTER TABLE memories ADD COLUMN why TEXT')
  }
  db.exec(DIGESTS)
  // v3 记忆活动统计：建表每次检查（自愈），第一次升级时记下从哪天开始逐日计数；
  // 之前的日子（只有「新增」能从记忆自身的 created_at 回填）在读取时回填。
  db.exec(STATS)
  // v4 整理撤销记录：同样每次建表自愈。
  db.exec(TIDY)
  // v5 三层认知记忆架构（L0 工作台交接卡 + L1/L2 分层 + 主题取代链 + 触达文件索引）：
  // 同样每次启动自愈检查。
  if (!hasColumn(db, 'memories', 'tier')) {
    db.exec("ALTER TABLE memories ADD COLUMN tier TEXT NOT NULL DEFAULT 'recall'")
  }
  if (!hasColumn(db, 'memories', 'topic_key')) {
    db.exec('ALTER TABLE memories ADD COLUMN topic_key TEXT')
  }
  if (!hasColumn(db, 'memories', 'superseded_by')) {
    db.exec('ALTER TABLE memories ADD COLUMN superseded_by INTEGER REFERENCES memories(id)')
  }
  db.exec(HANDOFFS)
  db.exec(ARTIFACTS)
  if (hasColumn(db, 'memories', 'scope') && hasColumn(db, 'memories', 'tier')) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_memories_tier ON memories(scope, project_id, status, tier, kind)')
    db.exec('CREATE INDEX IF NOT EXISTS idx_memories_topic ON memories(scope, project_id, topic_key)')
  }
  ensureMemoriesFtsV5(db)

  // v4 → v5 一次性无损数据迁移：
  // 1) 历史 log_progress 候选无损迁入 project_handoffs，原记录归档；
  // 2) 存量活跃记忆按规则回填 tier='core'（手写/锁定/画像/偏好/被访问过的决策）。
  if (
    current < 5 &&
    hasColumn(db, 'memories', 'content') &&
    hasColumn(db, 'memories', 'source') &&
    hasColumn(db, 'memories', 'status')
  ) {
    const legacyProgress = db
      .prepare(
        `SELECT id, content, project_id, agent_type, source, source_session_id, created_at, updated_at
           FROM memories
          WHERE deleted = 0
            AND status NOT IN ('archived', 'superseded')
            AND source LIKE 'agent:mcp:log_progress%'`
      )
      .all()
    if (legacyProgress.length > 0) {
      const insertHandoff = db.prepare(
        `INSERT INTO project_handoffs
           (project_id, project_hint, done, next_steps, blockers, touched_files,
            agent_type, source, source_session_id, created_at, updated_at, deleted)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 0)`
      )
      const archiveOld = db.prepare("UPDATE memories SET status = 'archived' WHERE id = ?")
      for (const item of legacyProgress) {
        const parsed = parseLegacyProgress(item.content)
        insertHandoff.run(
          item.project_id ?? null,
          parsed.projectHint,
          parsed.done,
          parsed.nextSteps,
          parsed.blockers,
          item.agent_type ?? null,
          item.source || 'agent:mcp:log_progress',
          item.source_session_id ?? null,
          item.created_at || item.updated_at || Date.now(),
          item.updated_at || item.created_at || Date.now()
        )
        archiveOld.run(item.id)
      }
    }
    db.exec(`
      UPDATE memories
         SET tier = 'core'
       WHERE deleted = 0
         AND status = 'active'
         AND (
           locked = 1
           OR source = 'user'
           OR kind IN ('persona', 'preference')
           OR (kind = 'decision' AND access_count > 0)
         )
    `)
  }

  // v6 与应用双向记忆同步：记忆/交接卡加跨端稳定 UID 与设备标识、自愈补列与
  // 回填存量行；同步合并靠 memory_uid / handoff_uid 对齐，不依赖本地数字 id。
  if (!hasColumn(db, 'memories', 'memory_uid')) {
    db.exec('ALTER TABLE memories ADD COLUMN memory_uid TEXT')
  }
  if (!hasColumn(db, 'memories', 'device_id')) {
    db.exec('ALTER TABLE memories ADD COLUMN device_id TEXT')
  }
  if (!hasColumn(db, 'project_handoffs', 'handoff_uid')) {
    db.exec('ALTER TABLE project_handoffs ADD COLUMN handoff_uid TEXT')
  }
  if (!hasColumn(db, 'project_handoffs', 'device_id')) {
    db.exec('ALTER TABLE project_handoffs ADD COLUMN device_id TEXT')
  }
  if (hasColumn(db, 'memories', 'memory_uid')) {
    db.exec(
      "UPDATE memories SET memory_uid = lower(hex(randomblob(16))) WHERE memory_uid IS NULL OR memory_uid = ''"
    )
  }
  if (hasColumn(db, 'project_handoffs', 'handoff_uid')) {
    db.exec(
      "UPDATE project_handoffs SET handoff_uid = lower(hex(randomblob(16))) WHERE handoff_uid IS NULL OR handoff_uid = ''"
    )
  }
  try {
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_uid ON memories(memory_uid)')
  } catch {
    /* 存量异常重复不阻塞启动；同步合并仍按 memory_uid 查找 */
  }
  try {
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_handoffs_uid ON project_handoffs(handoff_uid)')
  } catch {
    /* 同上 */
  }
  if (hasColumn(db, 'memories', 'topic_key') && hasColumn(db, 'project_handoffs', 'done')) {
    db.exec(MEMORY_TRIGGERS_V6)
  }

  const since = db.prepare("SELECT value FROM meta WHERE key = 'stats_since'").get()
  if (!since) {
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('stats_since', ?)").run(localDay())
  }
  if (current < 2) {
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '2')").run()
  }
  if (current < 3) {
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '3')").run()
  }
  if (current < 4) {
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '4')").run()
  }
  if (current < 5) {
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '5')").run()
  }
  if (current < 6) {
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '6')").run()
  }
}
