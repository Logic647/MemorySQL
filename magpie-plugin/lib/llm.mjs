// 复用 magpie 网关上已经配置好的模型：插件跑在 magpie 的 Bun 宿主里，
// 直接请求本机 gateway（loopback 不需要 key）。
//
// 模型优先级：插件设置里选的 > magpie 记忆蒸馏上次用的模型（distill.json
// 的 lastModel）> 网关 /v1/models 的第一个。全部失败就退回规则，不阻塞。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DEFAULT_GATEWAY = 'http://127.0.0.1:3425'
let cachedModels = null

export function magpieConfigDir() {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
  return path.join(base, 'magpie')
}

/** gateway.json 的 addr 形如 "[::]:3425" / "127.0.0.1:3425" */
export function gatewayBase(options = {}) {
  if (typeof options.gateway === 'string' && /^https?:\/\//i.test(options.gateway.trim())) {
    return options.gateway.trim().replace(/\/+$/, '')
  }
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(magpieConfigDir(), 'gateway.json'), 'utf8'))
    const match = String(cfg?.addr ?? '').match(/:(\d+)\s*$/)
    if (match) return `http://127.0.0.1:${match[1]}`
  } catch {
    /* 网关没起来/文件不在 —— 用默认端口 */
  }
  return DEFAULT_GATEWAY
}

/** magpie 记忆蒸馏上次使用的模型，作为本插件的默认模型。 */
export function magpieMemoryModel() {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(magpieConfigDir(), 'distill.json'), 'utf8'))
    return typeof state?.lastModel === 'string' && state.lastModel ? state.lastModel : ''
  } catch {
    return ''
  }
}

export async function listModels(options = {}, { timeoutMs = 4000 } = {}) {
  const now = Date.now()
  const base = gatewayBase(options)
  if (cachedModels && cachedModels.base === base && now - cachedModels.at < 60_000) {
    return cachedModels.models
  }
  try {
    const res = await fetch(`${base}/v1/models`, {
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (!res.ok) return []
    const body = await res.json()
    const models = (Array.isArray(body?.data) ? body.data : [])
      .filter((m) => m && typeof m.id === 'string')
      .map((m) => {
        // 网关对推理模型给出可用档位（reasoning_levels / supported_reasoning_levels）。
        const levels = Array.isArray(m.reasoning_levels)
          ? m.reasoning_levels.filter((v) => typeof v === 'string' && v)
          : Array.isArray(m.supported_reasoning_levels)
            ? m.supported_reasoning_levels
                .map((v) => (typeof v === 'string' ? v : v?.effort))
                .filter((v) => typeof v === 'string' && v)
            : []
        return {
          id: m.id,
          name: m.display_name || m.name || m.id,
          provider: m.owned_by || m.provider || '',
          reasoning: m.reasoning === true,
          reasoningLevels: levels
        }
      })
    cachedModels = { base, at: now, models }
    return models
  } catch {
    return []
  }
}

/** 选模型：state.model > 插件选项 model > magpie 记忆上次的模型 > 第一个 */
export async function resolveModel(options = {}, preferred = '') {
  if (preferred) return preferred
  if (typeof options.model === 'string' && options.model.trim()) return options.model.trim()
  const fromMagpie = magpieMemoryModel()
  if (fromMagpie) return fromMagpie
  const models = await listModels(options)
  return models[0]?.id ?? ''
}

/** 推理模型默认用最低可用档位（通常是 low），把输出预算留给 JSON 正文；可用选项 reasoningEffort 覆盖。 */
async function reasoningEffortFor(options = {}, model = '') {
  if (typeof options.reasoningEffort === 'string' && options.reasoningEffort.trim()) {
    return options.reasoningEffort.trim()
  }
  const info = (await listModels(options)).find((m) => m.id === model)
  if (info?.reasoning && info.reasoningLevels.includes('low')) return 'low'
  return ''
}

/** 剥除推理模型内联输出的 <think> / <thinking> 思考块，防止干扰 JSON 解析。 */
export function stripThink(text) {
  let s = String(text ?? '')
  s = s.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '')
  // 极少数服务商/模型可能只有闭合标签而没有开头标签
  const strayClose = s.match(/^[\s\S]*?<\/think(?:ing)?>/i)
  if (strayClose) s = s.slice(strayClose[0].length)
  return s.trim()
}

function isUnsupportedEffortError(status, text) {
  if (status !== 400 && status !== 422) return false
  return /reasoning_effort|reasoning\s+effort|extra_forbidden|unrecognized|unknown\s+field|unsupported/i.test(
    String(text ?? '')
  )
}

export async function chat(
  options = {},
  messages,
  { model, maxTokens = 1600, timeoutMs = 180_000, reasoningEffort } = {}
) {
  const chosen = await resolveModel(options, model)
  if (!chosen) throw new Error('没有可用模型：请先在 magpie 里配置模型，或在 MemorySQL 页面选择一个')
  const base = gatewayBase(options)
  const effort =
    typeof reasoningEffort === 'string' && reasoningEffort.trim()
      ? reasoningEffort.trim()
      : await reasoningEffortFor(options, chosen)

  const send = async (useEffort) => {
    const payload = {
      model: chosen,
      messages,
      stream: false,
      max_tokens: maxTokens
    }
    if (useEffort) payload.reasoning_effort = useEffort
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs)
    })
    return { res, text: await res.text() }
  }

  let { res, text } = await send(effort)
  // 服务商拒绝 reasoning_effort 参数时自动降级重试一次（对齐 MemorySQL v0.8.0）
  if (!res.ok && effort && isUnsupportedEffortError(res.status, text)) {
    ;({ res, text } = await send(''))
  }
  if (!res.ok) {
    throw new Error(`模型 ${chosen} 请求失败（HTTP ${res.status}）：${text.slice(0, 300)}`)
  }
  let body
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error(`模型 ${chosen} 返回的不是 JSON：${text.slice(0, 200)}`)
  }
  const choice = body?.choices?.[0]
  const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : ''
  // 截断的输出不能当成功：调用方要的是完整 JSON（整理/总结/蒸馏），
  // 推理模型尤其容易把预算烧完。明确报错，让调用方不推进成功时间并在下次重试。
  if (finishReason === 'length') {
    throw new Error(
      `模型 ${chosen} 输出达到上限被截断（finish_reason=length，max_tokens=${maxTokens}）；可调低推理档位或换输出预算更大的模型`
    )
  }
  const message = choice?.message
  const rawContent =
    typeof message?.content === 'string'
      ? message.content
      : Array.isArray(message?.content)
        ? message.content
            .filter((p) => p && typeof p.text === 'string')
            .map((p) => p.text)
            .join('\n')
        : ''
  const content = stripThink(rawContent)
  if (!content) {
    throw new Error(`模型 ${chosen} 返回了空内容（finish_reason=${finishReason || '?'}）`)
  }
  return { model: chosen, content, usage: body?.usage ?? null, finishReason }
}

/** 从回复里抠出第一个 JSON 数组/对象：支持剥除 <think>、```json 围栏和前后废话。 */
export function jsonFrom(text, kind = 'array') {
  const s = stripThink(text)
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const source = fence ? fence[1] : s
  const open = kind === 'array' ? '[' : '{'
  const close = kind === 'array' ? ']' : '}'
  const start = source.indexOf(open)
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === open) depth += 1
    else if (ch === close) {
      depth -= 1
      if (depth === 0) {
        try {
          return JSON.parse(source.slice(start, i + 1))
        } catch {
          return null
        }
      }
    }
  }
  return null
}
