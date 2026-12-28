import crypto from 'node:crypto'
import type Database from 'better-sqlite3'
import { redact } from '../../main/core/redact'
import { normalizeTopicKey } from '../core-schema/artifacts'

export type CuratorKind = 'persona' | 'preference' | 'decision' | 'pitfall' | 'fact'
export type CuratorTier = 'core' | 'recall'

export const CURATOR_KINDS: ReadonlySet<string> = new Set([
  'persona',
  'preference',
  'decision',
  'pitfall',
  'fact'
])

export interface CuratorMemoryRow {
  id: number
  kind: string
  content: string
  locked: number
  tier?: string | null
  topic_key?: string | null
  confidence: number
  updated_at: number
  access_count: number
  last_access_at: number | null
}

export interface CuratorOp {
  op: 'add' | 'update' | 'supersede' | 'retire'
  id?: number
  kind?: CuratorKind
  content?: string
  tier?: CuratorTier
  topicKey?: string | null
  confidence?: number
  reason?: string
}

export interface DigestInput {
  id: number
  summary: string
  recent: string
  todos: Array<{ content: string; status?: string }>
  decisions: string[]
  createdAt: number
  model?: string
}

export interface ProjectInput {
  id: number
  name: string
  path?: string | null
  techStack?: string | null
}

export interface ApplyResult {
  added: number
  updated: number
  retired: number
  skipped: number
  batchId?: number | null
}

const clip = (s: string, n: number): string => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/** 经验库热度:半衰期 ~14 天(0.05/天) × (1+ln(1+访问数)) × 置信度。只用于 recall 层排序/超额淘汰,core 层不衰减。 */
export function heatScore(
  row: { access_count?: number; last_access_at?: number | null; updated_at: number; confidence?: number },
  now = Date.now()
): number {
  const last = row.last_access_at ?? row.updated_at
  const days = Math.max(0, (now - last) / 86_400_000)
  const confidence = typeof row.confidence === 'number' && row.confidence > 0 ? row.confidence : 1
  return Math.exp(-0.05 * days) * (1 + Math.log1p(Math.max(0, row.access_count ?? 0))) * confidence
}

const PROJECT_SYSTEM = `你是项目记忆整理器(分层版)。根据项目总结、最近会话片段与已有记忆,输出需要新增/更新/取代/归档的**项目记忆**,严格 JSON(不要思考块、不要 markdown 代码块、不要多余文字):
{"project":[
  {"op":"add","kind":"persona|preference|decision|pitfall|fact","tier":"core|recall","topic_key":"可选短主题键如 build/mac-sign","content":"一条只写一件事的短句(≤200 字)","confidence":0.85},
  {"op":"update","id":已有记忆数字id,"kind":"…","tier":"core|recall","topic_key":"可选","content":"修正后的短句","confidence":0.9},
  {"op":"supersede","id":被取代的旧记忆id,"kind":"…","tier":"core|recall","topic_key":"可选","content":"取代旧结论的新版本","confidence":0.9},
  {"op":"retire","id":已有记忆数字id,"reason":"为什么过时/被取代"}
]}
规则:
- kind 说明:decision=架构/技术选型决策;pitfall=踩坑教训/排障规程/避坑红线(非常有价值);preference=协作偏好;fact=稳定项目事实。
- tier 分层:core=每次续接必带的长期红线与核心约束(宁少勿滥);recall=具体模块踩坑/细粒度事实(按需检索召回)。
- 只写有直接依据的长期结论,临时进度、一次性操作、流水账不要写成记忆。
- 已有记忆需要小幅补充时用 update;方案彻底演进换代时用 supersede(保留历史演进链);过时失效时用 retire;全新信息才用 add。
- 已有记忆 locked=true 的条目是用户手写或显式锁定的,**不要输出 update / supersede / retire**。
- 一条记忆只写一个结论;不要写密钥/令牌/密码的值(只写位置)。
- 最多 add 8 条;没有需要变更的就输出 {"project":[]}。
- 全局记忆不要在这里输出(由单独的全局整理负责)。`

