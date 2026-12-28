import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { NAS_AGENTS, decideUpgrade, normalizeVersion, shouldRunSession } from '../scripts/nas-targets.mjs'
import { runStep } from '../scripts/nas-run-step.mjs'

/**
 * NAS 探针的 systemd 单元 —— 锁住几条**踩过才写对**的配置。
 *
 * 背景(2026-11-06):探针原本挂在 cron 10:37,但 NAS 经常在那个时刻关机/休眠,
 * cron 不补跑 → ~/memorysql-probe.log 从未生成,报告日期是 10-25/10-27/11-03/11-06
 * 这种跳跃(全是手动触发)。闭源 agent 的看守退化成"开机那天才看一次"。
 * 换成 systemd timer + Persistent=true 才真正每日一次。
 */

const dir = path.join(process.cwd(), 'scripts')
const timer = fs.readFileSync(path.join(dir, 'nas-probe.timer'), 'utf8')
const service = fs.readFileSync(path.join(dir, 'nas-probe.service'), 'utf8')
const panel = fs.readFileSync(path.join(dir, 'nas-panel.service'), 'utf8')

const code = (s: string): string =>
  s.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n')

describe('nas-probe.timer', () => {
  it('Persistent=true —— 关机/休眠错过的触发点开机补跑(cron 做不到)', () => {
    expect(code(timer)).toMatch(/^Persistent=true$/m)
  })

  it('每天一次,且与开发机 10:07 错开', () => {
    expect(code(timer)).toMatch(/OnCalendar=\*-\*-\* 10:37:00/)
  })

  it('有随机延迟,避免与开机任务挤在一起', () => {
    expect(code(timer)).toMatch(/RandomizedDelaySec=\d+/)
  })
})

describe('nas-probe.service', () => {
  it('绝对路径(该机 systemd 的 %h 会展开成 /root,不能靠它)', () => {
    const exec = code(service).match(/^ExecStart=(.+)$/m)?.[1] ?? ''
    expect(exec).toContain('/home/logic/local/node-v22.22.1-linux-x64/bin/node')
    expect(exec).toContain('/home/logic/apps/MemorySQL/scripts/nas-probe.mjs')
    expect(code(service), 'unit 里不许出现 %h 之类的 specifier').not.toMatch(/%[a-zA-Z]/)
  })

  it('oneshot + 凭据走 EnvironmentFile(unit 里不写明文 token)', () => {
    expect(code(service)).toMatch(/^Type=oneshot$/m)
    expect(code(service)).toMatch(/^EnvironmentFile=/m)
    expect(code(service), 'token 不能明文出现在 unit 里').not.toMatch(/PROBE_TOKEN=/)
  })

  it('等网络就绪再跑(否则开机补跑会白白上报失败)', () => {
    expect(code(service)).toMatch(/After=network-online\.target/)
  })

  /**
   * PATH 必须显式带两个非标准 bin 目录(2026-11-10 实测):
   * npm -g 装的 copilot/qoder 在 ~/local/node.../bin,droid/muse/devin 在
   * ~/.local/bin,两者都不在 systemd 默认 PATH 里 → `copilot --version`
   * 报 command not found,版本探测失败、面板一键登录也起不来。
   */
  it('unit 的 PATH 覆盖 npm -g 与 ~/.local/bin(否则新装的 CLI 全部不可见)', () => {
    for (const [name, txt] of [
      ['nas-probe.service', service],
      ['nas-panel.service', panel]
    ] as const) {
      const pathLine = code(txt).match(/^Environment=PATH=(.+)$/m)?.[1] ?? ''
      expect(pathLine, `${name} 应显式设 PATH`).toContain('/home/logic/local/node-v22.22.1-linux-x64/bin')
      expect(pathLine, `${name} 应包含 ~/.local/bin`).toContain('/home/logic/.local/bin')
    }
  })

  /**
   * 单元超时必须罩得住整轮(2026-12-05 修「从不升级」时发现):omp 的 300MB
   * 安装器 NAS 实测 40 分钟,原先 1800s 会在它重装途中把整轮杀掉;被打断的那家
   * 不落盘,第二天又判「满 7 天该重装」→ 再被杀,上报永久中断。
   * 按看守表**逐项加总**校验:每家 = 升级超时 + 版本/远端探测与最小会话(按 4 分钟)
   * + 10 分钟余量(git pull 重试、检查器)。加人、调超时而忘了改 unit,这里会红。
   */
  it('超时罩得住整轮最坏情况(逐家加总)', () => {
    const raw = code(service).match(/^TimeoutStartSec=(\d+)([hms]?)$/m)
    expect(raw, 'TimeoutStartSec 应写成 数字+单位').not.toBeNull()
    const toSec = (n: number, u: string): number => n * (u === 'h' ? 3600 : u === 'm' ? 60 : 1)
    const sec = toSec(Number(raw![1]), raw![2])
    const worstCaseSec =
      NAS_AGENTS.reduce((sum, a) => sum + (a.updateTimeoutMs ?? 300_000) / 1000 + 240, 0) + 600
    expect(sec).toBeGreaterThanOrEqual(worstCaseSec)
  })
})

