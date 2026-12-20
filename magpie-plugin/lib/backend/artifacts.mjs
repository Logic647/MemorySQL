// 确定性产出物索引（session_artifacts）、主题键规范化与多词分词助手。
//
// 零 LLM、零第三方依赖：从会话的 role='tool' 消息参数里提取读/改/写过的文件路径，
// 并与 MemorySQL 桌面应用 v0.8.0 保持同一口径。

const ACTION_PRIORITY = {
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

export function classifyToolAction(toolName, args) {
  const n = String(toolName ?? '').toLowerCase()
  if (/(write|create|save|new_file|generate|export|touch_file)/.test(n)) return 'write'
  if (/(edit|replace|patch|modify|multi_edit|apply_diff|str_replace|insert|update_file)/.test(n)) return 'edit'
  if (/(read|view|cat|open_file|get_file|inspect)/.test(n)) return 'read'
  if (args && typeof args === 'object') {
    if ('Replacement' in args || 'old_string' in args || 'new_string' in args || 'Edits' in args || 'diff' in args) {
      return 'edit'
    }
    if ('Content' in args || 'content' in args || 'file_text' in args) return 'write'
  }
  return 'touch'
}

export function normalizeArtifactPath(raw) {
  if (typeof raw !== 'string') return null
  let p = raw.trim()
  if (p.length < 2 || p.length > 400) return null
  if (/[\0\r\n]/.test(p)) return null
  if (/^file:\/\//i.test(p)) {
    try {
      const u = new URL(p)
      p = decodeURIComponent(u.pathname)
      if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1)
    } catch {
      return null
    }
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(p)) return null
  if (p.startsWith('-') || p.startsWith('<') || p.includes('*') || p.includes('?')) return null
  if (p === '.' || p === '..' || p === '/' || p === '\\' || /^[A-Za-z]:[\\/]?$/.test(p)) return null
  if (p === '/dev/null' || /^nul$/i.test(p)) return null

  const hasSep = p.includes('/') || p.includes('\\')
  const norm =
    /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\')
      ? p
          .replace(/\//g, '\\')
          .replace(/\\{2,}/g, (_m, off) => (off === 0 ? '\\\\' : '\\'))
          .replace(/\\+$/, '')
      : p.replace(/\/{2,}/g, '/').replace(/\/+$/, '')

  const segs = norm.split(/[\\/]/).filter(Boolean)
  if (segs.some((s) => s.toLowerCase() === 'node_modules' || s.toLowerCase() === '.git')) return null
  const base = segs[segs.length - 1] ?? ''
  if (!base || base === '.' || base === '..') return null

  const hasExt = /\.[A-Za-z0-9]{1,12}$/.test(base) || /^\.[A-Za-z][A-Za-z0-9._-]*$/.test(base)
  if (!hasExt && !hasSep) return null
  if (!hasExt && /^(src|dist|out|build|test|tests|docs|node_modules|packages|scripts|tools)$/i.test(base)) {
    return null
  }
  return { path: norm, basename: base }
}

function collectPathsFromObject(obj, out, depth = 0) {
  if (depth > 3 || !obj || typeof obj !== 'object') return
  if (Array.isArray(obj)) {
    for (const item of obj.slice(0, 30)) collectPathsFromObject(item, out, depth + 1)
    return
  }
  for (const [k, v] of Object.entries(obj)) {
    if (PATH_KEYS.has(k) && typeof v === 'string') {
      out.push(v)
    } else if (ARRAY_PATH_KEYS.has(k) && Array.isArray(v)) {
      for (const item of v.slice(0, 30)) {
        if (typeof item === 'string') out.push(item)
        else collectPathsFromObject(item, out, depth + 1)
      }
    } else if (
      (k === 'edits' || k === 'Edits' || k === 'changes' || k === 'args' || k === 'input') &&
      v &&
      typeof v === 'object'
    ) {
      collectPathsFromObject(v, out, depth + 1)
    }
  }
}

const REGEX_KV_PATH =
  /["']?(?:Path|TargetFile|file_path|filePath|target_file|path|filename|OutputFile)["']?\s*[:=]\s*["']([^"'\r\n]{2,400})["']/g

/** 从会话消息里确定性提取去重的文件产出物（同路径取最高优先级动作）。 */
export function extractArtifactsFromMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return []
  const byKey = new Map()
  const isWin = process.platform === 'win32'

  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]
    if (!m || m.role !== 'tool') continue
    const text = String(m.content ?? '').trim()
    if (!text) continue

    const rawPaths = []
    let parsedObj
    if (text.startsWith('{') || text.startsWith('[')) {
      try {
        const parsed = JSON.parse(text.length > 65_536 ? text.slice(0, 65_536) : text)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          parsedObj = parsed
        }
        collectPathsFromObject(parsed, rawPaths)
      } catch {
        /* 截断或非 JSON 文本回退正则扫描 */
      }
    }
    if (rawPaths.length === 0) {
      const sample = text.length > 16_384 ? text.slice(0, 16_384) : text
      REGEX_KV_PATH.lastIndex = 0
      let match
      while ((match = REGEX_KV_PATH.exec(sample)) !== null) {
        rawPaths.push(match[1])
        if (rawPaths.length >= 25) break
      }
    }
    if (rawPaths.length === 0) continue

    const toolName = m.toolName ?? m.tool_name ?? null
    const action = classifyToolAction(toolName, parsedObj)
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
          toolName,
          seq
        })
      } else if (ACTION_PRIORITY[action] > ACTION_PRIORITY[prev.action]) {
        prev.action = action
        prev.toolName = toolName ?? prev.toolName
        prev.seq = seq
      }
      if (byKey.size >= 200) break
    }
    if (byKey.size >= 200) break
  }

  return [...byKey.values()]
}

