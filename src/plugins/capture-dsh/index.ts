import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { RawSession } from '../../shared/types'
import { createCapturePlugin } from '../_lib/capture-factory'
import {
  collectDsh,
  decodeDshFile,
  latestGenerationFiles,
  parseDshSession
} from './dsh-parser'

/**
 * DeepSeek Harness(dsh)—— 官方 agent 框架。会话根 = ~/.dsh/sessions
 * (DSH_HOME 可覆盖),每会话一个 `session.vN.jsonl[.zstd]` 日志。
 * 详见 dsh-parser.ts 头部注释(格式逐条对上游源码核实)。
 */
const dshHome = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')
const DEFAULT_ROOT = path.join(dshHome, 'sessions')

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32'
    ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
    : path.resolve(a) === path.resolve(b)
}

export default createCapturePlugin({
  id: 'capture-dsh',
  name: 'Capture: DeepSeek Harness',
  agentType: 'dsh',
  // 2026-12-26 起解析器捕获思考过程(role:thinking);升版让已入库的旧会话重读补齐
  parserVersion: 2,
  defaultRoot: DEFAULT_ROOT,
  collect: (root): RawSession[] => collectDsh(root),
  watch: {
    match: /session(?:\.v[1-9][0-9]*)?\.jsonl(?:\.zstd)?$/i,
    parseFile: (file) => {
      const st = fs.statSync(file)
      if (!st.isFile() || st.size === 0) return []
      // 同目录若已存在更高代数 v(N+1),旧代数事件跳过,防止旧前缀覆盖新会话
      const dir = path.dirname(file)
      const siblings = fs.readdirSync(dir).map((name) => path.join(dir, name))
      if (!latestGenerationFiles(siblings).some((f) => samePath(f, file))) {
        return []
      }
      const text = decodeDshFile(file)
      if (text === null) {
        throw new Error(`无法解码 dsh 会话日志: ${path.basename(file)}`)
      }
      const s = parseDshSession(file, text)
      return s ? [s] : []
    }
  }
})
