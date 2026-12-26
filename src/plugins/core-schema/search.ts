import type Database from 'better-sqlite3'
import type { SearchHit } from '../../shared/types'

export interface SearchFilters {
  /** only query these sources; omitted = all three */
  kinds?: Array<SearchHit['kind']>
  /** sessions/messages by agent; memories include global (NULL) rows too */
  agent?: string
  /** sessions/messages scoped to a resolved project id */
  projectId?: number
  /**
   * 多 project id 过滤(同名项目合并口径)。与 projectId 二选一,
   * projectIds 优先;空数组表示"匹配到了但没有可用 id"→ 无结果。
   */
  projectIds?: number[]
  /** epoch-seconds cutoff; memories compare their ms timestamps internally */
  sinceSec?: number
}

export interface ArtifactHit {
  id: number
  sessionId: number
  path: string
  basename: string
  action: string
  toolName: string | null
  agentType: string
  sessionTitle: string | null
}

export interface SearchService {
  searchAll(q: string, limit?: number, filters?: SearchFilters): SearchHit[]
  searchArtifacts?(q: string, limit?: number, filters?: SearchFilters): ArtifactHit[]
}

const quoteMatch = (query: string): string => `"${query.replace(/"/g, '""')}"`
const escapeLike = (query: string): string => query.replace(/[\\%_]/g, '\\$&')

function splitQueryTokens(query: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of query.split(/[\s,;，；]+/)) {
    const t = raw.trim()
    if ([...t].length < 2) continue
    const k = t.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(t)
    if (out.length >= 6) break
  }
  return out
}

