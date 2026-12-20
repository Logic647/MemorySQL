import fs from 'node:fs'
import path from 'node:path'
import { ForeignDbOpenError, openForeignDb } from '../../main/core/sqlite-ro.ts'
import {
  firstWorkspacePath,
  parseAntigravityTimestamp,
  type AntigravityMeta
} from './antigravity-parser.ts'

/**
 * 只读读取 `<root>/conversation_summaries.db` 里的会话元数据。
 *
 * 刻意与 `antigravity-parser.ts` 拆开:解析器零原生依赖,供 `upstream/check.ts`
 * 在纯 Node 探针下直调;这里走 `openForeignDb`(遇 `-wal` 无 `-shm` 自动走快照,
 * 永不往 Antigravity 目录落文件)。库不存在或结构变化时返回空 Map,不阻断 JSONL 捕获。
 */
interface SummaryRow {
  conversation_id: string
  title?: string | null
  workspace_uris?: string | null
  project_id?: string | null
  parent_conversation_id?: string | null
  nesting_depth?: number | null
  last_modified_time?: string | null
}

function tableExists(tables: Set<string>, name: string): boolean {
  return tables.has(name)
}

function rowToMeta(r: SummaryRow): AntigravityMeta {
  const parentId =
    typeof r.parent_conversation_id === 'string' && r.parent_conversation_id.trim()
      ? r.parent_conversation_id.trim()
      : undefined
  const depth = typeof r.nesting_depth === 'number' ? r.nesting_depth : 0
  return {
    title: typeof r.title === 'string' && r.title.trim() ? r.title.trim() : undefined,
    cwd: firstWorkspacePath(r.workspace_uris),
    projectId: typeof r.project_id === 'string' && r.project_id.trim() ? r.project_id.trim() : undefined,
    parentExternalId: parentId,
    isSubagent: Boolean(parentId || depth > 0) || undefined,
    lastModifiedSec: parseAntigravityTimestamp(r.last_modified_time)
  }
}

/**
 * 按单个 conversationId 精确读取元数据(供增量 watcher 使用,避免每次流式写入都全表扫 FTS 与摘要库)。
 */
export function readAntigravitySummaryForId(
  root: string,
  conversationId: string
): AntigravityMeta | undefined {
  if (!conversationId) return undefined
  const dbPath = path.join(root, 'conversation_summaries.db')
  if (!fs.existsSync(dbPath)) return undefined

  let handle: ReturnType<typeof openForeignDb>
  try {
    handle = openForeignDb(dbPath)
  } catch (e) {
    if (e instanceof ForeignDbOpenError && e.reason === 'missing') return undefined
    return undefined
  }

  let meta: AntigravityMeta | undefined
  try {
    const { db } = handle
    const tables = new Set(
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name)
    )

    if (tableExists(tables, 'conversation_summaries')) {
      const cols = new Set(
        (db.prepare('PRAGMA table_info(conversation_summaries)').all() as Array<{ name: string }>).map(
          (r) => r.name
        )
      )
      if (cols.has('conversation_id')) {
        const pick = (name: string): string => (cols.has(name) ? name : `NULL AS ${name}`)
        const sql = `SELECT conversation_id, ${pick('title')}, ${pick('workspace_uris')}, ${pick('project_id')}, ${pick('parent_conversation_id')}, ${pick('nesting_depth')}, ${pick('last_modified_time')} FROM conversation_summaries WHERE conversation_id = ?`
        const row = db.prepare(sql).get(conversationId) as SummaryRow | undefined
        if (row?.conversation_id) {
          meta = rowToMeta(row)
        }
      }
    }

    if (tableExists(tables, 'conversation_parents')) {
      try {
        const p = db
          .prepare('SELECT parent_id FROM conversation_parents WHERE conversation_id = ?')
          .get(conversationId) as { parent_id?: string | null } | undefined
        if (p?.parent_id) {
          meta = meta ?? {}
          if (!meta.parentExternalId) meta.parentExternalId = p.parent_id
          meta.isSubagent = true
        }
      } catch {
        /* schema optional */
      }
    }

    if (tableExists(tables, 'conversations_fts')) {
      try {
        const arch = db
          .prepare(
            'SELECT 1 AS hit FROM conversations_fts WHERE conversation_id = ? AND chunk_index = -1 AND archived = 1 LIMIT 1'
          )
          .get(conversationId) as { hit?: number } | undefined
        if (arch?.hit) {
          meta = meta ?? {}
          meta.archived = true
        }
      } catch {
        /* fts schema optional */
      }
    }
  } catch {
    /* 摘要库受损不影响主 JSONL 捕获 */
  } finally {
    handle.cleanup()
  }

  return meta
}