const GLOBAL_SYSTEM = `你是全局记忆整理器(分层版)。跨多个项目,提炼可长期复用的**全局记忆**(开发者画像/偏好/跨项目踩坑规程/事实/决策),严格 JSON(不要思考块/代码块):
{"global":[
  {"op":"add","kind":"persona|preference|decision|pitfall|fact","tier":"core|recall","topic_key":"可选","content":"≤200 字","confidence":0.85},
  {"op":"update","id":已有全局记忆id,"kind":"…","tier":"core|recall","content":"…","confidence":0.9},
  {"op":"supersede","id":旧全局记忆id,"kind":"…","tier":"core|recall","content":"…","confidence":0.9},
  {"op":"retire","id":已有全局记忆id,"reason":"…"}
]}
规则:
- 只提炼**跨项目稳定**的结论:用户角色/技术偏好/工作方式/跨项目反复出现的踩坑规程;项目专属细节不要提升为全局。
- 先复用已有全局 id;locked=true 的条目不要 update/supersede/retire。
- 最多 add 4 条;没有变更就输出 {"global":[]}。
- 不要写密钥/令牌/密码的值。`

function renderMemories(rows: CuratorMemoryRow[]): string {
  return JSON.stringify(
    rows.slice(0, 120).map((r) => ({
      id: r.id,
      kind: r.kind,
      tier: r.tier ?? 'recall',
      ...(r.topic_key ? { topic_key: redact(clip(r.topic_key, 60)) } : {}),
      content: redact(clip(r.content, 300)),
      locked: r.locked === 1
    }))
  )
}

function renderDigest(d: DigestInput): string {
  const todos = d.todos
    .filter((t) => t && t.status !== 'done')
    .slice(0, 20)
    .map((t) => `- ${redact(clip(t.content, 200))}`)
  return [
    `# 最新总结 #${d.id}${d.model ? ` (${d.model})` : ''}`,
    '## 项目总览',
    redact(clip(d.summary, 3000)) || '(空)',
    '## 最近进展',
    redact(clip(d.recent, 4000)) || '(空)',
    ...(todos.length > 0 ? ['## 未完成待办', ...todos] : []),
    ...(d.decisions.length > 0
      ? ['## 本窗口决策', ...d.decisions.slice(0, 20).map((x) => `- ${redact(clip(x, 200))}`)]
      : [])
  ].join('\n')
}

export function buildProjectCurationPrompt(input: {
  project: ProjectInput
  digest: DigestInput
  projectMemories: CuratorMemoryRow[]
  globalMemories: CuratorMemoryRow[]
  /** 当 digest 为规则降级版时补充真实会话首尾片段,避免对着空标题列表做无效整理 */
  recentSnippets?: string[]
}): string {
  const snippets = (input.recentSnippets ?? []).map((s) => `- ${redact(clip(s, 360))}`)
  return [
    `# 项目: ${redact(input.project.name)}`,
    input.project.path ? `路径: ${redact(input.project.path)}` : '',
    input.project.techStack ? `技术栈: ${redact(clip(input.project.techStack, 500))}` : '',
    '',
    renderDigest(input.digest),
    ...(snippets.length > 0 ? ['', '## 最近会话关键片段(补充素材)', ...snippets] : []),
    '',
    '## 已有项目记忆(可 update/supersede/retire;locked=true 不可动)',
    renderMemories(input.projectMemories),
    '',
    '## 已有全局记忆(仅供避免重复,不要输出全局变更)',
    renderMemories(input.globalMemories),
    '',
    '## 任务',
    '输出 {"project":[...]}。只保留对「接手这个项目」有长期价值的核心约束(core)与踩坑经验(pitfall/recall)。'
  ]
    .filter((x) => x !== '')
    .join('\n')
}

export function buildGlobalCurationPrompt(input: {
  projectMemories: Array<CuratorMemoryRow & { projectName?: string }>
  globalMemories: CuratorMemoryRow[]
}): string {
  return [
    '## 各项目的活跃记忆(用于提炼跨项目共性)',
    JSON.stringify(
      input.projectMemories.slice(0, 80).map((r) => ({
        project: redact(r.projectName ?? ''),
        kind: r.kind,
        tier: r.tier ?? 'recall',
        content: redact(clip(r.content, 200))
      }))
    ),
    '',
    '## 已有全局记忆(可 update/supersede/retire;locked=true 不可动)',
    renderMemories(input.globalMemories),
    '',
    '## 任务',
    '输出 {"global":[...]}。只写跨项目稳定、长期有效的结论;宁缺毋滥。'
  ].join('\n')
}

