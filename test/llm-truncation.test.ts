import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import plugin, {
  LLM_DEFAULTS,
  LlmTruncatedError,
  normalizeReasoningEffort,
  openaiCompatRequest,
  readLlmReply
} from '../src/plugins/summarizer-llm'
import type { PluginContext, SummarizerProvider } from '../src/main/core/plugin-host'

/**
 * magpie 插件 issue #2616 的桌面端版本:推理型模型把输出预算花在「思考」上,
 * 回包被 token 上限截断。以前 callLlm 根本不看 finish_reason,半截 JSON 原样交给
 * 调用方 —— 整理记忆那边解析不出操作,就当成「没有需要变更」记了成功。
 */

type Refine = {
  available(): boolean
  refine(prompt: string, opts?: { system?: string; maxTokens?: number; timeoutMs?: number }): Promise<string>
}

let registered: SummarizerProvider | null = null
let refine: Refine | null = null
let settings: Map<string, unknown>
let handlers: Map<string, (payload: unknown) => unknown>

function boot(values: Record<string, unknown> = {}): void {
  settings = new Map<string, unknown>(Object.entries(values))
  handlers = new Map()
  const ctx = {
    id: 'summarizer-llm',
    log: { info: () => {}, warn: () => {}, error: () => {} },
    settings: {
      get: <T,>(k: string, d: T): T => (settings.has(k) ? (settings.get(k) as T) : d),
      set: (k: string, v: unknown) => {
        settings.set(k, v)
      }
    },
    events: { on: () => () => {}, emit: () => {} },
    summarizer: {
      registerProvider: (p: SummarizerProvider) => {
        registered = p
      },
      pickActive: () => null
    },
    services: {
      provide: (_name: string, s: unknown) => {
        refine = s as Refine
      },
      use: () => {
        throw new Error('not needed')
      }
    },
    ipc: {
      handle: (n: string, h: (payload: unknown) => unknown) => {
        handlers.set(n, h)
      },
      call: async () => {
        throw new Error('not needed')
      }
    }
  } as unknown as PluginContext
  plugin.init(ctx)
}

const reply = (payload: unknown) =>
  vi.fn(
    async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } })
  )

const OPENAI = {
  provider: 'openai',
  openaiBaseUrl: 'http://127.0.0.1:9/v1',
  openaiKey: 'k',
  openaiModel: 'reasoner'
}

