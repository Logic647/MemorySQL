import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AGENTS, AGENT_BY_ID } from '../src/shared/upstream-agents'
import {
  buildRulesBlock,
  removeRules,
  resolveRulesTargets,
  writeRules,
  MARKER_BEGIN,
  MARKER_END
} from '../src/main/core/rules-writer'

/**
 * 「写入使用规则」第二层。目标路径全部来自台账 rules 字段 ——
 * 那上面的每一行都有证据(金丝雀/源码/官方文档),这里锁的是执行端行为。
 */

let tmp: string

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-writer-'))
})

afterEach(() => {
  fs.rmSync(tmp, { force: true, recursive: true })
})

const rulesOf = (id: string) => AGENT_BY_ID.get(id)!.rules!

describe('台账 rules 覆盖(不许猜)', () => {
  it('每一家都有登记;null 只许闭源黑盒守的(机制未探明,不许猜)', () => {
    const missing = AGENTS.filter(
      (a) => !a.rules && !(a.upstream.kind === 'none' && a.monitor === 'blackbox_only')
    ).map((a) => a.id)
    expect(missing, `这些 agent 没登记 rules: ${missing.join(', ')}`).toEqual([])
    expect(AGENTS.length).toBe(25) // 2026-12-20:新增 Google Antigravity 适配
  })

  it('证据等级必须是白名单内的一个;canary/source/docs 的 project 或 user 至少有一个落点', () => {
    const legal = ['canary', 'source', 'docs', 'family', 'convention']
    for (const a of AGENTS) {
      if (!a.rules) continue // 闭源黑盒守(上一条已限定只许 upstream.kind==='none')
      expect(legal, `${a.id} 证据等级非法`).toContain(a.rules.evidence)
      if (a.rules.evidence !== 'family') {
        // family(workbuddy)是推断,允许只有 note;其余必须有实际落点或说明
        expect(
          a.rules!.project.length + (a.rules!.user?.length ?? 0) > 0 || a.id === 'hermes',
          `${a.id} 既没有落点也没有说明`
        ).toBe(true)
      }
    }
  })

  it('hermes 的落点必须说明是 SOUL.md 且交给 resolver(路径随安装位置变动,不能写死)', () => {
    const r = AGENT_BY_ID.get('hermes')!.rules!
    expect(r.evidence).toBe('source')
    expect(r.note).toContain('SOUL.md')
  })
})

