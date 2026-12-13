import type { Migration } from '../../main/core/db'

export const CORE_MIGRATIONS: Migration[] = [
  {
    version: 1,
    up: `
CREATE TABLE projects (
  id         INTEGER PRIMARY KEY,
  path       TEXT UNIQUE,
  name       TEXT NOT NULL,
  tech_stack TEXT,
  updated_at INTEGER NOT NULL,
  device_id  TEXT,
  deleted    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE sessions (
  id              INTEGER PRIMARY KEY,
  agent_type      TEXT NOT NULL,
  external_id     TEXT NOT NULL,
  project_id      INTEGER REFERENCES projects(id),
  cwd             TEXT,
  started_at      INTEGER,
  ended_at        INTEGER,
  title           TEXT,
  summary         TEXT,
  raw_path        TEXT,
  content_hash    TEXT NOT NULL,
  message_count   INTEGER NOT NULL DEFAULT 0,
  tool_call_count INTEGER NOT NULL DEFAULT 0,
  updated_at      INTEGER NOT NULL,
  device_id       TEXT,
  deleted         INTEGER NOT NULL DEFAULT 0,
  UNIQUE (agent_type, external_id)
);
CREATE INDEX idx_sessions_agent ON sessions(agent_type, started_at DESC);

CREATE TABLE session_messages (
  id         INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq        INTEGER NOT NULL,
  role       TEXT NOT NULL,
  content    TEXT NOT NULL,
  ts         INTEGER,
  tool_name  TEXT,
  meta       TEXT,
  UNIQUE (session_id, seq)
);

CREATE TABLE memories (
  id                INTEGER PRIMARY KEY,
  kind              TEXT NOT NULL,
  content           TEXT NOT NULL,
  source            TEXT,
  source_session_id INTEGER,
  confidence        REAL NOT NULL DEFAULT 1.0,
  status            TEXT NOT NULL DEFAULT 'active',
  updated_at        INTEGER NOT NULL,
  device_id         TEXT,
  deleted           INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_memories_kind ON memories(kind, status);

CREATE TABLE devices (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- FTS5 with trigram tokenizer: substring search that works for CJK text
-- without a segmenter. rowid mirrors the source table id.
CREATE VIRTUAL TABLE sessions_fts USING fts5(title, summary, tokenize='trigram');
CREATE VIRTUAL TABLE messages_fts USING fts5(content, tokenize='trigram');
`
  },
  {
    version: 2,
    up: `
-- v2: per-agent memory dimension (NULL = global across agents)
ALTER TABLE memories ADD COLUMN agent_type TEXT;
CREATE INDEX idx_memories_agent ON memories(agent_type, kind, status);
`
  },
  {
    version: 3,
    up: `
-- v3: memories enter the FTS index. Triggers keep memories_fts in sync from
-- every write path (ingest / memory-core / sync-folder / future plugins),
-- so no call site has to remember to maintain the index by hand.
CREATE VIRTUAL TABLE memories_fts USING fts5(content, tokenize='trigram');

INSERT INTO memories_fts (rowid, content)
  SELECT id, content FROM memories WHERE deleted = 0;

CREATE TRIGGER memories_fts_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts (rowid, content) VALUES (new.id, new.content);
END;
CREATE TRIGGER memories_fts_au AFTER UPDATE OF content, deleted ON memories BEGIN
  DELETE FROM memories_fts WHERE rowid = old.id;
  INSERT INTO memories_fts (rowid, content)
    SELECT new.id, new.content WHERE new.deleted = 0;
END;
CREATE TRIGGER memories_fts_ad AFTER DELETE ON memories BEGIN
  DELETE FROM memories_fts WHERE rowid = old.id;
END;
`
  },
  {
    version: 4,
    up: `
-- v4: MCP memory_write attribution (matrix v2) — agent-reported project
-- linkage and free-form tags on memories
ALTER TABLE memories ADD COLUMN tags TEXT;
ALTER TABLE memories ADD COLUMN project_id INTEGER REFERENCES projects(id);
CREATE INDEX idx_memories_project ON memories(project_id);
`
  },
  {
    version: 5,
    up: `
-- v5: session curation (matrix v2 follow-ups)
ALTER TABLE sessions ADD COLUMN title_locked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN similar_to INTEGER REFERENCES sessions(id);
CREATE INDEX idx_sessions_archived ON sessions(archived, deleted);
`
  },
  {
    version: 6,
    up: `
-- v6: manual session ordering (drag between sessions); NULL = use started_at
ALTER TABLE sessions ADD COLUMN sort_key REAL;
CREATE INDEX idx_sessions_sort ON sessions(project_id, sort_key);
`
  },
  {
    version: 7,
    up: `
-- v7: last conversation time (最后一次对话时间).
-- sessions.ended_at is adapter-supplied and often absent; what actually
-- answers "when did this session last talk" is the newest message ts.
-- Backfill from the messages already stored; sessions without timestamps fall
-- back to ended_at, and stay NULL when neither is known.
ALTER TABLE sessions ADD COLUMN last_message_at INTEGER;

UPDATE sessions
   SET last_message_at = COALESCE(
         NULLIF((SELECT MAX(m.ts) FROM session_messages m WHERE m.session_id = sessions.id), 0),
         ended_at
       )
 WHERE last_message_at IS NULL;

CREATE INDEX idx_sessions_last ON sessions(last_message_at);
`
  },
  {
    version: 8,
    up: `
-- v8: 子代理/子任务会话(Task 子代理)。
-- 源库本来就标了(zcode: session.task_type != 'interactive' 且 parent_id 非空;
-- opencode: session.parent_id 非空),过去一律当成普通会话入库,于是
-- 「你是 xxx 子代理」这类会话把列表挤满(真机 100 条 zcode 里 37 条是子会话)。
-- 现在照常入库(内容和检索都不能丢),但列表默认不占位,折叠到父会话下面。
ALTER TABLE sessions ADD COLUMN is_subagent INTEGER NOT NULL DEFAULT 0;
-- 源里的父会话 id(跨扫描解析,父还没入库时先留空)
ALTER TABLE sessions ADD COLUMN parent_external_id TEXT;
-- 解析后的父会话行 id(便于 JOIN;由 ingest 在每次入库后回填)
ALTER TABLE sessions ADD COLUMN parent_session_id INTEGER;

CREATE INDEX idx_sessions_subagent ON sessions(is_subagent);
CREATE INDEX idx_sessions_parent ON sessions(parent_session_id);
`
  },
  {
    version: 9,
    up: `
-- v9: 全局/项目两层记忆 + 用户锁定 + 使用热度.
--
-- scope 是显式的,不再用「project_id IS NULL」猜:project_id 可以为空但仍是
-- 项目记忆(项目尚未解析),反之全局记忆也可能因为旧数据带着 project_id。
-- 回填规则:已有 project_id 的旧记忆归项目,其余归全局(自动整理只维护
-- 未锁定行,所以旧数据不会被突然改写)。
ALTER TABLE memories ADD COLUMN scope TEXT NOT NULL DEFAULT 'global';
ALTER TABLE memories ADD COLUMN locked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE memories ADD COLUMN access_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE memories ADD COLUMN last_access_at INTEGER;

UPDATE memories SET scope = 'project' WHERE project_id IS NOT NULL;

CREATE INDEX idx_memories_scope ON memories(scope, project_id, kind, status);
CREATE INDEX idx_memories_access ON memories(last_access_at);
`
  },
  {
    version: 10,
    up: `
-- v10: session_messages 补同步字段(铁律 6:业务表必须带 updated_at/device_id/deleted)。
-- 消息是最大的表,却是唯一一张没有这三个字段的 —— 增量同步与 tombstone 都无从下手。
-- deleted 默认 0(当前删除仍是物理删除,字段为后续同步预留);updated_at 用所属
-- 会话的 updated_at 回填,避免 20 万行老数据全变 0 而在同步里被当成「最旧」。
ALTER TABLE session_messages ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE session_messages ADD COLUMN device_id TEXT;
ALTER TABLE session_messages ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0;

UPDATE session_messages
   SET updated_at = COALESCE((SELECT s.updated_at FROM sessions s WHERE s.id = session_messages.session_id), 0)
 WHERE updated_at = 0;

CREATE INDEX idx_messages_updated ON session_messages(updated_at);
`
  }
]