export function readAntigravitySummaries(root: string): Map<string, AntigravityMeta> {
  const out = new Map<string, AntigravityMeta>()
  const dbPath = path.join(root, 'conversation_summaries.db')
  if (!fs.existsSync(dbPath)) return out

  let handle: ReturnType<typeof openForeignDb>
  try {
    handle = openForeignDb(dbPath)
  } catch (e) {
    if (e instanceof ForeignDbOpenError && e.reason === 'missing') return out
    return out
  }

  try {
    const { db } = handle
    const tables = new Set(
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name)
    )

    if (tableExists(tables, 'conversation_summaries')) {
      const cols = new Set(
        (db.prepare('PRAGMA table_info(conversation_summaries)').all() as Array<{ name: string }>).map(
          (r) => r.name
        )
      )
      if (cols.has('conversation_id')) {
        const pick = (name: string): string => (cols.has(name) ? name : `NULL AS ${name}`)
        const sql = `SELECT conversation_id, ${pick('title')}, ${pick('workspace_uris')}, ${pick('project_id')}, ${pick('parent_conversation_id')}, ${pick('nesting_depth')}, ${pick('last_modified_time')} FROM conversation_summaries`
        const rows = db.prepare(sql).all() as SummaryRow[]
        for (const r of rows) {
          if (!r.conversation_id) continue
          const parentId =
            typeof r.parent_conversation_id === 'string' && r.parent_conversation_id.trim()
              ? r.parent_conversation_id.trim()
              : undefined
          const depth = typeof r.nesting_depth === 'number' ? r.nesting_depth : 0
          out.set(r.conversation_id, {
            title: typeof r.title === 'string' && r.title.trim() ? r.title.trim() : undefined,
            cwd: firstWorkspacePath(r.workspace_uris),
            projectId:
              typeof r.project_id === 'string' && r.project_id.trim() ? r.project_id.trim() : undefined,
            parentExternalId: parentId,
            isSubagent: Boolean(parentId || depth > 0) || undefined,
            lastModifiedSec: parseAntigravityTimestamp(r.last_modified_time)
          })
        }
      }
    }

    // 补充父子关系(部分版本写进 conversation_parents)
    if (tableExists(tables, 'conversation_parents')) {
      try {
        const parents = db
          .prepare('SELECT conversation_id, parent_id FROM conversation_parents')
          .all() as Array<{ conversation_id: string; parent_id: string }>
        for (const p of parents) {
          if (!p.conversation_id || !p.parent_id) continue
          const cur = out.get(p.conversation_id) ?? {}
          if (!cur.parentExternalId) cur.parentExternalId = p.parent_id
          cur.isSubagent = true
          out.set(p.conversation_id, cur)
        }
      } catch {
        /* schema optional */
      }
    }

    // 归档状态(conversations_fts chunk_index = -1 为会话级头行)
    if (tableExists(tables, 'conversations_fts')) {
      try {
        const archived = db
          .prepare('SELECT conversation_id FROM conversations_fts WHERE chunk_index = -1 AND archived = 1')
          .all() as Array<{ conversation_id: string }>
        for (const row of archived) {
          if (!row.conversation_id) continue
          const cur = out.get(row.conversation_id) ?? {}
          cur.archived = true
          out.set(row.conversation_id, cur)
        }
      } catch {
        /* fts schema optional */
      }
    }
  } catch {
    /* 摘要库受损不影响主 JSONL 捕获 */
  } finally {
    handle.cleanup()
  }

  return out
}
