import { LLM_PRESETS, presetById } from '../../shared/llm-presets'
import type { MemorySQLPlugin, SummarizerProvider } from '../../main/core/plugin-host'
import { redactWithCount } from '../../main/core/redact'
import type { RawMessage } from '../../shared/types'

const LLM_PRESET_IDS = LLM_PRESETS.map((p) => p.id)

/** LLM provider ids the settings UI offers. */
export type LlmProviderId = 'none' | 'openai' | 'anthropic' | 'ollama'

export interface LlmConfig {
  provider: LlmProviderId
  /** OpenAI 兼容预设 id('' = 未选);认证/token 策略跟随预设 */
  preset: string
  openaiKey: string
  openaiBaseUrl: string
  openaiModel: string
  anthropicKey: string
  anthropicBaseUrl: string
  anthropicModel: string
  ollamaUrl: string
  ollamaModel: string
  /**
   * 结构化任务(项目总结 / 记忆整理 / 冲突检测)的输出 token 上限;'' = 用各任务自带的默认值。
   * 推理型模型把输出预算花在「思考」上,正文容易被上限截断 —— 截断按失败处理
   * (见 LlmTruncatedError),这时调高它。
   */
  jsonMaxTokens: string
  /**
   * OpenAI 兼容引擎的 `reasoning_effort`;'' = 不发送。只在服务商明确支持时填写
   * (给不支持的模型发会 400)。降低推理强度 = 把 token 预算让给 JSON 正文。
   */
  reasoningEffort: string
}

export const LLM_DEFAULTS: LlmConfig = {
  provider: 'none',
  preset: '',
  openaiKey: '',
  openaiBaseUrl: 'https://api.openai.com/v1',
  openaiModel: 'gpt-4o-mini',
  anthropicKey: '',
  anthropicBaseUrl: 'https://api.anthropic.com',
  anthropicModel: 'claude-3-5-haiku-latest',
  ollamaUrl: 'http://127.0.0.1:11434',
  ollamaModel: 'qwen2.5:7b',
  jsonMaxTokens: '',
  reasoningEffort: ''
}

/** `reasoning_effort` 的合法取值(各家 OpenAI 兼容实现的最大公约数);其余一律不发送。 */
const REASONING_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high'])

/** 设置里的推理强度 → 请求字段值;空或不认识 → null(不发送,免得不支持的端点回 400)。 */
export function normalizeReasoningEffort(value: string | undefined): string | null {
  const v = (value ?? '').trim().toLowerCase()
  return REASONING_EFFORTS.has(v) ? v : null
}

/**
 * 模型输出被 token 上限截断(OpenAI 兼容 `finish_reason=length` / Anthropic
 * `stop_reason=max_tokens` / Ollama `done_reason=length`)。
 *
 * 结构化任务(整理记忆、项目总结、冲突检测)拿到半截 JSON 时**必须**按失败处理。
 * magpie 插件 issue #2616:推理型模型把输出预算全花在「思考」上,回包只剩
 * `{"merge":[`,调用方解析不出操作就当成「无需修改」记了成功 —— 改动全丢,
 * 而且下一轮不会再重试。这里把它变成一个明确的错误。
 */
export class LlmTruncatedError extends Error {
  constructor(
    readonly maxTokens: number,
    /** 已自动提额重试的次数(0 = 没重试过;>0 时说明提额后仍被截断或提额请求被拒) */
    readonly retries = 0
  ) {
    super(
      retries > 0
        ? `LLM 输出被 token 上限(${maxTokens})截断(已自动提额重试 ${retries} 次仍未完成)。` +
            '可在 设置 → 智能引擎 调高「结构化任务输出上限」、降低推理强度,或换非推理模型'
        : `LLM 输出被 token 上限(${maxTokens})截断,已按失败处理(结果不完整)。` +
            '推理型模型会把输出预算花在思考上:在 设置 → 智能引擎 调高「结构化任务输出上限」、' +
            '降低推理强度,或换非推理模型'
    )
    this.name = 'LlmTruncatedError'
  }
}

/** 结构化任务输出预算的硬上限(与设置页 jsonMaxTokens 的校验上限一致) */
const JSON_TOKENS_CEILING = 32768
/** 被截断后自动提额的次数(base → 2x → 4x,封顶 32768);仍截断才报错 */
const TRUNCATION_RETRY_LIMIT = 2

