import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { RawMessage, RawSession } from '../../shared/types'

/**
 * Google Antigravity(桌面 App / IDE / agy CLI)会话解析器 —— 纯 Node,无原生依赖。
 *
 * **2026-12-20 真机实测**(Windows `~/.gemini/antigravity`):
 * 早期版本(1.x IDE)曾用加密 `.pb` 存对话,2.x App 与 CLI(`antigravity-cli`)已把完整
 * 对话以明文 JSONL 落盘到 brain 目录,并配 SQLite 摘要库与注释 sidecar:
 *
 *   ~/.gemini/antigravity/                                 (桌面 App / 统一会话根)
 *   ~/.gemini/antigravity-cli/                             (CLI `agy` 独立根,兼容并扫)
 *     brain/<conversation-id>/
 *       .system_generated/logs/transcript_full.jsonl       完整明文(优先;assistant 不截断)
 *       .system_generated/logs/transcript.jsonl            精简明文(兜底;长回复会截断)
 *       .system_generated/logs/chunks/...                  分片副本(忽略,防重复)
 *     annotations/<conversation-id>.pbtxt                  轻量元数据(title / archived)
 *     conversation_summaries.db                            SQLite 索引(title / workspace_uris /
 *                                                          project_id / parent_conversation_id /
 *                                                          nesting_depth / conversations_fts.archived)
 *   ~/.gemini/config/projects/<project-id>.json            项目映射(gitFolder.folderUri / folderUri)
 *
 * transcript JSONL 每行一个 step:
 *   { step_index, source, type, status, created_at, content?, thinking?, tool_calls? }
 *   - USER_INPUT        → user 消息(剥去 <USER_REQUEST> 壳与 <ADDITIONAL_METADATA>/<USER_SETTINGS_CHANGE>)
 *   - PLANNER_RESPONSE  → assistant 消息 + thinking 转 role:'thinking'(界面折叠)+ tool_calls 转 role:'tool'(args 值为 JSON 字符串,还原后序列化)
 *   - GENERIC           → 工具输出(与 claude/dsh 同口径跳过:配对的 tool_calls 已带上下文,且完整输出动辄 46KB)
 *   - SYSTEM_MESSAGE    → 系统内部通知(跳过)
 *   - step_index 回退   → 用户编辑/重发某条消息时,append-only 日志会以更小的 step_index 重写后续分支;
 *                          遇到 step_index <= 已有步骤时截断 >= step_index 的旧分支,避免重复/残留废分支。
 */

export interface AntigravityMeta {
  title?: string
  cwd?: string
  projectId?: string
  parentExternalId?: string
  isSubagent?: boolean
  archived?: boolean
  lastModifiedSec?: number
}

interface AntigravityToolCall {
  name?: unknown
  args?: unknown
}

interface AntigravityStep {
  step_index?: unknown
  source?: unknown
  type?: unknown
  status?: unknown
  created_at?: unknown
  content?: unknown
  /** 模型思考过程(入库为 role:'thinking',界面折叠;读侧过滤) */
  thinking?: unknown
  tool_calls?: unknown
}

/** 匹配真正的转录主文件(刻意排除 logs/chunks/ 下的分片副本) */
export const ANTIGRAVITY_TRANSCRIPT_RE =
  /(^|[/\\])\.system_generated[/\\]logs[/\\]transcript(?:_full)?\.jsonl$/i

/** 匹配单会话注释 sidecar(`annotations/<uuid>.pbtxt`) */
export const ANTIGRAVITY_ANNOTATION_RE = /(^|[/\\])annotations[/\\]([^/\\]+)\.pbtxt$/i

/** 接受数据根(`~/.gemini/antigravity`)或其 `brain` 子目录 */
export function asAntigravityRoot(p: string): string {
  const norm = p.replace(/[/\\]+$/, '')
  return path.basename(norm).toLowerCase() === 'brain' ? path.dirname(norm) : norm
}

export function defaultAntigravityRoot(home = os.homedir()): string {
  return path.join(home, '.gemini', 'antigravity')
}

export function defaultAntigravityCliRoot(home = os.homedir()): string {
  return path.join(home, '.gemini', 'antigravity-cli')
}

/**
 * 给定主 sourceRoot 返回需要扫描的全部 Antigravity 根:
 * 默认指向 `~/.gemini/antigravity` 时同时带上 `~/.gemini/antigravity-cli`(若存在);
 * 用户显式改到自定义目录时只扫用户指定的目录。
 */