describe('nas-targets(看守表)', () => {
  /**
   * 探针逐条调 NAS_AGENTS,台账缺了对应条目只会 warn 后跳过(2026-11-22 扩编
   * pi/omp/omo/cline 时顺手加这条护栏):看守表加人必须同步台账,否则黑盒检查
   * 根本不会看这家。
   */
  it('看守表的每一家都在上游台账里(黑盒检查才看得到它们)', () => {
    const ledger = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), 'upstream', 'ledger.json'), 'utf-8')
    ) as { agents: Array<{ id: string }> }
    const ledgerIds = new Set(ledger.agents.map((a) => a.id))
    for (const a of NAS_AGENTS) {
      expect(ledgerIds.has(a.id), `${a.id} 不在台账里`).toBe(true)
    }
  })

  it('每家都有版本/会话命令;sshFallback 一律非空(登录失败的兜底指引)', () => {
    for (const a of NAS_AGENTS) {
      expect(a.versionCmd.length, `${a.id} versionCmd`).toBeGreaterThan(1)
      expect(a.sessionCmd.length, `${a.id} sessionCmd`).toBeGreaterThan(1)
      expect(a.sshFallback.length, `${a.id} sshFallback`).toBeGreaterThan(0)
    }
  })

  /**
   * pi 系扩编(2026-11-22):omp/omo 安装器必须走 sh -c(curl|sh,NAS 上 npm 装
   * omo-ai 25 分钟装不完);omo 的二进制来自 get.omo.dev;pi 的 TUI 登录塞不进
   * 面板的一键登录 → loginCmd 必须 null。
   */
  it('pi 系四家:安装/会话命令的关键形态', () => {
    const byId = new Map(NAS_AGENTS.map((a) => [a.id, a]))
    const omp = byId.get('omp')!
    expect(omp.updateCmd[0]).toBe('sh')
    expect(omp.updateCmd.join(' ')).toContain('https://omp.sh/install')
    expect(byId.get('omo')!.updateCmd.join(' ')).toContain('https://get.omo.dev/install.sh')
    const pi = byId.get('pi')!
    expect(pi.updateCmd).toContain('@earendil-works/pi-coding-agent@latest')
    expect(pi.updateCmd).toContain('--ignore-scripts')
    expect(pi.loginCmd, 'pi 只能 TUI /login 或 pi auth login <provider>').toBeNull()
    expect(byId.get('cline')!.sessionCmd[0]).toBe('cline')
    // 2026-12-26 NAS 实测:cwd=/ 时 cline 报「/ is not a trusted folder」直接退出;
    // 探针的会话命令必须带官方指明的环境变量绕过信任提示
    expect(byId.get('cline')!.sessionEnv).toEqual({ CLINE_TRUST_WORKSPACE: '1' })
    // NAS 实测:omo 5.1.81 没有 run 子命令,print 模式是主命令上的 -p
    expect(byId.get('omo')!.sessionCmd[0]).toBe('omo')
    expect(byId.get('omo')!.sessionCmd[1]).toBe('-p')
  })
})

