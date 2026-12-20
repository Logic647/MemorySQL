import type { Migration } from '../../main/core/db'

/**
 * memory-curator 的私有状态与可回滚整理批次表。
 *
 * project_id = 0 表示「全局整理」——项目 id 从 1 开始,不会撞。
 * v2 新增整理批次与单条变更快照表:每次自动整理落盘一条 batch + N 条 before-snapshot,
 * 用户在记忆页可随时一键撤销任意一次自动整理。
 */
export const CURATOR_MIGRATIONS: Migration[] = [
  {
    version: 1,
    up: `
CREATE TABLE IF NOT EXISTS memory_curation_state (
  project_id     INTEGER PRIMARY KEY,
  last_digest_id INTEGER,
  last_run_at    INTEGER,
  last_error     TEXT,
  status         TEXT NOT NULL DEFAULT 'idle',
  updated_at     INTEGER NOT NULL DEFAULT 0
);
`
  },
  {
    version: 2,
    up: `
CREATE TABLE IF NOT EXISTS memory_curation_batches (
  id          INTEGER PRIMARY KEY,
  scope       TEXT NOT NULL,
  project_id  INTEGER,
  digest_id   INTEGER,
  model       TEXT,
  added       INTEGER NOT NULL DEFAULT 0,
  updated     INTEGER NOT NULL DEFAULT 0,
  archived    INTEGER NOT NULL DEFAULT 0,
  reverted_at INTEGER,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_curation_changes (
  id              INTEGER PRIMARY KEY,
  batch_id        INTEGER NOT NULL REFERENCES memory_curation_batches(id) ON DELETE CASCADE,
  memory_id       INTEGER NOT NULL,
  op              TEXT NOT NULL,
  prev_kind       TEXT,
  prev_content    TEXT,
  prev_tier       TEXT,
  prev_status     TEXT,
  prev_topic_key  TEXT,
  prev_superseded INTEGER,
  prev_confidence REAL
);

CREATE INDEX IF NOT EXISTS idx_curation_batches_proj ON memory_curation_batches(project_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_curation_changes_batch ON memory_curation_changes(batch_id, id DESC);
`
  }
]
