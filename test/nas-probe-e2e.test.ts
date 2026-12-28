import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import path from 'node:path'

/**
 * nas-probe 的端到端自检(脚本在 scripts/nas-probe-selftest.mjs,用 node:assert;
 * 这里只负责在 CI 的 Linux job 上跑它 —— 要 sh / coreutils timeout / chmod,Windows 跳过)。
 *
 * 背景(2026-12-05):nas-probe.mjs 是一跑到底的主模块,开发机上连 --dry-run 都不能跑
 * (会真 npm install -g、真 git pull),于是「从不升级」静默了两周。纯函数单测证明不了
 * 装配对,这个自检用假 CLI 让真 runner 跑两轮:升级 → 会话 → 检查 → 报告、逐家落盘、
 * 重装恢复不重复装、失败的家次日重试、数据过期重跑会话。
 */
describe.skipIf(process.platform === 'win32')('nas-probe 端到端自检(假 CLI 真跑两轮)', () => {
  it(
    '升级 → 会话 → 检查 → 报告;第二轮不重复装/不重复跑会话,失败过的会重试',
    () => {
      const out = execFileSync(
        process.execPath,
        [path.join(process.cwd(), 'scripts', 'nas-probe-selftest.mjs')],
        { encoding: 'utf8', timeout: 300_000, stdio: ['ignore', 'pipe', 'pipe'] }
      )
      expect(out).toContain('[selftest] ok')
    },
    // 真 runner 跑两轮,每轮末尾还有一次黑盒检查(check.ts 子进程)
    360_000
  )
})
