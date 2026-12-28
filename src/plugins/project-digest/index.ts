import fs from 'node:fs'
import path from 'node:path'
import type { MemorySQLPlugin } from '../../main/core/plugin-host'
import { redact } from '../../main/core/redact'
import { isHarnessNoiseUserMessage } from '../../shared/harness-noise'
import {
  describeProjectMatch,
  matchProjects,
  type ProjectCandidate
} from '../../shared/project-match'
import { DIGEST_MIGRATIONS } from './migrations'
import {
  buildDigestMd,
  buildDigestMcpText,
  buildDigestPrompt,
  buildDigestSystemPrompt,
  buildRulesDigest,
  digestLevelFor,
  digestCutoffSec,
  DIGEST_MAX_ROUNDS_PER_TRIGGER,
  DIGEST_MAX_SESSIONS_PER_RUN,
  parseDigestResponse,
  shouldRunCatchup,
  type DigestLevelSpec,
  type DigestResult,
  type DigestSessionInput,
  type DigestTodo
} from './digest'

/**
 * Project Digest —— hindsight 式项目滚动总结:
 * 每个项目把「上次总结之后的新会话」滚动总结成 摘要+待办+决策,产物进
 * project_digests 表(权威)与 vault/digest/*.md(人读);agent 用
 * memory_get_project_digest 读这一份代替翻大量会话。
 *
 * 隐私总开关 `project-digest:enabled` 默认关闭 —— 开启前不挂任何自动触发、
 * 不外发任何数据。开启后:LLM 引擎可用 → LLM 总结(素材先 redact 脱敏);
 * 不可用 → 规则式本地总结(零外发)。手动触发(立即总结按钮 / --digest CLI)
 * 视为显式用户意图,不受开关拦截。
 */
const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i

export function safeVaultFileStem(name: string): string {
  const stem = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 60).replace(/[. ]+$/, '') || 'project'
  return WIN_RESERVED.test(stem) ? `_${stem}` : stem
}

const cleanups = new Set<() => void>()

