import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { RawSession } from '../../shared/types'
import { createCapturePlugin } from '../_lib/capture-factory'
import { parseQwenJsonl } from './qwencode-parser'

/**
 * Only transcripts whose immediate parent directory is `chats` are session
 * files — everything else under ~/.qwen (checkpoints, shell history, debug
 * logs, plans) stays out. This also covers both the current
 * `projects/<proj>/chats/` and the legacy `tmp/<project_id>/chats/` layout.
 */
const SKIP_QWEN_DIRS = new Set(['.lock', 'tmp_install', 'node_modules', '.git'])

export function findQwenChatFiles(root: string, maxDepth = 8): string[] {
  const out: string[] = []
  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (SKIP_QWEN_DIRS.has(e.name)) continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full, depth + 1)
      else if (e.isFile() && e.name.endsWith('.jsonl') && path.basename(dir) === 'chats') {
        out.push(full)
      }
    }
  }
  walk(root, 0)
  return out
}

export default createCapturePlugin({
  id: 'capture-qwencode',
  name: 'Capture: Qwen Code',
  agentType: 'qwencode',
  // 2026-12-26 起解析器捕获思考过程(role:thinking);升版让已入库的旧会话重读补齐
  parserVersion: 2,
  defaultRoot: path.join(os.homedir(), '.qwen'),
  collect: (root): RawSession[] => {
    const sessions: RawSession[] = []
    for (const file of findQwenChatFiles(root)) {
      try {
        const s = parseQwenJsonl(file, fs.readFileSync(file, 'utf-8'))
        if (s) sessions.push(s)
      } catch {
        /* per-file errors are non-fatal */
      }
    }
    return sessions
  },
  watch: {
    match: /\.jsonl$/i,
    parseFile: (file) => {
      if (path.basename(path.dirname(file)) !== 'chats') return []
      const s = parseQwenJsonl(file, fs.readFileSync(file, 'utf-8'))
      return s ? [s] : []
    }
  }
})
