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

export interface SearchService {
  searchAll(q: string, limit?: number, filters?: SearchFilters): SearchHit[]
}

const quoteMatch = (query: string): string => `"${query.replace(/"/g, '""')}"`

export function createSearchService(sqlite: Database.Database): SearchService {
  return {
    searchAll(q: string, limit = 40, filters: SearchFilters = {}): SearchHit[] {
      const query = q.trim()
      if (!query) return []
      const kinds = filters.kinds && filters.kinds.length > 0 ? new Set<SearchHit['kind']>(filters.kinds) : null
      const want = (k: SearchHit['kind']): boolean => !kinds || kinds.has(k)
      const hits: SearchHit[] = []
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
        if (query.length >= 3) {
          const rows = sqlite
            .prepare(
              `SELECT s.id, s.agent_type, s.title,
                      snippet(sessions_fts, 1, '«', '»', '…', 10) AS snip
               FROM sessions_fts f JOIN sessions s ON s.id = f.rowid
               WHERE sessions_fts MATCH ? AND ${where.join(' AND ')}
               ORDER BY rank LIMIT ?`
            )
            .all(quoteMatch(query), ...params, limit) as Array<Record<string, unknown>>
          for (const r of rows) {
            hits.push({
              kind: 'session',
              id: r.id as number,
              sessionId: r.id as number,
              agentType: r.agent_type as SearchHit['agentType'],
              title: r.title as string,
              snippet: r.snip as string,
              rank: hits.length
            })
          }
        } else {
          // trigram needs >=3 chars — fall back to LIKE for very short queries
          const like = `%${query}%`
          const rows = sqlite
            .prepare(
              `SELECT s.id, s.agent_type, s.title, s.summary FROM sessions s
               WHERE ${where.join(' AND ')} AND (s.title LIKE ? OR s.summary LIKE ?)
               ORDER BY COALESCE(s.started_at, s.updated_at / 1000) DESC LIMIT ?`
            )
            .all(...params, like, like, limit) as Array<Record<string, unknown>>
          for (const r of rows) {
            hits.push({
              kind: 'session',
              id: r.id as number,
              sessionId: r.id as number,
              agentType: r.agent_type as SearchHit['agentType'],
              title: r.title as string,
              snippet: (r.summary as string) ?? '',
              rank: hits.length
            })
          }
        }
      }

      // ---- messages ------------------------------------------------------
      if (want('message')) {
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
          where.push('m.ts >= ?')
          params.push(sinceSec)
        }
        if (query.length >= 3) {
          const rows = sqlite
            .prepare(
              `SELECT m.id, m.session_id, s.agent_type, s.title,
                      snippet(messages_fts, 0, '«', '»', '…', 10) AS snip
               FROM messages_fts f
               JOIN session_messages m ON m.id = f.rowid
               JOIN sessions s ON s.id = m.session_id
               WHERE messages_fts MATCH ? AND ${where.join(' AND ')}
               ORDER BY rank LIMIT ?`
            )
            .all(quoteMatch(query), ...params, limit) as Array<Record<string, unknown>>
          for (const r of rows) {
            hits.push({
              kind: 'message',
              id: r.id as number,
              sessionId: r.session_id as number,
              agentType: r.agent_type as SearchHit['agentType'],
              title: r.title as string,
              snippet: r.snip as string,
              rank: hits.length
            })
          }
        } else {
          const like = `%${query}%`
          const rows = sqlite
            .prepare(
              `SELECT m.id, m.session_id, s.agent_type, s.title, substr(m.content, 1, 120) AS snip
               FROM session_messages m JOIN sessions s ON s.id = m.session_id AND m.deleted = 0
               WHERE ${where.join(' AND ')} AND m.content LIKE ?
               ORDER BY m.id DESC LIMIT ?`
            )
            .all(...params, like, limit) as Array<Record<string, unknown>>
          for (const r of rows) {
            hits.push({
              kind: 'message',
              id: r.id as number,
              sessionId: r.session_id as number,
              agentType: r.agent_type as SearchHit['agentType'],
              title: r.title as string,
              snippet: r.snip as string,
              rank: hits.length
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
        if (!skipMemories && query.length >= 3) {
          const rows = sqlite
            .prepare(
              `SELECT m.id, m.kind, m.agent_type, m.scope, m.project_id,
                      snippet(memories_fts, 0, '«', '»', '…', 10) AS snip
               FROM memories_fts f JOIN memories m ON m.id = f.rowid
               WHERE memories_fts MATCH ? AND ${where.join(' AND ')}
               ORDER BY rank LIMIT ?`
            )
            .all(quoteMatch(query), ...params, limit) as Array<Record<string, unknown>>
          for (const r of rows) {
            hits.push({
              kind: 'memory',
              id: r.id as number,
              agentType: (r.agent_type ?? undefined) as SearchHit['agentType'],
              scope: r.scope === 'project' ? 'project' : 'global',
              projectId: (r.project_id ?? null) as number | null,
              title: `[${r.kind as string}]`,
              snippet: r.snip as string,
              rank: hits.length
            })
          }
        } else if (!skipMemories) {
          const like = `%${query}%`
          const rows = sqlite
            .prepare(
              `SELECT m.id, m.kind, m.agent_type, m.scope, m.project_id, substr(m.content, 1, 120) AS snip FROM memories m
               WHERE ${where.join(' AND ')} AND m.content LIKE ?
               ORDER BY m.updated_at DESC LIMIT ?`
            )
            .all(...params, like, limit) as Array<Record<string, unknown>>
          for (const r of rows) {
            hits.push({
              kind: 'memory',
              id: r.id as number,
              agentType: (r.agent_type ?? undefined) as SearchHit['agentType'],
              scope: r.scope === 'project' ? 'project' : 'global',
              projectId: (r.project_id ?? null) as number | null,
              title: `[${r.kind as string}]`,
              snippet: r.snip as string,
              rank: hits.length
            })
          }
        }
      }

      // ---- notes ----------------------------------------------------------
      // (笔记与知识图谱已下线 —— 检索只剩会话/消息/记忆三类)

      return hits.slice(0, limit)
    }
  }
}