function coerceContent(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw)) {
    return raw
      .map((item) => {
        if (typeof item === 'string') return item
        if (item && typeof item === 'object') {
          const rec = item as { type?: unknown; text?: unknown }
          if (rec.type === 'thinking' || rec.type === 'reasoning') return ''
          return typeof rec.text === 'string' ? rec.text : ''
        }
        return ''
      })
      .join('')
  }
  return ''
}

/** 剥离推理模型混入正文的 `<think>...</think>`(以及被上限截在半路的未闭合 `<think>...`)。 */
export function stripThinkBlocks(raw: string): string {
  if (!/<think\b/i.test(raw)) return raw
  let s = raw.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '')
  const unclosed = s.search(/<think\b[^>]*>/i)
  if (unclosed >= 0) s = s.slice(0, unclosed)
  return s.trimStart()
}

/** 从三家响应里取正文与「是否被上限截断」(纯函数,各家字段由单测锁定)。 */
export function readLlmReply(
  provider: LlmProviderId,
  data: Record<string, unknown>
): { text: string; truncated: boolean } {
  if (provider === 'anthropic') {
    return {
      text: stripThinkBlocks(coerceContent(data.content)),
      truncated: data.stop_reason === 'max_tokens'
    }
  }
  if (provider === 'ollama') {
    const message = data.message as { content?: unknown } | undefined
    return {
      text: stripThinkBlocks(coerceContent(message?.content)),
      truncated: String(data.done_reason ?? '').toLowerCase() === 'length'
    }
  }
  const choices = data.choices as
    | Array<{ message?: { content?: unknown }; finish_reason?: string }>
    | undefined
  return {
    text: stripThinkBlocks(coerceContent(choices?.[0]?.message?.content)),
    truncated: String(choices?.[0]?.finish_reason ?? '').toLowerCase() === 'length'
  }
}

const SYSTEM_PROMPT =
  '你是开发会话摘要器。阅读一次人机协作开发会话的片段,输出严格的 JSON(不要 markdown 代码块,不要多余文字):' +
  '{"title":"不超过40字的会话标题","summary":"三行以内,格式:目标: …\\n结果: …\\n规模: N条消息"}'

/** Deterministic transcript builder — keeps prompts small and testable. */
export function buildTranscript(messages: RawMessage[]): string {
  const users = messages.filter((m) => m.role === 'user')
  const assistants = messages.filter((m) => m.role === 'assistant')
  const tools = messages.filter((m) => m.role === 'tool')
  const clip = (s: string, n: number): string => {
    const t = s.replace(/\s+/g, ' ').trim()
    return t.length > n ? `${t.slice(0, n)}…` : t
  }
  const parts = [
    users[0] && `用户最初请求: ${clip(users[0].content, 800)}`,
    users[1] && `用户后续请求: ${clip(users[1].content, 300)}`,
    assistants.length > 0 && `助手最终回复: ${clip(assistants[assistants.length - 1].content, 600)}`,
    `统计: ${messages.length} 条消息, ${tools.length} 次工具调用`
  ].filter(Boolean)
  return parts.join('\n')
}

function balancedBraceEnd(s: string, start: number): number {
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

function tryParseSummaryJson(raw: string): { title: string; summary: string } | null {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object') {
      const rec = parsed as { title?: unknown; summary?: unknown }
      if (typeof rec.title === 'string' && rec.title.trim()) {
        return {
          title: rec.title.trim().slice(0, 80),
          summary: String(rec.summary ?? '').slice(0, 600)
        }
      }
    }
  } catch {
    /* fall through */
  }
  return null
}

