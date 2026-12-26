import Database from 'better-sqlite3'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { CORE_MIGRATIONS } from '../src/plugins/core-schema/migrations'
import { createIngestService } from '../src/plugins/core-schema/ingest'
import type { RawMessage, RawSession } from '../src/shared/types'
import { parseZcodeRollout } from '../src/plugins/capture-zcode/zcode-parser'
import { parseCodexRollout } from '../src/plugins/capture-codex/codex-parser'
import { parseClaudeJsonl } from '../src/plugins/capture-claudecode/claude-parser'
import { parseQwenJsonl } from '../src/plugins/capture-qwencode/qwencode-parser'
import { parsePiSessionFile } from '../src/plugins/_lib/pi-jsonl'

function freshDb(): Database.Database {
  const db = new Database(':memory:')
  for (const m of CORE_MIGRATIONS) db.exec(m.up)
  return db
}

describe('thinking 消息入库与读侧口径', () => {
  it('thinking 入库为独立行,但不计入会话统计、不进 FTS、不进摘要素材', async () => {
    const db = freshDb()
    let seenMessages: RawMessage[] | null = null
    const ingest = createIngestService({
      sqlite: db,
      getSummarizer: () => ({
        id: 'spy',
        available: () => true,
        summarize: (input) => {
          seenMessages = input.messages
          return { title: '测试会话', summary: '摘要' }
        }
      }),
      onIngest: () => {}
    })
    const session: RawSession = {
      externalId: 'sess-think-1',
      agentType: 'zcode',
      cwd: 'H:/work/demo',
      messages: [
        { role: 'user', content: '帮我修复登录问题' },
        { role: 'thinking', content: 'THINKING_SECRET_MARKER 先看报错栈' },
        { role: 'tool', toolName: 'Bash', content: '{"command":"npm test"}' },
        { role: 'assistant', content: '已修复登录问题' }
      ]
    }
    await ingest.ingestSessions([session])

    const rows = db
      .prepare('SELECT role, content FROM session_messages WHERE session_id = 1 ORDER BY seq')
      .all() as Array<{ role: string; content: string }>
    expect(rows.map((r) => r.role)).toEqual(['user', 'thinking', 'tool', 'assistant'])
    expect(rows[1].content).toContain('THINKING_SECRET_MARKER')

    // 会话统计与 session_messages 行数一致(thinking 也是行;读侧另外过滤)
    const s = db.prepare('SELECT message_count, tool_call_count FROM sessions WHERE id = 1').get() as {
      message_count: number
      tool_call_count: number
    }
    expect(s).toEqual({ message_count: 4, tool_call_count: 1 })

    // 思考过程不进 messages_fts,正文正常进
    const fts = (db.prepare('SELECT content FROM messages_fts').all() as Array<{ content: string }>).map(
      (r) => r.content
    )
    expect(fts.some((c) => c.includes('THINKING_SECRET_MARKER'))).toBe(false)
    expect(fts.some((c) => c.includes('已修复登录问题'))).toBe(true)

    // 摘要器拿到的消息不含 thinking
    expect(seenMessages!.map((m) => m.role)).toEqual(['user', 'tool', 'assistant'])
    db.close()
  })

  it('解析器升版后首次重扫补入 thinking:消息行补上,但复用旧标题/摘要(不重调 LLM)', async () => {
    const db = freshDb()
    let calls = 0
    const ingest = createIngestService({
      sqlite: db,
      getSummarizer: () => ({
        id: 'spy',
        available: () => true,
        summarize: () => {
          calls++
          return { title: '旧标题', summary: '旧摘要' }
        }
      }),
      onIngest: () => {}
    })
    const base = {
      externalId: 'sess-upgrade-1',
      agentType: 'zcode' as const,
      cwd: 'H:/work/demo'
    }
    await ingest.ingestSessions([
      {
        ...base,
        messages: [
          { role: 'user', content: '问题' },
          { role: 'assistant', content: '回答' }
        ]
      }
    ])
    expect(calls).toBe(1)

    // 升级解析器后同一场会话多了 thinking 行 —— 内容哈希变了,但对话本体没变
    const res = await ingest.ingestSessions([
      {
        ...base,
        messages: [
          { role: 'user', content: '问题' },
          { role: 'thinking', content: '补捕的思考过程' },
          { role: 'assistant', content: '回答' }
        ]
      }
    ])
    expect(res.updated).toBe(1)
    expect(calls).toBe(1) // 不因补入 thinking 重新调摘要
    const s = db.prepare('SELECT title, summary FROM sessions WHERE external_id = ?').get('sess-upgrade-1')
    expect(s).toEqual({ title: '旧标题', summary: '旧摘要' })
    const roles = (
      db.prepare('SELECT role FROM session_messages WHERE session_id = 1 ORDER BY seq').all() as Array<{
        role: string
      }>
    ).map((r) => r.role)
    expect(roles).toEqual(['user', 'thinking', 'assistant'])
    db.close()
  })
})

