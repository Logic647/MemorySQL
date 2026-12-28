import type { MessageRow } from '../../shared/types'

/**
 * 会话详情时间线分组(纯函数,供 App.tsx 渲染 + 单测)。
 *
 * 真库上一个会话 70%+ 的消息是工具调用,再夹着模型的思考过程与 harness
 * 注入的系统文本 —— 真正的人机对话被淹没了。这里把「非对话内容」:
 *   - role === 'thinking'(模型思考过程)
 *   - role === 'tool'(工具调用参数/结果)
 *   - role === 'user' 且读侧标记 system(harness 注入,不是用户输入)
 * 按**连续段**归并成一个折叠组,默认收起,点开按原顺序展示。
 *
 * 只影响界面展示;入库内容、MCP/agent 读取、搜索、摘要口径不受影响。
 */
export interface ProcessGroup {
  kind: 'process'
  /** 组内第一条消息的 id(稳定 key) */
  key: number
  items: MessageRow[]
  thinking: number
  tools: number
  injected: number
  /** 工具名 → 次数(次数降序,同次数按首次出现顺序) */
  toolCounts: Array<[string, number]>
  firstTs: number | null
  lastTs: number | null
}

export type TimelineEntry = { kind: 'message'; msg: MessageRow } | ProcessGroup

/** 这条消息要不要折叠进「过程」组 */
export function isProcessMessage(m: Pick<MessageRow, 'role' | 'system'>): boolean {
  if (m.role === 'thinking' || m.role === 'tool') return true
  return m.role === 'user' && m.system === true
}

export function groupTimeline(messages: MessageRow[]): TimelineEntry[] {
  const entries: TimelineEntry[] = []
  let current: ProcessGroup | null = null
  const flush = (): void => {
    if (current) {
      entries.push(current)
      current = null
    }
  }
  for (const msg of messages) {
    if (!isProcessMessage(msg)) {
      flush()
      entries.push({ kind: 'message', msg })
      continue
    }
    if (!current) {
      current = {
        kind: 'process',
        key: msg.id,
        items: [],
        thinking: 0,
        tools: 0,
        injected: 0,
        toolCounts: [],
        firstTs: null,
        lastTs: null
      }
    }
    current.items.push(msg)
    if (msg.role === 'thinking') current.thinking++
    else if (msg.role === 'tool') {
      current.tools++
      const name = msg.toolName?.trim() || 'tool'
      const hit = current.toolCounts.find(([n]) => n === name)
      if (hit) hit[1]++
      else current.toolCounts.push([name, 1])
    } else current.injected++
    if (msg.ts != null) {
      if (current.firstTs == null || msg.ts < current.firstTs) current.firstTs = msg.ts
      if (current.lastTs == null || msg.ts > current.lastTs) current.lastTs = msg.ts
    }
  }
  flush()
  for (const e of entries) {
    if (e.kind === 'process') {
      // Array#sort 稳定:同次数保持首次出现顺序
      e.toolCounts.sort((a, b) => b[1] - a[1])
    }
  }
  return entries
}

/** 折叠组标题:`思考 2 段 · 工具调用 5 次(Bash ×3 · Read ×2) · 系统注入 1 条` */
export function describeProcess(entry: Pick<ProcessGroup, 'thinking' | 'tools' | 'injected' | 'toolCounts'>): string {
  const parts: string[] = []
  if (entry.thinking > 0) parts.push(`思考 ${entry.thinking} 段`)
  if (entry.tools > 0) {
    const names = entry.toolCounts
      .slice(0, 3)
      .map(([name, n]) => `${name} ×${n}`)
      .join(' · ')
    const more = entry.toolCounts.length > 3 ? ' 等' : ''
    parts.push(`工具调用 ${entry.tools} 次${names ? `(${names}${more})` : ''}`)
  }
  if (entry.injected > 0) parts.push(`系统注入 ${entry.injected} 条`)
  return parts.length > 0 ? parts.join(' · ') : '过程'
}