export function antigravityRoots(primary: string, home = os.homedir()): string[] {
  const root = asAntigravityRoot(primary)
  const roots = [root]
  const defApp = asAntigravityRoot(defaultAntigravityRoot(home))
  const defCli = asAntigravityRoot(defaultAntigravityCliRoot(home))
  const same = (a: string, b: string): boolean =>
    process.platform === 'win32'
      ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
      : path.resolve(a) === path.resolve(b)
  if (same(root, defApp) && !same(defCli, root)) roots.push(defCli)
  return roots
}

/**
 * 把 Antigravity 的 `file://` URI 解码成本地目录路径(跨平台):
 *   `file:///h%3A/%E6%A1%8C%E9%9D%A2/MemorySQL` → Windows `h:\桌面\MemorySQL`, POSIX `h:/桌面/MemorySQL`
 *   `file:///Users/alice/my%20proj`            → `/Users/alice/my proj`
 * 非 file URI(已是普通路径)原样返回。
 */
export function decodeFileUri(uri: string): string | undefined {
  const trimmed = uri.trim()
  if (!trimmed) return undefined
  if (!/^file:\/\//i.test(trimmed)) return trimmed
  try {
    const u = new URL(trimmed)
    if (u.protocol !== 'file:') return undefined
    const decoded = decodeURIComponent(u.pathname)
    // Windows 盘符 URI:pathname 形如 `/h:/桌面/MemorySQL`
    if (/^\/[A-Za-z]:\//.test(decoded)) {
      const win = decoded.slice(1)
      return process.platform === 'win32' ? win.replace(/\//g, '\\') : win
    }
    if (u.host) {
      const unc = `//${u.host}${decoded}`
      return process.platform === 'win32' ? unc.replace(/\//g, '\\') : unc
    }
    return decoded || undefined
  } catch {
    return undefined
  }
}

/** 解析 ISO / SQLite datetime(`2026-12-20 08:09:11.1341289+00:00`) → Unix 秒 */
export function parseAntigravityTimestamp(v: unknown): number | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined
  let s = v.trim()
  // Go/SQLite `YYYY-MM-DD HH:MM:SS.nnnnnnn[+00:00]` 把空格换成 T 并截断到毫秒;
  // 若无时区偏移(SQLite CURRENT_TIMESTAMP 默认 UTC 但无 Z),显式补 Z 免得按本地时区偏移
  s = s.replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/, '$1T$2')
  s = s.replace(/(\.\d{3})\d+/, '$1')
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(s)) {
    s += 'Z'
  }
  const ms = Date.parse(s)
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : undefined
}

/**
 * 清理 `USER_INPUT.content` 外层包装:
 * 先剥去 `<ADDITIONAL_METADATA>` / `<USER_SETTINGS_CHANGE>` / `<CONTEXT_SUMMARY>`,
 * 再贪婪剥离最外层 `<USER_REQUEST>...</USER_REQUEST>`,防止用户正文中引用 `</USER_REQUEST>` 时被提前截断。
 */
export function cleanAntigravityUserInput(raw: string): string {
  const stripped = raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/g, '')
    .trim()
  const outer = /^\s*<USER_REQUEST>\s*([\s\S]*)\s*<\/USER_REQUEST>\s*$/.exec(stripped)
  if (outer) return outer[1].trim()
  return stripped
}

/**
 * Antigravity transcript 里 `tool_calls[].args` 的每个值往往是二次 JSON 编码的字符串
 * (例如 `{"Path":"\"C:\\\\Users\\\\...\""}`),还原一层让入库后的参数可读。
 */
function normalizeToolArgs(args: unknown): unknown {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args ?? {}
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    if (typeof v === 'string') {
      try {
        out[k] = JSON.parse(v)
        continue
      } catch {
        /* 保持原字符串 */
      }
    }
    out[k] = v
  }
  return out
}

/** 解析 `annotations/<id>.pbtxt` 里的 title 与 archived(文本 protobuf,零依赖正则提取) */
export function parseAnnotationPbtxt(text: string): Pick<AntigravityMeta, 'title' | 'archived'> {
  const out: Pick<AntigravityMeta, 'title' | 'archived'> = {}
  const titleMatch = /(?:^|\s)title:\s*"((?:\\.|[^"\\])*)"/.exec(text)
  if (titleMatch) {
    try {
      const decoded = JSON.parse(`"${titleMatch[1]}"`) as string
      if (decoded.trim()) out.title = decoded.trim()
    } catch {
      if (titleMatch[1].trim()) out.title = titleMatch[1].trim()
    }
  }
  if (/(?:^|\s)archived:\s*true\b/.test(text)) out.archived = true
  return out
}

