import type { MemorySQLPlugin } from '../../main/core/plugin-host'
import type { MemoriesService, MemoryTier } from '../core-schema'
import { extractArtifactsFromMessages, normalizeTopicKey } from '../core-schema/artifacts'
import { buildConflictPrompt, parseConflictResponse, CONFLICT_SYSTEM } from './conflicts'

/**
 * Memory Core v3:
 *   - 分层记忆 CRUD(`core` 常驻核心槽 / `recall` 按需经验库,含 `pitfall` 踩坑规程与 `topic_key` 取代链)
 *   - 存量历史会话的确定性产出物路径(`session_artifacts`)一次性回填
 *   - 作用域感知的 LLM 矛盾记忆审查(只报告,由用户拍板)
 */
const VALID_KINDS = new Set(['persona', 'preference', 'decision', 'pitfall', 'fact'])
const VALID_SCOPES = new Set(['global', 'project'])
const VALID_TIERS = new Set(['core', 'recall'])

const plugin: MemorySQLPlugin = {
  manifest: {
    id: 'memory-core',
    name: 'Memory Core (分层记忆 + 产出物回填 + 冲突审查)',
    version: '0.3.0',
    requires: ['core-schema']
  },

  init(ctx) {
    const sqlite = ctx.db.sqlite
    const memCols = new Set(
      (sqlite.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>).map((c) => c.name)
    )
    const hasTier = memCols.has('tier')
    const hasArtifacts = Boolean(
      sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_artifacts'").get()
    )

    const notifyMutated = (): void => {
      ctx.events.emit('memories:changed')
      ctx.events.emit('sessions:changed')
    }

    ctx.ipc.handle('save', (payload) => {
      const { id, kind, content, scope, projectId, locked, tier, topicKey, supersedesId } = (payload ?? {}) as {
        id?: number
        kind?: string
        content?: string
        scope?: string
        projectId?: number | null
        locked?: boolean
        tier?: string
        topicKey?: string | null
        supersedesId?: number | null
      }
      if (kind && !VALID_KINDS.has(kind)) throw new Error(`invalid kind: ${kind}`)
      if (scope && !VALID_SCOPES.has(scope)) throw new Error(`invalid scope: ${scope}`)
      if (tier && !VALID_TIERS.has(tier)) throw new Error(`invalid tier: ${tier}`)
      const text = (content ?? '').trim()
      if (!text) throw new Error('content 不能为空')

      if (id) {
        const selectSql = hasTier
          ? 'SELECT kind, scope, project_id, locked, tier, topic_key FROM memories WHERE id = ? AND deleted = 0'
          : "SELECT kind, scope, project_id, locked, 'core' AS tier, NULL AS topic_key FROM memories WHERE id = ? AND deleted = 0"
        const existing = sqlite.prepare(selectSql).get(id) as
          | {
              kind: string
              scope: string
              project_id: number | null
              locked: number
              tier: string
              topic_key: string | null
            }
          | undefined
        if (!existing) throw new Error('记忆不存在或已删除')
        const nextScope = scope ?? existing.scope ?? (existing.project_id != null ? 'project' : 'global')
        const nextProject =
          nextScope === 'global' ? null : projectId !== undefined ? projectId : existing.project_id
        if (nextScope === 'project' && nextProject == null) throw new Error('项目记忆必须选择项目')
        // 用户在界面上编辑 = 这条记忆归用户管:默认锁定,自动整理不再覆盖/停用
        const nextLocked = locked === undefined ? 1 : locked ? 1 : 0
        const nextTier: MemoryTier =
          tier === 'core' || tier === 'recall'
            ? tier
            : existing.tier === 'recall'
              ? 'recall'
              : 'core'
        const nextTopic = topicKey !== undefined ? normalizeTopicKey(topicKey) : existing.topic_key
        const now = Date.now()

        const editTx = sqlite.transaction(() => {
          if (hasTier) {
            sqlite
              .prepare(
                `UPDATE memories
                    SET kind = ?, content = ?, scope = ?, project_id = ?, locked = ?,
                        tier = ?, topic_key = ?, updated_at = ?
                  WHERE id = ? AND deleted = 0`
              )
              .run(kind ?? existing.kind, text, nextScope, nextProject, nextLocked, nextTier, nextTopic, now, id)
            // 同作用域下同 topic_key 的其它活跃记忆自动退居历史并指向当前记忆
            if (nextTopic) {
              sqlite
                .prepare(
                  `UPDATE memories
                      SET status = 'retired', superseded_by = ?, updated_at = ?
                    WHERE deleted = 0 AND status = 'active' AND id != ?
                      AND scope = ? AND IFNULL(project_id, -1) = IFNULL(?, -1)
                      AND topic_key = ?`
                )
                .run(id, now, id, nextScope, nextProject, nextTopic)
            }
          } else {
            sqlite
              .prepare(
                `UPDATE memories
                    SET kind = ?, content = ?, scope = ?, project_id = ?, locked = ?, updated_at = ?
                  WHERE id = ? AND deleted = 0`
              )
              .run(kind ?? existing.kind, text, nextScope, nextProject, nextLocked, now, id)
          }
        })
        editTx()
        notifyMutated()
        return { id }
      }

      const nextScope = scope ?? (projectId != null ? 'project' : 'global')
      if (nextScope === 'project' && (projectId == null || projectId <= 0)) {
        throw new Error('项目记忆必须选择项目')
      }
      const nextTier: MemoryTier = tier === 'recall' ? 'recall' : 'core'
      const res = ctx.services.use<MemoriesService>('memories').addMemory({
        kind: kind ?? 'fact',
        content: text,
        source: 'manual',
        projectId: nextScope === 'global' ? null : (projectId ?? null),
        scope: nextScope as 'global' | 'project',
        locked: locked === undefined ? true : locked,
        tier: nextTier,
        topicKey: normalizeTopicKey(topicKey),
        supersedesId: typeof supersedesId === 'number' && supersedesId > 0 ? supersedesId : null
      })
      notifyMutated()
      return res
    })

    ctx.ipc.handle('setTier', (payload) => {
      const { id, tier } = (payload ?? {}) as { id?: number; tier?: string }
      if (!id || !tier || !VALID_TIERS.has(tier)) {
        throw new Error('setTier requires id + tier(core|recall)')
      }
      if (hasTier) {
        sqlite
          .prepare('UPDATE memories SET tier = ?, updated_at = ? WHERE id = ? AND deleted = 0')
          .run(tier, Date.now(), id)
      }
      notifyMutated()
      return { ok: true }
    })

    ctx.ipc.handle('setLocked', (payload) => {
      const { id, locked } = (payload ?? {}) as { id?: number; locked?: boolean }
      if (!id) throw new Error('setLocked requires id')
      sqlite
        .prepare('UPDATE memories SET locked = ?, updated_at = ? WHERE id = ? AND deleted = 0')
        .run(locked ? 1 : 0, Date.now(), id)
      notifyMutated()
      return { ok: true }
    })

    ctx.ipc.handle('delete', (payload) => {
      const { id } = (payload ?? {}) as { id?: number }
      if (!id) throw new Error('delete requires id')
      sqlite.prepare('UPDATE memories SET deleted = 1, updated_at = ? WHERE id = ?').run(Date.now(), id)
      notifyMutated()
      return { ok: true }
    })

    ctx.ipc.handle('setStatus', (payload) => {
      const { id, status } = (payload ?? {}) as { id?: number; status?: string }
      if (!id || !status || !['candidate', 'active', 'retired'].includes(status)) {
        throw new Error('setStatus requires id + status(active|retired)')
      }
      const nextStatus = hasTier && status === 'candidate' ? 'active' : status
      sqlite
        .prepare(
          hasTier && nextStatus === 'active'
            ? 'UPDATE memories SET status = ?, superseded_by = NULL, updated_at = ? WHERE id = ?'
            : 'UPDATE memories SET status = ?, updated_at = ? WHERE id = ?'
        )
        .run(nextStatus, Date.now(), id)
      notifyMutated()
      return { ok: true }
    })

    // 会话项目归属变更时(如入库后补识别 cwd 或手动拖入项目),同步关联了 source_session_id 的记忆与交接卡
    ctx.events.on('ingest:result', (...args: unknown[]) => {
      const sessionIds = (args[0] as number[] | undefined) ?? []
      if (sessionIds.length === 0) return
      let moved = 0
      for (const sid of sessionIds) {
        const session = sqlite
          .prepare('SELECT project_id FROM sessions WHERE id = ? AND deleted = 0')
          .get(sid) as { project_id: number | null } | undefined
        if (!session || session.project_id == null) continue
        const r = sqlite
          .prepare(
            `UPDATE memories
                SET scope = 'project', project_id = ?, updated_at = ?
              WHERE deleted = 0 AND source_session_id = ?
                AND (scope != 'project' OR IFNULL(project_id, -1) != ?)`
          )
          .run(session.project_id, Date.now(), sid, session.project_id)
        moved += r.changes
      }
      if (moved > 0) notifyMutated()
    })

    // ---- LLM conflict detection: scope-aware, report-only -----------------
    ctx.ipc.handle('detectConflicts', async (payload) => {
      const { scope, projectId } = (payload ?? {}) as {
        scope?: 'all' | 'global' | 'project'
        projectId?: number | null
      }
      let refine: {
        available(): boolean
        refine(prompt: string, opts?: { system?: string; maxTokens?: number; timeoutMs?: number }): Promise<string>
      }
      try {
        refine = ctx.services.use('llm-refine')
      } catch {
        return { ok: false as const, conflicts: [], message: 'LLM 模块未加载' }
      }
      if (!refine.available()) {
        return { ok: false as const, conflicts: [], message: 'LLM 未配置 — 冲突检测需要 LLM(设置页配置智能引擎后可用)' }
      }

      const where = ['m.deleted = 0', "m.status = 'active'"]
      const params: Array<string | number> = []
      if (scope === 'global' || scope === 'project') {
        where.push('m.scope = ?')
        params.push(scope)
      }
      if (typeof projectId === 'number' && projectId > 0) {
        where.push('m.project_id = ?')
        params.push(projectId)
      }

      const tierSelect = hasTier ? 'm.tier, m.topic_key AS topicKey,' : `'core' AS tier, NULL AS topicKey,`
      const rows = sqlite
        .prepare(
          `SELECT m.id, m.kind, m.content, m.scope, p.name AS projectName, ${tierSelect} m.updated_at
             FROM memories m
             LEFT JOIN projects p ON p.id = m.project_id
            WHERE ${where.join(' AND ')}
            ORDER BY CASE WHEN ${hasTier ? "m.tier = 'core'" : '1=1'} THEN 0 ELSE 1 END,
                     m.updated_at DESC
            LIMIT 80`
        )
        .all(...params) as Array<{
        id: number
        kind: string
        content: string
        scope: string
        projectName: string | null
        tier: string | null
        topicKey: string | null
      }>

      if (rows.length < 2) return { ok: true as const, conflicts: [], message: '活跃记忆不足 2 条,无需检测' }
      try {
        const text = await refine.refine(buildConflictPrompt(rows), {
          system: CONFLICT_SYSTEM,
          maxTokens: 2000
        })
        const validIds = new Set(rows.map((r) => r.id))
        const pairs = parseConflictResponse(text, validIds)
        const byId = new Map(rows.map((r) => [r.id, r]))
        const conflicts = pairs.map((p) => ({
          aId: p.aId,
          bId: p.bId,
          reason: p.reason,
          aExcerpt: byId.get(p.aId)?.content ?? '',
          bExcerpt: byId.get(p.bId)?.content ?? ''
        }))
        return {
          ok: true as const,
          conflicts,
          message: conflicts.length > 0 ? `发现 ${conflicts.length} 组疑似矛盾记忆` : '未发现互相矛盾的记忆'
        }
      } catch (err) {
        return {
          ok: false as const,
          conflicts: [],
          message: `冲突检测调用失败: ${String(err instanceof Error ? err.message : err)}`
        }
      }
    })

    // 存量会话产出物索引一次性回填(确定性、零 LLM;分小事务跑,不阻塞界面)
    if (!ctx.headless && hasArtifacts && !ctx.settings.get<boolean>('artifactsBackfilled', false)) {
      const t = setTimeout(() => {
        if (!sqlite.open) return
        try {
          const deviceId = (() => {
            try {
              return ctx.services.use<{ get(): string }>('device-id').get()
            } catch {
              return 'local'
            }
          })()
          const targetSessions = sqlite
            .prepare(
              `SELECT s.id FROM sessions s
                WHERE s.deleted = 0 AND s.tool_call_count > 0
                  AND NOT EXISTS (SELECT 1 FROM session_artifacts a WHERE a.session_id = s.id)
                ORDER BY s.id DESC LIMIT 2000`
            )
            .all() as Array<{ id: number }>
          if (targetSessions.length > 0) {
            const stmtMsgs = sqlite.prepare(
              `SELECT seq, role, content, tool_name AS toolName
                 FROM session_messages
                WHERE session_id = ? AND deleted = 0 AND role = 'tool'
                ORDER BY seq ASC`
            )
            const stmtIns = sqlite.prepare(
              `INSERT OR IGNORE INTO session_artifacts
                 (session_id, path, basename, action, tool_name, seq, updated_at, device_id, deleted)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`
            )
            const now = Date.now()
            let totalIndexed = 0
            const batchTx = sqlite.transaction((ids: number[]) => {
              for (const sid of ids) {
                const msgs = stmtMsgs.all(sid) as Array<{
                  seq: number
                  role: string
                  content: string
                  toolName: string | null
                }>
                const extracted = extractArtifactsFromMessages(msgs)
                for (const a of extracted) {
                  stmtIns.run(sid, a.path, a.basename, a.action, a.toolName, a.seq, now, deviceId)
                  totalIndexed++
                }
              }
            })
            for (let i = 0; i < targetSessions.length; i += 100) {
              if (!sqlite.open) return
              batchTx(targetSessions.slice(i, i + 100).map((x) => x.id))
            }
            if (totalIndexed > 0) {
              ctx.log.info(
                `backfilled ${totalIndexed} session artifacts across ${targetSessions.length} historical sessions`
              )
            }
          }
          ctx.settings.set('artifactsBackfilled', true)
        } catch (err) {
          ctx.log.warn('artifacts backfill failed:', err)
        }
      }, 2500)
      t.unref?.()
    }
  }
}

export default plugin
