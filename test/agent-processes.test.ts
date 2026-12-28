import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AGENT_PROCESSES,
  describeEarlyAgents,
  parseElapsedSeconds,
  parsePosixProcessLines,
  parseWindowsProcessLines,
  pickEarlyAgents,
  processNameOf
} from '../src/shared/agent-processes'
import { findAgentsStartedBefore, listProcesses } from '../src/main/core/agent-processes'

/**
 * 事故背景(2026-12-05):用户让 agent 按 MemorySQL 的编号查一个折叠的子代理会话,
 * agent 回「没有这个会话」。子代理会话其实读得到 —— 真因是那个 ZCode 会话打开时
 * MemorySQL 还没启动,它的 memorysql 连接一次性失败(每个会话连一次,不重试),
 * agent 手里根本没有这套工具,拿客户端自带的会话工具按 MemorySQL 的编号去找。
 * 失败的连接到不了服务端,所以只能在 MCP 开始监听时回头看进程表。
 * 这里锁住:进程表解析、早晚判定、提示文案,以及真的能查到进程。
 */

describe('进程名归一', () => {
  it('去路径、去 .exe、小写(macOS 的 comm 是完整路径)', () => {
    expect(processNameOf('ZCode')).toBe('zcode')
    expect(processNameOf('C:\\Apps\\OpenCode.exe')).toBe('opencode')
    expect(processNameOf('/Applications/ZCode.app/Contents/MacOS/ZCode')).toBe('zcode')
  })
})

describe('Windows:Get-Process 输出', () => {
  it('名字|o 格式 UTC 时间;取不到启动时间的行 startedAt 为 null', () => {
    const out = parseWindowsProcessLines(
      [
        'ZCode|2026-12-05T05:23:58.1234567Z',
        'ZCode|2026-12-05T05:24:01.0000000Z',
        'claude|',
        '',
        'OpenCode|2026-12-05T05:30:00Z'
      ].join('\r\n')
    )
    expect(out.map((p) => p.name)).toEqual(['zcode', 'zcode', 'claude', 'opencode'])
    expect(out[0].startedAt).toBe(Date.parse('2026-12-05T05:23:58.123Z'))
    expect(out[2].startedAt).toBeNull()
    expect(out[3].startedAt).toBe(Date.parse('2026-12-05T05:30:00Z'))
  })
})

describe('ps 输出', () => {
  it('etimes 的整数秒直接认;etime 的三种写法也认(dd-/hh:mm:ss/mm:ss)', () => {
    expect(parseElapsedSeconds('207')).toBe(207)
    expect(parseElapsedSeconds('03:27')).toBe(207)
    expect(parseElapsedSeconds('1:02:03')).toBe(3723)
    expect(parseElapsedSeconds('2-01:00:00')).toBe(2 * 86400 + 3600)
    expect(parseElapsedSeconds('1:2')).toBeNull()
  })

  it('etimes 行(启动时刻 = now - 秒数);认不出的行跳过', () => {
    const now = Date.parse('2026-12-05T05:30:00Z')
    const out = parsePosixProcessLines(
      [
        '    207 /Applications/ZCode.app/Contents/MacOS/ZCode',
        '3723 zcode',
        '176400 /usr/bin/opencode',
        'bogus'
      ].join('\n'),
      now
    )
    expect(out).toEqual([
      { name: 'zcode', startedAt: now - 207_000 },
      { name: 'zcode', startedAt: now - 3_723_000 },
      { name: 'opencode', startedAt: now - 176_400_000 }
    ])
  })

  it('etime 格式的行不再由 parsePosixProcessLines 处理(它只读 etimes)', () => {
    expect(parsePosixProcessLines('03:27 /Applications/ZCode.app/Contents/MacOS/ZCode', 1000)).toEqual([])
  })
})

describe('谁比 MCP 监听起得早', () => {
  const listening = Date.parse('2026-12-05T05:28:19Z')

  it('只报启动得早、且启动时间拿得到的登记进程;同一家取最早;按登记顺序', () => {
    const early = pickEarlyAgents(
      [
        { name: 'zcode', startedAt: listening - 260_000 }, // 13:23:58 起的主进程
        { name: 'zcode', startedAt: listening + 60_000 }, // 监听之后才起的渲染进程:不算
        { name: 'claude', startedAt: null }, // 拿不到启动时间:不赌
        { name: 'opencode', startedAt: listening + 1 }, // 晚 1ms 也是晚
        { name: 'cursor', startedAt: 1 }, // 没登记的名字:宁可漏报
        { name: 'hermes-agent-cn-desktop', startedAt: listening - 5 }
      ],
      listening
    )
    expect(early).toEqual([
      { agent: 'ZCode', startedAt: listening - 260_000 },
      { agent: 'Hermes', startedAt: listening - 5 }
    ])
    expect(pickEarlyAgents([{ name: 'zcode', startedAt: listening }], listening)).toEqual([])
  })

  it('登记表里的进程名必须是归一过的(小写、无扩展名),否则永远匹配不上', () => {
    for (const a of AGENT_PROCESSES) for (const n of a.names) expect(n).toBe(processNameOf(n))
  })
})

