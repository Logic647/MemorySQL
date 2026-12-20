import crypto from 'node:crypto'
import type Database from 'better-sqlite3'
import { canonicalProjectPath, isWindowsProjectPath, projectPathKey } from '../../shared/project-path'

/**
 * Merge logic for sync-folder. Cross-device rows never share ids
 * (autoincrement per device), so merging uses NATURAL KEYS:
 *   projects  → path
 *   sessions  → (agent_type, external_id), messages follow their session
 *   memories  → content union (a memory is a fact; duplicates by content
 *               are skipped, new ids are assigned locally). scope/项目/
 *               locked/status 随包携带;项目记忆按 path 落到本地项目。
 * Conflicts resolve LWW on updated_at. Deletions do NOT propagate in this
 * MVP (documented limitation — use archive migration for full transfer).
 */

export interface BundleSession {
  agent_type: string
  external_id: string
  cwd: string | null
  started_at: number | null
  ended_at: number | null
  title: string | null
  summary: string | null
  content_hash: string
  message_count: number
  tool_call_count: number
  updated_at: number
  // v3 fields(老包缺省 → 合并按旧行为:project 由 cwd 反查、非子代理)
  project_path?: string | null
  is_subagent?: number | null
  parent_external_id?: string | null
}

export interface BundleMessage {
  session_key: string
  seq: number
  role: string
  content: string
  ts: number | null
  tool_name: string | null
  meta?: string | null
}

export interface BundleMemory {
  kind: string
  content: string
  source: string | null
  updated_at: number
  device_id: string | null
  // v2 fields
  scope?: string | null
  status?: string | null
  locked?: number | null
  agent_type?: string | null
  project_path?: string | null
  project_name?: string | null
  // v4 (schema v11) fields: stable UID + tier + topic_key + tombstone
  memory_uid?: string | null
  tier?: string | null
  topic_key?: string | null
  deleted?: number | null
}

export interface BundleHandoff {
  handoff_uid: string
  project_path?: string | null
  project_name?: string | null
  project_hint?: string | null
  done: string
  next_steps?: string | null
  blockers?: string | null
  touched_files?: string | null
  agent_type?: string | null
  source?: string | null
  created_at: number
  updated_at: number
  device_id?: string | null
  deleted?: number | null
}

export interface BundleProject {
  path: string
  name: string
  tech_stack: string | null
  updated_at: number
}

export interface SyncBundle {
  device: string
  exportedAt: number
  since: number
  sessions: BundleSession[]
  messages: BundleMessage[]
  memories: BundleMemory[]
  handoffs?: BundleHandoff[]
  projects: BundleProject[]
}

export const sessionKey = (agentType: string, externalId: string): string => `${agentType}\u0000${externalId}`

export interface MergeReport {
  sessionsAdded: number
  sessionsUpdated: number
  memoriesAdded: number
  projectsAdded: number
  projectsUpdated: number
}

const isAbsolutePath = (q: string): boolean =>
  /^[A-Za-z]:[\\/]/.test(q) || /^\\\\/.test(q) || q.startsWith('/')

