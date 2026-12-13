import type { Migration } from '../../main/core/db'

/**
 * project-digest 表(插件私有命名空间,经 ctx.db.migrate 迁移):
 * - project_digests:每次总结的产物(历史保留,latest 即最新)
 * - project_digest_state:每项目一行 —— 运行状态/覆盖水位/错误信息
 *
 * 时间单位沿用全库约定:period_*、last_covered_ts 与会话域一致用「秒」;
 * created_at/updated_at/last_digest_at 是墙钟,用「毫秒」(与 memories 一致)。
 */
export const DIGEST_MIGRATIONS: Migration[] = [
  {
    version: 1,
    up: `
CREATE TABLE IF NOT EXISTS project_digests (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id       INTEGER NOT NULL REFERENCES projects(id),
  period_start     INTEGER,
  period_end       INTEGER,
  summary          TEXT NOT NULL DEFAULT '',
  todos            TEXT NOT NULL DEFAULT '[]',
  decisions        TEXT NOT NULL DEFAULT '[]',
  model            TEXT NOT NULL DEFAULT '',
  sessions_covered INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  device_id        TEXT NOT NULL DEFAULT '',
  deleted          INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_digests_project ON project_digests(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS project_digest_state (
  project_id     INTEGER PRIMARY KEY REFERENCES projects(id),
  status         TEXT NOT NULL DEFAULT 'idle',
  last_digest_at INTEGER,
  last_covered_ts INTEGER,
  last_error     TEXT,
  updated_at     INTEGER NOT NULL DEFAULT 0
);
`
  },
  {
    version: 2,
    up: `
-- v2: 按会话分类(用户 2026-10-26):每个覆盖的会话一条 {id,title,note}
ALTER TABLE project_digests ADD COLUMN per_session TEXT NOT NULL DEFAULT '[]';
`
  },
  {
    version: 3,
    up: `
-- v3: 把「最近进展」从 summary 大段里拆出来(交接卡语义)。
-- summary 只留项目总览(目标/技术/决策/命令),recent 专门写最近做了什么,
-- 注入时优先给 recent 更长预算;老行 recent='' 时渲染层自动跳过该段。
ALTER TABLE project_digests ADD COLUMN recent TEXT NOT NULL DEFAULT '';
`
  },
  {
    version: 4,
    up: `
-- v4: 水位补 id 兜底。last_covered_ts 是**秒**级,批量入库的会话极易落在同一秒;
-- 只按 ts 严格大于推进水位时,与批末同秒、但因 LIMIT 没进批的会话会永久漏总结
-- (既选不中,也不计入「未覆盖」)。last_covered_id 记住批末那一行,查询改成
-- (ts > wm OR (ts = wm AND id > wm_id))。
ALTER TABLE project_digest_state ADD COLUMN last_covered_id INTEGER;
`
  }
]