/** 规范化可选主题键（如 `arch/storage`、`build/mac-sign`）。 */
export function normalizeTopicKey(raw) {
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

/** 多词切分（保留 ≥2 字符词元，最多 6 个），供 FTS OR 和词级回退使用。 */
export function splitQueryTokens(query) {
  const seen = new Set()
  const out = []
  for (const raw of String(query ?? '').split(/[\s,;，；]+/)) {
    const t = raw.trim()
    if ([...t].length < 2) continue
    const k = t.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(t)
    if (out.length >= 6) break
  }
  return out
}

/** 解析旧版 log_progress 候选文本为结构化交接字段（供 v4→v5 无损迁移）。 */
export function parseLegacyProgress(content) {
  const raw = String(content ?? '').trim()
  if (!raw) return { done: '', nextSteps: null, blockers: null, projectHint: null }
  let projectHint = null
  const doneLines = []
  const nextLines = []
  const issueLines = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const head = trimmed.match(/^\[进度\]\s*项目「([^」]+)」(?:\s*-\s*完成[:：]\s*(.+))?/)
    if (head) {
      projectHint = head[1].trim() || null
      if (head[2]?.trim()) doneLines.push(head[2].trim())
      continue
    }
    const done = trimmed.match(/^(?:-\s*)?完成\s*[:：]\s*(.+)/)
    if (done) {
      doneLines.push(done[1].trim())
      continue
    }
    const next = trimmed.match(/^(?:-\s*)?下一步\s*[:：]\s*(.+)/)
    if (next) {
      nextLines.push(next[1].trim())
      continue
    }
    const issue = trimmed.match(/^(?:-\s*)?(?:问题|阻塞|风险|遗留\/风险|遗留)\s*[:：]\s*(.+)/)
    if (issue) {
      issueLines.push(issue[1].trim())
      continue
    }
    doneLines.push(trimmed)
  }
  return {
    done: doneLines.join('\n').trim() || raw,
    nextSteps: nextLines.length > 0 ? nextLines.join('\n') : null,
    blockers: issueLines.length > 0 ? issueLines.join('\n') : null,
    projectHint
  }
}
