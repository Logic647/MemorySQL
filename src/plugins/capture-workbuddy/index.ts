import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { RawSession } from '../../shared/types'
import { createCapturePlugin } from '../_lib/capture-factory'
import {
  collectWorkbuddy,
  findWorkbuddyDb,
  loadWorkbuddyMeta,
  parseWorkbuddyJsonl
} from './workbuddy-parser'

// 排除 -shm:共享内存索引在只读查询时也会变动,监听它会放大无谓重扫
const WORKBUDDY_DB_WATCH = /workbuddy\.db(-wal)?$/i

function workbuddyRoot(): string {
  return path.join(os.homedir(), '.workbuddy')
}

let activeWorkbuddyRoot = workbuddyRoot()

function inferWorkbuddyRoot(jsonlFile: string, fallbackRoot: string): string {
  let dir = path.dirname(jsonlFile)
  for (let i = 0; i < 5; i++) {
    if (path.basename(dir).toLowerCase() === 'projects') return path.dirname(dir)
    if (findWorkbuddyDb(dir)) return dir
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return fallbackRoot
}

function collect(root: string): RawSession[] {
  activeWorkbuddyRoot = root
  return collectWorkbuddy(root)
}

export default createCapturePlugin({
  id: 'capture-workbuddy',
  name: 'Capture: WorkBuddy',
  agentType: 'workbuddy',
  defaultRoot: workbuddyRoot(),
  sourceExists: (root) => {
    activeWorkbuddyRoot = root
    return findWorkbuddyDb(root) !== null || fs.existsSync(path.join(root, 'projects'))
  },
  collect,
  // function form: db/projects may appear after the plugin loads; respect sourceRoot and dedupe
  watchPaths: (sourceRoot) => {
    activeWorkbuddyRoot = sourceRoot
    const dirs = new Set<string>()
    const db = findWorkbuddyDb(sourceRoot)
    if (db) dirs.add(path.dirname(db))
    const projects = path.join(sourceRoot, 'projects')
    if (fs.existsSync(projects) || fs.existsSync(sourceRoot)) dirs.add(sourceRoot)
    return [...dirs]
  },
  watch: {
    match: /(\.jsonl$)|(workbuddy\.db(-wal)?$)/i,
    rescan: WORKBUDDY_DB_WATCH,
    parseFile: (file) => {
      if (WORKBUDDY_DB_WATCH.test(file)) return collect(path.dirname(file))
      const s = parseWorkbuddyJsonl(file, fs.readFileSync(file, 'utf-8'))
      if (!s) return []
      const root = inferWorkbuddyRoot(file, activeWorkbuddyRoot)
      const m = loadWorkbuddyMeta(root).get(s.externalId)
      if (m?.title && !s.title) s.title = m.title
      if (m?.cwd) s.cwd = m.cwd
      if (m?.createdAtMs && m.createdAtMs > 0) {
        s.startedAt = Math.floor(m.createdAtMs / 1000)
      }
      return [s]
    }
  }
})