describe('写入器', () => {
  it('新文件:创建并包含标记块与四条时机', () => {
    const projectDir = path.join(tmp, 'proj')
    fs.mkdirSync(projectDir)
    const r = writeRules('codebuddy', rulesOf('codebuddy'), { projectDir })
    expect(r.ok).toBe(true)
    const file = path.join(projectDir, 'CODEBUDDY.md')
    expect(r.written).toContain(file)
    const content = fs.readFileSync(file, 'utf-8')
    expect(content).toContain(MARKER_BEGIN)
    expect(content).toContain(MARKER_END)
    for (const t of ['memory_get_context', 'memory_search', 'memory_write', 'memory_log_progress']) {
      expect(content).toContain(t)
    }
  })

  it('幂等:写两次不产生重复块', () => {
    const projectDir = path.join(tmp, 'proj')
    fs.mkdirSync(projectDir)
    writeRules('codebuddy', rulesOf('codebuddy'), { projectDir })
    const r2 = writeRules('codebuddy', rulesOf('codebuddy'), { projectDir })
    const content = fs.readFileSync(path.join(projectDir, 'CODEBUDDY.md'), 'utf-8')
    expect(content.split(MARKER_BEGIN).length - 1).toBe(1)
    expect(r2.written.length + r2.skipped.length).toBeGreaterThan(0)
  })

  it('已有内容的文件:追加且保留原内容,并留 .bak 备份', () => {
    const projectDir = path.join(tmp, 'proj')
    fs.mkdirSync(projectDir)
    const file = path.join(projectDir, 'CODEBUDDY.md')
    fs.writeFileSync(file, '# 我的项目规则\n\n- 不要乱动我的目录结构\n', 'utf-8')
    writeRules('codebuddy', rulesOf('codebuddy'), { projectDir })
    const content = fs.readFileSync(file, 'utf-8')
    expect(content.startsWith('# 我的项目规则')).toBe(true)
    expect(content).toContain(MARKER_BEGIN)
    expect(fs.existsSync(file + '.bak-memorysql')).toBe(true)
  })

  it('标记不配对(有头无尾)时拒绝写入,不碰坏文件', () => {
    const projectDir = path.join(tmp, 'proj')
    fs.mkdirSync(projectDir)
    const file = path.join(projectDir, 'CODEBUDDY.md')
    fs.writeFileSync(file, `${MARKER_BEGIN}\n半截块\n`, 'utf-8')
    const r = writeRules('codebuddy', rulesOf('codebuddy'), { projectDir })
    expect(r.ok).toBe(false)
    expect(r.error).toContain('标记')
    expect(fs.readFileSync(file, 'utf-8')).toBe(`${MARKER_BEGIN}\n半截块\n`)
  })

  it('end 标记残留在 begin 之前时按 begin 之后找 end,不会每写一次多一份块', () => {
    const projectDir = path.join(tmp, 'proj')
    fs.mkdirSync(projectDir)
    const file = path.join(projectDir, 'CODEBUDDY.md')
    // 用户手删了块首行,留下一个位于 begin 之前的 end 标记
    const seed = `${MARKER_END}\n\n# 用户规则\n\n${MARKER_BEGIN}\n旧块\n${MARKER_END}\n`
    fs.writeFileSync(file, seed, 'utf-8')

    writeRules('codebuddy', rulesOf('codebuddy'), { projectDir })
    const once = fs.readFileSync(file, 'utf-8')
    writeRules('codebuddy', rulesOf('codebuddy'), { projectDir })
    const twice = fs.readFileSync(file, 'utf-8')

    expect(once.split(MARKER_BEGIN).length - 1).toBe(1)
    expect(twice.split(MARKER_BEGIN).length - 1).toBe(1)
    // 旧实现每写一次多一份完整块(约 +1KB),这里必须稳定
    expect(twice.length).toBe(once.length)
    expect(twice).toContain('# 用户规则')
  })

  it('qoder 是规则目录:写 <dir>/memorysql.md,不覆盖用户已有规则文件', () => {
    const projectDir = path.join(tmp, 'proj')
    fs.mkdirSync(path.join(projectDir, '.qoder', 'rules'), { recursive: true })
    fs.writeFileSync(
      path.join(projectDir, '.qoder', 'rules', 'my-own.md'),
      '# 用户自己的规则\n',
      'utf-8'
    )
    const r = writeRules('qoder', rulesOf('qoder'), { projectDir })
    expect(r.ok).toBe(true)
    expect(fs.readFileSync(path.join(projectDir, '.qoder', 'rules', 'memorysql.md'), 'utf-8')).toContain(
      MARKER_BEGIN
    )
    // 用户已有规则原样保留
    expect(
      fs.readFileSync(path.join(projectDir, '.qoder', 'rules', 'my-own.md'), 'utf-8')
    ).toBe('# 用户自己的规则\n')
  })

  it('用户级规则(codex)在未给项目目录时写 home 下的目标', () => {
    // 不真写 home:用 HOME 指向 tmp 的方式由 resolveRulesTargets 的调用方控制,
    // 这里直接验证解析结果的路径形状
    const t = resolveRulesTargets('codex', rulesOf('codex'), {})
    expect(t.error).toBeUndefined()
    // codex 的 user 落点在本机真实存在(~/.codex/AGENTS.md),解析必须指向它
    expect(t.user).not.toBeNull()
    expect(t.user!.file.replace(/\\/g, '/')).toContain('.codex/AGENTS.md')
  })

  it('只认项目级的 agent(qoder)不给目录时明确报错,而不是猜一个位置', () => {
    const t = resolveRulesTargets('qoder', rulesOf('qoder'), {})
    expect(t.error).toContain('项目根目录')
    expect(t.project).toBeNull()
  })

  it('workbuddy 按 CODEBUDDY.md 记(family 证据),不静默装作实测', () => {
    expect(rulesOf('workbuddy').evidence).toBe('family')
    expect(rulesOf('workbuddy').project).toEqual(['CODEBUDDY.md'])
  })
})

describe('块内容', () => {
  it('与 MCP instructions 同口径:四时机 + 预算', () => {
    const b = buildRulesBlock()
    for (const t of ['memory_get_context', 'memory_search', 'memory_write', 'memory_log_progress']) {
      expect(b).toContain(t)
    }
    expect(b).toContain('最多一次')
  })

  /**
   * 2026-12-05:agent 的会话里没有 memorysql 工具时(会话打开时 MemorySQL 没启动),
   * 它拿客户端自带的会话工具按 MemorySQL 的编号去找,回用户「没有这个会话」。
   * 这种会话里 instructions 和工具尾注都到不了 —— 规则块是唯一的忠告入口。
   */
  it('写明「没有 memorysql 工具 = 没连上」,并禁止拿自带会话工具按编号去查', () => {
    const b = buildRulesBlock()
    expect(b).toContain('工具列表里没有 `memory_get_context` 等 memorysql 工具')
    expect(b).toContain('不要**拿客户端自带的会话工具')
    expect(b).toContain('/mcp connect memorysql')
  })

  it('旧版块(没有「没连上」这条)重写后原位更新,不留第二块', () => {
    const projectDir = path.join(tmp, 'proj')
    fs.mkdirSync(projectDir)
    const file = path.join(projectDir, 'CODEBUDDY.md')
    const oldBody = buildRulesBlock()
      .split('\n')
      .filter((l) => !l.includes('工具列表里没有'))
      .join('\n')
    expect(oldBody).not.toContain('/mcp connect memorysql')
    fs.writeFileSync(file, `# 我的项目\n\n${oldBody}\n`)
    const r = writeRules('codebuddy', rulesOf('codebuddy'), { projectDir })
    expect(r.ok).toBe(true)
    const content = fs.readFileSync(file, 'utf-8')
    expect(content.split(MARKER_BEGIN).length - 1).toBe(1)
    expect(content).toContain('/mcp connect memorysql')
    expect(content).toContain('# 我的项目')
  })
})

