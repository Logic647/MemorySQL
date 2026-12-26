import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 检查器(upstream/check.ts)在 NAS/开发机上是**纯 Node --experimental-strip-types**
 * 直接跑的,不走 vitest/打包器 —— 运行时可达的每个相对 import 都必须显式带 `.ts`。
 *
 * 2026-12-26 踩坑:12-20 审查给 `_lib/pi-jsonl.ts` 加了 `isWithin`(runtime value)
 * 但从 `../../main/core/safe-path` 导入时漏了 `.ts` → Node ESM 报错
 * `Cannot find module ... safe-path` → pi/omp/omo 三家在 NAS 探针里全变成
 * 🟣 checker_error。本机 dev 探针没数据、根本没走到 import,所以 `npm test`/
 * 本机 `upstream:check` 都看不见 —— 只能靠静态图检查锁住。
 *
 * 只追 runtime 可达的 import:跳过 `import type`、全 `type` 具名导入与
 * `export type`;动态 `import('…')` 带字面量路径也算。
 */

type Violation = { from: string; to: string; kind: string }

function collectCheckerGraph(root: string): { files: string[]; violations: Violation[] } {
  const entry = path.join(root, 'upstream', 'check.ts')
  const seen = new Set<string>()
  const violations: Violation[] = []

  const resolveTs = (fromFile: string, spec: string): string | null => {
    if (!spec.startsWith('.')) return null
    const base = path.resolve(path.dirname(fromFile), spec)
    const candidates = spec.endsWith('.ts')
      ? [base]
      : [base, base + '.ts', path.join(base, 'index.ts')]
    for (const c of candidates) {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return c
    }
    return null
  }

  const walk = (file: string): void => {
    if (seen.has(file)) return
    seen.add(file)
    const src = fs.readFileSync(file, 'utf-8')

    // 静态 import(排除 `import type` 与全 type 的具名导入)
    const staticRe = /import\s+(?!type\s)([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g
    let m: RegExpExecArray | null
    while ((m = staticRe.exec(src))) {
      const clause = m[1].trim()
      const spec = m[2]
      const named = clause.match(/^\{([\s\S]*)\}$/)
      const allTypes =
        !!named &&
        named[1]
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .every((s) => s.startsWith('type '))
      if (allTypes) continue
      if (!spec.startsWith('.') || spec.endsWith('.json') || spec.endsWith('.mjs')) continue
      if (!spec.endsWith('.ts')) {
        const resolved = resolveTs(file, spec)
        if (resolved && resolved.endsWith('.ts')) {
          violations.push({ from: path.relative(root, file), to: spec, kind: 'static' })
        }
      }
      const target = resolveTs(file, spec)
      if (target && target.endsWith('.ts')) walk(target)
    }

    // 再导出(排除 export type)
    const exportRe = /export\s+(?!type\s)(?:[\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g
    while ((m = exportRe.exec(src))) {
      const spec = m[1]
      if (!spec.startsWith('.') || spec.endsWith('.json') || spec.endsWith('.mjs')) continue
      if (!spec.endsWith('.ts')) {
        const resolved = resolveTs(file, spec)
        if (resolved && resolved.endsWith('.ts')) {
          violations.push({ from: path.relative(root, file), to: spec, kind: 'export' })
        }
      }
      const target = resolveTs(file, spec)
      if (target && target.endsWith('.ts')) walk(target)
    }

    // 动态 import('字面量')
    const dynamicRe = /import\(\s*['"]([^'"]+)['"]\s*\)/g
    while ((m = dynamicRe.exec(src))) {
      const spec = m[1]
      if (!spec.startsWith('.') || spec.endsWith('.json') || spec.endsWith('.mjs')) continue
      if (!spec.endsWith('.ts')) {
        const resolved = resolveTs(file, spec)
        if (resolved && resolved.endsWith('.ts')) {
          violations.push({ from: path.relative(root, file), to: spec, kind: 'dynamic' })
        }
      }
      const target = resolveTs(file, spec)
      if (target && target.endsWith('.ts')) walk(target)
    }
  }

  walk(entry)
  return { files: [...seen], violations }
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

describe('upstream/check.ts 的运行时依赖图', () => {
  it('可达的 runtime 相对导入全部显式带 .ts 扩展名(纯 Node strip-types 能解析)', () => {
    const { files, violations } = collectCheckerGraph(root)
    expect(files.length).toBeGreaterThan(10)
    expect(violations, JSON.stringify(violations, null, 2)).toEqual([])
  })

  it('pi 系解析器(_lib/pi-jsonl.ts)在检查器依赖图内(防止扫描空转)', () => {
    const { files } = collectCheckerGraph(root)
    const rel = files.map((f) => path.relative(root, f).replace(/\\/g, '/'))
    expect(rel).toContain('src/plugins/_lib/pi-jsonl.ts')
  })
})