export function projectSystemPrompt(): string {
  return PROJECT_SYSTEM
}

export function globalSystemPrompt(): string {
  return GLOBAL_SYSTEM
}

export function stripThinkTags(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/<think>[\s\S]*$/gi, ' ')
    .trim()
}

function balancedEnd(s: string, start: number): number {
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = start; i < s.length; i++) {
    const c = s[i]
    if (esc) {
      esc = false
      continue
    }
    if (c === '\\') {
      esc = true
      continue
    }
    if (c === '"') {
      inStr = !inStr
      continue
    }
    if (inStr) continue
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function findArray(text: string, key: 'project' | 'global'): unknown[] | null {
  const cleaned = stripThinkTags(text).replace(/```json|```/gi, '').trim()
  const candidates: string[] = [cleaned]
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i] !== '{') continue
    const end = balancedEnd(cleaned, i)
    if (end < 0) break
    candidates.push(cleaned.slice(i, end + 1))
    i = end
  }
  for (const c of candidates) {
    try {
      const o = JSON.parse(c) as Record<string, unknown>
      const arr = o[key]
      if (Array.isArray(arr)) return arr
    } catch {
      /* try next */
    }
  }
  return null
}

export interface ParsedOps {
  ops: CuratorOp[]
  /** 模型给的数组长度:非 0 而 ops 为空 = 全部条目被校验丢掉(不是「无变更」) */
  rawCount: number
}

function parseTier(raw: unknown, kind: CuratorKind): CuratorTier {
  if (raw === 'core' || raw === 'recall') return raw
  return kind === 'persona' || kind === 'preference' ? 'core' : 'recall'
}

function normalizeOps(
  text: string,
  key: 'project' | 'global',
  allowedIds: ReadonlySet<number>,
  maxAdds: number
): ParsedOps {
  const arr = findArray(text, key)
  if (!arr) return { ops: [], rawCount: 0 }
  const out: CuratorOp[] = []
  let adds = 0
  for (const raw of arr) {
    if (typeof raw !== 'object' || raw === null) continue
    const r = raw as Record<string, unknown>
    const op = r.op
    if (op !== 'add' && op !== 'update' && op !== 'supersede' && op !== 'retire') continue
    if (op === 'add') {
      if (adds >= maxAdds) continue
      if (typeof r.content !== 'string' || !r.content.trim()) continue
      if (typeof r.kind !== 'string' || !CURATOR_KINDS.has(r.kind)) continue
      adds++
      const kind = r.kind as CuratorKind
      out.push({
        op,
        kind,
        tier: parseTier(r.tier, kind),
        topicKey: normalizeTopicKey(r.topic_key ?? r.topicKey),
        content: redact(clip(r.content, 300)),
        confidence: typeof r.confidence === 'number' ? Math.min(1, Math.max(0, r.confidence)) : 0.8
      })
      continue
    }
    const id = Number(r.id)
    if (!Number.isInteger(id) || id <= 0 || !allowedIds.has(id)) continue
    if (op === 'retire') {
      out.push({ op, id, reason: typeof r.reason === 'string' ? clip(r.reason, 200) : undefined })
      continue
    }
    if (typeof r.content !== 'string' || !r.content.trim()) continue
    if (typeof r.kind !== 'string' || !CURATOR_KINDS.has(r.kind)) continue
    const kind = r.kind as CuratorKind
    out.push({
      op,
      id,
      kind,
      tier: parseTier(r.tier, kind),
      topicKey: normalizeTopicKey(r.topic_key ?? r.topicKey),
      content: redact(clip(r.content, 300)),
      confidence: typeof r.confidence === 'number' ? Math.min(1, Math.max(0, r.confidence)) : 0.9
    })
  }
  return { ops: out, rawCount: arr.length }
}

export function parseProjectOpsDetailed(text: string, allowedIds: ReadonlySet<number>): ParsedOps {
  return normalizeOps(text, 'project', allowedIds, 8)
}

export function parseGlobalOpsDetailed(text: string, allowedIds: ReadonlySet<number>): ParsedOps {
  return normalizeOps(text, 'global', allowedIds, 4)
}