export function createSearchService(sqlite: Database.Database): SearchService {
  const memCols = new Set(
    (sqlite.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>).map((c) => c.name)
  )
  const hasTier = memCols.has('tier')
  const hasArtifacts = Boolean(
    sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_artifacts'").get()
  )
  return {
    searchAll(q: string, limit = 40, filters: SearchFilters = {}): SearchHit[] {
      const query = q.replace(/\0/g, '').trim()
      if (!query) return []
      const safeLimit = Math.max(1, Math.trunc(Number(limit) || 40))
      const useFts = [...query].length >= 3
      const tokens = splitQueryTokens(query)
      const ftsOrExpr =
        tokens.length > 1
          ? tokens
              .filter((t) => [...t].length >= 3)
              .map(quoteMatch)
              .join(' OR ')
          : ''
      const like = `%${escapeLike(query)}%`
      const kinds = filters.kinds && filters.kinds.length > 0 ? new Set<SearchHit['kind']>(filters.kinds) : null
      const want = (k: SearchHit['kind']): boolean => !kinds || kinds.has(k)
      const sessionHits: SearchHit[] = []
      const messageHits: SearchHit[] = []
      const memoryHits: SearchHit[] = []
      const agent = filters.agent
      const pid = filters.projectId
      const pids = filters.projectIds
      const sinceSec = filters.sinceSec

      // ---- sessions ------------------------------------------------------
      if (want('session')) {
        const where = ['s.deleted = 0']
        const params: unknown[] = []
        if (agent) {
          where.push('s.agent_type = ?')
          params.push(agent)
        }
        if (pids != null) {
          if (pids.length === 0) return []
          where.push(`s.project_id IN (${pids.map(() => '?').join(',')})`)
          params.push(...pids)
        } else if (pid != null) {
          where.push('s.project_id = ?')
          params.push(pid)
        }
        if (sinceSec != null) {
          // "last N days" is about when the session last spoke, not when it
          // began — the same semantics memory_list_sessions uses
          where.push('COALESCE(s.last_message_at, s.started_at, s.updated_at / 1000) >= ?')
          params.push(sinceSec)
        }
        if (useFts) {
          const runSessionFts = (expr: string): Array<Record<string, unknown>> =>
            sqlite
              .prepare(
                `SELECT s.id, s.agent_type, s.title,
                        snippet(sessions_fts, 1, '«', '»', '…', 10) AS snip
                 FROM sessions_fts f JOIN sessions s ON s.id = f.rowid
                 WHERE sessions_fts MATCH ? AND ${where.join(' AND ')}
                 ORDER BY rank LIMIT ?`
              )
              .all(expr, ...params, safeLimit) as Array<Record<string, unknown>>
          let rows = runSessionFts(quoteMatch(query))
          if (rows.length === 0 && ftsOrExpr) rows = runSessionFts(ftsOrExpr)
          for (const r of rows) {
            sessionHits.push({
              kind: 'session',
              id: r.id as number,
              sessionId: r.id as number,
              agentType: r.agent_type as SearchHit['agentType'],
              title: r.title as string,
              snippet: r.snip as string,
              rank: 0
            })
          }
        } else {
          // trigram needs >=3 code points — fall back to escaped LIKE for short queries
          const rows = sqlite
            .prepare(
              `SELECT s.id, s.agent_type, s.title, s.summary FROM sessions s
               WHERE ${where.join(' AND ')} AND (s.title LIKE ? ESCAPE '\\' OR s.summary LIKE ? ESCAPE '\\')
               ORDER BY COALESCE(s.started_at, s.updated_at / 1000) DESC LIMIT ?`
            )
            .all(...params, like, like, safeLimit) as Array<Record<string, unknown>>
          for (const r of rows) {
            sessionHits.push({
              kind: 'session',
              id: r.id as number,
              sessionId: r.id as number,
              agentType: r.agent_type as SearchHit['agentType'],
              title: r.title as string,
              snippet: (r.summary as string) ?? '',
              rank: 0
            })
          }
        }
      }

      // ---- messages ------------------------------------------------------
      if (want('message')) {
        // thinking(模型思考过程)只给界面折叠展示,不进搜索(与 FTS 不索引它一致)
        const where = ['s.deleted = 0', 'm.deleted = 0', "m.role <> 'thinking'"]
        const params: unknown[] = []
        if (agent) {
          where.push('s.agent_type = ?')
          params.push(agent)
        }
        if (pids != null) {
          if (pids.length === 0) return []
          where.push(`s.project_id IN (${pids.map(() => '?').join(',')})`)
          params.push(...pids)
        } else if (pid != null) {
          where.push('s.project_id = ?')
          params.push(pid)
        }
        if (sinceSec != null) {
          where.push('m.ts >= ?')
          params.push(sinceSec)
        }
        if (useFts) {
          const runMsgFts = (expr: string): Array<Record<string, unknown>> =>
            sqlite
              .prepare(
                `SELECT m.id, m.session_id, s.agent_type, s.title,
                        snippet(messages_fts, 0, '«', '»', '…', 10) AS snip
                 FROM messages_fts f
                 JOIN session_messages m ON m.id = f.rowid
                 JOIN sessions s ON s.id = m.session_id
                 WHERE messages_fts MATCH ? AND ${where.join(' AND ')}
                 ORDER BY rank LIMIT ?`
              )
              .all(expr, ...params, safeLimit) as Array<Record<string, unknown>>
          let rows = runMsgFts(quoteMatch(query))
          if (rows.length === 0 && ftsOrExpr) rows = runMsgFts(ftsOrExpr)
          for (const r of rows) {
            messageHits.push({
              kind: 'message',
              id: r.id as number,
              sessionId: r.session_id as number,
              agentType: r.agent_type as SearchHit['agentType'],
              title: r.title as string,
              snippet: r.snip as string,
              rank: 0
            })
          }
        } else {
          const rows = sqlite
            .prepare(
              `SELECT m.id, m.session_id, s.agent_type, s.title, substr(m.content, 1, 120) AS snip
               FROM session_messages m JOIN sessions s ON s.id = m.session_id
               WHERE ${where.join(' AND ')} AND m.content LIKE ? ESCAPE '\\'
               ORDER BY m.id DESC LIMIT ?`
            )
            .all(...params, like, safeLimit) as Array<Record<string, unknown>>
          for (const r of rows) {
            messageHits.push({
              kind: 'message',
              id: r.id as number,
              sessionId: r.session_id as number,
              agentType: r.agent_type as SearchHit['agentType'],
              title: r.title as string,
              snippet: r.snip as string,
              rank: 0
            })
          }
        }
      }

      // ---- memories (global NULL agent rows always match an agent filter) --
      if (want('memory')) {
        const where = [`m.deleted = 0`, `m.status != 'retired'`]
        const params: unknown[] = []
        let skipMemories = false
        if (agent) {
          // 与 memory_get_context / brief 的 loadMemories 同口径:persona 是
          // 用户画像,不随 agent 过滤丢失(否则 context 看得到、search 搜不到)
          where.push("(m.kind = 'persona' OR m.agent_type IS NULL OR m.agent_type = ?)")
          params.push(agent)
        }
        if (sinceSec != null) {
          where.push('m.updated_at >= ?')
          params.push(sinceSec * 1000)
        }
        // 项目过滤:项目记忆限定在该项目,全局记忆始终保留(跨项目画像/偏好)
        if (pids != null) {
          if (pids.length === 0) {
            skipMemories = true
          } else {
            where.push(
              `(m.scope = 'global' OR (m.scope = 'project' AND m.project_id IN (${pids
                .map(() => '?')
                .join(',')})))`
            )
            params.push(...pids)
          }
        } else if (pid != null) {
          where.push(`(m.scope = 'global' OR m.project_id = ?)`)
          params.push(pid)
        }
        if (!skipMemories && useFts) {
          const selectCols = hasTier
            ? 'm.id, m.kind, m.agent_type, m.scope, m.project_id, m.tier, m.topic_key,'
            : "m.id, m.kind, m.agent_type, m.scope, m.project_id, 'recall' AS tier, NULL AS topic_key,"
          const rows = sqlite
            .prepare(
              `SELECT ${selectCols}
                      snippet(memories_fts, 0, '«', '»', '…', 10) AS snip
               FROM memories_fts f JOIN memories m ON m.id = f.rowid
               WHERE memories_fts MATCH ? AND ${where.join(' AND ')}
               ORDER BY rank LIMIT ?`
            )
            .all(quoteMatch(query), ...params, safeLimit) as Array<Record<string, unknown>>
          for (const r of rows) {
            const tierBadge = r.tier === 'core' ? '·核心' : ''
            const topicSuffix = typeof r.topic_key === 'string' && r.topic_key ? ` (${r.topic_key})` : ''
            memoryHits.push({
              kind: 'memory',
              id: r.id as number,
              agentType: (r.agent_type ?? undefined) as SearchHit['agentType'],
              scope: r.scope === 'project' ? 'project' : 'global',
              projectId: (r.project_id ?? null) as number | null,
              title: `[${r.kind as string}${tierBadge}]${topicSuffix}`,
              snippet: r.snip as string,
              rank: 0
            })
          }
          // 多词任务查询(如 task="SQLite WAL 快照"):短语 FTS 过于严苛且 trigram 不覆盖 2 字中文词,
          // 补跑一次按命中词数降序的词级检索(仅 memories 表,毫秒级),显著提高无向量模式下的召回率
          if (tokens.length > 1 && memoryHits.length < safeLimit) {
            const seenIds = new Set(memoryHits.map((h) => h.id))
            const tokenExpr = hasTier
              ? "(m.content LIKE ? ESCAPE '\\' OR COALESCE(m.topic_key, '') LIKE ? ESCAPE '\\')"
              : "m.content LIKE ? ESCAPE '\\'"
            const conds = tokens.map(() => tokenExpr)
            const scoreSum = tokens.map(() => `(CASE WHEN ${tokenExpr} THEN 1 ELSE 0 END)`).join(' + ')
            const likeArgs: string[] = []
            for (const t of tokens) {
              const lk = `%${escapeLike(t)}%`
              if (hasTier) likeArgs.push(lk, lk)
              else likeArgs.push(lk)
            }
            const selectFallback = hasTier
              ? 'm.id, m.kind, m.agent_type, m.scope, m.project_id, m.tier, m.topic_key, substr(m.content, 1, 160) AS snip'
              : "m.id, m.kind, m.agent_type, m.scope, m.project_id, 'recall' AS tier, NULL AS topic_key, substr(m.content, 1, 160) AS snip"
            const extraRows = sqlite
              .prepare(
                `SELECT ${selectFallback}, (${scoreSum}) AS hits
                   FROM memories m
                  WHERE ${where.join(' AND ')} AND (${conds.join(' OR ')})
                  ORDER BY hits DESC, m.updated_at DESC
                  LIMIT ?`
              )
              .all(...likeArgs, ...params, ...likeArgs, safeLimit) as Array<Record<string, unknown>>
            for (const r of extraRows) {
              const id = r.id as number
              if (seenIds.has(id)) continue
              seenIds.add(id)
              const tierBadge = r.tier === 'core' ? '·核心' : ''
              const topicSuffix = typeof r.topic_key === 'string' && r.topic_key ? ` (${r.topic_key})` : ''
              memoryHits.push({
                kind: 'memory',
                id,
                agentType: (r.agent_type ?? undefined) as SearchHit['agentType'],
                scope: r.scope === 'project' ? 'project' : 'global',
                projectId: (r.project_id ?? null) as number | null,
                title: `[${r.kind as string}${tierBadge}]${topicSuffix}`,
                snippet: r.snip as string,
                rank: 0
              })
              if (memoryHits.length >= safeLimit) break
            }
          }
        } else if (!skipMemories) {
          const selectCols = hasTier
            ? 'm.id, m.kind, m.agent_type, m.scope, m.project_id, m.tier, m.topic_key, substr(m.content, 1, 120) AS snip'
            : "m.id, m.kind, m.agent_type, m.scope, m.project_id, 'recall' AS tier, NULL AS topic_key, substr(m.content, 1, 120) AS snip"
          const matchExpr = hasTier
            ? "(m.content LIKE ? ESCAPE '\\' OR COALESCE(m.topic_key, '') LIKE ? ESCAPE '\\')"
            : "m.content LIKE ? ESCAPE '\\'"
          const matchArgs = hasTier ? [like, like] : [like]
          const rows = sqlite
            .prepare(
              `SELECT ${selectCols} FROM memories m
               WHERE ${where.join(' AND ')} AND ${matchExpr}
               ORDER BY m.updated_at DESC LIMIT ?`
            )
            .all(...params, ...matchArgs, safeLimit) as Array<Record<string, unknown>>
          for (const r of rows) {
            const tierBadge = r.tier === 'core' ? '·核心' : ''
            const topicSuffix = typeof r.topic_key === 'string' && r.topic_key ? ` (${r.topic_key})` : ''
            memoryHits.push({
              kind: 'memory',
              id: r.id as number,
              agentType: (r.agent_type ?? undefined) as SearchHit['agentType'],
              scope: r.scope === 'project' ? 'project' : 'global',
              projectId: (r.project_id ?? null) as number | null,
              title: `[${r.kind as string}${tierBadge}]${topicSuffix}`,
              snippet: r.snip as string,
              rank: 0
            })
          }
        }
      }

      // ---- notes ----------------------------------------------------------
      // (笔记与知识图谱已下线 —— 检索只剩会话/消息/记忆三类)
      // 为记忆预留保底槽位(最多占一半、常规预留 max(5, limit/4)),防止高频关键词下
      // 会话+消息把 limit 塞满导致长期记忆 100% 饥饿丢失。
      const nonMem = [...sessionHits, ...messageHits]
      const memReserve = Math.min(
        memoryHits.length,
        safeLimit <= 1
          ? nonMem.length === 0
            ? safeLimit
            : 0
          : Math.min(Math.max(5, Math.floor(safeLimit / 4)), Math.ceil(safeLimit / 2))
      )
      const nonMemCap = Math.min(nonMem.length, safeLimit - memReserve)
      const memCap = Math.min(memoryHits.length, safeLimit - nonMemCap)
      const combined = [...nonMem.slice(0, nonMemCap), ...memoryHits.slice(0, memCap)]
      return combined.map((h, i) => ({ ...h, rank: i }))
    },

    searchArtifacts(q: string, limit = 10, filters: SearchFilters = {}): ArtifactHit[] {
      if (!hasArtifacts) return []
      const query = q.replace(/\0/g, '').trim()
      if (!query) return []
      const safeLimit = Math.max(1, Math.min(Math.trunc(Number(limit) || 10), 50))
      // Match either full query substring or individual path/filename tokens (>=2 chars)
      const tokens = query
        .split(/[\s,;，；]+/)
        .map((t) => t.trim())
        .filter((t) => [...t].length >= 2)
        .slice(0, 5)
      if (tokens.length === 0) tokens.push(query)

      const where = ['a.deleted = 0', 's.deleted = 0']
      const params: unknown[] = []
      if (filters.agent) {
        where.push('s.agent_type = ?')
        params.push(filters.agent)
      }
      if (filters.projectIds != null) {
        if (filters.projectIds.length === 0) return []
        where.push(`s.project_id IN (${filters.projectIds.map(() => '?').join(',')})`)
        params.push(...filters.projectIds)
      } else if (filters.projectId != null) {
        where.push('s.project_id = ?')
        params.push(filters.projectId)
      }
      if (filters.sinceSec != null) {
        where.push('COALESCE(s.last_message_at, s.started_at, s.updated_at / 1000) >= ?')
        params.push(filters.sinceSec)
      }

      const tokenConds = tokens.map(
        () => "(a.basename LIKE ? ESCAPE '\\' OR a.path LIKE ? ESCAPE '\\')"
      )
      where.push(`(${tokenConds.join(' OR ')})`)
      for (const t of tokens) {
        const lk = `%${escapeLike(t)}%`
        params.push(lk, lk)
      }

      const rows = sqlite
        .prepare(
          `SELECT a.id, a.session_id, a.path, a.basename, a.action, a.tool_name,
                  s.agent_type, s.title
             FROM session_artifacts a
             JOIN sessions s ON s.id = a.session_id
            WHERE ${where.join(' AND ')}
            ORDER BY CASE a.action WHEN 'write' THEN 0 WHEN 'edit' THEN 1 WHEN 'touch' THEN 2 ELSE 3 END,
                     COALESCE(s.last_message_at, s.started_at, 0) DESC,
                     a.id DESC
            LIMIT ?`
        )
        .all(...params, safeLimit) as Array<{
        id: number
        session_id: number
        path: string
        basename: string
        action: string
        tool_name: string | null
        agent_type: string
        title: string | null
      }>

      return rows.map((r) => ({
        id: r.id,
        sessionId: r.session_id,
        path: r.path,
        basename: r.basename,
        action: r.action,
        toolName: r.tool_name,
        agentType: r.agent_type,
        sessionTitle: r.title
      }))
    }
  }
}
