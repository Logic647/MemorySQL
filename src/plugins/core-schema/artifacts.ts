/**
 * 确定性产出物索引(session_artifacts)与双路 RRF(Reciprocal Rank Fusion)融合工具。
 *
 * 零 LLM、跨 25 家 agent 通用:从会话的 tool 消息参数里提取读/改/写过的文件路径,
 * 解决「记得上次某个会话生成过某个脚本/报告/配置,但搜对话标题找不到」的痛点。
 */

export type ArtifactAction = 'write' | 'edit' | 'read' | 'touch'

export interface ExtractedArtifact {
  path: string
  basename: string
  action: ArtifactAction
  toolName: string | null
  seq: number
}

const ACTION_PRIORITY: Record<ArtifactAction, number> = {
  touch: 1,
  read: 2,
  edit: 3,
  write: 4
}

const PATH_KEYS = new Set([
  'path',
  'Path',
  'file_path',
  'filePath',
  'target_file',
  'TargetFile',
  'filename',
  'fileName',
  'file',
  'output_path',
  'outputPath',
  'OutputFile',
  'dest',
  'destination',
  'notebook_path'
])

const ARRAY_PATH_KEYS = new Set(['files', 'paths', 'target_files'])

/** Classify tool action from tool name + argument hints. */
export function classifyToolAction(toolName: string | null | undefined, args?: Record<string, unknown>): ArtifactAction {
  const n = (toolName ?? '').toLowerCase()
  if (/(write|create|save|new_file|generate|export|touch_file)/.test(n)) return 'write'
  if (/(edit|replace|patch|modify|multi_edit|apply_diff|str_replace|insert|update_file)/.test(n)) return 'edit'
  if (/(read|view|cat|open_file|get_file|inspect)/.test(n)) return 'read'
  if (args) {
    if ('Replacement' in args || 'old_string' in args || 'new_string' in args || 'Edits' in args || 'diff' in args) {
      return 'edit'
    }
    if ('Content' in args || 'content' in args || 'file_text' in args) return 'write'
  }
  return 'touch'
}

/** Normalize and validate a candidate file path extracted from tool arguments. */
export function normalizeArtifactPath(raw: unknown): { path: string; basename: string } | null {
  if (typeof raw !== 'string') return null
  let p = raw.trim()
  if (p.length < 2 || p.length > 400) return null
  if (/[\0\r\n]/.test(p)) return null
  // Decode file:// URI if present
  if (/^file:\/\//i.test(p)) {
    try {
      const u = new URL(p)
      p = decodeURIComponent(u.pathname)
      if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1)
    } catch {
      return null
    }
  }
  // Reject network URLs, flags, placeholders, glob patterns, and bare roots
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(p)) return null
  if (p.startsWith('-') || p.startsWith('<') || p.includes('*') || p.includes('?')) return null
  if (p === '.' || p === '..' || p === '/' || p === '\\' || /^[A-Za-z]:[\\/]?$/.test(p)) return null
  if (p === '/dev/null' || /^nul$/i.test(p)) return null

  const hasSep = p.includes('/') || p.includes('\\')
  const norm = /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\')
    ? p.replace(/\//g, '\\').replace(/\\{2,}/g, (_m, off) => (off === 0 ? '\\\\' : '\\')).replace(/\\+$/, '')
    : p.replace(/\/{2,}/g, '/').replace(/\/+$/, '')

  const segs = norm.split(/[\\/]/).filter(Boolean)
  if (segs.some((s) => s.toLowerCase() === 'node_modules' || s.toLowerCase() === '.git')) return null
  const base = segs[segs.length - 1] ?? ''
  if (!base || base === '.' || base === '..') return null

  const hasExt = /\.[A-Za-z0-9]{1,12}$/.test(base) || /^\.[A-Za-z][A-Za-z0-9._-]*$/.test(base)
  // Require either a file extension/dotfile or a path separator with a plausible filename
  if (!hasExt && !hasSep) return null
  if (!hasExt && /^(src|dist|out|build|test|tests|docs|node_modules|packages|scripts|tools)$/i.test(base)) {
    return null
  }

  return { path: norm, basename: base }
}