describe('removeRules:写入的对称入口', () => {
  it('删除带标记的块后文件回到写入前的样子,不碰用户自己的规则', () => {
    const projectDir = path.join(tmp, 'proj')
    fs.mkdirSync(projectDir)
    const file = path.join(projectDir, 'CODEBUDDY.md')
    const seed = '# 我的项目规则\n\n- 不要乱动目录结构\n'
    fs.writeFileSync(file, seed, 'utf-8')

    writeRules('codebuddy', rulesOf('codebuddy'), { projectDir })
    expect(fs.readFileSync(file, 'utf-8')).toContain(MARKER_BEGIN)

    const r = removeRules('codebuddy', rulesOf('codebuddy'), { projectDir })
    expect(r.ok).toBe(true)
    expect(r.removed).toContain(file)
    const after = fs.readFileSync(file, 'utf-8')
    expect(after).not.toContain(MARKER_BEGIN)
    expect(after).toContain('# 我的项目规则')
    expect(after).toContain('不要乱动目录结构')
  })

  it('文件里没有标记块 → 不改动,返回 skipped', () => {
    const projectDir = path.join(tmp, 'proj')
    fs.mkdirSync(projectDir)
    const file = path.join(projectDir, 'CODEBUDDY.md')
    fs.writeFileSync(file, '# 只有我自己的规则\n', 'utf-8')
    const r = removeRules('codebuddy', rulesOf('codebuddy'), { projectDir })
    expect(r.ok).toBe(true)
    expect(r.removed).toEqual([])
    expect(r.skipped).toContain(file)
    expect(fs.readFileSync(file, 'utf-8')).toBe('# 只有我自己的规则\n')
  })

  it('标记不配对时拒绝移除,不碰坏文件', () => {
    const projectDir = path.join(tmp, 'proj')
    fs.mkdirSync(projectDir)
    const file = path.join(projectDir, 'CODEBUDDY.md')
    const seed = `${MARKER_BEGIN}\n半截块\n`
    fs.writeFileSync(file, seed, 'utf-8')
    const r = removeRules('codebuddy', rulesOf('codebuddy'), { projectDir })
    expect(r.ok).toBe(false)
    expect(fs.readFileSync(file, 'utf-8')).toBe(seed)
  })
})

describe('hermes SOUL.md 支持与显式非法 projectDir 快速失败', () => {
  it('hermes 通过 hermesHome 解析并读写 SOUL.md', () => {
    const fakeHermes = path.join(tmp, 'hermes-home')
    fs.mkdirSync(fakeHermes, { recursive: true })
    const resolved = resolveRulesTargets('hermes', rulesOf('hermes'), { hermesHome: fakeHermes })
    expect(resolved.error).toBeUndefined()
    expect(resolved.user?.file).toBe(path.join(fakeHermes, 'SOUL.md'))

    const w = writeRules('hermes', rulesOf('hermes'), { hermesHome: fakeHermes })
    expect(w.ok).toBe(true)
    expect(w.written).toEqual([path.join(fakeHermes, 'SOUL.md')])
    expect(fs.readFileSync(path.join(fakeHermes, 'SOUL.md'), 'utf-8')).toContain(MARKER_BEGIN)

    const rm = removeRules('hermes', rulesOf('hermes'), { hermesHome: fakeHermes })
    expect(rm.ok).toBe(true)
    expect(rm.removed).toEqual([path.join(fakeHermes, 'SOUL.md')])
  })

  it('显式传入不存在或非文件夹的 projectDir 时立即报错,绝不静默只写用户级规则', () => {
    const missingDir = path.join(tmp, 'does-not-exist')
    const notADir = path.join(tmp, 'plain-file.txt')
    fs.writeFileSync(notADir, 'hello', 'utf-8')

    // codex 同时有 project 与 user 落点;过去传错目录会静默去写 ~/.codex/AGENTS.md
    for (const bad of [missingDir, notADir]) {
      const t = resolveRulesTargets('codex', rulesOf('codex'), { projectDir: bad })
      expect(t.project).toBeNull()
      expect(t.user).toBeNull()
      expect(t.error).toContain('项目目录不存在或不是文件夹')

      const w = writeRules('codex', rulesOf('codex'), { projectDir: bad })
      expect(w.ok).toBe(false)
      expect(w.written).toEqual([])
      expect(w.error).toContain('项目目录不存在或不是文件夹')
    }
  })
})
