import { redact } from '../../main/core/redact'

export interface ConflictItem {
  id: number
  kind: string
  content: string
  scope?: 'global' | 'project' | string
  projectName?: string | null
  tier?: string | null
  topicKey?: string | null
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
 * 必须显式传入,避免回落到会话摘要器的 `{title, summary}` 系统提示词。
 */
export const CONFLICT_SYSTEM =
  '你是知识库记忆的矛盾审查器。只输出一个 JSON 数组,元素形如 {"a":id,"b":id,"reason":"矛盾原因"};没有矛盾时只输出 []。不要输出思考过程、代码块、标题或任何其它文字。'

export function buildConflictPrompt(items: ConflictItem[]): string {
  const list = items
    // 逐字段脱敏并附带作用域与项目名,防止模型把不同项目的技术栈差异误报成矛盾
    .map((i) =>
      JSON.stringify({
        id: i.id,
        scope: i.scope === 'project' ? `project:${redact(i.projectName ?? '未知项目')}` : 'global',
        kind: i.kind,
        ...(i.tier ? { tier: i.tier } : {}),
        ...(i.topicKey ? { topic: redact(clip(i.topicKey, 60)) } : {}),
        content: redact(clip(i.content, 180))
      })
    )
    .join('\n')
  return [
    '下面是知识库中的若干条活跃记忆(每行一个 JSON)。请找出**同一作用域内互相矛盾**的记录对:',
    '同一项目(或同在 global)下同一事实/决策/规范的新旧互斥版本(如"服务器用 SSH 推送" vs "服务器改用 HTTPS 推送")或直接冲突的偏好。',
    '注意:不同项目(`scope` 不同)之间的技术栈或规范差异**绝对不算**矛盾;单纯的补充或细化也不算矛盾。',
    '只输出 JSON 数组,格式 [{"a":id,"b":id,"reason":"矛盾原因"}],按严重程度排序;没有矛盾输出 []。不要输出其它文字。',
    '',
    list
  ].join('\n')
}

function stripThinkBlocks(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/<think>[\s\S]*$/gi, ' ')
    .replace(/```json|```/gi, '')
    .trim()
}

function balancedBracketEnd(s: string, start: number): number {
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
    if (c === '[') depth++
    else if (c === ']') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

export function parseConflictResponse(text: string, validIds: Set<number>): ConflictPair[] {
  const cleaned = stripThinkBlocks(text)
  if (!cleaned) return []

  let items: Array<{ a?: unknown; b?: unknown; reason?: unknown }> | null = null
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i] !== '[') continue
    const end = balancedBracketEnd(cleaned, i)
    if (end < 0) break
    try {
      const parsed = JSON.parse(cleaned.slice(i, end + 1)) as unknown
      if (Array.isArray(parsed)) {
        items = parsed as Array<{ a?: unknown; b?: unknown; reason?: unknown }>
        break
      }
    } catch {
      /* continue scanning for next balanced JSON array */
    }
  }
  if (!items) return []

  const seen = new Set<string>()
  const out: ConflictPair[] = []
  for (const it of items) {
    if (!it || typeof it !== 'object') continue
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
