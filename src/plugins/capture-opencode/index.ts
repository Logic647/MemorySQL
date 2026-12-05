import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createCapturePlugin } from '../_lib/capture-factory'
import { parseAgentSqliteSessions } from '../_lib/agent-db-parser'
import { userDataDir } from '../../main/core/safe-path'
import { findOpencodeStorage, parseOpencodeStorage } from './opencode-parser'

/**
 * OpenCode keeps sessions in a SQLite store. Layouts, detected per open — and
 * SEVERAL CAN COEXIST in one db (every one present is read):
 *   ≥2.4  → session_v2 + session_message + session_part (each assistant part is
 *          its own row; `session_message.data.content` is emptied);
 *   2.0–2.3 → session_v2 + session_message (parts embedded in the message JSON);
 *   ≤1.x  → session/message/part (same layout as its fork ZCode) — left in place
 *          by the ≥2.4 upgrade, holding the pre-upgrade history.
 * Older builds used the JSON tree under storage/; all are supported, db first.
 */
function findOpencodeDb(): string | null {
  const candidates = [
    path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db'),
    path.join(userDataDir('local'), 'opencode', 'opencode.db')
  ]
  return candidates.find((c) => fs.existsSync(c)) ?? null
}

/**
 * db file and its -wal sidecar. `-shm` is deliberately excluded: it is the
 * shared-memory index and churns on plain reads, which would turn every query
 * by the agent into a full-store rescan.
 */
const OPENCODE_DB_WATCH = /opencode\.db(-wal)?$/i

function watchPaths(): string[] {
  const db = findOpencodeDb()
  if (db) return [path.dirname(db)]
  // db not created yet — watch existing candidate parents so a later create fires
  const dirs = [
    path.join(os.homedir(), '.local', 'share', 'opencode'),
    path.join(userDataDir('local'), 'opencode')
  ]
  return dirs.filter((d) => fs.existsSync(d))
}

export default createCapturePlugin({
  id: 'capture-opencode',
  name: 'Capture: OpenCode / Copilot CLI',
  agentType: 'opencode',
  // 1 = 2026-12-05 起按表存在性读每一种布局(≥2.4 的 session_part 拆分表)。
  // 旧解析器见到旧三表就判 legacy,已升级到 2.4 的用户那些会话只读到了用户消息 ——
  // 升版本号让这些残缺会话在升级应用后被全量重读一次,而不是等它们「再变一次」
  parserVersion: 1,
  defaultRoot: os.homedir(),
  sourceExists: (home) =>
    findOpencodeDb() !== null || findOpencodeStorage(home, userDataDir('local')) !== null,
  collect: (home) => {
    const dbPath = findOpencodeDb()
    if (dbPath) return parseAgentSqliteSessions(dbPath, 'opencode')
    const storage = findOpencodeStorage(home, userDataDir('local'))
    return storage ? parseOpencodeStorage(storage) : []
  },
  // db 型来源可按 time_updated 增量;JSON 树(旧版)没有可靠的时间字段,
  // 返回 watermark:null 让工厂不要推进水位(否则会漏读)
  collectSince: (home, sinceMs) => {
    const dbPath = findOpencodeDb()
    if (dbPath) {
      const sessions = parseAgentSqliteSessions(dbPath, 'opencode', undefined, { since: sinceMs })
      let maxEnded = 0
      for (const s of sessions) if ((s.endedAt ?? 0) > maxEnded) maxEnded = s.endedAt ?? 0
      return { sessions, watermark: maxEnded > 0 ? maxEnded * 1000 : null }
    }
    const storage = findOpencodeStorage(home, userDataDir('local'))
    return { sessions: storage ? parseOpencodeStorage(storage) : [], watermark: null }
  },
  // db-backed: any write to opencode.db(-wal) re-reads the whole (small) store —
  // title/cwd renames show up without waiting for the next app launch.
  // watchPaths is a function so a db created after plugin load is still watched.
  watchPaths,
  watch: { match: OPENCODE_DB_WATCH, rescan: true }
})