/** Tolerant parser: strict JSON / balanced `{...}` preferred, line-heuristic fallback. */
export function parseLlmResponse(text: string): { title: string; summary: string } | null {
  const cleaned = stripThinkBlocks(text).replace(/```json|```/gi, '').trim()
  if (!cleaned) return null
  const direct = tryParseSummaryJson(cleaned)
  if (direct) return direct
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i] !== '{') continue
    const end = balancedBraceEnd(cleaned, i)
    if (end < 0) break
    const hit = tryParseSummaryJson(cleaned.slice(i, end + 1))
    if (hit) return hit
    i = end
  }
  const isIgnoredLine = (l: string): boolean =>
    /^<\/?think\b/i.test(l) || /^[{[\]},"]/.test(l) || l.includes('":')
  const lines = cleaned
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !isIgnoredLine(l))
  const titleIdx = lines.findIndex((l) => l.length >= 4)
  if (titleIdx < 0) return null
  const title = lines[titleIdx]
  return {
    title: title.replace(/^["']|["']$/g, '').slice(0, 80),
    summary: lines.slice(titleIdx + 1).join('\n').slice(0, 600)
  }
}

/**
 * OpenAI 兼容请求三件套(纯函数,兼容策略由单测锁定):
 *
 * 认证 —— 有 key 时同时发 `Authorization: Bearer` 与 `api-key` 双头:MiMo 只认
 * api-key,其他家认 Bearer,多余的头一律被忽略(双发已在 check-llm/看板链路长期
 * 验证)。免 key 预设(本地反代/自定义网关)两个头都不发。
 *
 * token 上限 —— 默认只发 `max_tokens`(OpenAI 严格模式对两字段同发会 400);
 * 需要 `max_completion_tokens` 的家(MiMo)由预设声明 tokens:'both'。
 */
export function openaiCompatRequest(
  cfg: Pick<LlmConfig, 'preset' | 'openaiBaseUrl' | 'openaiKey' | 'openaiModel'> &
    Partial<Pick<LlmConfig, 'reasoningEffort'>>,
  transcript: string,
  maxTokens: number,
  system: string = SYSTEM_PROMPT
): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const key = cfg.openaiKey.trim()
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (key) {
    headers.Authorization = `Bearer ${key}`
    headers['api-key'] = key
  }
  const effort = normalizeReasoningEffort(cfg.reasoningEffort)
  const body: Record<string, unknown> = {
    model: cfg.openaiModel,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: transcript }
    ],
    max_tokens: maxTokens
  }
  // OpenAI o 系列 / gpt-5 在开启推理时拒绝非默认 temperature(直接 400)
  if (!effort || effort === 'none') {
    body.temperature = 0.2
  }
  if ((presetById(cfg.preset)?.tokens ?? 'max_tokens') === 'both') {
    body.max_completion_tokens = maxTokens
  }
  // 推理强度:只在用户显式填了合法值时发送(不填就不带这个字段)
  if (effort) body.reasoning_effort = effort
  return {
    url: `${cfg.openaiBaseUrl.replace(/\/$/, '')}/chat/completions`,
    headers,
    body
  }
}

/** OpenAI 兼容端点是否就绪:Base URL 必填;key 仅对非免 key 预设必填。 */
export function isOpenaiReady(cfg: Pick<LlmConfig, 'preset' | 'openaiBaseUrl' | 'openaiKey'>): boolean {
  if (cfg.openaiBaseUrl.trim().length === 0) return false
  if (cfg.openaiKey.trim().length > 0) return true
  return presetById(cfg.preset)?.keyless === true
}

/**
 * 一份配置(无论来自 settings 还是 UI 草稿)当前是否可用。
 * provider.available() 只看已保存配置 —— 测试连接要用这份函数评 UI 传入的草稿,
 * 否则"没保存就点测试"永远报配置不完整(用户实测踩到)。
 */
export function isLlmReady(cfg: LlmConfig): boolean {
  if (cfg.provider === 'none') return false
  if (cfg.provider === 'openai') return isOpenaiReady(cfg)
  if (cfg.provider === 'anthropic') return cfg.anthropicKey.trim().length > 0
  return cfg.ollamaUrl.trim().length > 0
}

/**
 * 把 UI 传入的未保存草稿字段合并到已保存配置上(测试连接 / 拉模型列表共用)。
 * 掩码 Key(`••••••••`)与非法枚举值自动跳过,不会污染内存副本。
 */
export function applyDraftPatch(base: LlmConfig, payload: unknown): LlmConfig {
  const cfg: LlmConfig = { ...base }
  if (!payload || typeof payload !== 'object') return cfg
  const patch = payload as Partial<LlmConfig>
  const masked = (k: string): boolean => k.endsWith('Key')
  for (const key of Object.keys(LLM_DEFAULTS) as Array<keyof LlmConfig>) {
    const v = patch[key]
    if (typeof v !== 'string' || (masked(key) && v.startsWith('•'))) continue
    if (key === 'provider' && !['none', 'openai', 'anthropic', 'ollama'].includes(v)) continue
    if (key === 'preset' && !LLM_PRESET_IDS.includes(v) && v !== '') continue
    ;(cfg as unknown as Record<string, string>)[key] = v
  }
  return cfg
}

