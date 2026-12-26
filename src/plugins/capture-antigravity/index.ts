import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { RawSession } from '../../shared/types'
import { createCapturePlugin } from '../_lib/capture-factory.ts'
import { readAntigravitySummaries, readAntigravitySummaryForId } from './antigravity-meta.ts'
import {
  ANTIGRAVITY_ANNOTATION_RE,
  ANTIGRAVITY_TRANSCRIPT_RE,
  antigravityRoots,
  defaultAntigravityRoot,
  parseAntigravitySessionDir
} from './antigravity-parser.ts'

function isBetterAntigravitySession(candidate: RawSession, prev: RawSession): boolean {
  const cEnd = candidate.endedAt ?? 0
  const pEnd = prev.endedAt ?? 0
  if (cEnd !== pEnd) return cEnd > pEnd
  return candidate.messages.length > prev.messages.length
}

function sameResolvedPath(a: string, b: string): boolean {
  return process.platform === 'win32'
    ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
    : path.resolve(a) === path.resolve(b)
}

/**
 * 扫描 Antigravity 根(默认同时覆盖 `~/.gemini/antigravity` 与 `~/.gemini/antigravity-cli`)。
 * 统一会话开启时两处可能出现同一 externalId,按「endedAt 更新 / 消息更多」择优去重。
 */
export function collectAntigravity(primaryRoot: string, home = os.homedir()): RawSession[] {
  const byId = new Map<string, RawSession>()
  for (const root of antigravityRoots(primaryRoot, home)) {
    const brainDir = path.join(root, 'brain')
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true })
    } catch {
      continue
    }
    const summaries = readAntigravitySummaries(root)
    for (const e of entries) {
      // 跳过符号链接与隐藏目录
      if (!e.isDirectory() || e.name.startsWith('.')) continue
      const sessionDir = path.join(brainDir, e.name)
      try {
        const s = parseAntigravitySessionDir(sessionDir, summaries.get(e.name), home)
        if (!s) continue
        const prev = byId.get(s.externalId)
        if (!prev || isBetterAntigravitySession(s, prev)) {
          byId.set(s.externalId, s)
        }
      } catch {
        /* 单会话损坏不拖垮整轮 */
      }
    }
  }
  return [...byId.values()]
}

let activeSourceRoot = defaultAntigravityRoot()

export function parseWatchedFile(
  file: string,
  primaryRoot = activeSourceRoot,
  home = os.homedir()
): RawSession[] {
  const norm = file.replace(/\\/g, '/')
  let sessionDir: string | null = null
  let root: string | null = null

  if (ANTIGRAVITY_TRANSCRIPT_RE.test(norm)) {
    // 流式写入期间 compact transcript.jsonl 与 transcript_full.jsonl 会成对刷新;
    // 若同目录已有非空且新鲜的 transcript_full.jsonl,跳过 compact 事件避免双倍解析
    if (path.basename(file).toLowerCase() === 'transcript.jsonl') {
      const siblingFull = path.join(path.dirname(file), 'transcript_full.jsonl')
      try {
        const stCompact = fs.lstatSync(file)
        const stFull = fs.lstatSync(siblingFull)
        if (stFull.isFile() && stFull.size > 0 && stFull.mtimeMs >= stCompact.mtimeMs - 50) {
          return []
        }
      } catch {
        /* 尚无可用 full 副本时照常解析 compact */
      }
    }
    // <root>/brain/<id>/.system_generated/logs/transcript[_full].jsonl
    sessionDir = path.dirname(path.dirname(path.dirname(file)))
    root = path.dirname(path.dirname(sessionDir))
  } else {
    const m = ANTIGRAVITY_ANNOTATION_RE.exec(norm)
    if (m) {
      // <root>/annotations/<id>.pbtxt → <root>/brain/<id>
      root = path.dirname(path.dirname(file))
      sessionDir = path.join(root, 'brain', m[2])
    }
  }
  if (!sessionDir || !root) return []
  const id = path.basename(sessionDir)
  let best = parseAntigravitySessionDir(sessionDir, readAntigravitySummaryForId(root, id), home)

  // 若双根(App 与 CLI)同时存在同一会话,择优取更新/更完整的一份,防旧 CLI 副本覆盖新会话
  const roots = antigravityRoots(primaryRoot, home)
  if (roots.some((r) => sameResolvedPath(r, root!))) {
    for (const otherRoot of roots) {
      if (sameResolvedPath(otherRoot, root)) continue
      const otherDir = path.join(otherRoot, 'brain', id)
      if (!fs.existsSync(otherDir)) continue
      const other = parseAntigravitySessionDir(
        otherDir,
        readAntigravitySummaryForId(otherRoot, id),
        home
      )
      if (other && (!best || isBetterAntigravitySession(other, best))) {
        best = other
      }
    }
  }

  return best ? [best] : []
}

export function antigravityWatchPaths(sourceRoot: string, home = os.homedir()): string[] {
  const dirs: string[] = []
  for (const r of antigravityRoots(sourceRoot, home)) {
    if (!fs.existsSync(r)) continue
    let addedSub = false
    for (const sub of ['brain', 'annotations']) {
      const d = path.join(r, sub)
      if (fs.existsSync(d)) {
        dirs.push(d)
        addedSub = true
      }
    }
    // 刚装好尚未产生首个会话(无 brain/annotations)时先盯根目录,免得首条会话要重启才捕获
    if (!addedSub) dirs.push(r)
  }
  return dirs
}

export default createCapturePlugin({
  id: 'capture-antigravity',
  name: 'Capture: Antigravity',
  agentType: 'antigravity',
  // 2026-12-26 起解析器捕获思考过程(role:thinking);升版让已入库的旧会话重读补齐
  parserVersion: 2,
  defaultRoot: defaultAntigravityRoot(),
  sourceExists: (root) => {
    activeSourceRoot = root
    return antigravityRoots(root).some(
      (r) =>
        fs.existsSync(path.join(r, 'brain')) ||
        fs.existsSync(path.join(r, 'conversation_summaries.db')) ||
        fs.existsSync(path.join(r, 'annotations')) ||
        fs.existsSync(r)
    )
  },
  collect: (root) => {
    activeSourceRoot = root
    return collectAntigravity(root)
  },
  watchPaths: (sourceRoot) => {
    activeSourceRoot = sourceRoot
    return antigravityWatchPaths(sourceRoot)
  },
  watch: {
    match: /(\.system_generated[/\\]logs[/\\]transcript(?:_full)?\.jsonl$)|(annotations[/\\][^/\\]+\.pbtxt$)/i,
    parseFile: (file) => parseWatchedFile(file)
  }
})