/** 从 `~/.gemini/config/projects/<projectId>.json` 解析工作区目录(workspace_uris 为空时的兜底) */
export function readProjectFolderFromConfig(projectId: string, home = os.homedir()): string | undefined {
  if (!projectId || /[/\\]/.test(projectId) || projectId.includes('..')) return undefined
  const file = path.join(home, '.gemini', 'config', 'projects', `${projectId}.json`)
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf-8')) as {
      projectResources?: {
        resources?: Array<{
          folderUri?: unknown
          gitFolder?: { folderUri?: unknown }
        }>
      }
    }
    const resources = j.projectResources?.resources
    if (!Array.isArray(resources)) return undefined
    for (const r of resources) {
      const uri =
        typeof r?.gitFolder?.folderUri === 'string'
          ? r.gitFolder.folderUri
          : typeof r?.folderUri === 'string'
            ? r.folderUri
            : undefined
      if (uri) {
        const p = decodeFileUri(uri)
        if (p) return p
      }
    }
  } catch {
    /* 缺文件或格式不符直接忽略 */
  }
  return undefined
}

/** 解析 `workspace_uris` JSON 字符串数组,返回首个有效本地目录 */
export function firstWorkspacePath(workspaceUrisJson: unknown): string | undefined {
  if (typeof workspaceUrisJson !== 'string' || !workspaceUrisJson.trim()) return undefined
  try {
    const arr = JSON.parse(workspaceUrisJson) as unknown
    if (!Array.isArray(arr)) return undefined
    for (const item of arr) {
      if (typeof item === 'string') {
        const p = decodeFileUri(item)
        if (p) return p
      }
    }
  } catch {
    /* invalid JSON */
  }
  return undefined
}

/** 解析 transcript[_full].jsonl 文本 → RawSession(无消息返回 null) */
export function parseAntigravityTranscript(
  externalId: string,
  text: string,
  rawPath?: string,
  meta?: AntigravityMeta
): RawSession | null {
  const steps: Array<{ idx: number | null; ev: AntigravityStep }> = []

  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let ev: AntigravityStep
    try {
      ev = JSON.parse(trimmed) as AntigravityStep
    } catch {
      continue // 写入中被读到的半行
    }
    if (!ev || typeof ev !== 'object') continue
    const idx = typeof ev.step_index === 'number' && Number.isFinite(ev.step_index) ? ev.step_index : null
    // step_index 回退说明用户编辑/重发了历史消息:往前扫描首个 idx >= 当前的位置并整体截断,
    // 防止中间夹着的 idx === null 系统通知阻断对更早步骤的回滚
    if (idx !== null) {
      const k = steps.findIndex((s) => s.idx !== null && s.idx >= idx)
      if (k >= 0) steps.length = k
    }
    steps.push({ idx, ev })
  }

  const messages: RawMessage[] = []
  let startedAt: number | undefined
  let endedAt: number | undefined

  const bumpTs = (ts: number | undefined): void => {
    if (ts === undefined) return
    if (startedAt === undefined || ts < startedAt) startedAt = ts
    if (endedAt === undefined || ts > endedAt) endedAt = ts
  }

  for (const { ev } of steps) {
    const type = typeof ev.type === 'string' ? ev.type : ''
    const status = typeof ev.status === 'string' ? ev.status : ''
    const ts = parseAntigravityTimestamp(ev.created_at)

    if (type === 'USER_INPUT') {
      if (typeof ev.content !== 'string') continue
      const content = cleanAntigravityUserInput(ev.content)
      if (!content) continue
      bumpTs(ts)
      messages.push({ role: 'user', content, ts })
      continue
    }

    if (type === 'PLANNER_RESPONSE') {
      const textContent = typeof ev.content === 'string' ? ev.content.trim() : ''
      const toolCalls = Array.isArray(ev.tool_calls) ? (ev.tool_calls as AntigravityToolCall[]) : []
      // 被取消且没有正文与工具调用的半截 thinking 跳过
      if (status === 'CANCELED' && !textContent && toolCalls.length === 0) continue

      const thinkingText = typeof ev.thinking === 'string' ? ev.thinking.trim() : ''
      if (thinkingText) {
        bumpTs(ts)
        messages.push({ role: 'thinking', content: thinkingText, ts })
      }
      if (textContent) {
        bumpTs(ts)
        messages.push({ role: 'assistant', content: textContent, ts })
      }
      for (const tc of toolCalls) {
        if (tc && typeof tc.name === 'string' && tc.name.trim()) {
          bumpTs(ts)
          messages.push({
            role: 'tool',
            toolName: tc.name.trim(),
            content: JSON.stringify(normalizeToolArgs(tc.args)),
            ts
          })
        }
      }
      continue
    }

    // GENERIC(工具输出)/ SYSTEM_MESSAGE(内部通知):
    // 仍贡献 endedAt(不丢长工具执行的收尾时间),但正文不进入消息流
    if (type === 'GENERIC') bumpTs(ts)
  }

  if (messages.length === 0) return null

  if (meta?.lastModifiedSec && (endedAt === undefined || meta.lastModifiedSec > endedAt)) {
    endedAt = meta.lastModifiedSec
  }

  const session: RawSession = {
    externalId,
    agentType: 'antigravity',
    cwd: meta?.cwd,
    startedAt: startedAt ?? endedAt,
    endedAt: endedAt ?? startedAt,
    title: meta?.title?.trim() || undefined,
    messages,
    rawPath
  }
  if (meta?.isSubagent) session.isSubagent = true
  if (meta?.parentExternalId) session.parentExternalId = meta.parentExternalId
  if (meta?.archived) session.archived = true
  return session
}