describe('runStep 单条命令环境变量', () => {
  it('extraEnv 只追加给该条命令,继承 process.env', () => {
    const r = runStep(
      [process.execPath, '-e', 'console.log(process.env.CLINE_TRUST_WORKSPACE || "")'],
      10_000,
      { CLINE_TRUST_WORKSPACE: '1' }
    )
    expect(r.ok).toBe(true)
    expect(r.out.trim()).toBe('1')
    // 不传 extraEnv 时看不到别人的覆盖
    const r2 = runStep(
      [process.execPath, '-e', 'console.log(process.env.CLINE_TRUST_WORKSPACE || "")'],
      10_000
    )
    expect(r2.ok).toBe(true)
    expect(r2.out.trim()).toBe('')
  })
})

/**
 * 升级判定。背景(2026-12-05 巡检):旧实现 `changed = version !== prev.version`
 * 只比较「当前版本 vs 上次记录」,可探针自己从不升级 —— 当前版本当然永远不变。
 * 结果 NAS 上 11 家自 11-22 起一次都没升过,「黑盒 0 漂移」验的全是旧格式,
 * 看板 versionGap 因此长期挂着 9 家(cline 3.0.75 vs 上游 4.1.28)。
 */
describe('升级判定(decideUpgrade)', () => {
  const DAY = 86_400_000
  const now = Date.parse('2026-12-05T05:00:00Z')

  it('normalizeVersion:只认数字三元组(各家 --version 前缀五花八门)', () => {
    expect(normalizeVersion('omp/19.1.0')).toBe('19.1.0')
    expect(normalizeVersion('omo 5.1.81 (engine: senpi 2026.11.19-5; scheme nodef)')).toBe('5.1.81')
    expect(normalizeVersion('GitHub Copilot CLI 1.0.108.')).toBe('1.0.108')
    expect(normalizeVersion('v4.1.28')).toBe('4.1.28')
    expect(normalizeVersion(null)).toBeNull()
    expect(normalizeVersion('not a version')).toBeNull()
  })

  it('远端有新版就升(npm 类)—— 旧逻辑永远走不到这一步', () => {
    const prevUpdatedAt = new Date(now).toISOString()
    expect(decideUpgrade({ current: '3.0.75', remote: '4.1.28', prevUpdatedAt, now })).toEqual({
      upgrade: true,
      reason: 'upstream'
    })
  })

  it('已是最新:不升也不跑会话', () => {
    const prevUpdatedAt = new Date(now).toISOString()
    expect(
      decideUpgrade({ current: 'omp/19.4.4', remote: 'v19.4.4', prevUpdatedAt, now })
    ).toEqual({ upgrade: false, reason: 'latest' })
  })

  it('没有 latestCmd 的(二进制安装器类/闭源):上次升级不满 7 天不重装', () => {
    const prevUpdatedAt = new Date(now - 3 * DAY).toISOString()
    expect(decideUpgrade({ current: '1.7.0', remote: null, prevUpdatedAt, now })).toEqual({
      upgrade: false,
      reason: 'fresh'
    })
  })

  it('满 7 天强制重装一次(安装器幂等,重跑即更新)', () => {
    const prevUpdatedAt = new Date(now - 8 * DAY).toISOString()
    expect(decideUpgrade({ current: '1.7.0', remote: null, prevUpdatedAt, now })).toEqual({
      upgrade: true,
      reason: 'forced'
    })
  })

  it('首次运行(无水位)必升;远端探测失败退回周期判定,而不是当成最新', () => {
    expect(decideUpgrade({ current: '1.7.0', remote: null, prevUpdatedAt: null, now }).upgrade).toBe(true)
    const stale = new Date(now - 20 * DAY).toISOString()
    expect(decideUpgrade({ current: '1.7.0', remote: '', prevUpdatedAt: stale, now }).reason).toBe('forced')
  })

  it('看守表:npm 类都带 latestCmd 且包名与安装的一致;安装器类按周期,omp 超时放宽', () => {
    for (const a of NAS_AGENTS) {
      if (a.updateCmd[0] === 'npm') {
        expect(a.latestCmd, `${a.id} latestCmd`).toBeDefined()
        expect(a.latestCmd![1]).toBe('view')
        // 比的必须是装的同一个包,否则「已是最新」是另一个包的结论
        const spec = a.updateCmd.find((x) => /@latest$/.test(x))!
        expect(a.latestCmd![2]).toBe(spec.replace(/@latest$/, ''))
      } else {
        expect(a.latestCmd, `${a.id} 不该有 latestCmd`).toBeUndefined()
        expect(a.forceUpgradeDays, `${a.id} forceUpgradeDays`).toBeGreaterThanOrEqual(1)
      }
    }
    // omp:R2 二进制 300MB,NAS 实测 40 分钟,默认 300s 超时必失败
    expect(NAS_AGENTS.find((a) => a.id === 'omp')!.updateTimeoutMs).toBeGreaterThanOrEqual(3_600_000)
  })

  it('NAS 实测慢的三家超时放宽(codebuddy 233MB npm 包、droid 官方下载站、omp 300MB)', () => {
    const byId = new Map(NAS_AGENTS.map((a) => [a.id, a]))
    expect(byId.get('codebuddy')!.updateTimeoutMs, 'codebuddy 默认 300s 实测超时').toBeGreaterThan(300_000)
    expect(byId.get('droid')!.updateTimeoutMs, 'droid 默认 300s 实测超时').toBeGreaterThan(300_000)
  })
})