export function mergeBundle(db: Database.Database, bundle: SyncBundle): MergeReport {
  const report: MergeReport = {
    sessionsAdded: 0,
    sessionsUpdated: 0,
    memoriesAdded: 0,
    projectsAdded: 0,
    projectsUpdated: 0
  }

  const run = db.transaction(() => {
    // ---- projects (natural key: path) -----------------------------------
    const projFindExact = db.prepare(
      'SELECT id, updated_at, deleted FROM projects WHERE path = ? ORDER BY deleted ASC, id ASC LIMIT 1'
    )
    const projFindNocase = db.prepare(
      'SELECT id, updated_at, deleted FROM projects WHERE path = ? COLLATE NOCASE ORDER BY deleted ASC, id ASC LIMIT 1'
    )
    const findProjectByCanonical = (
      canonical: string,
      includeDeleted: boolean
    ): { id: number; updated_at: number; deleted: number } | undefined => {
      const nocase =
        isWindowsProjectPath(canonical) || (process.platform === 'win32' && !canonical.startsWith('/'))
      const hit = (nocase ? projFindNocase.get(canonical) : projFindExact.get(canonical)) as
        | { id: number; updated_at: number; deleted: number }
        | undefined
      if (hit && (includeDeleted || hit.deleted === 0)) return hit
      const key = projectPathKey(canonical)
      const rows = db
        .prepare(
          includeDeleted
            ? 'SELECT id, path, updated_at, deleted FROM projects WHERE path IS NOT NULL ORDER BY deleted ASC, id ASC'
            : 'SELECT id, path, updated_at, deleted FROM projects WHERE path IS NOT NULL AND deleted = 0 ORDER BY id ASC'
        )
        .all() as Array<{ id: number; path: string; updated_at: number; deleted: number }>
      return rows.find((r) => projectPathKey(r.path) === key)
    }

    const projIns = db.prepare(
      'INSERT INTO projects (path, name, tech_stack, updated_at, device_id) VALUES (?, ?, ?, ?, ?)'
    )
    const projUpd = db.prepare(
      'UPDATE projects SET name = ?, tech_stack = ?, updated_at = ?, device_id = ? WHERE id = ?'
    )
    for (const p of bundle.projects) {
      // 先归一:同一目录在另一台机器上可能是 H:/x 或 H:\x,尾斜杠也会裂成两条;
      // 相对路径(..\..\x)不是真实项目目录,别往项目表里写。
      const path = canonicalProjectPath(p.path)
      if (!isAbsolutePath(path)) continue
      const local = findProjectByCanonical(path, true)
      if (!local) {
        projIns.run(path, p.name, p.tech_stack, p.updated_at, bundle.device)
        report.projectsAdded++
      } else if (p.updated_at > local.updated_at) {
        projUpd.run(p.name, p.tech_stack, p.updated_at, bundle.device, local.id)
        report.projectsUpdated++
      }
    }

    // ---- sessions (natural key: agent_type + external_id) ---------------
    const sessFind = db.prepare(
      `SELECT id, content_hash, updated_at, is_subagent, parent_external_id
         FROM sessions WHERE agent_type = ? AND external_id = ?`
    )
    const sessIns = db.prepare(`
      INSERT INTO sessions (agent_type, external_id, cwd, started_at, ended_at, last_message_at,
                            title, summary, content_hash, message_count, tool_call_count,
                            updated_at, device_id, project_id, is_subagent, parent_external_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const sessUpd = db.prepare(`
      UPDATE sessions SET
        project_id = COALESCE(?, project_id),
        cwd = COALESCE(?, cwd),
        started_at = ?,
        ended_at = ?,
        last_message_at = ?,
        title = ?,
        summary = ?,
        content_hash = ?,
        message_count = ?,
        tool_call_count = ?,
        updated_at = ?,
        device_id = ?,
        is_subagent = ?,
        parent_external_id = ?,
        parent_session_id = CASE
          WHEN ? = 0 OR COALESCE(parent_external_id, '') != COALESCE(?, '') THEN NULL
          ELSE parent_session_id
        END
      WHERE id = ?
    `)
    const msgIds = db.prepare('SELECT id FROM session_messages WHERE session_id = ?')
    const msgDel = db.prepare('DELETE FROM session_messages WHERE session_id = ?')
    const msgIns = db.prepare(`
      INSERT INTO session_messages (session_id, seq, role, content, ts, tool_name, meta, updated_at, device_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const ftsSessionDel = db.prepare('DELETE FROM sessions_fts WHERE rowid = ?')
    const ftsSessionIns = db.prepare('INSERT INTO sessions_fts (rowid, title, summary) VALUES (?, ?, ?)')
    const ftsMsgDel = db.prepare('DELETE FROM messages_fts WHERE rowid = ?')
    const ftsMsgIns = db.prepare('INSERT INTO messages_fts (rowid, content) VALUES (?, ?)')

    const messagesBySession = new Map<string, BundleMessage[]>()
    for (const m of bundle.messages) {
      const list = messagesBySession.get(m.session_key) ?? []
      list.push(m)
      messagesBySession.set(m.session_key, list)
    }

    for (const s of bundle.sessions) {
      const key = sessionKey(s.agent_type, s.external_id)
      const msgs = (messagesBySession.get(key) ?? []).sort((a, b) => a.seq - b.seq)
      const local = sessFind.get(s.agent_type, s.external_id) as
        | {
            id: number
            content_hash: string
            updated_at: number
            is_subagent: number
            parent_external_id: string | null
          }
        | undefined
      // last conversation time, derived from the synced messages themselves
      // (the bundle format stays unchanged — no cross-version field drift).
      // ts 0 counts as absent: a 0 would otherwise suppress the ended_at
      // fallback and show up as 1970.
      const lastMsgAt =
        msgs.reduce<number | null>(
          (max, m) => (m.ts != null && m.ts > 0 && (max == null || m.ts > max) ? m.ts : max),
          null
        ) ?? s.ended_at ?? null
      // 同步来的会话要落回本地项目(路径可能是 project_path,老包只有 cwd)
      const projPath = s.project_path && s.project_path.trim() ? canonicalProjectPath(s.project_path) : null
      const cwdPath = s.cwd && s.cwd.trim() ? canonicalProjectPath(s.cwd) : null
      const projectId =
        (projPath && isAbsolutePath(projPath) ? findProjectByCanonical(projPath, false)?.id : undefined) ??
        (cwdPath && isAbsolutePath(cwdPath) ? findProjectByCanonical(cwdPath, false)?.id : undefined) ??
        null

      if (!local) {
        const nextIsSub = s.is_subagent != null ? (s.is_subagent ? 1 : 0) : s.parent_external_id ? 1 : 0
        const nextParentExt = nextIsSub ? (s.parent_external_id ?? null) : null
        let sessionId = 0
        sessionId = Number(
          (sessIns.run(
            s.agent_type,
            s.external_id,
            cwdPath,
            s.started_at,
            s.ended_at,
            lastMsgAt,
            s.title,
            s.summary,
            s.content_hash,
            s.message_count,
            s.tool_call_count,
            s.updated_at,
            bundle.device,
            projectId,
            nextIsSub,
            nextParentExt
          ) as { lastInsertRowid: number | bigint }).lastInsertRowid
        )
        replaceMessages(sessionId, msgs)
        ftsSessionIns.run(sessionId, s.title ?? '', s.summary ?? '')
        report.sessionsAdded++
      } else if (s.updated_at > local.updated_at && s.content_hash !== local.content_hash) {
        // user-renamed titles survive sync (parity with the ingest path)
        const lock = db
          .prepare(`SELECT title_locked, title FROM sessions WHERE id = ?`)
          .get(local.id) as { title_locked: number; title: string | null } | undefined
        const effTitle = lock?.title_locked ? lock.title ?? s.title : s.title
        const nextIsSub =
          s.is_subagent != null
            ? s.is_subagent
              ? 1
              : 0
            : s.parent_external_id
              ? 1
              : local.is_subagent
        const nextParentExt = nextIsSub
          ? s.parent_external_id !== undefined
            ? (s.parent_external_id ?? null)
            : local.parent_external_id
          : null
        const oldIds = (msgIds.all(local.id) as Array<{ id: number }>).map((r) => r.id)
        for (const mid of oldIds) ftsMsgDel.run(mid)
        msgDel.run(local.id)
        sessUpd.run(
          projectId,
          cwdPath,
          s.started_at,
          s.ended_at,
          lastMsgAt,
          effTitle,
          s.summary,
          s.content_hash,
          s.message_count,
          s.tool_call_count,
          s.updated_at,
          bundle.device,
          nextIsSub,
          nextParentExt,
          nextIsSub,
          nextParentExt,
          local.id
        )
        replaceMessages(local.id, msgs)
        ftsSessionDel.run(local.id)
        ftsSessionIns.run(local.id, effTitle ?? '', s.summary ?? '')
        report.sessionsUpdated++
      } else if (s.updated_at > local.updated_at && s.content_hash === local.content_hash) {
        /**
         * 内容相同但元数据变了(典型:另一台机器上重命名了会话、补齐了项目/子代理归属)。
         * 2026-11-23 测试报告 P3-12:旧逻辑只在内容哈希不同时才合并,
         * 标题变更被静默丢弃。这里按 updated_at 做 LWW,仍尊重本地 title_locked
         * (用户在本机改过的名字不被远端覆盖)。
         */
        const lock = db
          .prepare(
            `SELECT title_locked, title, summary, started_at, ended_at, last_message_at,
                    project_id, cwd, is_subagent, parent_external_id
               FROM sessions WHERE id = ?`
          )
          .get(local.id) as
          | {
              title_locked: number
              title: string | null
              summary: string | null
              started_at: number | null
              ended_at: number | null
              last_message_at: number | null
              project_id: number | null
              cwd: string | null
              is_subagent: number
              parent_external_id: string | null
            }
          | undefined
        const nextTitle = lock?.title_locked ? lock.title ?? s.title : s.title
        const nextSummary = s.summary ?? lock?.summary ?? ''
        /**
         * 活动时间也要跟上:内容哈希相同不代表时间没变 —— 另一台机器上又打开了这场
         * 会话(ended_at 前进)是常态。这条分支过去只合并标题/摘要,本地的活动时间会
         * 一直停在旧值,直到内容真的变了为止。时间按「取较大值」合并(单调,不回退;
         * 0/null 都算无效);started_at 只在本机缺失时补上。
         */
        const valid = (v: number | null | undefined): number | null => (v != null && v > 0 ? v : null)
        const later = (a: number | null | undefined, b: number | null | undefined): number | null =>
          [valid(a), valid(b)].reduce<number | null>(
            (m, v) => (v != null && (m == null || v > m) ? v : m),
            null
          )
        const nextLast = later(lock?.last_message_at, lastMsgAt)
        const nextEnded = later(lock?.ended_at, s.ended_at)
        const nextStarted = valid(lock?.started_at) ?? valid(s.started_at)
        const nextProjectId = projectId ?? lock?.project_id ?? null
        const nextCwd = cwdPath ?? (lock?.cwd ? canonicalProjectPath(lock.cwd) : null)
        const nextIsSub =
          s.is_subagent != null
            ? s.is_subagent
              ? 1
              : 0
            : s.parent_external_id
              ? 1
              : (lock?.is_subagent ?? 0)
        const nextParentExt = nextIsSub
          ? s.parent_external_id !== undefined
            ? (s.parent_external_id ?? null)
            : (lock?.parent_external_id ?? null)
          : null
        const metaChanged =
          nextTitle !== lock?.title ||
          nextSummary !== (lock?.summary ?? '') ||
          nextLast !== valid(lock?.last_message_at) ||
          nextEnded !== valid(lock?.ended_at) ||
          nextStarted !== valid(lock?.started_at) ||
          nextProjectId !== (lock?.project_id ?? null) ||
          nextCwd !== (lock?.cwd ?? null) ||
          nextIsSub !== (lock?.is_subagent ?? 0) ||
          nextParentExt !== (lock?.parent_external_id ?? null)
        if (metaChanged) {
          db.prepare(
            `UPDATE sessions SET
               project_id = COALESCE(?, project_id),
               cwd = ?,
               title = ?,
               summary = ?,
               last_message_at = ?,
               ended_at = ?,
               started_at = ?,
               is_subagent = ?,
               parent_external_id = ?,
               parent_session_id = CASE
                 WHEN ? = 0 OR COALESCE(parent_external_id, '') != COALESCE(?, '') THEN NULL
                 ELSE parent_session_id
               END,
               updated_at = ?,
               device_id = ?
             WHERE id = ?`
          ).run(
            projectId,
            nextCwd,
            nextTitle,
            nextSummary,
            nextLast,
            nextEnded,
            nextStarted,
            nextIsSub,
            nextParentExt,
            nextIsSub,
            nextParentExt,
            s.updated_at,
            bundle.device,
            local.id
          )
          ftsSessionDel.run(local.id)
          ftsSessionIns.run(local.id, nextTitle ?? '', nextSummary)
          report.sessionsUpdated++
        }
      }
    }

    // 子代理父子关系:父会话可能比子会话晚同步过来(不在同一个包里),
    // 全局回填所有尚未关联父 id 的孤儿子代理 —— 跨包乱序也能补齐。
    db.prepare(
      `UPDATE sessions
          SET parent_session_id = (
                SELECT p.id FROM sessions p
                 WHERE p.agent_type = sessions.agent_type
                   AND p.external_id = sessions.parent_external_id
                   AND p.deleted = 0
                 LIMIT 1
              )
        WHERE is_subagent = 1 AND parent_session_id IS NULL AND parent_external_id IS NOT NULL`
    ).run()

    function replaceMessages(sessionId: number, msgs: BundleMessage[]): void {
      for (const m of msgs) {
        const res = msgIns.run(
          sessionId,
          m.seq,
          m.role,
          m.content,
          m.ts,
          m.tool_name,
          m.meta ?? null,
          bundle.exportedAt,
          bundle.device
        ) as {
          lastInsertRowid: number | bigint
        }
        if (m.content.trim().length > 0) ftsMsgIns.run(Number(res.lastInsertRowid), m.content)
      }
    }

    // ---- memories (memory_uid LWW + tombstone protection) ---------------
    const memCols = new Set(
      (db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>).map((c) => c.name)
    )
    const hasMemV11 = memCols.has('memory_uid')
    const hasHandoffs = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_handoffs'").get()
    )

    interface LocalMemory {
      id: number
      updated_at: number
      locked: number
      deleted: number
    }
    const memFindByUid = hasMemV11
      ? db.prepare('SELECT id, updated_at, locked, deleted FROM memories WHERE memory_uid = ? LIMIT 1')
      : null
    // Match WITHOUT `AND deleted = 0` so local tombstones are NEVER resurrected by old bundles
    const memFindByContent = db.prepare(
      `SELECT id, updated_at, locked, deleted FROM memories
        WHERE content = ?
        ORDER BY deleted DESC, updated_at DESC LIMIT 1`
    )
    const memProjIns = db.prepare(
      'INSERT INTO projects (path, name, updated_at, device_id) VALUES (?, ?, ?, ?)'
    )
    const memIns = hasMemV11
      ? db.prepare(
          `INSERT INTO memories
             (kind, content, source, status, locked, scope, project_id, agent_type,
              tier, topic_key, memory_uid, deleted, updated_at, device_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
      : db.prepare(
          `INSERT INTO memories
             (kind, content, source, status, locked, scope, project_id, agent_type, deleted, updated_at, device_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
    const memLwwUpd = hasMemV11
      ? db.prepare(
          `UPDATE memories
              SET kind = ?, content = ?, status = ?, locked = ?, scope = ?, project_id = ?,
                  tier = ?, topic_key = ?, deleted = ?, updated_at = ?, device_id = ?
            WHERE id = ?`
        )
      : db.prepare(
          `UPDATE memories
              SET kind = ?, content = ?, status = ?, locked = ?, scope = ?, project_id = ?,
                  deleted = ?, updated_at = ?, device_id = ?
            WHERE id = ?`
        )

    const basename = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() || p
    const resolveSyncProjectId = (
      rawPath: string | null | undefined,
      projName: string | null | undefined,
      updatedAt: number
    ): number | null => {
      const mProjPath = rawPath ? canonicalProjectPath(rawPath) : null
      if (!mProjPath || !isAbsolutePath(mProjPath)) return null
      const local = findProjectByCanonical(mProjPath, true)
      if (local) return local.id
      const id = Number(
        (
          memProjIns.run(
            mProjPath,
            projName || basename(mProjPath),
            updatedAt,
            bundle.device
          ) as { lastInsertRowid: number | bigint }
        ).lastInsertRowid
      )
      report.projectsAdded++
      return id
    }

    for (const m of bundle.memories) {
      const remoteDeleted = m.deleted ? 1 : 0
      const local =
        ((m.memory_uid && memFindByUid
          ? (memFindByUid.get(m.memory_uid) as LocalMemory | undefined)
          : undefined) ?? (memFindByContent.get(m.content) as LocalMemory | undefined))

      let scope = m.scope === 'project' ? 'project' : 'global'
      let projectId: number | null = null
      if (scope === 'project') {
        projectId = resolveSyncProjectId(m.project_path, m.project_name, m.updated_at)
        if (projectId == null) scope = 'global'
      }

      const status = m.status === 'retired' ? 'retired' : hasMemV11 ? 'active' : (m.status === 'candidate' ? 'candidate' : 'active')
      const tier = m.tier === 'core' ? 'core' : m.tier === 'recall' ? 'recall' : (m.locked ? 'core' : 'recall')

      if (local) {
        // Tombstone wins: never resurrect locally deleted memories from peer bundles
        if (local.deleted === 1) continue
        if (m.updated_at > local.updated_at) {
          const nextLocked = Math.max(local.locked, m.locked ? 1 : 0)
          if (hasMemV11) {
            memLwwUpd.run(
              m.kind,
              m.content,
              status,
              nextLocked,
              scope,
              projectId,
              tier,
              m.topic_key ?? null,
              remoteDeleted,
              m.updated_at,
              m.device_id ?? bundle.device,
              local.id
            )
          } else {
            memLwwUpd.run(
              m.kind,
              m.content,
              status,
              nextLocked,
              scope,
              projectId,
              remoteDeleted,
              m.updated_at,
              m.device_id ?? bundle.device,
              local.id
            )
          }
        }
        continue
      }

      // Skip inserting brand-new tombstones if row never existed locally (or insert tombstone to block older replays)
      if (hasMemV11) {
        memIns.run(
          m.kind,
          m.content,
          m.source,
          status,
          m.locked ? 1 : 0,
          scope,
          projectId,
          m.agent_type ?? null,
          tier,
          m.topic_key ?? null,
          m.memory_uid || crypto.randomUUID(),
          remoteDeleted,
          m.updated_at,
          m.device_id ?? bundle.device
        )
      } else {
        memIns.run(
          m.kind,
          m.content,
          m.source,
          status,
          m.locked ? 1 : 0,
          scope,
          projectId,
          m.agent_type ?? null,
          remoteDeleted,
          m.updated_at,
          m.device_id ?? bundle.device
        )
      }
      if (!remoteDeleted) report.memoriesAdded++
    }

    // ---- handoffs (L0 Working Handoff LWW by handoff_uid) ---------------
    if (hasHandoffs && Array.isArray(bundle.handoffs) && bundle.handoffs.length > 0) {
      const hFind = db.prepare('SELECT id, updated_at, deleted FROM project_handoffs WHERE handoff_uid = ? LIMIT 1')
      const hIns = db.prepare(
        `INSERT INTO project_handoffs
           (handoff_uid, project_id, project_hint, done, next_steps, blockers, touched_files,
            agent_type, source, created_at, updated_at, device_id, deleted)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      const hUpd = db.prepare(
        `UPDATE project_handoffs
            SET project_id = COALESCE(?, project_id), done = ?, next_steps = ?, blockers = ?,
                touched_files = ?, deleted = ?, updated_at = ?, device_id = ?
          WHERE id = ?`
      )
      for (const h of bundle.handoffs) {
        if (!h?.handoff_uid || !h.done) continue
        const pid = resolveSyncProjectId(h.project_path, h.project_name, h.updated_at)
        const remoteDel = h.deleted ? 1 : 0
        const existing = hFind.get(h.handoff_uid) as { id: number; updated_at: number; deleted: number } | undefined
        if (existing) {
          if (existing.deleted === 1) continue
          if (h.updated_at > existing.updated_at) {
            hUpd.run(
              pid,
              h.done,
              h.next_steps ?? null,
              h.blockers ?? null,
              h.touched_files ?? null,
              remoteDel,
              h.updated_at,
              h.device_id ?? bundle.device,
              existing.id
            )
          }
          continue
        }
        hIns.run(
          h.handoff_uid,
          pid,
          h.project_hint ?? null,
          h.done,
          h.next_steps ?? null,
          h.blockers ?? null,
          h.touched_files ?? null,
          h.agent_type ?? null,
          h.source ?? 'agent:mcp',
          h.created_at,
          h.updated_at,
          h.device_id ?? bundle.device,
          remoteDel
        )
      }
    }
  })

  run()
  return report
}