describe('各适配器把思考过程捕获为 role:thinking', () => {
  it('zcode rollout: response.reasoningText → thinking(在 assistant 与 tool 之前)', () => {
    const text = JSON.stringify({
      sessionId: 'sess_r',
      startedAt: '2026-12-26T10:00:00Z',
      request: { messages: [{ role: 'user', content: '看看配置' }] },
      response: {
        reasoningText: '先读一下配置文件',
        text: '配置没问题',
        toolCalls: [{ toolName: 'Read', input: { file_path: 'a.json' } }]
      }
    })
    const s = parseZcodeRollout('x.jsonl', text)![0]
    expect(s.messages.map((m) => m.role)).toEqual(['user', 'thinking', 'assistant', 'tool'])
    expect(s.messages[1].content).toBe('先读一下配置文件')
  })

  it('claude 系: thinking 块 → role:thinking,不混进正文', () => {
    const line = JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-26T10:00:01Z',
      sessionId: 'claude-s1',
      cwd: 'F:/demo',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '先检查类型定义' },
          { type: 'text', text: '类型定义没问题' }
        ]
      }
    })
    const s = parseClaudeJsonl('x.jsonl', line)!
    expect(s.messages.map((m) => m.role)).toEqual(['thinking', 'assistant'])
    expect(s.messages[0].content).toBe('先检查类型定义')
    expect(s.messages[1].content).toBe('类型定义没问题')
  })

  it('codex: response_item reasoning 的 summary → role:thinking', () => {
    const lines = [
      JSON.stringify({ type: 'session_meta', payload: { session_id: 'codex-s1', cwd: 'F:/demo' } }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-26T10:00:01Z',
        payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: '定位失败用例' }] }
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-26T10:00:02Z',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已定位' }] }
      })
    ].join('\n')
    const s = parseCodexRollout('x.jsonl', lines)!
    expect(s.messages.map((m) => m.role)).toEqual(['thinking', 'assistant'])
    expect(s.messages[0].content).toBe('定位失败用例')
  })

  it('qwen: thought part 不再混进正文,而是 role:thinking', () => {
    const line = JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-26T10:00:01Z',
      sessionId: 'q1',
      cwd: 'F:/demo',
      message: {
        role: 'assistant',
        parts: [{ text: '思考内容', thought: true }, { text: '正文回答' }]
      }
    })
    const s = parseQwenJsonl('x.jsonl', line)!
    expect(s.messages.map((m) => m.role)).toEqual(['thinking', 'assistant'])
    expect(s.messages[0].content).toBe('思考内容')
    expect(s.messages[1].content).toBe('正文回答')
  })

  it('pi 系: thinking 块 → role:thinking', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-think-'))
    const file = path.join(dir, 's1.jsonl')
    const lines = [
      JSON.stringify({ type: 'session', id: 'pi-s1', cwd: 'F:/demo' }),
      JSON.stringify({
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '先读测试' },
            { type: 'text', text: '测试通过' }
          ]
        }
      })
    ].join('\n')
    fs.writeFileSync(file, lines)
    const s = parsePiSessionFile(file, 'pi')!
    expect(s.messages.map((m) => m.role)).toEqual(['thinking', 'assistant'])
    expect(s.messages[0].content).toBe('先读测试')
    fs.rmSync(dir, { recursive: true, force: true })
  })
})