/**
 * 会话判定。背景(2026-12-05):升级后才跑会话,但「装过就记 updatedAt=now,
 * 数据必须比它新才算 🟢」—— 上一版修复写成「强制重装但版本没变就不跑会话」,
 * 结果同版本重装的三家(droid/omp/omo)每 7 天被误降成 🟠;而会话偶发失败
 * (登录过期、网络抖动)后又永远不重试,🟠 挂到下一个版本才解。
 */
describe('会话判定(shouldRunSession)', () => {
  const T0 = '2026-12-01T00:00:00Z'
  const staleData = '2026-11-20T00:00:00Z'
  const freshData = '2026-12-02T00:00:00Z'

  it('本轮装过(升级/强制重装/重装恢复)一律跑 —— 哪怕版本没变、数据本来是新的', () => {
    // 不跑的话 updatedAt=now 会让旧数据立刻「早于当前版本」,🟢 被误降成 🟠
    expect(
      shouldRunSession({ installed: true, versionChanged: false, dataAt: freshData, updatedAt: T0 })
    ).toBe(true)
    expect(
      shouldRunSession({ installed: true, versionChanged: true, dataAt: null, updatedAt: null })
    ).toBe(true)
  })

  it('版本变了也跑(新版本要写下它的格式)', () => {
    expect(
      shouldRunSession({ installed: false, versionChanged: true, dataAt: freshData, updatedAt: T0 })
    ).toBe(true)
  })

  it('没装、版本没变、数据不早于版本更新时间 → 不跑(省额度、省时间)', () => {
    expect(
      shouldRunSession({ installed: false, versionChanged: false, dataAt: freshData, updatedAt: T0 })
    ).toBe(false)
    // 恰好同一时刻不算早于
    expect(
      shouldRunSession({ installed: false, versionChanged: false, dataAt: T0, updatedAt: T0 })
    ).toBe(false)
  })

  it('没装、版本没变,但数据早于当前版本的更新时间 → 跑:上次会话失败要每轮重试', () => {
    expect(
      shouldRunSession({ installed: false, versionChanged: false, dataAt: staleData, updatedAt: T0 })
    ).toBe(true)
  })

  it('没数据/没水位不重试(没数据本来就不是 🟢,不存在假绿)', () => {
    expect(
      shouldRunSession({ installed: false, versionChanged: false, dataAt: null, updatedAt: T0 })
    ).toBe(false)
    expect(
      shouldRunSession({ installed: false, versionChanged: false, dataAt: staleData, updatedAt: null })
    ).toBe(false)
    expect(shouldRunSession({ installed: false, versionChanged: false })).toBe(false)
  })
})
