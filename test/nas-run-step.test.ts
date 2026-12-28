import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { failureSummary, runStep, withGroupKill } from '../scripts/nas-run-step.mjs'

/**
 * nas-probe 的子进程封装。背景(2026-12-05,NAS 上第一次真跑「升级 → 会话」):
 *  - `curl | sh` 安装器超时后,管道里的 curl 成了孤儿继续下载(droid 超时后又跑了
 *    7 分钟以上),跟后面 omp 的 300MB 抢同一条慢链路;
 *  - 会话失败只记 `Command failed: qoder -p …`,为什么失败完全看不出。
 */

describe('withGroupKill(安装器整组杀)', () => {
  it('只包 sh -c 形态,其它命令原样', () => {
    const npm = ['npm', 'install', '-g', 'x@latest']
    expect(withGroupKill(npm, 300_000)).toEqual(npm)
    expect(withGroupKill(npm, 300_000)).toBe(npm)
  })

  it('时限比 Node 侧短 15 秒(timeout 先动手,Node 兜底)', () => {
    const cmd = ['sh', '-c', 'curl -fsSL https://x/install | sh']
    expect(withGroupKill(cmd, 300_000)).toEqual([
      'timeout', '-s', 'TERM', '-k', '10', '285',
      'sh', '-c', 'curl -fsSL https://x/install | sh'
    ])
    expect(withGroupKill(cmd, 3_600_000)[5]).toBe('3585')
  })

  it('最短 30 秒(安装器没有秒级完成的)', () => {
    expect(withGroupKill(['sh', '-c', 'true'], 5_000)[5]).toBe('30')
  })
})

describe('failureSummary(失败原因)', () => {
  const cmd = ['qoder', '-p', 'Reply with exactly: ok']

  it('命令 + 退出码 + 输出末行;空行、首部的噪声都不算', () => {
    expect(
      failureSummary(cmd, { status: 1, stderr: 'GTK-WARNING something\n\nError: please login first\n', stdout: '' })
    ).toBe('Command failed: qoder -p Reply with exactly: ok · exit 1 — Error: please login first')
  })

  it('没有输出时只有命令与退出码', () => {
    expect(failureSummary(cmd, { status: 2 })).toBe('Command failed: qoder -p Reply with exactly: ok · exit 2')
  })

  it('coreutils timeout 的 124 标成超时(仅限被包过的安装器命令);信号、ENOENT 也带出来', () => {
    const installer = ['sh', '-c', 'curl -fsSL https://x/install | sh']
    expect(failureSummary(installer, { status: 124 })).toContain('timeout(124)')
    expect(failureSummary(installer, { status: 124 })).not.toContain('exit')
    // 普通命令退出 124 不一定是谁的超时约定,如实写退出码
    expect(failureSummary(cmd, { status: 124 })).toContain('exit 124')
    expect(failureSummary(cmd, { signal: 'SIGTERM', error: { code: 'ETIMEDOUT' } })).toContain('SIGTERM/ETIMEDOUT')
    expect(failureSummary(cmd, { status: null, code: 'ENOENT' })).toContain('ENOENT')
  })

  it('stderr 为空时取 stdout 末行;两边末行相同只留一条', () => {
    expect(failureSummary(cmd, { status: 1, stdout: 'a\nb\n' })).toContain('exit 1 — b')
    expect(failureSummary(cmd, { status: 1, stderr: 'same\n', stdout: 'same\n' })).toBe(
      'Command failed: qoder -p Reply with exactly: ok · exit 1 — same'
    )
  })

  it('每段输出截 120 字(这段会进云端上报的 detail)', () => {
    const long = 'x'.repeat(500)
    const s = failureSummary(cmd, { status: 1, stderr: long })
    expect(s).toContain('x'.repeat(120))
    expect(s).not.toContain('x'.repeat(121))
  })
})

describe('runStep(真实子进程)', () => {
  it('成功拿 stdout', () => {
    expect(runStep([process.execPath, '-e', 'console.log("v1.2.3")'], 20_000)).toEqual({
      ok: true,
      out: 'v1.2.3\n'
    })
  })

  it('非零退出 → 失败,带退出码与原因', () => {
    const r = runStep([process.execPath, '-e', 'console.error("boom"); process.exit(3)'], 20_000)
    expect(r.ok).toBe(false)
    expect(r.out).toContain('exit 3')
    expect(r.out).toContain('boom')
  })

  it('命令不存在 → 失败(不抛)', () => {
    const r = runStep(['msql-definitely-not-a-command-xyz', '--version'], 20_000)
    expect(r.ok).toBe(false)
    expect(r.out).toContain('msql-definitely-not-a-command-xyz')
  })

  /**
   * 整组杀:外层 sh 被杀时,管道里的 sleep 必须跟着死。用独一无二的小数秒时长当
   * 标记,事后 pgrep 找得到就说明留了孤儿。Windows 没有 coreutils timeout,跳过。
   */
  it.runIf(process.platform !== 'win32')('超时连进程树一起杀:管道里的进程不能活过超时', () => {
    const marker = 'sleep 40.314159'
    const t0 = Date.now()
    const r = runStep(['sh', '-c', `${marker} | cat`], 800)
    expect(r.ok).toBe(false)
    expect(Date.now() - t0).toBeLessThan(10_000)
    // 进程退出有微小延迟,确认两次
    const orphans = () => {
      try {
        return execFileSync('pgrep', ['-f', marker], { encoding: 'utf-8' }).trim()
      } catch {
        return ''
      }
    }
    let left = orphans()
    for (let i = 0; i < 10 && left; i++) {
      execFileSync(process.execPath, ['-e', 'setTimeout(() => {}, 300)'])
      left = orphans()
    }
    expect(left, `超时后还活着: ${left}`).toBe('')
  })
})
