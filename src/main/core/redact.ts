/**
 * Outbound (出口) redaction. The ONLY place secrets get scrubbed — local UI
 * and MCP always show raw data; anything leaving the machine (exported MD,
 * shared summaries, future publish) must pass through redact() first.
 */
type Replacement = string | ((match: string) => string)

const RULES: Array<[RegExp, Replacement]> = [
  // PEM private keys (full block)
  [/-{3,}\s*BEGIN [A-Z ]*PRIVATE KEY-{3,}[\s\S]*?-{3,}\s*END [A-Z ]*PRIVATE KEY-{3,}/g, '[REDACTED:private-key]'],
  // provider API keys
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED:api-key]'],
  [/\bsk-proj-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED:api-key]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED:aws-key]'],
  [/\bghp_[A-Za-z0-9]{20,}\b/g, '[REDACTED:github-token]'],
  [/\bgho_[A-Za-z0-9]{20,}\b/g, '[REDACTED:github-token]'],
  // GitHub 细粒度 PAT(github_pat_xxx)与 Google API key(AIza…)
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED:github-token]'],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, '[REDACTED:google-api-key]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED:slack-token]'],
  // JWTs
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED:jwt]'],
  // Authorization: Bearer <token>(关键字规则只会吃掉 "Bearer" 这个词,漏掉真正的口令)
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED:token]'],
  // keyword = value credentials (password=, token:, api_key= …)
  // 取值分支要**引号感知**:带空格的引号口令必须整段吃掉,否则只遮住第一个词
  // (password: "correct horse battery staple" → 后面三个词原样进导出文件)。
  [
    // 键与分隔符之间允许一个引号:JSON 的 `"token":"…"` 过去完全漏网
    // (keyword 后面紧跟的是 key 的闭引号,不是 `:`)。
    /\b(?:password|passwd|pwd|pass|secret|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|authorization|bearer|credential)\b["']?\s*[=:：]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s"'`,;)\]}]+)/gi,
    (m) => {
      const sep = m.search(/[=:：]/)
      const rest = m.slice(sep + 1)
      // 原值带引号就补回引号:JSON 形态脱敏后仍是合法 JSON
      const q = /^\s*"/.test(rest) ? '"' : /^\s*'/.test(rest) ? "'" : ''
      return `${m.slice(0, sep + 1)} ${q}[REDACTED:credential]${q}`
    }
  ],
  // user:pass@host in URLs
  [/(?:https?|ssh|ftp):\/\/([^/\s:@]+):([^@\s]+)@/g, '[REDACTED-credentials]@'],
  // 邮箱地址(PRIVACY.md 明确承诺「移除邮箱」,这条一直缺着)
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED:email]']
]

export interface RedactResult {
  text: string
  /** number of replacements applied */
  hits: number
}

export function redactWithCount(input: string): RedactResult {
  let text = input
  let hits = 0
  for (const [re, replacement] of RULES) {
    text = text.replace(re, (match: string) => {
      hits++
      if (typeof replacement === 'string') return replacement
      return replacement(match)
    })
  }
  return { text, hits }
}

export function redact(input: string): string {
  return redactWithCount(input).text
}