const plugin: MemorySQLPlugin = {
  manifest: {
    id: 'project-digest',
    name: 'Project Digest (rolling summary)',
    version: '0.1.0',
    requires: ['core-schema']
  },

  init(ctx) {
    ctx.db.migrate(DIGEST_MIGRATIONS)
    const sqlite = ctx.db.sqlite
    // 上次进程退出/崩溃遗留的 running 状态重置回 idle
    sqlite.prepare("UPDATE project_digest_state SET status = 'idle' WHERE status = 'running'").run()
    let stopped = false
    const deviceId = (() => {
      try {
        return ctx.services.use<{ get(): string }>('device-id').get()
      } catch {
        return 'local'
      }
    })()
    const enabled = (): boolean => ctx.settings.get<boolean>('enabled', false)
    const quietMinutes = (): number => Math.max(1, Number(ctx.settings.get<number>('quietMinutes', 30)) || 30)

    // ---- statements -------------------------------------------------------
    const stmtProject = sqlite.prepare('SELECT id, name FROM projects WHERE id = ? AND deleted = 0')
    const stmtState = sqlite.prepare('SELECT * FROM project_digest_state WHERE project_id = ?')
    const stmtUpsertState = sqlite.prepare(`
      INSERT INTO project_digest_state (project_id, status, last_digest_at, last_covered_ts, last_covered_id, last_error, updated_at)
      VALUES (@project_id, @status, @last_digest_at, @last_covered_ts, @last_covered_id, @last_error, @updated_at)
      ON CONFLICT(project_id) DO UPDATE SET
        status = excluded.status,
        last_digest_at = COALESCE(excluded.last_digest_at, project_digest_state.last_digest_at),
        last_covered_ts = COALESCE(excluded.last_covered_ts, project_digest_state.last_covered_ts),
        last_covered_id = COALESCE(excluded.last_covered_id, project_digest_state.last_covered_id),
        last_error = excluded.last_error,
        updated_at = excluded.updated_at
    `)
    const stmtLatestDigest = sqlite.prepare(`
      SELECT * FROM project_digests WHERE project_id = ? AND deleted = 0
      ORDER BY created_at DESC, id DESC LIMIT 1
    `)
    /** 该项目历史上已覆盖的会话总数(用于选详略档位:必须按累计规模,不能按本批)。 */
    const stmtCoveredCount = sqlite.prepare(`
      SELECT COALESCE(SUM(sessions_covered), 0) AS n
      FROM project_digests WHERE project_id = ? AND deleted = 0
    `)
    const stmtInsertDigest = sqlite.prepare(`
      INSERT INTO project_digests
        (project_id, period_start, period_end, summary, recent, per_session, todos, decisions, model, sessions_covered,
         created_at, updated_at, device_id)
      VALUES (@project_id, @period_start, @period_end, @summary, @recent, @per_session, @todos, @decisions, @model, @sessions_covered,
              @created_at, @updated_at, @device_id)
    `)
    // 会话素材的公共 SELECT。两条时间约束:
    //   > coveredBefore  —— 只看上次总结之后的部分
    //   <= cutoffSec     —— **不总结仍在写入的会话**。否则一次总结的消化循环
    //                       会把同一场进行中的对话一轮轮重读(实测 8 轮 × 45s,
    //                       用户看到的就是「一聊天就开始总结」)
    const SESSION_SELECT = `
      SELECT s.id, s.agent_type AS agentType, s.title, s.summary,
             s.message_count AS messageCount, s.tool_call_count AS toolCallCount,
             COALESCE(s.last_message_at, s.started_at) AS ts,
             (SELECT m.content FROM session_messages m WHERE m.session_id = s.id AND m.role = 'user' AND m.deleted = 0 ORDER BY m.seq LIMIT 1) AS firstUser,
             (SELECT m.content FROM session_messages m WHERE m.session_id = s.id AND m.role = 'assistant' AND m.deleted = 0 ORDER BY m.seq DESC LIMIT 1) AS lastAssistant
      FROM sessions s
      WHERE s.deleted = 0 AND s.project_id = ?
        -- 子代理会话不进总结素材:它们是父会话的内部过程,数量和体量都会
        -- 把真正的项目进展挤掉(真机 100 条 zcode 里 37 条是子代理)
        AND s.is_subagent = 0
        AND COALESCE(s.last_message_at, s.started_at) IS NOT NULL
        -- 水位比较带 id 兜底:ts 是秒级,同一秒的多个会话不能因为 LIMIT 截断
        -- 而永远落在水位之外(只写 > 会让它们既不进下一批、也不计「未覆盖」)
        AND (COALESCE(s.last_message_at, s.started_at) > ?
             OR (COALESCE(s.last_message_at, s.started_at) = ? AND s.id > ?))
        AND COALESCE(s.last_message_at, s.started_at) <= ?
    `
    const stmtSessions = sqlite.prepare(
      `${SESSION_SELECT} ORDER BY ts ASC, s.id ASC LIMIT ${DIGEST_MAX_SESSIONS_PER_RUN}`
    )
    // 同一轮触发里已经消化过的会话不再回读(即使期间又追加了新消息)——
    // 多轮循环只负责「消化更多不同会话」,不追着活会话跑。
    const stmtSessionsExcluding = new Map<number, { all: (...params: unknown[]) => unknown[] }>()
    // 首条 user 是 harness 注入(# Environment 等,见 shared/harness-noise.ts)时,
    // 往后多看几条找真实输入;全噪声就留空 —— 「用户: # Environment…」比缺失更误导
    const stmtFirstUserCandidates = sqlite.prepare(
      'SELECT content FROM session_messages WHERE session_id = ? AND role = ? AND deleted = 0 ORDER BY seq LIMIT 12'
    )
    const fixFirstUser = (sessions: DigestSessionInput[]): void => {
      for (const s of sessions) {
        if (s.firstUser && !isHarnessNoiseUserMessage(s.firstUser)) continue
        const cands = stmtFirstUserCandidates.all(s.id, 'user') as Array<{ content: string }>
        const hit = cands.find((c) => !isHarnessNoiseUserMessage(c.content))
        s.firstUser = hit?.content ?? null
      }
    }
    const loadSessions = (
      projectId: number,
      coveredBefore: number,
      coveredBeforeId: number,
      cutoffSec: number,
      exclude: number[]
    ): DigestSessionInput[] => {
      if (exclude.length === 0) {
        const rows = stmtSessions.all(projectId, coveredBefore, coveredBefore, coveredBeforeId, cutoffSec) as DigestSessionInput[]
        fixFirstUser(rows)
        return rows
      }
      let stmt = stmtSessionsExcluding.get(exclude.length)
      if (!stmt) {
        stmt = sqlite.prepare(
          `${SESSION_SELECT} AND s.id NOT IN (${exclude.map(() => '?').join(',')}) ORDER BY ts ASC, s.id ASC LIMIT ${DIGEST_MAX_SESSIONS_PER_RUN}`
        ) as unknown as { all: (...params: unknown[]) => unknown[] }
        stmtSessionsExcluding.set(exclude.length, stmt)
      }
      const rows = stmt.all(projectId, coveredBefore, coveredBefore, coveredBeforeId, cutoffSec, ...exclude) as DigestSessionInput[]
      fixFirstUser(rows)
      return rows
    }
    const hasHandoffs = Boolean(
      sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_handoffs'").get()
    )
    const hasMemTier = (sqlite.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>).some(
      (c) => c.name === 'tier'
    )
    const stmtPendingProgress = hasHandoffs
      ? sqlite.prepare(`
          SELECT ('[交接] 完成: ' || done
                  || CASE WHEN next_steps IS NOT NULL AND next_steps != '' THEN ' | 下一步: ' || next_steps ELSE '' END
                  || CASE WHEN blockers IS NOT NULL AND blockers != '' THEN ' | 问题: ' || blockers ELSE '' END) AS content
          FROM project_handoffs
          WHERE deleted = 0 AND project_id = ? AND created_at >= ?
          ORDER BY created_at DESC, id DESC LIMIT 8
        `)
      : sqlite.prepare(`
          SELECT content FROM memories
          WHERE status = 'candidate' AND deleted = 0 AND source LIKE 'agent:mcp:log_progress%'
            AND project_id = ?
          ORDER BY updated_at DESC LIMIT 8
        `)
    const stmtInsertCandidate = hasMemTier
      ? sqlite.prepare(`
          INSERT INTO memories (kind, content, source, updated_at, device_id, status, tier, project_id, scope)
          VALUES (?, ?, ?, ?, ?, 'active', 'recall', ?, 'project')
        `)
      : sqlite.prepare(`
          INSERT INTO memories (kind, content, source, updated_at, device_id, status, project_id, scope)
          VALUES (?, ?, ?, ?, ?, 'candidate', ?, 'project')
        `)
    const stmtCandidateDup = sqlite.prepare(
      `SELECT 1 FROM memories WHERE deleted = 0 AND status != 'retired' AND project_id = ? AND content = ?`
    )
    const stmtProjectsWithSessions = sqlite.prepare(`
      SELECT p.id FROM projects p
      WHERE p.deleted = 0 AND EXISTS (
        SELECT 1 FROM sessions s WHERE s.deleted = 0 AND s.is_subagent = 0 AND s.project_id = p.id
      )
    `)
    const stmtActiveProject = sqlite.prepare(`
      SELECT p.id, p.name FROM projects p
      JOIN sessions s ON s.project_id = p.id AND s.deleted = 0 AND s.is_subagent = 0
      WHERE p.deleted = 0
      ORDER BY COALESCE(s.last_message_at, s.started_at) DESC LIMIT 1
    `)
    // 项目解析口径与 core-schema 完全一致(shared/project-match.ts):
    // 精确同名合并 → 路径段匹配 → 子串兜底只取最近活跃的一个。
    // 2026-11-23 #574:子串曾把 new-chat 与 new-chat-7 合并,agent 因此串项目。
    const stmtAllProjects = sqlite.prepare(
      `SELECT p.id, p.name, p.path,
              MAX(p.updated_at, COALESCE((
                SELECT MAX(COALESCE(s.last_message_at, s.started_at) * 1000)
                FROM sessions s
                WHERE s.project_id = p.id AND s.deleted = 0 AND s.is_subagent = 0
              ), 0)) AS activity
         FROM projects p WHERE p.deleted = 0`
    )

    // ---- llm-refine(懒取:summarizer-llm 被停用时消化成规则模式,不炸) ---
    interface RefineService {
      available(): boolean
      refine(prompt: string, opts?: { system?: string; maxTokens?: number; timeoutMs?: number }): Promise<string>
      describe?(): string
    }
    const tryUseRefine = (): RefineService | null => {
      try {
        return ctx.services.use<RefineService>('llm-refine')
      } catch {
        return null
      }
    }

    // ---- 运行核心 ----------------------------------------------------------
    const running = new Set<number>()
    const queued = new Map<number, boolean>()
    const notify = (projectId: number): void => {
      ctx.events.emit('digest:changed', { projectId })
    }

    const setState = (
      projectId: number,
      patch: {
        status: string
        last_digest_at?: number | null
        last_covered_ts?: number | null
        last_covered_id?: number | null
        last_error?: string | null
      }
    ): void => {
      if (!sqlite.open) return
      stmtUpsertState.run({
        project_id: projectId,
        status: patch.status,
        last_digest_at: patch.last_digest_at ?? null,
        last_covered_ts: patch.last_covered_ts ?? null,
        last_covered_id: patch.last_covered_id ?? null,
        last_error: patch.last_error ?? null,
        updated_at: Date.now()
      })
    }

    const writeVaultMd = (projectName: string, result: DigestResult, meta: Parameters<typeof buildDigestMd>[1]): void => {
      try {
        const safe = safeVaultFileStem(projectName)
        const dir = path.join(ctx.env.vaultDir, 'digest')
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(path.join(dir, `${safe}.md`), buildDigestMd(result, meta), 'utf-8')
      } catch (err) {
        ctx.log.warn('failed to write digest vault markdown:', err)
      }
    }

    const runDigest = async (
      projectId: number,
      opts: { manual?: boolean } = {}
    ): Promise<{ ok: boolean; message: string }> => {
      if (!opts.manual && !enabled()) return { ok: false, message: '项目总结未开启' }
      if (running.has(projectId)) return { ok: false, message: '该项目正在总结中' }
      const project = stmtProject.get(projectId) as { id: number; name: string } | undefined
      if (!project) return { ok: false, message: '项目不存在' }
      running.add(projectId)
      setState(projectId, { status: 'running' })
      notify(projectId)
      try {
        // 消化循环:一次触发连续消化多批(每批 ≤ DIGEST_MAX_SESSIONS_PER_RUN),
        // 直到清空未覆盖会话或达轮数上限 —— 首次总结即"读完项目全部会话",
        // 并把最后一批的末尾时间记为覆盖水位(last_covered_ts)。
        const refine = tryUseRefine()
        let coveredTotal = 0
        let lastModel = 'rules'
        let llmError: string | null = null
        let llmBroken = false
        let rounds = 0
        let lastDigestId = 0
        let lastCreatedAt =
          (stmtLatestDigest.get(projectId) as { created_at?: number } | undefined)?.created_at ?? 0
        let recentCarry = ''
        const processed = new Set<number>()
        // 自动总结只消化「安静了至少 quietMinutes」的会话;手动触发给 2 分钟宽限,
        // 避免把用户正在说话的那一场也总结进去(它也还会继续变)。
        const cutoffSec = digestCutoffSec({ manual: opts.manual, quietMinutes: quietMinutes() })
        for (; rounds < DIGEST_MAX_ROUNDS_PER_TRIGGER; rounds++) {
          if (stopped || !sqlite.open) break
          const state = stmtState.get(projectId) as
            | { last_digest_at: number | null; last_covered_ts: number | null; last_covered_id: number | null }
            | undefined
          const coveredBefore = state?.last_covered_ts ?? 0
          const coveredBeforeId = state?.last_covered_id ?? 0
          const sessions = loadSessions(projectId, coveredBefore, coveredBeforeId, cutoffSec, [...processed])
          if (sessions.length === 0) break
          for (const s of sessions) processed.add(s.id)
          const prevRow = stmtLatestDigest.get(projectId) as
            | { summary: string; todos: string }
            | undefined
          const prev =
            prevRow != null
              ? { summary: prevRow.summary, todos: JSON.parse(prevRow.todos || '[]') as DigestTodo[] }
              : null

          const prompt = buildDigestPrompt(project.name, sessions, prev)
          // 详略随**累计**会话数与上下文量分档(用户 2026-10-26 要求):会话越多/越长,
          // 总结越详细。必须用历史累计 + 本批,而不是本批 sessions.length ——
          // 用本批会让大项目在后续小批次里降档,把已写长的总结截短(见 digestLevelFor 注释)。
          const coveredBeforeTotal = (stmtCoveredCount.get(projectId) as { n: number } | undefined)?.n ?? 0
          const spec: DigestLevelSpec = digestLevelFor(
            coveredBeforeTotal + sessions.length,
            prompt.length,
            prev?.summary.length ?? 0
          )
          let result: DigestResult | null = null
          let model = 'rules'
          // 同一轮触发里 LLM 已经失败过就不再逐个批次重试:超时每次 120s,
          // 多轮会把「总结」拖成十几分钟(旧实现每轮都等满超时再回落规则)
          if (refine?.available() && !llmBroken) {
            try {
              const text = await refine.refine(prompt, {
                system: buildDigestSystemPrompt(spec),
                maxTokens: spec.maxTokens,
                // 大项目(8K tokens 档)在免费/本地模型上经常超过默认 45s
                timeoutMs: 120_000
              })
              const parsed = parseDigestResponse(text, spec)
              if (parsed) {
                result = parsed
                model = `llm:${refine.describe?.() ?? 'configured'}`
              } else {
                llmBroken = true
                llmError = 'LLM 返回无法解析为 JSON,已回落规则总结'
              }
            } catch (err) {
              llmBroken = true
              llmError = `LLM 调用失败: ${String(err instanceof Error ? err.message : err)}`
            }
          }
          if (stopped || !sqlite.open) break
          if (!result) {
            const progressRows = hasHandoffs
              ? (stmtPendingProgress.all(projectId, Date.now() - 7 * 86_400_000) as Array<{ content: string }>)
              : (stmtPendingProgress.all(projectId) as Array<{ content: string }>)
            result = buildRulesDigest(
              project.name,
              sessions,
              prev,
              progressRows.map((r) => r.content),
              llmBroken ? 'fallback' : 'unconfigured'
            )
          }

          const now = Math.max(Date.now(), lastCreatedAt + 1)
          lastCreatedAt = now
          const periodStart = coveredBefore > 0 ? coveredBefore : sessions[0].ts
          const periodEnd = sessions[sessions.length - 1].ts
          // 一次触发可能连续消化多轮;最新一行应保留最近几轮的「最近进展」,
          // 不能只留最后一轮(否则首次追赶 200 个会话时只剩最后 20 条)
          recentCarry = [result.recent, recentCarry]
            .filter((x) => x && x.trim())
            .join('\n\n')
            .slice(0, spec.recentCapChars)
          const inserted = stmtInsertDigest.run({
            project_id: projectId,
            period_start: periodStart,
            period_end: periodEnd,
            summary: result.summary,
            recent: recentCarry,
            per_session: JSON.stringify(result.perSession),
            todos: JSON.stringify(result.todos),
            decisions: JSON.stringify(result.decisions),
            model,
            sessions_covered: sessions.length,
            created_at: now,
            updated_at: now,
            device_id: deviceId
          })
          lastDigestId = Number(inserted.lastInsertRowid)
          // 总结附带的经验条目直接进入 L2 按需经验库(tier='recall',可搜但不抢核心首屏)
          const source = `project-digest:${projectId}`
          for (const c of result.candidates) {
            const content = redact(c.content.trim().slice(0, 1000))
            if (!content || stmtCandidateDup.get(projectId, content)) continue
            const kind = ['fact', 'preference', 'decision', 'pitfall'].includes(c.kind) ? c.kind : 'fact'
            stmtInsertCandidate.run(kind, content, source, now, deviceId, projectId)
          }
          // 每轮推进水位(而非只在整个触发结束):中途失败/退出也已消化完的部分不重复处理
          setState(projectId, {
            status: 'idle',
            last_digest_at: now,
            last_covered_ts: periodEnd,
            // 与 ts 一起记批末的会话 id:同秒的其余会话下一轮靠它继续被选中
            last_covered_id: sessions[sessions.length - 1].id,
            last_error: llmError
          })
          // 文件要与库里的行一致:recent 是**累积**的、覆盖条数是本触发累计,
          // 只传最后一轮的 result 会让 vault 里的「最近进展」只剩最后 20 条。
          writeVaultMd(project.name, { ...result, recent: recentCarry }, {
            projectName: project.name,
            periodStart,
            periodEnd,
            model,
            sessionsCovered: coveredTotal + sessions.length,
            generatedAt: new Date(now)
          })
          coveredTotal += sessions.length
          lastModel = model
        }

        if (coveredTotal === 0) {
          setState(projectId, { status: 'idle' })
          return { ok: true, message: '没有新会话需要总结' }
        }
        notify(projectId)
        // 一次性通知「本轮总结已完成」——memory-curator 据此整理项目记忆。
        // 不能每轮都发:多轮消化会触发多次 LLM 整理,成本与 churn 都翻倍。
        ctx.events.emit('digest:completed', {
          projectId,
          digestId: lastDigestId,
          sessionsCovered: coveredTotal,
          model: lastModel,
          manual: opts.manual === true
        })
        ctx.log.info(
          `digest ok: ${project.name} +${coveredTotal} sessions in ${rounds} round(s) (${lastModel})${llmError ? ` — ${llmError}` : ''}`
        )
        return {
          ok: true,
          message:
            rounds > 1
              ? `已总结 ${coveredTotal} 个会话(${rounds} 轮,${lastModel})`
              : `已总结 ${coveredTotal} 个会话(${lastModel})`
        }
      } catch (err) {
        setState(projectId, { status: 'idle', last_error: String(err instanceof Error ? err.message : err) })
        notify(projectId)
        ctx.log.error('digest failed:', err)
        return { ok: false, message: `总结失败: ${String(err instanceof Error ? err.message : err)}` }
      } finally {
        running.delete(projectId)
      }
    }

    // 串行队列:一次只总结一个项目,防并发把 LLM 配额和库写打满;
    // queued 防止连续点击把同一项目重复排进队列。
    let chain: Promise<unknown> = Promise.resolve()
    const enqueue = (projectId: number, opts: { manual?: boolean } = {}): boolean => {
      if (stopped || running.has(projectId)) return false
      if (queued.has(projectId)) {
        if (opts.manual) queued.set(projectId, true)
        return false
      }
      queued.set(projectId, opts.manual === true)
      chain = chain
        .then(async () => {
          const manual = queued.get(projectId) ?? false
          queued.delete(projectId)
          if (stopped || !sqlite.open) return
          await runDigest(projectId, { manual })
        })
        .catch(() => {})
      return true
    }

    // ---- 自动触发:安静期防抖(监听常挂,开火时才检查开关 —— 开关即时生效) --
    /**
     * 安静期的起算点是**会话最后一条消息**,不是入库事件时刻。
     *
     * 2026-11-23 实测:13:20/13:31 就安静下来的会话,批量入库到 13:41 才落地,
     * 按「入库时刻 + quietMinutes」排的闹钟在 15:42 才响 —— 恰好用户 15:43
     * 重新开口,观感就是「刚开始说话 / 刚入库就总结」。另外定时器会被同项目
     * 任何一次入库事件重置,子代理会话也在其中,实际触发时刻完全不可预测。
     *
     * 现在:按「项目内非子代理会话的最后活动 + quietMinutes」定点;到点再查一次,
     * 期间用户又开口就顺延 —— 总结只会在项目真正安静满 quietMinutes 后跑。
     */
    const stmtProjectLastActivity = sqlite.prepare(
      `SELECT MAX(COALESCE(last_message_at, started_at)) AS t FROM sessions
        WHERE deleted = 0 AND project_id = ? AND is_subagent = 0`
    )
    const projectLastActivity = (projectId: number): number | null =>
      (stmtProjectLastActivity.get(projectId) as { t: number | null } | undefined)?.t ?? null

    const quietTimers = new Map<number, NodeJS.Timeout>()
    const scheduleAfterQuiet = (projectId: number): void => {
      if (stopped || !sqlite.open) return
      const prev = quietTimers.get(projectId)
      if (prev) clearTimeout(prev)
      quietTimers.delete(projectId)
      const last = projectLastActivity(projectId)
      if (last == null) return // 没有可总结的会话
      const now = Date.now()
      // 已安静满期 → 5 秒后跑(合并同一批入库事件);否则等到「最后消息 + 安静期」
      const fireAt = Math.max(last * 1000 + quietMinutes() * 60_000, now + 5_000)
      const t = setTimeout(() => {
        quietTimers.delete(projectId)
        if (stopped || !sqlite.open || !enabled()) return
        // 到点复核:等待期间又聊起来了,把闹钟顺延到新的安静期,不在用户说话时插队
        const latest = projectLastActivity(projectId)
        if (latest != null && latest * 1000 + quietMinutes() * 60_000 > Date.now()) {
          scheduleAfterQuiet(projectId)
          return
        }
        enqueue(projectId)
      }, fireAt - now)
      t.unref?.()
      quietTimers.set(projectId, t)
    }

    ctx.events.on('ingest:result', (...args: unknown[]) => {
      // 无头命令与 GUI 并存时不排定时总结(见 PluginContext.headless)
      if (ctx.headless || !enabled()) return
      const sessionIds = (args[0] as number[] | undefined) ?? []
      if (sessionIds.length === 0) return
      const ph = sessionIds.map(() => '?').join(',')
      // 子代理会话是父会话的内部过程:不该单独给项目排总结(也不该重置闹钟)
      const ids = (
        sqlite
          .prepare(
            `SELECT DISTINCT project_id FROM sessions
              WHERE id IN (${ph}) AND project_id IS NOT NULL AND is_subagent = 0`
          )
          .all(...sessionIds) as Array<{ project_id: number }>
      ).map((r) => r.project_id)
      for (const pid of ids) scheduleAfterQuiet(pid)
    })

    // 启动补跑:应用常关着会错过安静期;3 分钟后把「有未覆盖会话且 >24h 没总结」的补上。
    // 只数「已安静 quietMinutes 的会话」——刚开的对话不算未覆盖,否则一启动就把
    // 用户正在聊的会话拉进总结。
    let catchupTimer: NodeJS.Timeout | null = setTimeout(() => {
      catchupTimer = null
      // 无头命令跑得再久(--digest 要等 LLM)也不在第二个进程里补跑
      if (stopped || !sqlite.open || ctx.headless || !enabled()) return
      const now = Date.now()
      const cutoffSec = digestCutoffSec({ quietMinutes: quietMinutes(), now })
      for (const { id } of stmtProjectsWithSessions.all() as Array<{ id: number }>) {
        // 项目还在活跃(quietMinutes 内有任何会话写入)就整体跳过:
        // 启动补跑不该在用户刚开口时插进来总结
        const hot = (
          sqlite
            .prepare(
              `SELECT COUNT(*) AS n FROM sessions WHERE deleted = 0 AND project_id = ?
                 AND is_subagent = 0
                 AND COALESCE(last_message_at, started_at) > ?`
            )
            .get(id, cutoffSec) as { n: number }
        ).n
        if (hot > 0) continue
        const state = stmtState.get(id) as
          | { last_digest_at: number | null; last_covered_ts: number | null; last_covered_id: number | null }
          | undefined
        const coveredBefore = state?.last_covered_ts ?? 0
        const coveredBeforeId = state?.last_covered_id ?? 0
        const uncovered = (
          sqlite
            .prepare(
              `SELECT COUNT(*) AS n FROM sessions WHERE deleted = 0 AND project_id = ?
                 AND is_subagent = 0
                 AND COALESCE(last_message_at, started_at) IS NOT NULL
                 AND (COALESCE(last_message_at, started_at) > ?
                      OR (COALESCE(last_message_at, started_at) = ? AND id > ?))
                 AND COALESCE(last_message_at, started_at) <= ?`
            )
            .get(id, coveredBefore, coveredBefore, coveredBeforeId, cutoffSec) as { n: number }
        ).n
        if (shouldRunCatchup(state, uncovered, now)) enqueue(id)
      }
    }, 3 * 60_000)
    catchupTimer.unref?.()

    cleanups.add(() => {
      stopped = true
      queued.clear()
      if (catchupTimer) {
        clearTimeout(catchupTimer)
        catchupTimer = null
      }
      for (const t of quietTimers.values()) clearTimeout(t)
      quietTimers.clear()
    })

    // ---- IPC ----------------------------------------------------------------
    ctx.ipc.handle('status', () => {
      const rows = sqlite
        .prepare(
          `SELECT p.id AS projectId, p.name,
                  st.status, st.last_digest_at AS lastDigestAt, st.last_error AS lastError,
                  EXISTS(SELECT 1 FROM project_digests d WHERE d.project_id = p.id AND d.deleted = 0) AS hasDigest,
                  (SELECT COUNT(*) FROM sessions s
                     WHERE s.deleted = 0 AND s.project_id = p.id
                       AND s.is_subagent = 0
                       AND COALESCE(s.last_message_at, s.started_at) IS NOT NULL
                       AND (COALESCE(s.last_message_at, s.started_at) > COALESCE(st.last_covered_ts, 0)
                            OR (COALESCE(s.last_message_at, s.started_at) = COALESCE(st.last_covered_ts, 0)
                                AND s.id > COALESCE(st.last_covered_id, 0)))) AS uncovered
             FROM projects p
             LEFT JOIN project_digest_state st ON st.project_id = p.id
             WHERE p.deleted = 0 AND EXISTS (SELECT 1 FROM sessions s WHERE s.deleted = 0 AND s.project_id = p.id)`
        )
        .all() as Array<Record<string, unknown>>
      return {
        enabled: enabled(),
        quietMinutes: quietMinutes(),
        projects: rows.map((r) => ({ ...r, status: running.has(Number(r.projectId)) ? 'running' : r.status ?? 'idle' }))
      }
    })

    ctx.ipc.handle('latest', (payload) => {
      const projectId = Number(((payload ?? {}) as { projectId?: number }).projectId)
      const project = stmtProject.get(projectId) as { id: number; name: string } | undefined
      if (!project) return null
      const d = stmtLatestDigest.get(projectId) as
        | {
            summary: string
            recent: string
            per_session: string
            todos: string
            decisions: string
            model: string
            period_start: number | null
            period_end: number | null
            sessions_covered: number
            created_at: number
          }
        | undefined
      if (!d) return null
      return {
        projectId,
        projectName: project.name,
        summary: d.summary,
        recent: d.recent ?? '',
        perSession: JSON.parse(d.per_session || '[]') as Array<{ id: number; title: string; note: string }>,
        todos: JSON.parse(d.todos || '[]') as DigestTodo[],
        decisions: JSON.parse(d.decisions || '[]') as string[],
        model: d.model,
        periodStart: d.period_start,
        periodEnd: d.period_end,
        sessionsCovered: d.sessions_covered,
        createdAt: d.created_at
      }
    })

    ctx.ipc.handle('runNow', (payload) => {
      const projectId = Number(((payload ?? {}) as { projectId?: number }).projectId)
      if (!Number.isFinite(projectId) || projectId <= 0) throw new Error('runNow requires {projectId}')
      const didQueue = enqueue(projectId, { manual: true })
      return { ok: true, queued: didQueue }
    })

    // CLI(--digest)与批量场景:显式用户意图,绕过总开关;经串行队列阻塞跑完(CLI 要等结果)
    ctx.ipc.handle('runAll', async () => {
      const task = chain.then(async () => {
        const results: Record<string, { ok: boolean; message: string }> = {}
        if (stopped || !sqlite.open) return results
        for (const { id } of stmtProjectsWithSessions.all() as Array<{ id: number }>) {
          if (stopped || !sqlite.open) break
          queued.delete(id)
          results[String(id)] = await runDigest(id, { manual: true })
        }
        return results
      })
      chain = task.then(
        () => {},
        () => {}
      )
      return task
    })

    // UI「立即总结全部项目」:入队后台串行跑,立即返回入队数(进度走 push:digest)
    ctx.ipc.handle('queueAll', () => {
      if (!enabled()) return { ok: false as const, message: '项目总结未开启' }
      const cutoff = digestCutoffSec({ manual: true, quietMinutes: quietMinutes() })
      let queuedCount = 0
      for (const row of sqlite
        .prepare(
          `SELECT p.id FROM projects p
             LEFT JOIN project_digest_state st ON st.project_id = p.id
            WHERE p.deleted = 0
              AND EXISTS (SELECT 1 FROM sessions s WHERE s.deleted = 0 AND s.is_subagent = 0 AND s.project_id = p.id
                            AND COALESCE(s.last_message_at, s.started_at) IS NOT NULL
                            AND (COALESCE(s.last_message_at, s.started_at) > COALESCE(st.last_covered_ts, 0)
                                 OR (COALESCE(s.last_message_at, s.started_at) = COALESCE(st.last_covered_ts, 0)
                                     AND s.id > COALESCE(st.last_covered_id, 0)))
                            AND COALESCE(s.last_message_at, s.started_at) <= ?)`
        )
        .all(cutoff) as Array<{ id: number }>) {
        if (enqueue(row.id, { manual: true })) {
          queuedCount++
        }
      }
      return { ok: true as const, queued: queuedCount }
    })

    // ---- MCP:agent 读这一份代替翻大量会话 ----------------------------------
    ctx.mcp.registerTool({
      name: 'memory_get_project_digest',
      description:
        '【何时调用】接手一个项目的第一件事(成本远低于逐个翻会话);用户问"这个项目最近在做什么/还有什么没做完"时也用它。比 memory_get_context 更省 token —— 只要结论不要会话清单就调这个。\n' +
        '返回项目滚动总结:项目总览 + 最近进展(详细)+ 待办 + 决策,带覆盖时间范围;需要细节再配合 memory_list_sessions / memory_get_session。\n' +
        '返回顶部/尾部带「项目解析」行:说明关键词按精确名、路径还是子串命中;子串兜底会列出未纳入的候选,不确定项目时先看这行。',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: '项目名或路径关键词,缺省取最近活跃项目' }
        }
      },
      handler: (args) => {
        if (!enabled()) {
          return '项目总结功能未开启。请用户在 MemorySQL 设置 → 智能引擎 → 项目总结 中开启后重试;当前可先调用 memory_get_project_brief 获取规则汇编的交接简报。'
        }
        const keyword = typeof args.project === 'string' ? args.project.trim() : ''
        // 与 memory_get_context 同一解析口径(shared/project-match.ts):
        // 精确同名合并(换机多份登记)→ 路径段匹配 → 子串兜底只取最近活跃的一个
        const match =
          keyword !== ''
            ? matchProjects(stmtAllProjects.all() as ProjectCandidate[], keyword)
            : null
        const matched = (match?.rows ?? []) as Array<{ id: number; name: string; path: string | null }>
        const project = keyword
          ? matched[0]
          : (stmtActiveProject.get() as { id: number; name: string } | undefined)
        if (!project) return keyword ? `(未找到匹配「${keyword}」的项目)` : '(库中还没有带会话的项目)'
        const ids = keyword ? matched.map((p) => p.id) : [project.id]
        const d = (
          ids.length > 1
            ? sqlite
                .prepare(
                  `SELECT * FROM project_digests
                   WHERE project_id IN (${ids.map(() => '?').join(',')}) AND deleted = 0
                   ORDER BY created_at DESC, id DESC LIMIT 1`
                )
                .get(...ids)
            : stmtLatestDigest.get(project.id)
        ) as
          | {
              summary: string
              recent: string
              per_session: string
              todos: string
              decisions: string
              model: string
              period_start: number | null
              period_end: number | null
              sessions_covered: number
            }
          | undefined
        if (!d) {
          return `项目「${project.name}」还没有总结 —— 等待自动总结,或让用户在该项目上点「立即总结」。可先调用 memory_get_project_brief。`
        }
        const text = buildDigestMcpText(
          {
            summary: d.summary,
            recent: d.recent ?? '',
            perSession: JSON.parse(d.per_session || '[]') as Array<{ id: number; title: string; note: string }>,
            todos: JSON.parse(d.todos || '[]') as DigestTodo[],
            decisions: JSON.parse(d.decisions || '[]') as string[],
            candidates: []
          },
          {
            projectName: project.name,
            periodStart: d.period_start,
            periodEnd: d.period_end,
            model: d.model,
            sessionsCovered: d.sessions_covered,
            generatedAt: new Date()
          }
        )
        // 解析口径不是"精确单个"时自报家门,避免 agent 把别的项目的总结当成当前的
        const note = match ? describeProjectMatch(match, keyword) : null
        return note ? `${text}\n\n${note}` : text
      }
    })
  },

  stop() {
    for (const fn of cleanups) fn()
    cleanups.clear()
  }
}

export default plugin
