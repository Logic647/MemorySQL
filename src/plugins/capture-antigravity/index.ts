import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { RawSession } from '../../shared/types'
import { createCapturePlugin } from '../_lib/capture-factory.ts'
import { readAntigravitySummaries } from './antigravity-meta.ts'
import {
  ANTIGRAVITY_ANNOTATION_RE,
  ANTIGRAVITY_TRANSCRIPT_RE,
  antigravityRoots,
  defaultAntigravityRoot,
  parseAntigravitySessionDir
} from './antigravity-parser.ts'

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
        if (
          !prev ||
          (s.endedAt ?? 0) > (prev.endedAt ?? 0) ||
          ((s.endedAt ?? 0) === (prev.endedAt ?? 0) && s.messages.length > prev.messages.length)
        ) {
          byId.set(s.externalId, s)
        }
      } catch {
        /* 单会话损坏不拖垮整轮 */
      }
    }
  }
  return [...byId.values()]
}

function parseWatchedFile(file: string): RawSession[] {
  const norm = file.replace(/\\/g, '/')
  let sessionDir: string | null = null
  let root: string | null = null

  if (ANTIGRAVITY_TRANSCRIPT_RE.test(norm)) {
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
  const summaries = readAntigravitySummaries(root)
  const s = parseAntigravitySessionDir(sessionDir, summaries.get(id))
  return s ? [s] : []
}

export default createCapturePlugin({
  id: 'capture-antigravity',
  name: 'Capture: Antigravity',
  agentType: 'antigravity',
  defaultRoot: defaultAntigravityRoot(),
  sourceExists: (root) =>
    antigravityRoots(root).some(
      (r) =>
        fs.existsSync(path.join(r, 'brain')) ||
        fs.existsSync(path.join(r, 'conversation_summaries.db'))
    ),
  collect: (root) => collectAntigravity(root),
  watchPaths: (sourceRoot) => {
    const dirs: string[] = []
    for (const r of antigravityRoots(sourceRoot)) {
      for (const sub of ['brain', 'annotations']) {
        const d = path.join(r, sub)
        if (fs.existsSync(d)) dirs.push(d)
      }
    }
    return dirs
  },
  watch: {
    match: /(\.system_generated[/\\]logs[/\\]transcript(?:_full)?\.jsonl$)|(annotations[/\\][^/\\]+\.pbtxt$)/i,
    parseFile: parseWatchedFile
  }
})