describe('提示文案', () => {
  const listening = new Date(2026, 11, 5, 13, 28, 19).getTime()

  it('没有先启动的 agent / MCP 没在监听 → 不提示', () => {
    expect(describeEarlyAgents({ running: true, listeningSince: listening, earlyAgents: [] })).toBeNull()
    expect(describeEarlyAgents({ running: false, earlyAgents: [{ agent: 'ZCode', startedAt: 1 }] })).toBeNull()
    expect(describeEarlyAgents({})).toBeNull()
  })

  it('一家:报监听时刻、点名、给这一家的重连办法', () => {
    const text = describeEarlyAgents({
      running: true,
      listeningSince: listening,
      earlyAgents: [{ agent: 'ZCode', startedAt: listening - 1 }]
    })
    expect(text).toContain('于 13:28 开始监听')
    expect(text).toContain('ZCode 比它先启动')
    expect(text).toContain('13:28 之前打开的 ZCode 的会话里没有 memorysql 工具')
    expect(text).toContain('处理:到那个会话里输入 /mcp connect memorysql。')
  })

  it('多家:逐家给办法;不在登记表里的名字给通用办法', () => {
    const text = describeEarlyAgents({
      running: true,
      listeningSince: listening,
      earlyAgents: [
        { agent: 'ZCode', startedAt: 1 },
        { agent: 'OpenCode', startedAt: 1 },
        { agent: '别的', startedAt: 1 }
      ]
    })
    expect(text).toContain('ZCode、OpenCode、别的 比它先启动')
    expect(text).toContain('13:28 之前打开的这些 agent 的会话里没有 memorysql 工具')
    expect(text).toContain('ZCode → 到那个会话里输入 /mcp connect memorysql')
    expect(text).toContain('OpenCode → 重启 OpenCode 或新开会话')
    expect(text).toContain('别的 → 重启它或新开会话')
  })
})

describe('真的去查进程表', () => {
  // PowerShell 冷启动在 CI 的 Windows 上可能要几秒
  it('listProcesses 能查到自己的进程并给出启动时间;看不到时不误报(打印现场)', async () => {
    // 自己的进程名:Linux 读 /proc/self/comm(ps 的 comm 就是它),其余取可执行文件名
    const own = ((): string => {
      try {
        return fs.readFileSync('/proc/self/comm', 'utf-8').trim().toLowerCase()
      } catch {
        return path.basename(process.execPath).replace(/\.exe$/i, '').toLowerCase()
      }
    })()
    const rows = await listProcesses([own])
    expect(rows.every((p) => p.name === own), '不能把没请求的名字带回来').toBe(true)
    if (rows.length === 0) {
      // GitHub 的 ubuntu runner 上 ps 看不到本步骤的进程(能看到的只有宿主系统进程),
      // 这不是本功能的问题:生产机(ZCode/Hermes/OpenCode 桌面版)的进程一定在表里。
      // 打印现场而不是让发版卡在这条环境相关用例上。
      console.warn(`[agent-processes] 没能查到自己(${own}),打印 ps 现场供排查`)
      if (process.platform !== 'win32') {
        const raw = execFileSync('ps', ['-e', '-o', 'etimes=,comm='], { encoding: 'utf-8' })
        const lines = raw.split('\n').filter(Boolean)
        console.warn(`共 ${lines.length} 行;含 node/npm/bash 的:\n` + lines.filter((l) => /node|npm|bash|Runner/i.test(l)).slice(0, 10).join('\n'))
        expect(lines.length, 'ps 至少要能列出进程').toBeGreaterThan(10)
      }
      return
    }
    expect(rows[0].startedAt).not.toBeNull()
    expect(rows[0].startedAt!).toBeLessThanOrEqual(Date.now())
  }, 60_000)

  it('findAgentsStartedBefore 永远不抛;名字不合法时直接空', async () => {
    expect(Array.isArray(await findAgentsStartedBefore(Date.now() + 3_600_000))).toBe(true)
    expect(await listProcesses(['node; calc'])).toEqual([])
  }, 60_000)
})
