import fs from 'node:fs'
import path from 'node:path'
import type { RawMessage, RawSession } from '../../shared/types'
import { isWithin } from '../../main/core/safe-path.ts'

/**
 * Pi 系(pi coding agent 与其 fork:omp / OmO)会话转录。格式按 magpie
 * 对真实文件的实证解析(internal/sessions/pi.go + omp.go)还原:
 *
 *   <agent-dir>/sessions/<cwd-slug>/<time>_<session-id>.jsonl   一个会话一个文件
 *   agent-dir:pi  = $PI_CODING_AGENT_DIR 否则 ~/.pi/agent
 *              omp = ~/.omp/agent(profiles:<~/.omp>/profiles/<name>/agent)
 *              omo = ~/.omo/agent(Pi fork)
 *   (PI_CODING_AGENT_SESSION_DIR / settings.json 的 sessionDir 可指单一平铺目录)
 *
 * 一行一个 entry:
 *   {type:"session", id, cwd, parentSession?(fork 来源), title?}
 *   {type:"session_info", name}           标题
 *   {type:"title_change", title}          omp 的改标题
 *   {type:"model_change", modelId|model}
 *   {type:"usage"|"model_usage", model, usage:{input,output,cacheRead,cacheWrite}}
 *   {type:"compaction"|"branch_summary", usage}
 *   {type:"message", message:{role, model?, content, ts/timestamp}}
 *     user content = 字符串或块数组(text);assistant content = 块数组
 *     ({type:"text",text} | {type:"toolCall", name, arguments})
 * fork 会话把源会话 entries 连时间全拷 —— header(parentSession)之后、
 * 早于 header 时间戳的 entry 是拷贝段,跳过。
 *
 * omp 子代理:与 .jsonl 同名的 artifacts 目录 <time>_<id>/<agent-id>.jsonl
 * (可再嵌套)—— 作为 isSubagent 会话入its,parentExternalId = 主会话 id。
 */

interface PiLine {
  type?: string
  id?: string
  cwd?: string
  parentSession?: string
  name?: string
  title?: string
  timestamp?: string | number
  ts?: string | number
  message?: {
    role?: string
    content?: unknown
    timestamp?: string | number
    ts?: string | number
  }
}

interface PiPart {
  type?: string
  text?: string
  thinking?: string
  name?: string
  arguments?: unknown
}

function parsePiTimestampSec(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    return Math.floor(v > 1e11 ? v / 1000 : v)
  }
  if (typeof v === 'string' && v.trim()) {
    const ms = Date.parse(v.trim())
    if (Number.isFinite(ms) && ms > 0) return Math.floor(ms / 1000)
  }
  return undefined
}

/** 从解析后的 JSON 对象读取显式时间戳(避免字符串搜 `"timestamp":"` 误命中用户正文) */
function explicitEntryTsSec(entry: PiLine): number | undefined {
  return (
    parsePiTimestampSec(entry.timestamp) ??
    parsePiTimestampSec(entry.message?.timestamp) ??
    parsePiTimestampSec(entry.ts) ??
    parsePiTimestampSec(entry.message?.ts)
  )
}

function contentToRaw(content: unknown, ts: number | undefined, role: 'user' | 'assistant'): RawMessage[] {
  const out: RawMessage[] = []
  let text = ''
  const flush = (): void => {
    if (text.trim()) {
      out.push({ role, content: text, ts })
      text = ''
    }
  }
  if (typeof content === 'string') {
    if (content.trim()) out.push({ role, content, ts })
    return out
  }
  if (!Array.isArray(content)) return out
  for (const p of content as PiPart[]) {
    if (p.type === 'text' && typeof p.text === 'string' && p.text.trim()) {
      text += (text ? '\n' : '') + p.text
    } else if (p.type === 'thinking' || p.type === 'reasoning') {
      // 思考过程:入库为 thinking(界面折叠;agent 读侧/摘要/FTS 跳过)
      const think = (typeof p.thinking === 'string' ? p.thinking : typeof p.text === 'string' ? p.text : '').trim()
      if (think) {
        flush()
        out.push({ role: 'thinking', content: think, ts })
      }
    } else if (p.type === 'toolCall' && typeof p.name === 'string' && p.name) {
      flush()
      out.push({ role: 'tool', toolName: p.name, content: JSON.stringify(p.arguments ?? {}), ts })
    } else if (p.type === 'toolResult') {
      // 工具回执:content 字符串或块数组;保留文本作工具回执
      const inner = (p as { content?: unknown }).content
      let reply = ''
      if (typeof inner === 'string') reply = inner
      else if (Array.isArray(inner)) {
        reply = (inner as PiPart[])
          .map((c) => (c.type === 'text' && typeof c.text === 'string' ? c.text : ''))
          .filter(Boolean)
          .join('\n')
      }
      if (reply.trim()) {
        flush()
        out.push({ role: 'tool', content: reply, ts })
      }
    }
  }
  flush()
  return out
}

