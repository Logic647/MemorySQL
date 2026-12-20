import type { MemorySQLPlugin } from '../../main/core/plugin-host'
import { firstRealUserMessage } from '../../shared/harness-noise'
import {
  applyCuration,
  buildGlobalCurationPrompt,
  buildProjectCurationPrompt,
  globalSystemPrompt,
  parseGlobalOpsDetailed,
  parseProjectOpsDetailed,
  projectSystemPrompt,
  stripThinkTags,
  undoCurationBatch,
  type CuratorMemoryRow,
  type CuratorOp,
  type ParsedOps,
  type ProjectInput
} from './curate'
import { CURATOR_MIGRATIONS } from './migrations'

interface RefineService {
  available(): boolean
  refine(prompt: string, opts?: { system?: string; maxTokens?: number; timeoutMs?: number }): Promise<string>
  describe?(): string
}

const CURATOR_TIMEOUT_MS = 120_000

const isTransientLlmError = (err: unknown): boolean => {
  const msg = String(err instanceof Error ? err.message : err)
  if (/截断/.test(msg)) return false
  return /aborted|abort|timeout|timed out|ECONN|fetch failed|network|socket|429|5\d\d/i.test(msg)
}

/**
 * 识别模型未按 JSON 输出但明确表示「无需变更」的纯短句回包。
 * 先剥离 `<think>` 思考块,并拒绝包含 `{`/`[`(半截 JSON)或超过 120 字的长文。
 */
export const looksLikeNoChange = (text: string): boolean => {
  const t = stripThinkTags(text).replace(/```[\s\S]*?```/g, ' ').trim()
  if (!t || t.length > 120) return false
  if (t.includes('{') || t.includes('[')) return false
  return /(没有|暂无|无需|不需要).{0,16}(变更|更新|新增|整理|记忆)/.test(t) || /(无变更|无需变更|没有变更)/.test(t)
}

interface CurationState {
  last_digest_id: number | null
  last_run_at: number | null
  last_error: string | null
  status: string
}

const GLOBAL_STATE_ID = 0

