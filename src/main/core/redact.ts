/**
 * Outbound (出口) redaction. The ONLY place secrets get scrubbed — local UI
 * and MCP always show raw data; anything leaving the machine (exported MD,
 * shared summaries, future publish) must pass through redact() first.
 */
type Replacement = string | ((match: string, ...groups: string[]) => string)

const STANDALONE_SECRET_KEY_RE =
  /^(?:password|passwd|pwd|pass|secret|token|authorization|bearer|credential|(?:api|access|private|secret|auth|openai|anthropic)[_-]?key|(?:access|refresh|auth|id|session|bot|api|bearer)[_-]?token)$/i

const PREFIXED_SECRET_KEY_RE =
  /[_-](?:password|passwd|pwd|pass|secret|token|credential|(?:api|access|private|secret|auth)[_-]?key)$/i

const CAMEL_SECRET_KEY_RE =
  /[a-z0-9](?:Password|Passwd|Secret|Token|Credential|(?:Api|Access|Private|Secret|Auth|Openai|Anthropic)Key)$/

function isSecretKeyName(keyName: string): boolean {
  return (
    STANDALONE_SECRET_KEY_RE.test(keyName) ||
    PREFIXED_SECRET_KEY_RE.test(keyName) ||
    CAMEL_SECRET_KEY_RE.test(keyName)
  )
}

const BARE_NON_SECRET_LITERALS = new Set(['null', 'true', 'false', 'undefined'])

const RULES: Array<[RegExp, Replacement]> = [
  // PEM private keys (full block)
  [
    /-{3,}\s*BEGIN [A-Z ]*PRIVATE KEY-{3,}[\s\S]*?-{3,}\s*END [A-Z ]*PRIVATE KEY-{3,}/g,
    '[REDACTED:private-key]'
  ],
  // provider API keys & platform tokens
  [/\bsk-proj-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED:api-key]'],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED:api-key]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED:aws-key]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED:github-token]'],
  // GitHub 细粒度 PAT(github_pat_xxx)、GitLab、Hugging Face、npm 与 Google API key(AIza…)
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED:github-token]'],
  [/\bglpat-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED:gitlab-token]'],
  [/\bhf_[A-Za-z0-9]{20,}\b/g, '[REDACTED:hf-token]'],
  [/\bnpm_[A-Za-z0-9]{20,}\b/g, '[REDACTED:npm-token]'],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, '[REDACTED:google-api-key]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED:slack-token]'],
  // JWTs
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED:jwt]'],
  // Authorization: Bearer <token>(关键字规则只会吃掉 "Bearer" 这个词,漏掉真正的口令)
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED:token]'],
  // keyword = value / JSON "key": "value" credentials
  // - 支持下划线环境变量(OPENAI_API_KEY, DB_PASSWORD, AWS_SECRET_ACCESS_KEY 等)与 camelCase(clientSecret, apiKey 等)
  // - 短词 pwd/pass 严格限制单词边界(不误伤 bypass/compass)
  // - 引号分支支持转义引号 \" / \',未加引号分支排除 { 与 [ 避免吃掉对象/数组开头
  // - 裸 null/true/false/undefined 原样保留,保证 JSON 脱敏后仍合法
  [
    /\b([A-Za-z0-9_-]*?(?:password|passwd|secret|token|credential|(?:api|access|private|secret|auth|openai|anthropic)[_-]?key)|(?:[A-Za-z0-9_-]+[_-])?(?:pwd|pass)|authorization|bearer)\b(["']?\s*[=:：]\s*)("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s"'`,;)\]}\[{]+)/gi,
    (match, keyName, middle, rawVal) => {
      if (!isSecretKeyName(keyName)) return match
      const isDouble = rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2
      const isSingle = rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2
      if (!isDouble && !isSingle) {
        if (BARE_NON_SECRET_LITERALS.has(rawVal)) return match
        if (rawVal.toLowerCase() === 'bearer') return match
        if (/^\[REDACTED[:\-][^\]]+\]$/.test(rawVal)) return match
      } else {
        const inner = rawVal.slice(1, -1)
        if (inner === '' || /^(?:Bearer\s+)?\[REDACTED[:\-][^\]]+\]$/i.test(inner)) return match
      }
      const q = isDouble ? '"' : isSingle ? "'" : ''
      return `${keyName}${middle}${q}[REDACTED:credential]${q}`
    }
  ],
  // user:pass@host (including empty-user :token@host) across any URI scheme (postgres://, mongodb+srv://, redis://, etc.)
  [
    /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]*):([^@\s/]+)@/gi,
    (_m, scheme) => `${scheme}[REDACTED-credentials]@`
  ],
  // 邮箱地址(PRIVACY.md 明确承诺「移除邮箱」)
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
    text = text.replace(re, (match: string, ...args: unknown[]) => {
      const next =
        typeof replacement === 'string'
          ? replacement
          : replacement(match, ...(args.filter((a) => typeof a === 'string') as string[]))
      if (next !== match) hits++
      return next
    })
  }
  return { text, hits }
}

export function redact(input: string): string {
  return redactWithCount(input).text
}