/** 解析单个 pi 形状转录文件;agentType 由调用方给(pi/omp/omo) */
export function parsePiSessionFile(file: string, agentType: string): RawSession | null {
  let raw: string
  let mtimeMs = 0
  try {
    raw = fs.readFileSync(file, 'utf-8')
    mtimeMs = fs.statSync(file).mtimeMs
  } catch {
    return null
  }
  const lines = raw.split('\n')
  let header: PiLine | null = null
  let headerTs: number | undefined
  /** header 行是否**显式**带时间戳。只认显式的:回落到 mtime 会晚于所有消息,
   * 拿它当 fork 分界会把整条 fork 会话的消息全部跳过(会话凭空消失)。 */
  let headerHasExplicitTs = false
  const messages: RawMessage[] = []
  let startedAt: number | undefined
  let endedAt: number | undefined
  let title: string | undefined
  for (const line of lines) {
    const t = line.trim()
    if (!t) continue
    let entry: PiLine
    try {
      entry = JSON.parse(t) as PiLine
    } catch {
      continue // 半行,下次增量再收
    }
    const explicitTs = explicitEntryTsSec(entry)
    const ts = explicitTs ?? (mtimeMs > 0 ? Math.floor(mtimeMs / 1000) : undefined)
    if (!header && entry.type === 'session') {
      header = entry
      headerTs = ts
      headerHasExplicitTs = explicitTs != null
      if (entry.title?.trim()) title = entry.title.trim()
      continue
    }
    // fork 的拷贝段:header 之后、早于 header 落笔时间的 entry 都是源会话的
    if (header?.parentSession && headerHasExplicitTs && headerTs != null && ts != null && ts < headerTs) continue
    if (entry.type === 'session_info' && entry.name?.trim()) {
      title = entry.name.trim()
      continue
    }
    if (entry.type === 'title_change' && entry.title?.trim()) {
      title = entry.title.trim()
      continue
    }
    if (entry.type !== 'message' || !entry.message) continue
    const role = entry.message.role
    if (role !== 'user' && role !== 'assistant') continue
    if (ts != null) {
      if (startedAt == null || ts < startedAt) startedAt = ts
      if (endedAt == null || ts > endedAt) endedAt = ts
    }
    messages.push(...contentToRaw(entry.message.content, ts, role))
  }
  if (!header || messages.length === 0) return null
  return {
    externalId: header.id?.trim() || path.basename(file, '.jsonl').split('_').pop() || path.basename(file),
    agentType,
    cwd: header.cwd?.trim() || undefined,
    startedAt: startedAt ?? headerTs,
    endedAt: endedAt ?? startedAt ?? headerTs,
    title,
    messages,
    rawPath: file
  }
}

/** 文件名 <time>_<id>.jsonl → 取下划线后的 id;不合式的返回 null */
export function piSessionIdOf(file: string): string | null {
  const name = path.basename(file, '.jsonl')
  const i = name.indexOf('_')
  if (i <= 0 || i === name.length - 1) return null
  return name.slice(i + 1)
}

/** 列出一个 agent 根下的会话文件(含平铺目录与 cwd 分层两代) */
export function listPiSessionFiles(roots: string[]): string[] {
  const out: string[] = []
  for (const root of roots) {
    // sessions/<cwd>/<file>.jsonl 与 sessions/<file>.jsonl(用户自指目录)
    for (const pattern of [path.join(root, 'sessions', '*', '*.jsonl'), path.join(root, 'sessions', '*.jsonl'), path.join(root, '*.jsonl')]) {
      let matches: string[]
      try {
        matches = fs.globSync(pattern)
      } catch {
        continue
      }
      for (const m of matches) {
        // globSync 会跟随符号链接:根内一个指向根外的 .jsonl 会被命中并读取。
        // 只接受仍然位于 roots 内、且自身不是符号链接的普通文件。
        if (!isWithin(root, m)) continue
        try {
          if (fs.lstatSync(m).isSymbolicLink()) continue
        } catch {
          continue
        }
        out.push(m)
      }
    }
  }
  return [...new Set(out)]
}

/**
 * omp 的 artifacts 子代理:与 .jsonl 同名的目录 <time>_<id>/<agent>.jsonl。
 * 返回 isSubagent 会话,parentExternalId = 主会话 id(跳过嵌套层之外的
 * btw-history 等)。主文件本身不在这里解析。
 */
export function parseOmpArtifacts(file: string, agentType: string): RawSession[] {
  const dir = path.basename(file, '.jsonl')
  const artifactDir = path.join(path.dirname(file), dir)
  const out: RawSession[] = []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(artifactDir, { withFileTypes: true })
  } catch {
    return out
  }
  const parentId = piSessionIdOf(file)
  if (!parentId) return out
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.jsonl')) continue
    try {
      const s = parsePiSessionFile(path.join(artifactDir, e.name), agentType)
      if (!s) continue
      const externalId = s.externalId.startsWith(`${parentId}:`)
        ? s.externalId
        : `${parentId}:${s.externalId}`
      out.push({ ...s, externalId, isSubagent: true, parentExternalId: parentId })
    } catch {
      continue
    }
  }
  return out
}

/**
 * 判断一个文件是不是 omp 的 artifacts 子代理(位于 `<time>_<id>/` 目录内)。
 * watcher 拿到的是**文件路径**,必须先认出这类文件,否则会把它当顶层会话
 * (magpie 把 advisor/子代理都计入父会话)。
 */
export function ompArtifactParent(file: string): { parentId: string; parentFile: string } | null {
  const dirName = path.basename(path.dirname(file))
  const parentId = dirName.includes('_') ? dirName.slice(dirName.indexOf('_') + 1) : ''
  if (!parentId) return null
  // 同级还应存在主文件 <time>_<id>.jsonl;不存在就说明这不是 artifacts 目录
  const parentFile = path.join(path.dirname(path.dirname(file)), `${dirName}.jsonl`)
  return fs.existsSync(parentFile) ? { parentId, parentFile } : null
}