export function parseProjectOps(text: string, allowedIds: ReadonlySet<number>): CuratorOp[] {
  return parseProjectOpsDetailed(text, allowedIds).ops
}

export function parseGlobalOps(text: string, allowedIds: ReadonlySet<number>): CuratorOp[] {
  return parseGlobalOpsDetailed(text, allowedIds).ops
}

/**
 * 应用整理结果并记录可撤销批次快照(memory_curation_batches / memory_curation_changes)。
 * 用户锁定的行只读:update/supersede/retire 与同内容覆盖一律跳过。
 */
export function applyCuration(
  sqlite: Database.Database,
  args: {
    scope: 'project' | 'global'
    projectId: number | null
    ops: CuratorOp[]
    cap: number
    now?: number
    deviceId?: string
    digestId?: number | null
    model?: string | null
  }
): ApplyResult {
  const now = args.now ?? Date.now()
  const source = args.scope === 'global' ? 'llm-curator:global' : `llm-curator:project:${args.projectId}`
  const projectId = args.scope === 'global' ? null : args.projectId

  const memCols = new Set(
    (sqlite.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>).map((c) => c.name)
  )
  const hasTier = memCols.has('tier')
  const hasBatchTables = Boolean(
    sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_curation_batches'").get()
  )

  interface OwnedRow {
    id: number
    locked: number
    kind: string
    content: string
    tier: string
    status: string
    topic_key: string | null
    superseded_by: number | null
    confidence: number
    updated_at: number
  }

  const ownedSelect = hasTier
    ? `SELECT id, locked, kind, content, tier, status, topic_key, superseded_by, confidence, updated_at
         FROM memories
        WHERE deleted = 0 AND status = 'active' AND scope = ? AND (project_id IS ?)`
    : `SELECT id, locked, kind, content, 'recall' AS tier, status, NULL AS topic_key, NULL AS superseded_by, confidence, updated_at
         FROM memories
        WHERE deleted = 0 AND status = 'active' AND scope = ? AND (project_id IS ?)`

  const owned = sqlite.prepare(ownedSelect).all(args.scope, projectId) as OwnedRow[]
  const byId = new Map(owned.map((r) => [r.id, r]))

  // 严格校验占位符数量(修复 2026-12-20 审计 P1-10 的 6 参 RangeError 漏洞)
  const stmtUpdate = hasTier
    ? sqlite.prepare(
        `UPDATE memories
            SET kind = ?, content = ?, tier = ?, topic_key = COALESCE(?, topic_key),
                confidence = ?, status = 'active', locked = 0, curation_batch_id = COALESCE(?, curation_batch_id),
                updated_at = ?
          WHERE id = ? AND deleted = 0`
      )
    : sqlite.prepare(
        `UPDATE memories
            SET kind = ?, content = ?, confidence = ?, status = 'active', locked = 0, updated_at = ?
          WHERE id = ? AND deleted = 0`
      )

  const stmtRetire = hasTier
    ? sqlite.prepare(
        `UPDATE memories
            SET status = 'retired', superseded_by = COALESCE(?, superseded_by),
                curation_batch_id = COALESCE(?, curation_batch_id), updated_at = ?
          WHERE id = ? AND deleted = 0`
      )
    : sqlite.prepare(
        `UPDATE memories SET status = 'retired', updated_at = ? WHERE id = ? AND deleted = 0`
      )

  const stmtFindContent = sqlite.prepare(
    hasTier
      ? `SELECT id, locked, kind, content, tier, status, topic_key, superseded_by, confidence
           FROM memories
          WHERE deleted = 0 AND status != 'retired' AND scope = ? AND (project_id IS ?) AND content = ? LIMIT 1`
      : `SELECT id, locked, kind, content, 'recall' AS tier, status, NULL AS topic_key, NULL AS superseded_by, confidence
           FROM memories
          WHERE deleted = 0 AND status != 'retired' AND scope = ? AND (project_id IS ?) AND content = ? LIMIT 1`
  )
  const stmtDeletedContent = sqlite.prepare(
    `SELECT 1 FROM memories
      WHERE deleted = 1 AND scope = ? AND (project_id IS ?) AND content = ? LIMIT 1`
  )
  const stmtInsert = hasTier
    ? sqlite.prepare(
        `INSERT INTO memories
           (kind, content, source, confidence, status, updated_at, device_id, project_id, scope,
            locked, access_count, tier, topic_key, curation_batch_id, memory_uid)
         VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)`
      )
    : sqlite.prepare(
        `INSERT INTO memories
           (kind, content, source, confidence, status, updated_at, device_id, project_id, scope, locked, access_count)
         VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, 0, 0)`
      )

  const stmtInsertBatch = hasBatchTables
    ? sqlite.prepare(
        `INSERT INTO memory_curation_batches
           (scope, project_id, digest_id, model, added, updated, archived, created_at)
         VALUES (?, ?, ?, ?, 0, 0, 0, ?)`
      )
    : null
  const stmtUpdateBatchCounts = hasBatchTables
    ? sqlite.prepare(
        `UPDATE memory_curation_batches SET added = ?, updated = ?, archived = ? WHERE id = ?`
      )
    : null
  const stmtDeleteEmptyBatch = hasBatchTables
    ? sqlite.prepare(`DELETE FROM memory_curation_batches WHERE id = ?`)
    : null
  const stmtInsertChange = hasBatchTables
    ? sqlite.prepare(
        `INSERT INTO memory_curation_changes
           (batch_id, memory_id, op, prev_kind, prev_content, prev_tier, prev_status, prev_topic_key, prev_superseded, prev_confidence)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
    : null

  let added = 0
  let updated = 0
  let retired = 0
  let skipped = 0
  let batchId: number | null = null

  const tx = sqlite.transaction(() => {
    if (stmtInsertBatch) {
      batchId = Number(
        (
          stmtInsertBatch.run(
            args.scope,
            projectId,
            args.digestId ?? null,
            args.model ?? null,
            now
          ) as { lastInsertRowid: number | bigint }
        ).lastInsertRowid
      )
    }

    const recordChange = (
      memoryId: number,
      opName: string,
      prev?: {
        kind?: string | null
        content?: string | null
        tier?: string | null
        status?: string | null
        topic_key?: string | null
        superseded_by?: number | null
        confidence?: number | null
      }
    ): void => {
      if (!stmtInsertChange || batchId == null) return
      stmtInsertChange.run(
        batchId,
        memoryId,
        opName,
        prev?.kind ?? null,
        prev?.content ?? null,
        prev?.tier ?? null,
        prev?.status ?? null,
        prev?.topic_key ?? null,
        prev?.superseded_by ?? null,
        prev?.confidence ?? null
      )
    }

    const runRetire = (row: OwnedRow, supersededById: number | null = null): void => {
      recordChange(row.id, supersededById ? 'supersede' : 'retire', row)
      if (hasTier) {
        stmtRetire.run(supersededById, batchId, now, row.id)
      } else {
        stmtRetire.run(now, row.id)
      }
    }

    const runUpdate = (
      row: {
        id: number
        kind: string
        content: string
        tier: string
        status: string
        topic_key: string | null
        superseded_by: number | null
        confidence: number
      },
      nextKind: string,
      nextContent: string,
      nextTier: CuratorTier,
      nextTopic: string | null,
      nextConfidence: number
    ): void => {
      recordChange(row.id, 'update', row)
      if (hasTier) {
        stmtUpdate.run(nextKind, nextContent, nextTier, nextTopic, nextConfidence, batchId, now, row.id)
      } else {
        stmtUpdate.run(nextKind, nextContent, nextConfidence, now, row.id)
      }
    }

    const runInsert = (
      kind: string,
      content: string,
      confidence: number,
      tier: CuratorTier,
      topicKey: string | null
    ): number => {
      const res = hasTier
        ? (stmtInsert.run(
            kind,
            content,
            source,
            confidence,
            now,
            args.deviceId ?? 'local',
            projectId,
            args.scope,
            tier,
            topicKey,
            batchId,
            crypto.randomUUID()
          ) as { lastInsertRowid: number | bigint })
        : (stmtInsert.run(
            kind,
            content,
            source,
            confidence,
            now,
            args.deviceId ?? 'local',
            projectId,
            args.scope
          ) as { lastInsertRowid: number | bigint })
      const newId = Number(res.lastInsertRowid)
      recordChange(newId, 'add')
      return newId
    }

    for (const op of args.ops) {
      if (op.op === 'retire') {
        const row = op.id != null ? byId.get(op.id) : undefined
        if (!row || row.locked) {
          skipped++
          continue
        }
        runRetire(row, null)
        byId.delete(row.id)
        retired++
        continue
      }

      if (op.op === 'update') {
        const row = op.id != null ? byId.get(op.id) : undefined
        if (!row || row.locked || !op.kind || !op.content) {
          skipped++
          continue
        }
        const nextTier: CuratorTier = op.tier ?? (row.tier === 'core' ? 'core' : 'recall')
        runUpdate(row, op.kind, op.content, nextTier, op.topicKey ?? null, op.confidence ?? 0.9)
        row.kind = op.kind
        row.content = op.content
        row.tier = nextTier
        if (op.topicKey) row.topic_key = op.topicKey
        updated++
        continue
      }

      if (op.op === 'supersede') {
        const row = op.id != null ? byId.get(op.id) : undefined
        if (!row || row.locked || !op.kind || !op.content) {
          skipped++
          continue
        }
        if (stmtDeletedContent.get(args.scope, projectId, op.content)) {
          skipped++
          continue
        }
        const nextTier: CuratorTier = op.tier ?? (row.tier === 'core' ? 'core' : 'recall')
        const nextTopic = op.topicKey ?? row.topic_key ?? null
        const newId = runInsert(op.kind, op.content, op.confidence ?? 0.9, nextTier, nextTopic)
        runRetire(row, newId)
        byId.delete(row.id)
        added++
        retired++
        continue
      }

      // op === 'add'
      if (!op.kind || !op.content) {
        skipped++
        continue
      }
      if (stmtDeletedContent.get(args.scope, projectId, op.content)) {
        skipped++
        continue
      }
      const dup = stmtFindContent.get(args.scope, projectId, op.content) as
        | {
            id: number
            locked: number
            kind: string
            content: string
            tier: string
            status: string
            topic_key: string | null
            superseded_by: number | null
            confidence: number
          }
        | undefined
      if (dup) {
        if (!dup.locked) {
          const nextTier: CuratorTier = op.tier ?? (dup.tier === 'core' ? 'core' : 'recall')
          runUpdate(dup, op.kind, op.content, nextTier, op.topicKey ?? null, op.confidence ?? 0.8)
          updated++
        } else {
          skipped++
        }
        continue
      }

      const nextTier: CuratorTier = op.tier ?? (op.kind === 'persona' || op.kind === 'preference' ? 'core' : 'recall')
      const nextTopic = op.topicKey ?? null
      const newId = runInsert(op.kind, op.content, op.confidence ?? 0.8, nextTier, nextTopic)
      // If add carries a topicKey matching an unlocked active row in this scope, supersede it cleanly
      if (hasTier && nextTopic) {
        for (const existing of [...byId.values()]) {
          if (existing.locked || existing.id === newId) continue
          if (existing.topic_key === nextTopic) {
            runRetire(existing, newId)
            byId.delete(existing.id)
            retired++
          }
        }
      }
      added++
    }

    // 条数上限:锁定 / core / persona 优先保留,其余 recall 按热度从低到高归档
    if (args.cap > 0) {
      const capSelect = hasTier
        ? `SELECT id, kind, content, tier, status, topic_key, superseded_by, locked, confidence, updated_at, access_count, last_access_at
             FROM memories
            WHERE deleted = 0 AND status = 'active' AND scope = ? AND (project_id IS ?)`
        : `SELECT id, kind, content, 'recall' AS tier, status, NULL AS topic_key, NULL AS superseded_by, locked, confidence, updated_at, access_count, last_access_at
             FROM memories
            WHERE deleted = 0 AND status = 'active' AND scope = ? AND (project_id IS ?)`
      const rows = sqlite.prepare(capSelect).all(args.scope, projectId) as Array<
        OwnedRow & { access_count: number; last_access_at: number | null }
      >
      if (rows.length > args.cap) {
        rows.sort((a, b) => {
          if (a.locked !== b.locked) return b.locked - a.locked
          const aCore = a.tier === 'core' ? 1 : 0
          const bCore = b.tier === 'core' ? 1 : 0
          if (aCore !== bCore) return bCore - aCore
          if (a.kind === 'persona' && b.kind !== 'persona') return -1
          if (b.kind === 'persona' && a.kind !== 'persona') return 1
          return heatScore(b, now) - heatScore(a, now)
        })
        for (const row of rows.slice(args.cap)) {
          if (row.locked) continue
          runRetire(row, null)
          retired++
        }
      }
    }

    if (batchId != null) {
      if (added + updated + retired === 0) {
        stmtDeleteEmptyBatch?.run(batchId)
        batchId = null
      } else {
        stmtUpdateBatchCounts?.run(added, updated, retired, batchId)
      }
    }
  })
  tx()
  return { added, updated, retired, skipped, batchId }
}

/**
 * 一键撤销指定自动整理批次:按倒序还原该批次改写/取代/归档的记忆,并软删该批次新增的行。
 */
export function undoCurationBatch(
  sqlite: Database.Database,
  batchId: number,
  now = Date.now()
): { ok: boolean; restored: number; message: string } {
  const hasBatchTables = Boolean(
    sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_curation_batches'").get()
  )
  if (!hasBatchTables) return { ok: false, restored: 0, message: '当前数据库版本不支持整理批次撤销' }

  const batch = sqlite
    .prepare('SELECT id, reverted_at FROM memory_curation_batches WHERE id = ?')
    .get(batchId) as { id: number; reverted_at: number | null } | undefined
  if (!batch) return { ok: false, restored: 0, message: `未找到整理批次 #${batchId}` }
  if (batch.reverted_at != null) return { ok: false, restored: 0, message: `整理批次 #${batchId} 已经撤销过` }

  const memCols = new Set(
    (sqlite.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>).map((c) => c.name)
  )
  const hasTier = memCols.has('tier')

  const changes = sqlite
    .prepare(
      `SELECT id, memory_id, op, prev_kind, prev_content, prev_tier, prev_status,
              prev_topic_key, prev_superseded, prev_confidence
         FROM memory_curation_changes
        WHERE batch_id = ?
        ORDER BY id DESC`
    )
    .all(batchId) as Array<{
    id: number
    memory_id: number
    op: string
    prev_kind: string | null
    prev_content: string | null
    prev_tier: string | null
    prev_status: string | null
    prev_topic_key: string | null
    prev_superseded: number | null
    prev_confidence: number | null
  }>

  const stmtSoftDel = sqlite.prepare('UPDATE memories SET deleted = 1, updated_at = ? WHERE id = ?')
  const stmtRestore = hasTier
    ? sqlite.prepare(
        `UPDATE memories
            SET kind = COALESCE(?, kind),
                content = COALESCE(?, content),
                tier = COALESCE(?, tier),
                status = COALESCE(?, 'active'),
                topic_key = ?,
                superseded_by = ?,
                confidence = COALESCE(?, confidence),
                deleted = 0,
                updated_at = ?
          WHERE id = ?`
      )
    : sqlite.prepare(
        `UPDATE memories
            SET kind = COALESCE(?, kind),
                content = COALESCE(?, content),
                status = COALESCE(?, 'active'),
                confidence = COALESCE(?, confidence),
                deleted = 0,
                updated_at = ?
          WHERE id = ?`
      )

  let restored = 0
  const tx = sqlite.transaction(() => {
    for (const ch of changes) {
      if (ch.op === 'add') {
        const r = stmtSoftDel.run(now, ch.memory_id)
        if (r.changes > 0) restored++
      } else {
        const r = hasTier
          ? stmtRestore.run(
              ch.prev_kind,
              ch.prev_content,
              ch.prev_tier,
              ch.prev_status,
              ch.prev_topic_key,
              ch.prev_superseded,
              ch.prev_confidence,
              now,
              ch.memory_id
            )
          : stmtRestore.run(
              ch.prev_kind,
              ch.prev_content,
              ch.prev_status,
              ch.prev_confidence,
              now,
              ch.memory_id
            )
        if (r.changes > 0) restored++
      }
    }
    sqlite.prepare('UPDATE memory_curation_batches SET reverted_at = ? WHERE id = ?').run(now, batchId)
  })
  tx()
  return { ok: true, restored, message: `已撤销整理批次 #${batchId},还原 ${restored} 条记忆变更` }
}
