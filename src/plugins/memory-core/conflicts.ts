import { redact } from '../../main/core/redact'

export interface ConflictItem {
  id: number
  kind: string
  content: string
}

export interface ConflictPair {
  aId: number
  bId: number
  reason: string
}

const clip = (t: string, max: number): string => {
  const s = t.replace(/\s+/g, ' ').trim()
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/**
 * 冲突检测专用的系统提示词。
 *
 * 不传 system 时 `llm-refine` 会落到会话摘要器的 SYSTEM_PROMPT(要求输出
 * `{title, summary}` 对象),与下面的用户提示词(要求 `[{a,b,reason}]` 数组)
 * 直接打架 —— 模型遵守 system 时解析器只能得到空数组,表现成「未发现矛盾」的
 * 假阴性。所以这里必须显式传。
 */
export const CONFLICT_SYSTEM =
  '你是知识库记忆的矛盾审查器。只输出一个 JSON 数组,元素形如 {"a":id,"b":id,"reason":"矛盾原因"};没有矛盾时只输出 []。不要输出标题、摘要、解释或任何其它文字。'

/**
 * LLM-based memory conflict detection (the last M6 governance item). The LLM
 * only *reports* suspicious pairs — nothing is auto-retired; the user decides
 * in the UI. Falls back gracefully when no LLM is configured (caller checks).
 */
export function buildConflictPrompt(items: ConflictItem[]): string {
  const list = items
    // 逐字段脱敏:对整段提示词 redact 会把 JSON 引号里的凭据连同结构一起吃掉
    .map((i) => JSON.stringify({ id: i.id, kind: i.kind, content: redact(clip(i.content, 160)) }))
    .join('\n')
  return [
    '下面是知识库中的若干条记忆(JSON)。请找出**互相矛盾**的记录对:',
    '同一事实/状态的新旧两个版本(如"服务器用 SSH 推送" vs "服务器改用 HTTPS 推送")、互斥的结论、冲突的偏好。',
    '单纯的补充、细化、不同主题或不同项目之间的差异**不算**矛盾。',
    '只输出 JSON 数组,格式 [{"a":id,"b":id,"reason":"矛盾原因"}],按严重程度排序;没有矛盾输出 []。不要输出其它文字。',
    '',
    list
  ].join('\n')
}

export function parseConflictResponse(text: string, validIds: Set<number>): ConflictPair[] {
  const cleaned = text.replace(/```json|```/g, '').trim()
  const start = cleaned.indexOf('[')
  const end = cleaned.lastIndexOf(']')
  if (start < 0 || end <= start) return []
  let items: Array<{ a?: unknown; b?: unknown; reason?: unknown }>
  try {
    items = JSON.parse(cleaned.slice(start, end + 1)) as typeof items
  } catch {
    return []
  }
  const seen = new Set<string>()
  const out: ConflictPair[] = []
  for (const it of items) {
    const a = Number(it.a)
    const b = Number(it.b)
    const reason = typeof it.reason === 'string' ? it.reason.trim() : ''
    if (!Number.isInteger(a) || !Number.isInteger(b) || a === b) continue
    if (!validIds.has(a) || !validIds.has(b)) continue
    if (!reason) continue
    const key = a < b ? `${a}|${b}` : `${b}|${a}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ aId: a, bId: b, reason })
  }
  return out
}