describe('readLlmReply / reasoning_effort(纯函数)', () => {
  it('OpenAI 兼容:finish_reason=length 即截断(大小写不敏感),正文原样', () => {
    expect(
      readLlmReply('openai', { choices: [{ message: { content: '{"project":[' }, finish_reason: 'length' }] })
    ).toEqual({ text: '{"project":[', truncated: true })
    expect(
      readLlmReply('openai', { choices: [{ message: { content: '{"project":[]}' }, finish_reason: 'STOP' }] })
    ).toEqual({ text: '{"project":[]}', truncated: false })
    // 预算全花在 reasoning_content 上、正文为 null:同样算截断,而不是「空输出」
    expect(readLlmReply('openai', { choices: [{ message: { content: null }, finish_reason: 'length' }] })).toEqual(
      { text: '', truncated: true }
    )
  })

  it('Anthropic stop_reason=max_tokens / Ollama done_reason=length 同样算截断', () => {
    expect(readLlmReply('anthropic', { content: [{ type: 'text', text: '{"a"' }], stop_reason: 'max_tokens' })).toEqual(
      { text: '{"a"', truncated: true }
    )
    expect(readLlmReply('anthropic', { content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn' })).toEqual(
      { text: '{}', truncated: false }
    )
    expect(readLlmReply('ollama', { message: { content: '{"a"' }, done: true, done_reason: 'length' })).toEqual({
      text: '{"a"',
      truncated: true
    })
    expect(readLlmReply('ollama', { message: { content: '{}' }, done: true })).toEqual({
      text: '{}',
      truncated: false
    })
  })

  it('reasoning_effort 只认白名单(大小写不敏感),其余一律不发送', () => {
    expect(normalizeReasoningEffort('Low')).toBe('low')
    expect(normalizeReasoningEffort('none')).toBe('none')
    expect(normalizeReasoningEffort('')).toBeNull()
    expect(normalizeReasoningEffort(undefined)).toBeNull()
    expect(normalizeReasoningEffort('ultra')).toBeNull()
  })

  it('请求体:填了合法值才带 reasoning_effort;默认不带', () => {
    const base = { ...LLM_DEFAULTS, ...OPENAI }
    expect('reasoning_effort' in openaiCompatRequest(base, 'hi', 300).body).toBe(false)
    expect(openaiCompatRequest({ ...base, reasoningEffort: 'low' }, 'hi', 300).body.reasoning_effort).toBe('low')
    expect('reasoning_effort' in openaiCompatRequest({ ...base, reasoningEffort: 'ultra' }, 'hi', 300).body).toBe(false)
  })
})

describe('llm-refine(结构化任务):截断自动提额重试,仍截断则失败', () => {
  beforeEach(() => {
    handlers = new Map()
    boot(OPENAI)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('finish_reason=length → 自动提额重试(5000→10000→20000),全截断才抛 LlmTruncatedError', async () => {
    const spy = reply({
      choices: [{ message: { content: '{"project": [{"op":"add","kind":"fact","content":"半' }, finish_reason: 'length' }]
    })
    vi.stubGlobal('fetch', spy)
    await expect(refine!.refine('p', { maxTokens: 5000 })).rejects.toBeInstanceOf(LlmTruncatedError)
    await expect(refine!.refine('p', { maxTokens: 5000 })).rejects.toThrow(/上限\(20000\)截断\(已自动提额重试 2 次/)
    const budgets = spy.mock.calls.map(
      (c) => (JSON.parse(String(c[1]?.body)) as { max_tokens: number }).max_tokens
    )
    expect(budgets).toEqual([5000, 10000, 20000, 5000, 10000, 20000])
  })

  it('首次截断、提额后成功 → 返回正文(不再报错)', async () => {
    let n = 0
    const spy = vi.fn(async (_url: string, _init?: RequestInit) => {
      n++
      const payload =
        n === 1
          ? { choices: [{ message: { content: '{"project": [{"op":"add"' }, finish_reason: 'length' }] }
          : { choices: [{ message: { content: '{"project":[]}' }, finish_reason: 'stop' }] }
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    vi.stubGlobal('fetch', spy)
    await expect(refine!.refine('p', { maxTokens: 5000 })).resolves.toBe('{"project":[]}')
    expect(spy).toHaveBeenCalledTimes(2)
    const budgets = spy.mock.calls.map(
      (c) => (JSON.parse(String(c[1]?.body)) as { max_tokens: number }).max_tokens
    )
    expect(budgets).toEqual([5000, 10000])
  })

  it('提额封顶 32768:起始 20000 时只再试一次 32768', async () => {
    const spy = reply({ choices: [{ message: { content: '{"p":' }, finish_reason: 'length' }] })
    vi.stubGlobal('fetch', spy)
    await expect(refine!.refine('p', { maxTokens: 20000 })).rejects.toThrow(
      /上限\(32768\)截断\(已自动提额重试 1 次/
    )
    const budgets = spy.mock.calls.map(
      (c) => (JSON.parse(String(c[1]?.body)) as { max_tokens: number }).max_tokens
    )
    expect(budgets).toEqual([20000, 32768])
  })

  it('提额请求被服务端拒绝(400)时仍报截断错误,而不是裸 HTTP 400', async () => {
    let n = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        n++
        if (n === 1) {
          return new Response(
            JSON.stringify({ choices: [{ message: { content: '{"p":' }, finish_reason: 'length' }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        return new Response('max_tokens exceeds model limit', { status: 400 })
      })
    )
    await expect(refine!.refine('p', { maxTokens: 5000 })).rejects.toThrow(
      /上限\(5000\)截断\(已自动提额重试 1 次仍未完成\)/
    )
  })

  it('finish_reason=stop → 原样返回正文', async () => {
    vi.stubGlobal('fetch', reply({ choices: [{ message: { content: '{"project":[]}' }, finish_reason: 'stop' }] }))
    await expect(refine!.refine('p', { maxTokens: 5000 })).resolves.toBe('{"project":[]}')
  })

  it('Anthropic stop_reason=max_tokens / Ollama done_reason=length 同样报截断', async () => {
    vi.stubGlobal('fetch', reply({ content: [{ type: 'text', text: '{"confl' }], stop_reason: 'max_tokens' }))
    boot({ ...OPENAI, provider: 'anthropic', anthropicKey: 'k', anthropicModel: 'm' })
    await expect(refine!.refine('p')).rejects.toBeInstanceOf(LlmTruncatedError)

    vi.stubGlobal('fetch', reply({ message: { content: '{"a"' }, done: true, done_reason: 'length' }))
    boot({ ...OPENAI, provider: 'ollama', ollamaModel: 'm' })
    await expect(refine!.refine('p')).rejects.toBeInstanceOf(LlmTruncatedError)
  })

  it('jsonMaxTokens 设置后覆盖任务自带的输出上限(请求体 max_tokens 可见)', async () => {
    const spy = reply({ choices: [{ message: { content: '{}' }, finish_reason: 'stop' }] })
    vi.stubGlobal('fetch', spy)
    boot(OPENAI)
    await refine!.refine('p', { maxTokens: 3500 })
    const maxTokensOf = (i: number): number =>
      (JSON.parse(String(spy.mock.calls[i][1]?.body)) as { max_tokens: number }).max_tokens
    expect(maxTokensOf(0)).toBe(3500)
    boot({ ...OPENAI, jsonMaxTokens: '8192' })
    await refine!.refine('p', { maxTokens: 3500 })
    expect(maxTokensOf(1)).toBe(8192)
  })

  it('会话摘要不要求完整:截断的标题/摘要照旧交给容错解析,不抛错', async () => {
    vi.stubGlobal(
      'fetch',
      reply({
        choices: [
          { message: { content: '{"title":"被截断但", "summary": "目标: 做完了' }, finish_reason: 'length' }
        ]
      })
    )
    const out = await registered!.summarize!({ agentType: 'zcode', messages: [{ role: 'user', content: '做完了' }] })
    // 半截 JSON 解析不出完整结构 → 容错解析给 null,由上层回落规则摘要;关键是**不抛错**
    expect(out).toBeNull()
  })

  it('测试连接:推理型模型把 512 token 花光 → 仍报连接成功并说明原因', async () => {
    vi.stubGlobal('fetch', reply({ choices: [{ message: { content: null }, finish_reason: 'length' }] }))
    boot(OPENAI)
    const res = (await handlers.get('testConnection')!({})) as { ok: boolean; message: string }
    expect(res.ok).toBe(true)
    expect(res.message).toContain('推理型模型')
  })

  it('setConfig:输出上限只收 512~32768 的整数;推理强度只收白名单值', () => {
    boot(OPENAI)
    handlers.get('setConfig')!({ jsonMaxTokens: '8192', reasoningEffort: 'low' })
    expect(Object.fromEntries(settings)).toMatchObject({ jsonMaxTokens: '8192', reasoningEffort: 'low' })
    handlers.get('setConfig')!({ jsonMaxTokens: 'abc' })
    handlers.get('setConfig')!({ jsonMaxTokens: '100' })
    handlers.get('setConfig')!({ jsonMaxTokens: '40000' })
    handlers.get('setConfig')!({ reasoningEffort: 'ultra' })
    expect(Object.fromEntries(settings)).toMatchObject({ jsonMaxTokens: '8192', reasoningEffort: 'low' })
  })
})
