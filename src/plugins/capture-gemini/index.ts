import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { RawSession } from '../../shared/types'
import { createCapturePlugin } from '../_lib/capture-factory'
import { findGeminiFiles, parseGeminiHistory } from './gemini-parser'

const DEFAULT_ROOT = path.join(os.homedir(), '.gemini')

const EXCLUDED_GEMINI_SUBDIRS = new Set([
  '.lock',
  'tmp_install',
  'antigravity',
  'antigravity-cli',
  'config'
])

const GEMINI_CLI_MARKERS = [
  'tmp',
  'history',
  'settings.json',
  'oauth_creds.json',
  'google_accounts.json'
]

/**
 * 仅安装 Antigravity 的机器也会创建 `~/.gemini/{antigravity,config}`,
 * 必须确认 Gemini CLI 自身的痕迹或历史会话存在,才算本数据源可用。
 */
export function geminiCliExists(root: string): boolean {
  if (!fs.existsSync(root)) return false
  if (GEMINI_CLI_MARKERS.some((m) => fs.existsSync(path.join(root, m)))) return true
  return findGeminiFiles(root).length > 0
}

export function isExcludedGeminiPath(file: string, root = DEFAULT_ROOT): boolean {
  const rel = path.relative(root, file)
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    const first = rel.split(/[/\\]/)[0]?.toLowerCase()
    if (first && EXCLUDED_GEMINI_SUBDIRS.has(first)) return true
  }
  return /(?:^|[/\\])\.gemini[/\\](?:antigravity|antigravity-cli|config)(?:[/\\]|$)/i.test(file)
}

export function geminiWatchPaths(sourceRoot: string): string[] {
  if (!fs.existsSync(sourceRoot)) return []
  const hasSharedExcluded = ['antigravity', 'antigravity-cli', 'config'].some((sub) =>
    fs.existsSync(path.join(sourceRoot, sub))
  )
  if (!hasSharedExcluded) return [sourceRoot]
  const dirs: string[] = []
  try {
    for (const e of fs.readdirSync(sourceRoot, { withFileTypes: true })) {
      if (!e.isDirectory()) continue
      if (EXCLUDED_GEMINI_SUBDIRS.has(e.name.toLowerCase())) continue
      dirs.push(path.join(sourceRoot, e.name))
    }
  } catch {
    return []
  }
  return dirs
}

let activeGeminiRoot = DEFAULT_ROOT

export default createCapturePlugin({
  id: 'capture-gemini',
  name: 'Capture: Gemini CLI',
  agentType: 'gemini',
  defaultRoot: DEFAULT_ROOT,
  sourceExists: (root) => {
    activeGeminiRoot = root
    return geminiCliExists(root)
  },
  collect: (root): RawSession[] => {
    activeGeminiRoot = root
    const sessions: RawSession[] = []
    for (const file of findGeminiFiles(root)) {
      try {
        const raw = fs.readFileSync(file, 'utf-8')
        const parsed = JSON.parse(raw) as unknown
        // namespace relative to home so ids stay stable across config changes
        const rel = path.relative(os.homedir(), file)
        const s = parseGeminiHistory(rel, parsed)
        if (s) sessions.push(s)
      } catch {
        /* skip unparseable files */
      }
    }
    return sessions
  },
  watchPaths: (sourceRoot) => {
    activeGeminiRoot = sourceRoot
    return geminiWatchPaths(sourceRoot)
  },
  watch: {
    match: /\.json$/i,
    parseFile: (file) => {
      if (isExcludedGeminiPath(file, activeGeminiRoot)) return []
      try {
        const rel = path.relative(os.homedir(), file)
        const s = parseGeminiHistory(rel, JSON.parse(fs.readFileSync(file, 'utf-8')))
        return s ? [s] : []
      } catch {
        return []
      }
    }
  }
})