function adaptOpenai400Body(
  body: Record<string, unknown>,
  errText: string,
  maxTokens: number
): boolean {
  let adapted = false
  if (/reasoning_effort/i.test(errText) && 'reasoning_effort' in body) {
    delete body.reasoning_effort
    adapted = true
  }
  if (/max_(?:completion_)?tokens/i.test(errText)) {
    const hasMax = 'max_tokens' in body
    const hasComp = 'max_completion_tokens' in body
    if (hasMax && hasComp) {
      if (/['"`]?max_tokens['"`]?\s+is\s+not\s+supported/i.test(errText)) {
        delete body.max_tokens
      } else {
        delete body.max_completion_tokens
      }
      adapted = true
    } else if (hasMax) {
      delete body.max_tokens
      body.max_completion_tokens = maxTokens
      adapted = true
    } else if (hasComp) {
      delete body.max_completion_tokens
      body.max_tokens = maxTokens
      adapted = true
    }
  }
  if (/\btemperature\b/i.test(errText) && 'temperature' in body) {
    delete body.temperature
    adapted = true
  }
  return adapted
}

async function callLlm(
  cfg: LlmConfig,
  transcript: string,
  // 默认 800:会话摘要(标题+几行摘要)在 300 下对推理型模型(MiMo/DeepSeek
  // reasoner 类)会被思考 token 吃光而截断 → 解析失败 → 摘要静默退化成空串。
  maxTokens = 800,
  system?: string,
  timeoutMs = 45_000,
  /**
   * requireComplete:结构化任务用 —— 回包被 token 上限截断时抛 LlmTruncatedError,
   * 而不是把半截正文交给调用方(调用方解析不出操作会误判成「无需修改」)。
   * 会话摘要不要求:半截标题/摘要照旧交给容错解析。
   */
  opts: { requireComplete?: boolean } = {}
): Promise<string> {
  transcript = redactWithCount(transcript).text
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    let url: string
    let headers: Record<string, string>
    let body: unknown
    if (cfg.provider === 'openai') {
      const plan = openaiCompatRequest(cfg, transcript, maxTokens, system)
      url = plan.url
      headers = plan.headers
      body = plan.body
    } else if (cfg.provider === 'anthropic') {
      url = `${cfg.anthropicBaseUrl.replace(/\/$/, '')}/v1/messages`
      headers = {
        'Content-Type': 'application/json',
        'x-api-key': cfg.anthropicKey,
        'anthropic-version': '2023-06-01'
      }
      body = {
        model: cfg.anthropicModel,
        max_tokens: maxTokens,
        system: system ?? SYSTEM_PROMPT,
        messages: [{ role: 'user', content: transcript }]
      }
    } else {
      url = `${cfg.ollamaUrl.replace(/\/$/, '')}/api/chat`
      headers = { 'Content-Type': 'application/json' }
      body = {
        model: cfg.ollamaModel,
        stream: false,
        messages: [
          { role: 'system', content: system ?? SYSTEM_PROMPT },
          { role: 'user', content: transcript }
        ],
        options: { temperature: 0.2, num_predict: maxTokens }
      }
    }
    let res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    })
    if (!res.ok && cfg.provider === 'openai' && res.status === 400) {
      const errText = await res.text()
      if (adaptOpenai400Body(body as Record<string, unknown>, errText, maxTokens)) {
        res = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: controller.signal
        })
      } else {
        throw new Error(`LLM HTTP ${res.status}: ${errText.slice(0, 200)}`)
      }
    }
    if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
    const data = (await res.json()) as Record<string, unknown>
    const reply = readLlmReply(cfg.provider, data)
    if (opts.requireComplete && reply.truncated) throw new LlmTruncatedError(maxTokens)
    return reply.text
  } finally {
    clearTimeout(timer)
  }
}