export const MAX_ANTIGRAVITY_TRANSCRIPT_BYTES = 128 * 1024 * 1024

/**
 * 选一个会话目录里的转录文件:优先非空且未超上限的 transcript_full.jsonl,
 * 若刚创建为 0 字节则回落到非空的 transcript.jsonl。
 */
export function pickTranscriptFile(sessionDir: string): string | null {
  const logsDir = path.join(sessionDir, '.system_generated', 'logs')
  for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const file = path.join(logsDir, name)
    try {
      const st = fs.lstatSync(file)
      if (st.isFile() && st.size > 0 && st.size <= MAX_ANTIGRAVITY_TRANSCRIPT_BYTES) return file
    } catch {
      /* missing */
    }
  }
  return null
}

/**
 * 解析单个 `brain/<conversationId>` 会话目录。
 * `metaOverride` 由上层从 `conversation_summaries.db` 读好传入;缺省时从同根的
 * `annotations/<id>.pbtxt` 补 title/archived(保证无 SQLite 依赖的路径如 upstream/check.ts 也能工作)。
 */
export function parseAntigravitySessionDir(
  sessionDir: string,
  metaOverride?: AntigravityMeta,
  home = os.homedir()
): RawSession | null {
  const transcript = pickTranscriptFile(sessionDir)
  if (!transcript) return null
  let text: string
  try {
    if (fs.statSync(transcript).size > MAX_ANTIGRAVITY_TRANSCRIPT_BYTES) return null
    text = fs.readFileSync(transcript, 'utf-8')
  } catch {
    return null
  }
  const externalId = path.basename(sessionDir)
  const meta: AntigravityMeta = { ...(metaOverride ?? {}) }

  // 兜底读 annotations/<id>.pbtxt(补 title / archived)
  if (!meta.title || !meta.archived) {
    const root = path.dirname(path.dirname(sessionDir)) // <root>/brain/<id> → <root>
    const annFile = path.join(root, 'annotations', `${externalId}.pbtxt`)
    try {
      if (fs.lstatSync(annFile).isFile()) {
        const ann = parseAnnotationPbtxt(fs.readFileSync(annFile, 'utf-8'))
        if (!meta.title && ann.title) meta.title = ann.title
        if (!meta.archived && ann.archived) meta.archived = ann.archived
      }
    } catch {
      /* optional */
    }
  }

  // cwd 缺时按 projectId 查 ~/.gemini/config/projects/<projectId>.json
  if (!meta.cwd && meta.projectId) {
    meta.cwd = readProjectFolderFromConfig(meta.projectId, home)
  }

  return parseAntigravityTranscript(externalId, text, transcript, meta)
}