function collectPathsFromObject(obj: unknown, out: string[], depth = 0): void {
  if (depth > 3 || !obj || typeof obj !== 'object') return
  if (Array.isArray(obj)) {
    for (const item of obj.slice(0, 30)) collectPathsFromObject(item, out, depth + 1)
    return
  }
  const rec = obj as Record<string, unknown>
  for (const [k, v] of Object.entries(rec)) {
    if (PATH_KEYS.has(k) && typeof v === 'string') {
      out.push(v)
    } else if (ARRAY_PATH_KEYS.has(k) && Array.isArray(v)) {
      for (const item of v.slice(0, 30)) {
        if (typeof item === 'string') out.push(item)
        else collectPathsFromObject(item, out, depth + 1)
      }
    } else if ((k === 'edits' || k === 'Edits' || k === 'changes' || k === 'args' || k === 'input') && v && typeof v === 'object') {
      collectPathsFromObject(v, out, depth + 1)
    }
  }
}

const REGEX_KV_PATH =
  /["']?(?:Path|TargetFile|file_path|filePath|target_file|path|filename|OutputFile)["']?\s*[:=]\s*["']([^"'\r\n]{2,400})["']/g

/**
 * Extract deduplicated file artifacts from a session's messages (highest-priority action wins per path).
 */
export function extractArtifactsFromMessages(
  messages: ReadonlyArray<{ seq?: number; role: string; content: string; toolName?: string | null }>
): ExtractedArtifact[] {
  const byKey = new Map<string, ExtractedArtifact>()
  const isWin = process.platform === 'win32'

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m.role !== 'tool') continue
    const text = (m.content ?? '').trim()
    if (!text) continue

    const rawPaths: string[] = []
    let parsedObj: Record<string, unknown> | undefined
    if (text.startsWith('{') || text.startsWith('[')) {
      try {
        const parsed = JSON.parse(text.length > 65_536 ? text.slice(0, 65_536) : text) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          parsedObj = parsed as Record<string, unknown>
        }
        collectPathsFromObject(parsed, rawPaths)
      } catch {
        /* fall back to regex scan on truncated/formatted tool text */
      }
    }
    if (rawPaths.length === 0) {
      const sample = text.length > 16_384 ? text.slice(0, 16_384) : text
      REGEX_KV_PATH.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = REGEX_KV_PATH.exec(sample)) !== null) {
        rawPaths.push(match[1])
        if (rawPaths.length >= 25) break
      }
    }
    if (rawPaths.length === 0) continue

    const action = classifyToolAction(m.toolName, parsedObj)
    const seq = typeof m.seq === 'number' ? m.seq : i
    for (const raw of rawPaths) {
      const norm = normalizeArtifactPath(raw)
      if (!norm) continue
      const key = isWin || /^[A-Za-z]:\\/.test(norm.path) ? norm.path.toLowerCase() : norm.path
      const prev = byKey.get(key)
      if (!prev) {
        byKey.set(key, {
          path: norm.path,
          basename: norm.basename,
          action,
          toolName: m.toolName ?? null,
          seq
        })
      } else if (ACTION_PRIORITY[action] > ACTION_PRIORITY[prev.action]) {
        prev.action = action
        prev.toolName = m.toolName ?? prev.toolName
        prev.seq = seq
      }
      if (byKey.size >= 200) break
    }
    if (byKey.size >= 200) break
  }

  return [...byKey.values()]
}

/** Normalize optional topic_key (`arch/storage`, `build/mac-sign`). */
export function normalizeTopicKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/\s*([/:.])\s*/g, '$1')
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9\u4e00-\u9fa5_./:-]/g, '')
    .replace(/\/{2,}/g, '/')
    .replace(/^[-_/:.]+|[-_/:.]+$/g, '')
    .slice(0, 80)
  return cleaned.length > 0 ? cleaned : null
}

/**
 * Reciprocal Rank Fusion (RRF): `score = Σ weight / (k + rank)` (1-based rank).
 * Deterministic: ties preserve first-seen / caller tie-break order.
 */
export function rrfFuse<T>(
  lists: ReadonlyArray<{ items: ReadonlyArray<T>; weight?: number }>,
  keyOf: (item: T) => string,
  k = 60
): Array<{ item: T; score: number }> {
  const map = new Map<string, { item: T; score: number; order: number }>()
  let seq = 0
  for (const { items, weight = 1 } of lists) {
    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx]
      const key = keyOf(item)
      const add = weight / (k + idx + 1)
      const existing = map.get(key)
      if (existing) {
        existing.score += add
      } else {
        map.set(key, { item, score: add, order: seq++ })
      }
    }
  }
  return [...map.values()]
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .map(({ item, score }) => ({ item, score }))
}