const plugin: MemorySQLPlugin = {
  manifest: {
    id: 'summarizer-llm',
    name: 'Summarizer: LLM (optional)',
    version: '0.2.0'
  },

  init(ctx) {
    const getConfig = (): LlmConfig => {
      const merged = { ...LLM_DEFAULTS }
      const rec = merged as unknown as Record<string, unknown>
      for (const key of Object.keys(LLM_DEFAULTS)) {
        rec[key] = ctx.settings.get(key, LLM_DEFAULTS[key as keyof LlmConfig])
      }
      return merged
    }

    const provider: SummarizerProvider = {
      id: 'llm',
      available: () => isLlmReady(getConfig()),
      summarize: async (input) => {
        const cfg = getConfig()
        if (!provider.available()) return null
        const text = await callLlm(cfg, buildTranscript(input.messages))
        return parseLlmResponse(text)
      }
    }

    // registered BEFORE summarizer-rules (host picks the first available),
    // so a configured LLM wins and everything falls back to rules otherwise
    ctx.summarizer.registerProvider(provider)

    // raw completion access for other plugins (memory refinement, project
    // digest etc.). system/maxTokens 可覆盖 —— 会话摘要走默认 SYSTEM_PROMPT,
    // 其他用途传自己的系统提示词;describe() 给调用方标注产物来源模型。
    /**
     * 结构化任务的输出上限覆盖:'' = 各任务自带默认(整理 5000/3500、总结 3200~8000…)。
     * 一旦设置就对所有 JSON 任务生效 —— 用推理型模型的用户不必知道每个任务的内部预算。
     */
    const jsonMaxTokens = (): number => {
      const raw = Number(ctx.settings.get<string>('jsonMaxTokens', ''))
      if (!Number.isFinite(raw) || raw <= 0) return 0
      return Math.min(JSON_TOKENS_CEILING, Math.max(512, Math.floor(raw)))
    }
    ctx.services.provide('llm-refine', {
      available: () => provider.available(),
      refine: async (
        prompt: string,
        opts?: { system?: string; maxTokens?: number; timeoutMs?: number }
      ): Promise<string> => {
        const explicit = jsonMaxTokens()
        let budget = explicit > 0 ? explicit : (opts?.maxTokens ?? 2000)
        let retries = 0
        let lastTruncated: LlmTruncatedError | null = null
        for (;;) {
          try {
            return await callLlm(
              getConfig(),
              prompt,
              budget,
              opts?.system,
              opts?.timeoutMs,
              // 结构化结果必须完整:半截 JSON 对调用方来说比报错更糟(会被当成「无需修改」)
              { requireComplete: true }
            )
          } catch (err) {
            if (!(err instanceof LlmTruncatedError)) {
              // 自动提额重试阶段失败:服务端可能拒绝更大的 max_tokens(模型硬上限更低)。
              // 保留截断错误(带原始上限与重试次数)比裸 HTTP 400 更有指导性。
              if (lastTruncated) {
                ctx.log.warn(`llm-refine escalation at max_tokens=${budget} failed:`, err)
                throw new LlmTruncatedError(lastTruncated.maxTokens, retries)
              }
              throw err
            }
            lastTruncated = err
            const next = Math.min(JSON_TOKENS_CEILING, budget * 2)
            if (retries >= TRUNCATION_RETRY_LIMIT || next <= budget) {
              throw new LlmTruncatedError(budget, retries)
            }
            retries += 1
            ctx.log.warn(
              `llm-refine 输出被上限(${budget})截断,自动提额到 ${next} 后重试(${retries}/${TRUNCATION_RETRY_LIMIT})`
            )
            budget = next
          }
        }
      },
      describe: (): string => {
        const cfg = getConfig()
        if (cfg.provider === 'openai') return cfg.openaiModel || 'openai-compat'
        if (cfg.provider === 'anthropic') return cfg.anthropicModel || 'anthropic'
        if (cfg.provider === 'ollama') return `ollama:${cfg.ollamaModel}`
        return 'llm'
      }
    })

    // 真发一次补全的连通性自检 —— listModels 只证明鉴权通过,不证明模型能用。
    // 接受可选的未保存配置(UI 直接测界面当前值,不落盘;掩码 Key 会被跳过)。
    ctx.ipc.handle('testConnection', async (payload) => {
      const cfg = applyDraftPatch(getConfig(), payload)
      if (cfg.provider === 'none') return { ok: false as const, message: '请先选择 LLM 引擎' }
      if (!isLlmReady(cfg)) return { ok: false as const, message: '配置不完整(缺 API Key 或 Base URL)' }
      const t0 = Date.now()
      try {
        // 512 上限给推理型模型留出思考 token(MiMo 实测一次推理就烧 ~136)
        const text = await callLlm(
          cfg,
          '连通性测试,请直接回复两个字符:ok',
          512,
          undefined,
          undefined,
          { requireComplete: true }
        )
        const ms = Date.now() - t0
        if (!text.trim()) {
          return { ok: false as const, message: `服务有响应但内容为空(${ms}ms),可能是推理型模型被 token 上限截断`, ms }
        }
        return { ok: true as const, message: `连接成功(${ms}ms):${text.trim().slice(0, 40)}`, ms }
      } catch (e) {
        // 推理型模型把 512 token 的测试预算全花在思考上:HTTP 是通的,不算「连接失败」
        if (e instanceof LlmTruncatedError) {
          const ms = Date.now() - t0
          return {
            ok: true as const,
            message: `连接成功(${ms}ms);这是推理型模型,512 token 的测试预算被思考占满 —— 正式任务请留意「结构化任务输出上限」`,
            ms
          }
        }
        return { ok: false as const, message: `连接失败:${String(e instanceof Error ? e.message : e)}` }
      }
    })

    // fetch available models from the configured (or draft) provider
    ctx.ipc.handle('listModels', async (payload) => {
      const cfg = applyDraftPatch(getConfig(), payload)
      try {
        if (cfg.provider === 'none') return { ok: false as const, message: '请先选择 LLM 引擎' }
        if (!isLlmReady(cfg)) return { ok: false as const, message: '配置不完整(缺 API Key 或 Base URL)' }
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 15_000)
        let models: string[]
        try {
          if (cfg.provider === 'openai') {
            const key = cfg.openaiKey.trim()
            const headers: Record<string, string> = {}
            if (key) {
              headers.Authorization = `Bearer ${key}`
              headers['api-key'] = key
            }
            const res = await fetch(`${cfg.openaiBaseUrl.replace(/\/$/, '')}/models`, {
              headers,
              signal: controller.signal
            })
            if (!res.ok) throw new Error(`HTTP ${res.status}`)
            const data = (await res.json()) as { data?: Array<{ id?: string }> }
            models = (data.data ?? []).map((m) => m.id ?? '').filter(Boolean)
          } else if (cfg.provider === 'anthropic') {
            const res = await fetch(`${cfg.anthropicBaseUrl.replace(/\/$/, '')}/v1/models`, {
              headers: { 'x-api-key': cfg.anthropicKey, 'anthropic-version': '2023-06-01' },
              signal: controller.signal
            })
            if (!res.ok) throw new Error(`HTTP ${res.status}`)
            const data = (await res.json()) as { data?: Array<{ id?: string }> }
            models = (data.data ?? []).map((m) => m.id ?? '').filter(Boolean)
          } else {
            const res = await fetch(`${cfg.ollamaUrl.replace(/\/$/, '')}/api/tags`, {
              signal: controller.signal
            })
            if (!res.ok) throw new Error(`HTTP ${res.status}`)
            const data = (await res.json()) as { models?: Array<{ name?: string }> }
            models = (data.models ?? []).map((m) => m.name ?? '').filter(Boolean)
          }
        } finally {
          clearTimeout(timer)
        }
        if (models.length === 0) return { ok: false as const, message: '提供商返回了空模型列表' }
        return { ok: true as const, models }
      } catch (e) {
        return { ok: false as const, message: `获取模型列表失败: ${String(e)}` }
      }
    })

    ctx.ipc.handle('getConfig', () => {
      const cfg = getConfig()
      // never leak the raw key to the renderer
      return {
        ...cfg,
        openaiKey: cfg.openaiKey ? '•'.repeat(8) : '',
        anthropicKey: cfg.anthropicKey ? '•'.repeat(8) : '',
        hasOpenaiKey: cfg.openaiKey.trim().length > 0,
        hasAnthropicKey: cfg.anthropicKey.trim().length > 0,
        available: provider.available()
      }
    })
    ctx.ipc.handle('setConfig', (payload) => {
      const next = (payload ?? {}) as Partial<LlmConfig>
      const VALID_PROVIDERS = new Set<string>(['none', 'openai', 'anthropic', 'ollama'])
      const VALID_PRESETS = new Set<string>(['', ...LLM_PRESET_IDS])
      for (const key of Object.keys(LLM_DEFAULTS) as Array<keyof LlmConfig>) {
        if (!(key in next)) continue
        const value = next[key]
        // every field is a string; anything else would poison available()/URL building
        if (typeof value !== 'string') continue
        if (key === 'provider' && !VALID_PROVIDERS.has(value)) continue
        if (key === 'preset' && !VALID_PRESETS.has(value)) continue
        // 结构化任务输出上限:'' 或 512~32768 的整数;其余(负数/小数/乱填)不落盘
        if (key === 'jsonMaxTokens' && value.trim() !== '') {
          const n = Number(value.trim())
          if (!Number.isInteger(n) || n < 512 || n > 32768) continue
        }
        if (key === 'reasoningEffort' && value.trim() !== '' && !normalizeReasoningEffort(value)) continue
        // masked values from the UI never overwrite a stored key
        if ((key === 'openaiKey' || key === 'anthropicKey') && value.startsWith('•')) continue
        ctx.settings.set(key, value)
      }
      return { ok: true }
    })
  }
}

export default plugin