const plugin: MemorySQLPlugin = {
  manifest: {
    id: 'memory-curator',
    name: 'Memory Consolidator (分层记忆自动整理 + 批次撤销)',
    version: '0.2.0',
    requires: ['core-schema', 'project-digest']
  },

  init(ctx) {
    ctx.db.migrate(CURATOR_MIGRATIONS)
    const sqlite = ctx.db.sqlite
    let stopped = false
    let startupTimer: ReturnType<typeof setTimeout> | null = null

    const deviceId = (() => {
      try {
        return ctx.services.use<{ get(): string }>('device-id').get()
      } catch {
        return 'local'
      }
    })()

    sqlite.prepare("UPDATE memory_curation_state SET status = 'idle' WHERE status = 'running'").run()

    const memCols = new Set(
      (sqlite.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>).map((c) => c.name)
    )
    const hasTier = memCols.has('tier')
    const hasBatchTables = Boolean(
      sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_curation_batches'").get()
    )

    const enabled = (): boolean => ctx.settings.get<boolean>('enabled', true)
    const maxProject = (): number =>
      Math.min(200, Math.max(10, Number(ctx.settings.get('maxProject', 80)) || 80))
    const maxGlobal = (): number =>
      Math.min(100, Math.max(10, Number(ctx.settings.get('maxGlobal', 40)) || 40))
    const globalEveryHours = (): number =>
      Math.min(720, Math.max(1, Number(ctx.settings.get('globalEveryHours', 24)) || 24))

    const isDigestEnabled = async (): Promise<boolean> => {
      try {
        const s = (await ctx.ipc.call('project-digest:status')) as { enabled?: boolean }
        return s.enabled === true
      } catch {
        return false
      }
    }

    const tryUseRefine = (): RefineService | null => {
      try {
        return ctx.services.use<RefineService>('llm-refine')
      } catch {
        return null
      }
    }

    const requestOps = async (
      refine: RefineService,
      prompt: string,
      system: string,
      maxTokens: number,
      key: 'project' | 'global',
      parse: (text: string) => ParsedOps
    ): Promise<CuratorOp[]> => {
      const call = async (sys: string): Promise<string> => {
        const run = (): Promise<string> =>
          refine.refine(prompt, {
            system: sys,
            maxTokens,
            timeoutMs: CURATOR_TIMEOUT_MS
          })
        try {
          return await run()
        } catch (err) {
          if (!isTransientLlmError(err)) throw err
          ctx.log.warn(`curator LLM transient error, retrying once: ${String(err)}`)
          await new Promise((r) => setTimeout(r, 1500))
          return await run()
        }
      }
      const strict =
        system +
        '\n\n上一次输出无法解析。请只输出一个 JSON 对象,第一个字符必须是 {,最后一个必须是 },不要思考块、解释或代码块。'
      const evaluate = (t: string): { ok: boolean; ops: CuratorOp[] } => {
        const r = parse(t)
        if (r.ops.length > 0) return { ok: true, ops: r.ops }
        if (r.rawCount > 0) return { ok: false, ops: [] }
        if (looksLikeNoChange(t)) return { ok: true, ops: [] }
        // Distinguish explicit empty JSON array `{"project":[]}` from malformed text
        const stripped = stripThinkTags(t).replace(/```json|```/gi, '').trim()
        try {
          const parsed = JSON.parse(stripped) as Record<string, unknown>
          if (Array.isArray(parsed[key]) && (parsed[key] as unknown[]).length === 0) {
            return { ok: true, ops: [] }
          }
        } catch {
          /* fall through */
        }
        return { ok: false, ops: [] }
      }
      let text = await call(system)
      let res = evaluate(text)
      if (!res.ok) {
        text = await call(strict)
        res = evaluate(text)
        if (!res.ok) {
          throw new Error(
            `LLM 输出无法解析为${key === 'project' ? '项目' : '全局'}记忆 JSON(${text.replace(/\s+/g, ' ').slice(0, 80) || '空输出'})`
          )
        }
      }
      return res.ops
    }

    const stmtProject = sqlite.prepare(
      `SELECT id, name, path, tech_stack AS techStack FROM projects WHERE id = ? AND deleted = 0`
    )
    const stmtLatestDigest = sqlite.prepare(
      `SELECT id, summary, recent, todos, decisions, model, created_at
         FROM project_digests
        WHERE project_id = ? AND deleted = 0
        ORDER BY created_at DESC, id DESC LIMIT 1`
    )
    const loadLatestDigest = (projectId: number): {
      id: number
      summary: string
      recent: string
      todos: string
      decisions: string
      model: string
      created_at: number
    } | undefined => {
      try {
        return stmtLatestDigest.get(projectId) as ReturnType<typeof loadLatestDigest>
      } catch {
        try {
          const row = sqlite
            .prepare(
              `SELECT id, summary, todos, decisions, model, created_at
                 FROM project_digests WHERE project_id = ? AND deleted = 0
                 ORDER BY created_at DESC, id DESC LIMIT 1`
            )
            .get(projectId) as Record<string, unknown> | undefined
          return row ? ({ ...row, recent: '' } as ReturnType<typeof loadLatestDigest>) : undefined
        } catch {
          return undefined
        }
      }
    }

    /** 当最新 digest 是 rules 降级版(只有标题无对话正文)时,抽最近 10 场主会话的首尾对话作整理素材 */
    const loadRecentSessionSnippets = (projectId: number, sinceMs: number | null): string[] => {
      const sinceSec = sinceMs ? Math.floor(sinceMs / 1000) : 0
      const sessions = sqlite
        .prepare(
          `SELECT id, title, summary FROM sessions
            WHERE project_id = ? AND deleted = 0 AND is_subagent = 0
              AND COALESCE(last_message_at, started_at, updated_at / 1000) >= ?
            ORDER BY COALESCE(last_message_at, started_at, 0) DESC, id DESC LIMIT 10`
        )
        .all(projectId, sinceSec) as Array<{ id: number; title: string | null; summary: string | null }>
      const snippets: string[] = []
      const stmtMsgs = sqlite.prepare(
        `SELECT role, content FROM session_messages
          WHERE session_id = ? AND deleted = 0 AND role IN ('user', 'assistant')
          ORDER BY seq ASC LIMIT 40`
      )
      for (const s of sessions) {
        const msgs = stmtMsgs.all(s.id) as Array<{ role: 'user' | 'assistant'; content: string }>
        const firstUser = firstRealUserMessage(msgs)
        const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant')?.content
        const pieces = [
          `会话#${s.id}「${s.title ?? '无标题'}」`,
          firstUser ? `诉求: ${firstUser.replace(/\s+/g, ' ').trim().slice(0, 140)}` : '',
          lastAssistant ? `结论: ${lastAssistant.replace(/\s+/g, ' ').trim().slice(0, 160)}` : ''
        ].filter(Boolean)
        if (pieces.length > 1) snippets.push(pieces.join(' | '))
      }
      return snippets
    }

    const stmtState = sqlite.prepare(`SELECT * FROM memory_curation_state WHERE project_id = ?`)
    const stmtUpsertState = sqlite.prepare(
      `INSERT INTO memory_curation_state (project_id, last_digest_id, last_run_at, last_error, status, updated_at)
       VALUES (@project_id, @last_digest_id, @last_run_at, @last_error, @status, @updated_at)
       ON CONFLICT(project_id) DO UPDATE SET
         last_digest_id = excluded.last_digest_id,
         last_run_at = excluded.last_run_at,
         last_error = excluded.last_error,
         status = excluded.status,
         updated_at = excluded.updated_at`
    )
    const tierCols = hasTier ? 'tier, topic_key,' : `'recall' AS tier, NULL AS topic_key,`
    const stmtProjectMemories = sqlite.prepare(
      `SELECT id, kind, content, locked, ${tierCols} confidence, updated_at, access_count, last_access_at
         FROM memories
        WHERE deleted = 0 AND status = 'active' AND scope = 'project' AND project_id = ?
        ORDER BY CASE WHEN ${hasTier ? "tier = 'core'" : '1=1'} THEN 0 ELSE 1 END,
                 kind, updated_at DESC LIMIT 120`
    )
    const stmtGlobalMemories = sqlite.prepare(
      `SELECT id, kind, content, locked, ${tierCols} confidence, updated_at, access_count, last_access_at
         FROM memories
        WHERE deleted = 0 AND status = 'active' AND scope = 'global'
        ORDER BY CASE WHEN ${hasTier ? "tier = 'core'" : '1=1'} THEN 0 ELSE 1 END,
                 kind, updated_at DESC LIMIT 80`
    )
    const stmtAllProjectMemories = sqlite.prepare(
      `SELECT m.id, m.kind, m.content, m.locked, ${hasTier ? 'm.tier, m.topic_key,' : `'recall' AS tier, NULL AS topic_key,`}
              m.confidence, m.updated_at, m.access_count, m.last_access_at, p.name AS projectName
         FROM memories m
         JOIN projects p ON p.id = m.project_id
        WHERE m.deleted = 0 AND m.status = 'active' AND m.scope = 'project'
        ORDER BY CASE WHEN ${hasTier ? "m.tier = 'core'" : '1=1'} THEN 0 ELSE 1 END,
                 m.updated_at DESC LIMIT 200`
    )
    const stmtProjectsWithDigest = sqlite.prepare(
      `SELECT p.id, p.name,
              (SELECT d.id FROM project_digests d
                WHERE d.project_id = p.id AND d.deleted = 0
                ORDER BY d.created_at DESC, d.id DESC LIMIT 1) AS digestId
         FROM projects p
        WHERE p.deleted = 0
          AND EXISTS (SELECT 1 FROM project_digests d WHERE d.project_id = p.id AND d.deleted = 0)
        ORDER BY p.name`
    )
    const stmtProjectMemoryCount = sqlite.prepare(
      `SELECT COUNT(*) AS n FROM memories
        WHERE deleted = 0 AND status = 'active' AND scope = 'project' AND project_id = ?`
    )
    const STARTUP_HOT_GRACE_SEC = 600
    const stmtProjectHot = sqlite.prepare(
      `SELECT 1 AS x FROM sessions
        WHERE deleted = 0 AND project_id = ? AND is_subagent = 0
          AND COALESCE(last_message_at, started_at) > ? LIMIT 1`
    )
    const stmtGlobalMemoryCount = sqlite.prepare(
      `SELECT COUNT(*) AS n FROM memories WHERE deleted = 0 AND status = 'active' AND scope = 'global'`
    )

    const hasDigestTable = (): boolean => {
      try {
        sqlite.prepare('SELECT 1 FROM project_digests LIMIT 1').get()
        return true
      } catch {
        return false
      }
    }

    const getState = (projectId: number): CurationState | undefined =>
      stmtState.get(projectId) as CurationState | undefined

    const setState = (
      projectId: number,
      patch: Partial<CurationState> & { status: string }
    ): void => {
      if (!sqlite.open) return
      const prev = getState(projectId)
      stmtUpsertState.run({
        project_id: projectId,
        last_digest_id: patch.last_digest_id ?? prev?.last_digest_id ?? null,
        last_run_at: patch.last_run_at ?? prev?.last_run_at ?? null,
        last_error: patch.last_error !== undefined ? patch.last_error : (prev?.last_error ?? null),
        status: patch.status,
        updated_at: Date.now()
      })
    }

    const notify = (): void => {
      ctx.events.emit('memories:changed')
      ctx.events.emit('sessions:changed')
    }

    const running = new Set<number>()
    const queued = new Set<number>()
    let chain: Promise<unknown> = Promise.resolve()
    const enqueue = (
      projectId: number,
      opts: { manual?: boolean; force?: boolean; digestManual?: boolean } = {}
    ): void => {
      if (stopped || running.has(projectId) || queued.has(projectId)) return
      queued.add(projectId)
      chain = chain
        .then(() => {
          queued.delete(projectId)
          if (stopped || !sqlite.open) return
          return projectId === GLOBAL_STATE_ID ? curateGlobal(opts) : curateProject(projectId, opts)
        })
        .catch((err) => {
          queued.delete(projectId)
          ctx.log.warn('memory-curator queue error:', err)
        })
    }

    const curateProject = async (
      projectId: number,
      opts: { manual?: boolean; force?: boolean; digestManual?: boolean } = {}
    ): Promise<{ ok: boolean; message: string }> => {
      if (stopped || !sqlite.open) return { ok: false, message: '插件已停止' }
      if (!opts.manual && !enabled()) return { ok: false, message: '记忆自动整理未开启' }
      if (!opts.manual && !opts.digestManual && !(await isDigestEnabled())) {
        return { ok: false, message: '项目总结未开启' }
      }
      if (running.has(projectId)) return { ok: false, message: '该项目正在整理中' }
      const refine = tryUseRefine()
      if (!refine?.available()) return { ok: false, message: 'LLM 未配置或不可用' }
      const project = stmtProject.get(projectId) as ProjectInput | undefined
      if (!project) return { ok: false, message: '项目不存在' }
      const digest = loadLatestDigest(projectId)
      if (!digest) return { ok: false, message: '该项目还没有总结' }
      const prevState = getState(projectId)
      if (!opts.force && prevState?.last_digest_id === digest.id) {
        return { ok: true, message: '这份总结已整理过' }
      }

      // If the latest digest fell back to rules (titles only), enrich prompt with real recent session snippets
      const isRulesDigest = !String(digest.model ?? '').startsWith('llm:')
      const recentSnippets = isRulesDigest
        ? loadRecentSessionSnippets(projectId, prevState?.last_run_at ?? null)
        : []
      if (isRulesDigest && recentSnippets.length === 0 && !opts.manual) {
        return { ok: true, message: '最新总结为规则降级版且无新会话正文,暂跳过自动整理' }
      }

      running.add(projectId)
      setState(projectId, { status: 'running' })
      try {
        const projectMemories = stmtProjectMemories.all(projectId) as CuratorMemoryRow[]
        const globalMemories = stmtGlobalMemories.all() as CuratorMemoryRow[]
        const prompt = buildProjectCurationPrompt({
          project,
          digest: {
            id: digest.id,
            summary: digest.summary,
            recent: digest.recent ?? '',
            todos: safeArray<{ content: string; status?: string }>(digest.todos),
            decisions: safeArray<string>(digest.decisions),
            createdAt: digest.created_at,
            model: digest.model
          },
          projectMemories,
          globalMemories,
          recentSnippets
        })
        const allowed = new Set(projectMemories.map((r) => r.id))
        const ops = await requestOps(refine, prompt, projectSystemPrompt(), 5000, 'project', (t) =>
          parseProjectOpsDetailed(t, allowed)
        )
        if (stopped || !sqlite.open) return { ok: false, message: '插件已停止' }
        if (ops.length === 0) {
          setState(projectId, {
            status: 'idle',
            last_digest_id: digest.id,
            last_run_at: Date.now(),
            last_error: null
          })
          maybeGlobal()
          return { ok: true, message: '没有需要变更的记忆' }
        }
        const res = applyCuration(sqlite, {
          deviceId,
          scope: 'project',
          projectId,
          ops,
          cap: maxProject(),
          digestId: digest.id,
          model: refine.describe?.() ?? 'llm'
        })
        setState(projectId, {
          status: 'idle',
          last_digest_id: digest.id,
          last_run_at: Date.now(),
          last_error: null
        })
        if (res.added + res.updated + res.retired > 0) {
          notify()
        }
        ctx.log.info(
          `memory curated: ${project.name} +${res.added} ~${res.updated} -${res.retired} (skip ${res.skipped}, batch=${res.batchId ?? 'none'})`
        )
        maybeGlobal()
        return {
          ok: true,
          message: `记忆已整理:新增 ${res.added}、更新 ${res.updated}、归档 ${res.retired}${res.batchId ? ` (批次 #${res.batchId},可撤销)` : ''}`
        }
      } catch (err) {
        const message = String(err instanceof Error ? err.message : err)
        setState(projectId, { status: 'idle', last_error: message })
        ctx.log.warn(`memory curation failed for project ${projectId}:`, err)
        return { ok: false, message: `整理失败: ${message}` }
      } finally {
        running.delete(projectId)
      }
    }

    const curateGlobal = async (
      opts: { manual?: boolean; force?: boolean } = {}
    ): Promise<{ ok: boolean; message: string }> => {
      if (stopped || !sqlite.open) return { ok: false, message: '插件已停止' }
      if (!opts.manual && !enabled()) return { ok: false, message: '记忆自动整理未开启' }
      if (running.has(GLOBAL_STATE_ID)) return { ok: false, message: '全局整理进行中' }
      const refine = tryUseRefine()
      if (!refine?.available()) return { ok: false, message: 'LLM 未配置或不可用' }
      const prev = getState(GLOBAL_STATE_ID)
      const everyMs = globalEveryHours() * 3_600_000
      if (!opts.manual && !opts.force && prev?.last_run_at && Date.now() - prev.last_run_at < everyMs) {
        return { ok: true, message: '全局记忆尚未到刷新时间' }
      }
      const projectMemories = stmtAllProjectMemories.all() as Array<CuratorMemoryRow & { projectName: string }>
      if (projectMemories.length === 0) return { ok: true, message: '还没有项目记忆可汇总' }
      const globalMemories = stmtGlobalMemories.all() as CuratorMemoryRow[]
      running.add(GLOBAL_STATE_ID)
      setState(GLOBAL_STATE_ID, { status: 'running' })
      try {
        const prompt = buildGlobalCurationPrompt({ projectMemories, globalMemories })
        const allowed = new Set(globalMemories.map((r) => r.id))
        const ops = await requestOps(refine, prompt, globalSystemPrompt(), 3500, 'global', (t) =>
          parseGlobalOpsDetailed(t, allowed)
        )
        if (stopped || !sqlite.open) return { ok: false, message: '插件已停止' }
        if (ops.length === 0) {
          setState(GLOBAL_STATE_ID, { status: 'idle', last_run_at: Date.now(), last_error: null })
          return { ok: true, message: '没有需要变更的全局记忆' }
        }
        const res = applyCuration(sqlite, {
          deviceId,
          scope: 'global',
          projectId: null,
          ops,
          cap: maxGlobal(),
          model: refine.describe?.() ?? 'llm'
        })
        setState(GLOBAL_STATE_ID, { status: 'idle', last_run_at: Date.now(), last_error: null })
        if (res.added + res.updated + res.retired > 0) notify()
        ctx.log.info(
          `global memory curated: +${res.added} ~${res.updated} -${res.retired} (skip ${res.skipped}, batch=${res.batchId ?? 'none'})`
        )
        return {
          ok: true,
          message: `全局记忆已整理:新增 ${res.added}、更新 ${res.updated}、归档 ${res.retired}${res.batchId ? ` (批次 #${res.batchId},可撤销)` : ''}`
        }
      } catch (err) {
        const message = String(err instanceof Error ? err.message : err)
        setState(GLOBAL_STATE_ID, { status: 'idle', last_error: message })
        ctx.log.warn('global memory curation failed:', err)
        return { ok: false, message: `全局整理失败: ${message}` }
      } finally {
        running.delete(GLOBAL_STATE_ID)
      }
    }

    const maybeGlobal = (): void => {
      if (stopped || !enabled()) return
      const prev = getState(GLOBAL_STATE_ID)
      const everyMs = globalEveryHours() * 3_600_000
      if (!prev?.last_run_at || Date.now() - prev.last_run_at >= everyMs) enqueue(GLOBAL_STATE_ID)
    }

    ctx.events.on('digest:completed', (...args: unknown[]) => {
      const payload = (args[0] ?? {}) as { projectId?: number; digestId?: number; manual?: boolean }
      if (!payload.projectId || ctx.headless || !enabled() || stopped) return
      enqueue(payload.projectId, { digestManual: payload.manual === true })
    })

    startupTimer = setTimeout(async () => {
      if (stopped || ctx.headless || !enabled() || !hasDigestTable() || !(await isDigestEnabled())) return
      for (const row of stmtProjectsWithDigest.all() as Array<{ id: number; digestId: number | null }>) {
        if (!row.digestId) continue
        const hot = stmtProjectHot.get(row.id, Math.floor(Date.now() / 1000) - STARTUP_HOT_GRACE_SEC)
        if (hot) continue
        const st = getState(row.id)
        if (st?.last_digest_id !== row.digestId || st?.last_error) {
          enqueue(row.id, { force: st?.last_digest_id === row.digestId })
        }
      }
      maybeGlobal()
    }, 5 * 60_000)
    startupTimer.unref?.()

    ctx.ipc.handle('status', async () => {
      if (!hasDigestTable()) {
        return {
          enabled: enabled(),
          llmReady: Boolean(tryUseRefine()?.available()),
          digestEnabled: await isDigestEnabled(),
          maxProject: maxProject(),
          maxGlobal: maxGlobal(),
          globalEveryHours: globalEveryHours(),
          projects: [],
          global: { lastRunAt: null, lastError: null, status: 'idle', memoryCount: 0 }
        }
      }
      const projects = (stmtProjectsWithDigest.all() as Array<{
        id: number
        name: string
        digestId: number | null
      }>).map((p) => {
        const st = getState(p.id)
        const count = (stmtProjectMemoryCount.get(p.id) as { n: number }).n
        return {
          projectId: p.id,
          name: p.name,
          digestId: p.digestId,
          lastRunAt: st?.last_run_at ?? null,
          lastError: st?.last_error ?? null,
          status: running.has(p.id) ? 'running' : (st?.status ?? 'idle'),
          memoryCount: count,
          curated: st?.last_digest_id != null && st?.last_digest_id === p.digestId
        }
      })
      const gs = getState(GLOBAL_STATE_ID)
      return {
        enabled: enabled(),
        llmReady: Boolean(tryUseRefine()?.available()),
        digestEnabled: await isDigestEnabled(),
        maxProject: maxProject(),
        maxGlobal: maxGlobal(),
        globalEveryHours: globalEveryHours(),
        projects,
        global: {
          lastRunAt: gs?.last_run_at ?? null,
          lastError: gs?.last_error ?? null,
          status: running.has(GLOBAL_STATE_ID) ? 'running' : (gs?.status ?? 'idle'),
          memoryCount: (stmtGlobalMemoryCount.get() as { n: number }).n
        }
      }
    })

    ctx.ipc.handle('runNow', (payload) => {
      const projectId = Number(((payload ?? {}) as { projectId?: number }).projectId)
      if (!Number.isFinite(projectId) || projectId <= 0) throw new Error('runNow requires {projectId}')
      const busy = running.has(projectId) || queued.has(projectId)
      if (!busy) enqueue(projectId, { manual: true, force: true })
      return { ok: true, queued: !busy }
    })

    ctx.ipc.handle('runAll', () => {
      let count = 0
      for (const row of stmtProjectsWithDigest.all() as Array<{ id: number; digestId: number | null }>) {
        if (!row.digestId) continue
        const st = getState(row.id)
        const needsRetry = st?.last_digest_id !== row.digestId || Boolean(st?.last_error)
        if (needsRetry && !running.has(row.id) && !queued.has(row.id)) {
          enqueue(row.id, { manual: true, force: st?.last_digest_id === row.digestId })
          count++
        }
      }
      return { ok: true, queued: count }
    })

    ctx.ipc.handle('runGlobal', () => {
      const busy = running.has(GLOBAL_STATE_ID) || queued.has(GLOBAL_STATE_ID)
      if (!busy) enqueue(GLOBAL_STATE_ID, { manual: true, force: true })
      return { ok: true, queued: !busy }
    })

    ctx.ipc.handle('batches', (payload) => {
      if (!hasBatchTables) return []
      const { projectId, limit = 20 } = (payload ?? {}) as { projectId?: number | null; limit?: number }
      const cap = Math.min(Math.max(Math.trunc(Number(limit) || 20), 1), 100)
      const where: string[] = []
      const params: Array<number> = []
      if (typeof projectId === 'number' && projectId > 0) {
        where.push('b.project_id = ?')
        params.push(projectId)
      }
      const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
      return sqlite
        .prepare(
          `SELECT b.id, b.scope, b.project_id AS projectId, p.name AS projectName,
                  b.model, b.added, b.updated, b.archived, b.reverted_at AS revertedAt,
                  b.created_at AS createdAt
             FROM memory_curation_batches b
             LEFT JOIN projects p ON p.id = b.project_id
            ${whereSql}
            ORDER BY b.created_at DESC, b.id DESC
            LIMIT ?`
        )
        .all(...params, cap)
    })

    ctx.ipc.handle('undoBatch', (payload) => {
      const batchId = Number(((payload ?? {}) as { batchId?: number }).batchId)
      if (!Number.isFinite(batchId) || Math.trunc(batchId) <= 0) {
        throw new Error('undoBatch requires valid batchId')
      }
      const res = undoCurationBatch(sqlite, Math.trunc(batchId))
      if (res.ok && res.restored > 0) notify()
      return res
    })

    plugin.stop = () => {
      stopped = true
      if (startupTimer) {
        clearTimeout(startupTimer)
        startupTimer = null
      }
    }
  }
}

function safeArray<T>(json: string | null | undefined): T[] {
  if (!json) return []
  try {
    const v = JSON.parse(json) as unknown
    return Array.isArray(v) ? (v as T[]) : []
  } catch {
    return []
  }
}

export default plugin
