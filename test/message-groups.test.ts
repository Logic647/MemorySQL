import { describe, expect, it } from 'vitest'
import type { MessageRow } from '../src/shared/types'
import { describeProcess, groupTimeline, isProcessMessage } from '../src/renderer/src/message-groups'

let idSeq = 0
function msg(role: MessageRow['role'], content: string, extra: Partial<MessageRow> = {}): MessageRow {
  idSeq++
  return {
    id: idSeq,
    seq: idSeq,
    role,
    content,
    ts: 1700000000 + idSeq,
    toolName: null,
    ...extra
  }
}

describe('会话详情过程折叠分组', () => {
  it('连续思考/工具调用/系统注入归并成一个过程组,真实对话单独显示', () => {
    const messages = [
      msg('user', '帮我修个 bug'),
      msg('thinking', '先定位报错位置'),
      msg('tool', '{"file_path":"a.ts"}', { toolName: 'Read' }),
      msg('tool', '"ok"', { toolName: 'Read' }),
      msg('user', 'The TodoWrite tool has not been used recently', { system: true }),
      msg('thinking', '再看调用方'),
      msg('tool', '{"command":"npm test"}', { toolName: 'Bash' }),
      msg('assistant', '已修复并通过测试'),
      msg('user', '谢谢')
    ]
    const timeline = groupTimeline(messages)
    expect(timeline.map((e) => e.kind)).toEqual(['message', 'process', 'message', 'message'])
    const proc = timeline[1]
    if (proc.kind !== 'process') throw new Error('expected process group')
    expect(proc.items).toHaveLength(6)
    expect(proc.thinking).toBe(2)
    expect(proc.tools).toBe(3)
    expect(proc.injected).toBe(1)
    expect(proc.toolCounts).toEqual([
      ['Read', 2],
      ['Bash', 1]
    ])
    expect(describeProcess(proc)).toBe('思考 2 段 · 工具调用 3 次(Read ×2 · Bash ×1) · 系统注入 1 条')
    expect(timeline[2]).toMatchObject({ kind: 'message', msg: { content: '已修复并通过测试' } })
  })

  it('被真实对话隔开的两次过程各自成组;没有思考过的旧会话只折叠工具调用', () => {
    const timeline = groupTimeline([
      msg('user', '第一问'),
      msg('tool', '{}', { toolName: 'Bash' }),
      msg('assistant', '第一答'),
      msg('user', '第二问'),
      msg('tool', '{}', { toolName: 'Grep' }),
      msg('assistant', '第二答')
    ])
    expect(timeline.map((e) => e.kind)).toEqual(['message', 'process', 'message', 'message', 'process', 'message'])
    const second = timeline[4]
    if (second.kind !== 'process') throw new Error('expected process group')
    expect(describeProcess(second)).toBe('工具调用 1 次(Grep ×1)')
  })

  it('工具种类超过 3 个只列前 3 个并加「等」;同次数按首次出现顺序', () => {
    const timeline = groupTimeline([
      msg('tool', '{}', { toolName: 'A' }),
      msg('tool', '{}', { toolName: 'B' }),
      msg('tool', '{}', { toolName: 'C' }),
      msg('tool', '{}', { toolName: 'D' }),
      msg('tool', '{}', { toolName: 'B' }),
      msg('tool', '{}', { toolName: 'A' })
    ])
    expect(timeline).toHaveLength(1)
    const g = timeline[0]
    if (g.kind !== 'process') throw new Error('expected process group')
    expect(g.toolCounts.map(([n]) => n)).toEqual(['A', 'B', 'C', 'D'])
    expect(describeProcess(g)).toBe('工具调用 6 次(A ×2 · B ×2 · C ×1 等)')
  })

  it('只有系统注入的连续段也能折叠', () => {
    const timeline = groupTimeline([
      msg('user', '真问题'),
      msg('user', '注入1', { system: true }),
      msg('user', '注入2', { system: true })
    ])
    expect(timeline.map((e) => e.kind)).toEqual(['message', 'process'])
    const g = timeline[1]
    if (g.kind !== 'process') throw new Error('expected process group')
    expect(describeProcess(g)).toBe('系统注入 2 条')
  })

  it('isProcessMessage 只认 thinking / tool / 系统注入的 user', () => {
    expect(isProcessMessage(msg('thinking', 'x'))).toBe(true)
    expect(isProcessMessage(msg('tool', 'x'))).toBe(true)
    expect(isProcessMessage(msg('user', 'x', { system: true }))).toBe(true)
    expect(isProcessMessage(msg('user', 'x'))).toBe(false)
    expect(isProcessMessage(msg('assistant', 'x'))).toBe(false)
    expect(isProcessMessage(msg('system', 'x'))).toBe(false)
  })
})
