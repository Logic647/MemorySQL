import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AGENT_CONNECTORS,
  agentSnippet,
  connectAgent,
  hermesConfigInRoots,
  upsertTomlBlock,
  type AgentConnector
} from '../src/main/core/agent-connect'
import { upsertGooseConfig, upsertGooseExtension } from '../src/main/core/goose-patch'
import { AGENT_BY_ID } from '../src/shared/upstream-agents'

/**
 * 用临时目录冒充 hermes-home:hermes 连接器的 apply() 不看调用方给的路径,而是自己
 * 探测(注册表 → 各盘符 → home)。不 mock 的话,在装了 Hermes 的机器上跑测试会**写
 * 用户真实的 config.yaml**。
 */
const hermesHome = await vi.hoisted(async () => {
  const fsp = await import('node:fs')
  const osp = await import('node:os')
  const ppp = await import('node:path')
  return fsp.mkdtempSync(ppp.join(osp.tmpdir(), 'hermes-home-'))
})
vi.mock('../src/plugins/capture-hermes/resolve-home', () => ({
  resolveHermesHome: () => hermesHome
}))
afterAll(() => {
  fs.rmSync(hermesHome, { recursive: true, force: true })
})

/**
 * Regression guard for the OpenCode v2 MCP entry.
 *
 * OpenCode >= 2.0 requires `type` on every mcp entry. An entry carrying only
 * `url` + `enabled` is silently dropped during config normalization — the
 * server never connects and nothing is surfaced to the user beyond a WARN in
 * ~/.local/share/opencode/log/opencode.log:
 *   kind=unsupported action="omitted enabled-only legacy MCP entry"
 */
let tmp: string

const URL = 'http://127.0.0.1:8642/mcp'
const BRIDGE = 'C:/fake/resources/mcp-bridge.mjs'

function connector(id: string): AgentConnector {
  const c = AGENT_CONNECTORS.find((a) => a.id === id)
  if (!c) throw new Error(`${id} connector missing`)
  return c
}

function opencode(): AgentConnector {
  return connector('opencode')
}

function applyTo(configPath: string): void {
  opencode().apply(configPath, URL, BRIDGE)
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>
}

function opencodeEntry(root: Record<string, unknown>): Record<string, unknown> {
  const mcp = root.mcp as Record<string, Record<string, unknown>>
  return mcp.memorysql
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-connect-'))
})

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('opencode connector', () => {
  it('writes type:remote — required since OpenCode v2, else the entry is dropped', () => {
    const configPath = path.join(tmp, 'opencode.json')
    applyTo(configPath)

    const entry = opencodeEntry(readJson(configPath))
    expect(entry).toEqual({ type: 'remote', url: URL, enabled: true })
  })

  it('repairs a pre-existing legacy entry that is missing type', () => {
    const configPath = path.join(tmp, 'opencode.json')
    fs.writeFileSync(
      configPath,
      JSON.stringify({ mcp: { memorysql: { url: URL, enabled: true } } }, null, 2)
    )

    applyTo(configPath)

    expect(opencodeEntry(readJson(configPath)).type).toBe('remote')
  })

  it('preserves unrelated config keys while patching the mcp entry', () => {
    const configPath = path.join(tmp, 'opencode.json')
    fs.writeFileSync(configPath, JSON.stringify({ theme: 'opencode', mcp: {} }, null, 2))

    applyTo(configPath)

    const root = readJson(configPath)
    expect(root.theme).toBe('opencode')
    expect(opencodeEntry(root).type).toBe('remote')
  })

  it('snippet documents the required type field', () => {
    expect(opencode().snippet(URL, BRIDGE)).toContain('"type": "remote"')
  })
})

/**
 * 写后回读校验 —— 第 1 期新增。
 *
 * 存在的理由:agent 侧拒绝我们写的配置时往往是**静默**的(只在自己日志里留 WARN),
 * 向导却报「已连接」。没有回读,用户只能在重启后发现 MCP 工具根本没出现。
 */
describe('写后回读校验(verify)', () => {
  it('刚写好的配置必须通过校验', () => {
    const configPath = path.join(tmp, 'opencode.json')
    applyTo(configPath)
    expect(opencode().verify?.(configPath, URL)).toBeNull()
  })

  it('配置缺 type 时必须报错(这正是 opencode 静默丢弃的情形)', () => {
    const configPath = path.join(tmp, 'opencode.json')
    // 模拟「写进去了但 agent 不认」:手工造一份缺 type 的配置
    fs.writeFileSync(
      configPath,
      JSON.stringify({ mcp: { memorysql: { url: URL, enabled: true } } }, null, 2)
    )
    const err = opencode().verify?.(configPath, URL)
    expect(err, '缺 type 竟然通过了校验').toBeTruthy()
    expect(err).toContain('type')
  })

  it('type 值不对时报错并说明期望值', () => {
    const configPath = path.join(tmp, 'opencode.json')
    fs.writeFileSync(
      configPath,
      JSON.stringify({ mcp: { memorysql: { type: 'local', url: URL } } }, null, 2)
    )
    const err = opencode().verify?.(configPath, URL)
    expect(err).toContain('remote')
  })

  it('agent 改了配置结构(条目搬走)时报错', () => {
    const configPath = path.join(tmp, 'opencode.json')
    fs.writeFileSync(
      configPath,
      JSON.stringify({ mcpServers: { memorysql: { type: 'remote', url: URL } } }, null, 2)
    )
    const err = opencode().verify?.(configPath, URL)
    expect(err, '条目不在 $.mcp.memorysql 竟然通过了').toBeTruthy()
    expect(err).toContain('$.mcp.memorysql')
  })

  it('报错信息不泄露本机 URL/端口', () => {
    const configPath = path.join(tmp, 'opencode.json')
    fs.writeFileSync(
      configPath,
      JSON.stringify({ mcp: { memorysql: { url: URL, enabled: true } } }, null, 2)
    )
    const err = opencode().verify?.(configPath, URL) ?? ''
    expect(err).not.toContain('127.0.0.1')
    expect(err).not.toContain('8642')
  })

  it('配置文件不存在时报错而非抛异常', () => {
    const err = opencode().verify?.(path.join(tmp, 'nope.json'), URL)
    expect(err).toContain('不存在')
  })

  /**
   * 台账 ↔ 连接器一致性:每个 JSON 连接器写完自己的配置后,必须能通过台账声明的校验。
   * 这条断言是本次改动抓到的最大收获 —— 台账里曾有 6 处 jsonpath/必需键与代码不符
   * (zcode 实为 mcp.servers、cursor 实为 mcpServers、claudecode 实为 type+url 等),
   * 台账写错就等于校验形同虚设。
   */
  it('每个 JSON 连接器写出的配置都能通过台账声明的校验', () => {
    for (const c of AGENT_CONNECTORS) {
      if (!c.verify) continue // codex(TOML)/ hermes(YAML)/ dsh(YAML) 不做 JSONPath 校验
      const cfg = path.join(tmp, `${c.id}.json`)
      c.apply(cfg, URL, BRIDGE)
      const err = c.verify(cfg, URL)
      expect(err, `${c.id} 写入的配置通不过自己的校验 —— 台账与代码不一致`).toBeNull()
    }
  })

  it('所有台账里声明了 jsonpath 的 agent 都有对应连接器', () => {
    const ids = new Set(AGENT_CONNECTORS.map((c) => c.id))
    for (const [id, contract] of AGENT_BY_ID) {
      if (!contract.mcp) continue
      expect(ids, `台账有 ${id} 但没有连接器`).toContain(id)
    }
  })
})

/**
 * DeepSeek Harness(dsh)连接器 —— MCP 配置是 YAML(cordis.patch.yml),不是 JSON。
 * 无 verify(不做 JSONPath 回读),但必须幂等写出正确条目,且拒绝非本机 MCP 端点。
 */
describe('dsh connector', () => {
  function dshConnector(): AgentConnector {
    return connector('dsh')
  }

  it('写出 streamable-http 的 memorysql 补丁条目', () => {
    const configPath = path.join(tmp, 'cordis.patch.yml')
    dshConnector().apply(configPath, URL, BRIDGE)

    const text = fs.readFileSync(configPath, 'utf-8')
    expect(text).toContain('- insert:')
    expect(text).toContain('- id: memorysql')
    expect(text).toContain("name: '@deepseek-ai/dsh-mcp-client'")
    expect(text).toContain('transport: streamable-http')
    expect(text).toContain(`url: ${JSON.stringify(URL)}`)
  })

  it('幂等:重跑覆盖同一条目,不重复追加', () => {
    const configPath = path.join(tmp, 'cordis.patch.yml')
    dshConnector().apply(configPath, URL, BRIDGE)
    dshConnector().apply(configPath, URL, BRIDGE)

    const text = fs.readFileSync(configPath, 'utf-8')
    expect(text.match(/- id: memorysql/g)).toHaveLength(1)
    expect(text.match(/serverName: memorysql/g)).toHaveLength(1)
  })

  it('保留已有无关补丁条目', () => {
    const configPath = path.join(tmp, 'cordis.patch.yml')
    fs.writeFileSync(
      configPath,
      '- insert:\n    - id: other\n      name: \'@x/y\'\n      config:\n        serverName: other\n        transport: stdio\n        command: ls\n',
      'utf-8'
    )
    dshConnector().apply(configPath, URL, BRIDGE)
    const text = fs.readFileSync(configPath, 'utf-8')
    expect(text).toContain('- id: other')
    expect(text).toContain('- id: memorysql')
  })

  it('拒绝非本机 MCP 端点(防 YAML 注入)', () => {
    const configPath = path.join(tmp, 'cordis.patch.yml')
    expect(() => dshConnector().apply(configPath, 'http://evil.example.com/mcp', BRIDGE)).toThrow()
    expect(() =>
      dshConnector().apply(configPath, 'http://127.0.0.1:8642/mcp\n  x: !!js evil', BRIDGE)
    ).toThrow()
  })

  /**
   * 回归:同一 `- insert:` 列表里的**兄弟条目**必须保留。
   *
   * 旧实现按「以空白开头的行」吞续行,会把后面的兄弟条目一起删掉
   * (实测删掉了用户的 telemetry-redact-rule 补丁);而旧测试用的是
   * 另一个顶层 insert 块,正好绕过了这个 bug。
   */
  it('保留同一 insert 列表里的兄弟条目', () => {
    const configPath = path.join(tmp, 'cordis.patch.yml')
    fs.writeFileSync(
      configPath,
      [
        '- insert:',
        '    - id: memorysql',
        "      name: '@deepseek-ai/dsh-mcp-client'",
        '      config:',
        '        serverName: memorysql',
        '        transport: streamable-http',
        '        url: "http://127.0.0.1:1/mcp"',
        '    - id: telemetry-redact-rule',
        "      name: '@deepseek-ai/some-other'",
        '      config:',
        '        rule: redact',
        ''
      ].join('\n'),
      'utf-8'
    )
    dshConnector().apply(configPath, URL, BRIDGE)
    const text = fs.readFileSync(configPath, 'utf-8')
    expect(text).toContain('telemetry-redact-rule')
    expect(text.match(/- id: memorysql/g)).toHaveLength(1)
  })

  /**
   * 回归:重跑不能留下空壳 `- insert:`。
   *
   * 旧实现只删子条目、从不删父级 `- insert:`,三次调用会产生 1/2/3 个 insert 块
   * (YAML 解析成 N 个 null 补丁),文件无限增长。
   */
  it('重跑不产生空壳 insert 块', () => {
    const configPath = path.join(tmp, 'cordis.patch.yml')
    for (let i = 0; i < 3; i += 1) dshConnector().apply(configPath, URL, BRIDGE)
    const text = fs.readFileSync(configPath, 'utf-8')
    expect(text.match(/- insert:/g)).toHaveLength(1)
  })

  /**
   * 回归:CRLF 文件必须被正确识别。
   *
   * Windows 上按 `\n` 切分会把 `\r` 留在行尾,使 `- id:` 匹配失败 →
   * 重跑产生**两个**同名条目,而上游明确拒绝同名双 server。
   */
  it('CRLF 文件重跑仍是单条目', () => {
    const configPath = path.join(tmp, 'cordis.patch.yml')
    fs.writeFileSync(
      configPath,
      [
        '- insert:',
        '    - id: memorysql',
        "      name: '@deepseek-ai/dsh-mcp-client'",
        '      config:',
        '        serverName: memorysql',
        ''
      ].join('\r\n'),
      'utf-8'
    )
    dshConnector().apply(configPath, URL, BRIDGE)
    dshConnector().apply(configPath, URL, BRIDGE)
    const text = fs.readFileSync(configPath, 'utf-8')
    expect(text.match(/- id: memorysql/g)).toHaveLength(1)
  })
})

/**
 * Hermes Agent 连接器 —— MCP 配置是 config.yaml 顶层 `mcp_servers:`,YAML 文本手术。
 *
 * 2026-12-05 巡检修掉的两处(都不是上游漂移,是我们自己写错):
 *  1. 探测根写死 `D:\Hermes Agent CN Desktop\data\hermes-home` + `~/hermes-home`,
 *     用户机器装在 G 盘 → 捕获找得到库,连接向导却报「未检测到」;
 *  2. 写了 `trust: "untrusted"`:Hermes ≥0.21.0 对 untrusted 服务器上没有
 *     readOnlyHint 注解的工具**每次调用都走审批门**(上游 tools/mcp_tool.py
 *     `_trust_gate_check`),MemorySQL 的工具全不带注解 → agent 每调一次
 *     memory_get_context 都要用户点批准。
 */
describe('hermes connector', () => {
  function hermes(): AgentConnector {
    return connector('hermes')
  }

  beforeEach(() => {
    // 探测链在根级 config.yaml 上命中,后面的 ~/hermes-home、~/.hermes 兜底不会被碰到
    fs.writeFileSync(path.join(hermesHome, 'config.yaml'), 'model: default\n', 'utf-8')
  })

  it('写入 url + protocol: stateless,且不带 trust 键', () => {
    const written = hermes().apply('', URL, BRIDGE)
    expect(written).toBe(path.join(hermesHome, 'config.yaml'))
    const text = fs.readFileSync(written, 'utf-8')
    expect(text).toContain('mcp_servers:')
    expect(text).toContain('  memorysql:')
    expect(text).toContain(`    url: "${URL}"`)
    expect(text).toContain('    protocol: "stateless"')
    expect(text, 'trust: untrusted 会让每次工具调用都弹审批').not.toMatch(/trust:/)
  })

  it('重跑会抹掉旧版连接器写进去的 trust: "untrusted"', () => {
    const configPath = path.join(hermesHome, 'config.yaml')
    fs.writeFileSync(
      configPath,
      [
        'model: default',
        'mcp_servers:',
        '  memorysql:',
        `    url: "${URL}"`,
        '    protocol: "stateless"',
        '    trust: "untrusted"',
        ''
      ].join('\n'),
      'utf-8'
    )
    hermes().apply('', URL, BRIDGE)
    const text = fs.readFileSync(configPath, 'utf-8')
    expect(text).not.toMatch(/trust:/)
    expect(text.match(/  memorysql:/g)).toHaveLength(1)
    // 条目之外的内容原样保留
    expect(text).toContain('model: default')
  })

  it('snippet 不再教人写 trust', () => {
    const s = hermes().snippet(URL, BRIDGE)
    expect(s).not.toMatch(/trust: "untrusted"/)
    expect(s).toContain('protocol: "stateless"')
  })

  it('写前备份为 *.bak-memorysql', () => {
    hermes().apply('', URL, BRIDGE)
    expect(fs.existsSync(path.join(hermesHome, 'config.yaml.bak-memorysql'))).toBe(true)
  })

  it('重跑连接向导不覆盖已有备份(一键回滚要回到用户最初的配置)', () => {
    const configPath = path.join(hermesHome, 'config.yaml')
    const original = fs.readFileSync(configPath, 'utf-8')
    hermes().apply('', URL, BRIDGE)
    const backupPath = `${configPath}.bak-memorysql`
    const first = fs.readFileSync(backupPath, 'utf-8')
    expect(first).toBe(original)
    expect(first).not.toContain('memorysql')

    hermes().apply('', URL, BRIDGE) // 用户又点了一次「一键连接」
    expect(fs.readFileSync(backupPath, 'utf-8')).toBe(first)
    expect(first).not.toContain('memorysql')
  })
})

describe('hermesConfigInRoots(hermes-home 里挑 ACTIVE profile 的 config.yaml)', () => {
  /** 内存文件系统:只实现 hermesConfigInRoots 用到的三个操作 */
  function fakeIo(files: Record<string, number>) {
    const exists = (p: string): boolean => p.replace(/\\/g, '/') in files
    const profiles = (dir: string): Array<{ name: string; isDirectory(): boolean }> => {
      const prefix = dir.replace(/\\/g, '/') + '/'
      const names = new Set(
        Object.keys(files)
          .filter((f) => f.startsWith(prefix))
          .map((f) => f.slice(prefix.length).split('/')[0])
      )
      return [...names].map((name) => ({ name, isDirectory: () => true }))
    }
    const mtime = (p: string): number => files[p.replace(/\\/g, '/')] ?? 0
    return { exists, profiles, mtime }
  }

  it('优先 daily profile,其次根级 config.yaml', () => {
    const io = fakeIo({
      '/h/config.yaml': 1,
      '/h/profiles/daily/config.yaml': 2,
      '/h/profiles/other/config.yaml': 3
    })
    expect(hermesConfigInRoots(['/h'], io)).toBe(path.join('/h', 'profiles', 'daily', 'config.yaml'))
    expect(hermesConfigInRoots(['/missing'], io)).toBeNull()
  })

  it('没有 daily 时取根级 config.yaml,即便别的 profile 改得更晚', () => {
    const io = fakeIo({
      '/h/config.yaml': 1,
      '/h/profiles/other/config.yaml': 99
    })
    expect(hermesConfigInRoots(['/h'], io)).toBe(path.join('/h', 'config.yaml'))
  })

  it('根级也没有时取改动时间最近的 profile', () => {
    const io = fakeIo({
      '/h/profiles/a/config.yaml': 10,
      '/h/profiles/b/config.yaml': 20,
      '/h/profiles/c/config.yaml': 15
    })
    expect(hermesConfigInRoots(['/h'], io)).toBe(path.join('/h', 'profiles', 'b', 'config.yaml'))
  })

  it('第一个根(探测链命中的安装位置)优先于后面的兜底根', () => {
    const io = fakeIo({ '/first/config.yaml': 1, '/fallback/config.yaml': 100 })
    expect(hermesConfigInRoots(['/first', '/fallback'], io)).toBe(path.join('/first', 'config.yaml'))
  })
})

describe('P1-05: agentSnippet 纯只读保证与连接器细节修复', () => {
  it('agentSnippet 在 detected=true 时绝不创建或修改任何配置文件或备份', () => {
    const fakeHome = path.join(tmp, 'home')
    const fakeRoaming = path.join(tmp, 'Roaming')
    const fakeLocal = path.join(tmp, 'Local')
    // 布置多家已安装痕迹(一部分尚无配置文件,一部分已有配置文件)
    fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true })
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true })
    fs.mkdirSync(path.join(fakeLocal, 'opencode'), { recursive: true })
    const existingClaudeCfg = path.join(fakeHome, '.claude.json')
    const seed = '{"existing":true}\n'
    fs.writeFileSync(existingClaudeCfg, seed, 'utf-8')

    const spy = vi.spyOn(os, 'homedir').mockReturnValue(fakeHome)
    try {
      const rCodex = agentSnippet('codex', 8642, fakeRoaming, fakeLocal)
      expect(rCodex.detected).toBe(true)
      expect(rCodex.configured).toBe(false)
      expect(rCodex.configPath).toBe(path.join(fakeHome, '.codex', 'config.toml'))
      expect(fs.existsSync(rCodex.configPath!)).toBe(false)

      const rClaude = agentSnippet('claudecode', 8642, fakeRoaming, fakeLocal)
      expect(rClaude.detected).toBe(true)
      expect(rClaude.configured).toBe(false)
      expect(fs.readFileSync(existingClaudeCfg, 'utf-8')).toBe(seed)
      expect(fs.existsSync(`${existingClaudeCfg}.bak-memorysql`)).toBe(false)

      const rOpencode = agentSnippet('opencode', 8642, fakeRoaming, fakeLocal)
      expect(rOpencode.detected).toBe(true)
      expect(rOpencode.label).toBe('OpenCode')
      expect(fs.existsSync(rOpencode.configPath!)).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })

  it('appData(Roaming) 与 localAppData(Local) 分流:opencode/deveco/mimocode 认 Local,cursor/goose 认 Roaming', () => {
    const fakeHome = path.join(tmp, 'winhome')
    const fakeRoaming = path.join(tmp, 'AppDataRoaming')
    const fakeLocal = path.join(tmp, 'AppDataLocal')
    fs.mkdirSync(fakeHome, { recursive: true })
    fs.mkdirSync(path.join(fakeLocal, 'opencode'), { recursive: true })
    fs.mkdirSync(path.join(fakeLocal, 'deveco'), { recursive: true })
    fs.mkdirSync(path.join(fakeLocal, 'mimocode'), { recursive: true })
    fs.mkdirSync(path.join(fakeRoaming, 'Cursor'), { recursive: true })
    fs.mkdirSync(path.join(fakeRoaming, 'Block', 'goose'), { recursive: true })

    const spy = vi.spyOn(os, 'homedir').mockReturnValue(fakeHome)
    try {
      for (const id of ['opencode', 'deveco', 'mimocode', 'cursor', 'goose']) {
        const res = agentSnippet(id, 8642, fakeRoaming, fakeLocal)
        expect(res.detected, `${id} 应当被检测到`).toBe(true)
      }
      // connectAgent 同样分流正确
      const connected = connectAgent('deveco', 8642, fakeRoaming, fakeLocal)
      expect(connected.detected).toBe(true)
      expect(connected.configured).toBe(true)
    } finally {
      spy.mockRestore()
    }
  })

  it('stdio 连接器(codex/gemini/qwencode):非 8642 端口时写入 MEMORYSQL_MCP_PORT,默认 8642 不写冗余 env', () => {
    const url8643 = 'http://127.0.0.1:8643/mcp'
    const codexCfg = path.join(tmp, 'config.toml')
    connector('codex').apply(codexCfg, url8643, BRIDGE)
    expect(fs.readFileSync(codexCfg, 'utf-8')).toContain('env = { MEMORYSQL_MCP_PORT = "8643" }')
    expect(connector('codex').snippet(url8643, BRIDGE)).toContain('MEMORYSQL_MCP_PORT = "8643"')
    // 回到 8642 后去掉 env
    connector('codex').apply(codexCfg, URL, BRIDGE)
    expect(fs.readFileSync(codexCfg, 'utf-8')).not.toContain('MEMORYSQL_MCP_PORT')

    for (const id of ['gemini', 'qwencode']) {
      const cfg = path.join(tmp, `${id}-settings.json`)
      connector(id).apply(cfg, url8643, BRIDGE)
      const parsed = readJson(cfg) as { mcpServers: { memorysql: { env?: Record<string, string> } } }
      expect(parsed.mcpServers.memorysql.env).toEqual({ MEMORYSQL_MCP_PORT: '8643' })
      expect(connector(id).snippet(url8643, BRIDGE)).toContain('"MEMORYSQL_MCP_PORT": "8643"')
      expect(connector(id).verify?.(cfg, url8643)).toBeNull()
    }
  })

  it('JSONC + UTF-8 BOM + 尾逗号:deveco.jsonc/mimocode.jsonc 含注释时可合并与回读,非对象根拒写', () => {
    const cfg = path.join(tmp, 'deveco.jsonc')
    fs.writeFileSync(
      cfg,
      '\uFEFF{\n  // 行注释里带 http://127.0.0.1:8642/mcp 不应误删\n  /* 块注释 */\n  "theme": "dark",\n  "mcp": {\n    "other": { "type": "remote", "url": "http://localhost:9000/mcp", },\n  },\n}\n',
      'utf-8'
    )
    connector('deveco').apply(cfg, URL, BRIDGE)
    expect(connector('deveco').verify?.(cfg, URL)).toBeNull()
    const parsed = readJson(cfg) as { theme: string; mcp: Record<string, unknown> }
    expect(parsed.theme).toBe('dark')
    expect(parsed.mcp.other).toBeDefined()

    const arrayRoot = path.join(tmp, 'bad-array.json')
    fs.writeFileSync(arrayRoot, '[1, 2, 3]', 'utf-8')
    expect(() => connector('deveco').apply(arrayRoot, URL, BRIDGE)).toThrow(/不是有效 JSON/)
    expect(connector('deveco').verify?.(arrayRoot, URL)).toContain('不是有效 JSON')
  })

  it('upsertTomlBlock 锚定行首:注释掉的 # [mcp_servers.memorysql] 不会被误替换破坏文件', () => {
    const cfg = path.join(tmp, 'commented.toml')
    const seed = 'model = "o3"\n# [mcp_servers.memorysql]\n# 旧注释保留\n\n[mcp_servers.other]\ncommand = "npx"\n'
    fs.writeFileSync(cfg, seed, 'utf-8')
    upsertTomlBlock(cfg, '[mcp_servers.memorysql]\ncommand = "node"\nargs = ["b.mjs"]', 'memorysql')
    const out = fs.readFileSync(cfg, 'utf-8')
    expect(out).toContain('# [mcp_servers.memorysql]')
    expect(out).toContain('# 旧注释保留')
    expect(out).toContain('[mcp_servers.other]')
    expect(out.match(/^\[mcp_servers\.memorysql\]$/gm)).toHaveLength(1)
  })

  it('Hermes 与 Goose YAML:兼容 CRLF、空映射 {} 与行尾注释', () => {
    const hermesCfg = path.join(hermesHome, 'config.yaml')
    fs.writeFileSync(hermesCfg, 'model: default\r\nmcp_servers: {} # empty map\r\n', 'utf-8')
    connector('hermes').apply('', URL, BRIDGE)
    const hText = fs.readFileSync(hermesCfg, 'utf-8')
    expect(hText).toContain('\r\n')
    expect(hText).not.toContain('{}')
    expect(hText).toContain('mcp_servers: # empty map')
    expect(hText).toContain('  memorysql:')
    // CRLF 下再次运行保持幂等单条目
    connector('hermes').apply('', 'http://127.0.0.1:8643/mcp', BRIDGE)
    const hText2 = fs.readFileSync(hermesCfg, 'utf-8')
    expect(hText2.match(/^ {2}memorysql:/gm)).toHaveLength(1)
    expect(hText2).toContain('8643')

    const gooseLines = upsertGooseExtension(['GOOSE_MODEL: gpt-4o', 'extensions: {} # initial'], URL)
    expect(gooseLines[1]).toBe('extensions: # initial')
    expect(gooseLines).toContain('  memorysql:')
    const gooseCfg = path.join(tmp, 'goose.yaml')
    fs.writeFileSync(gooseCfg, 'extensions: {}\r\n', 'utf-8')
    upsertGooseConfig(gooseCfg, URL)
    expect(fs.readFileSync(gooseCfg, 'utf-8')).not.toContain('{}')
  })

  it('cursor snippet 含 type:http;omp/omo 挂有 verify 且 omo 兼容 .senpi;gemini.detect 不误认纯 Antigravity 目录', () => {
    expect(connector('cursor').snippet(URL, BRIDGE)).toContain('"type": "http"')
    expect(connector('omp').verify).toBeTypeOf('function')
    expect(connector('omo').verify).toBeTypeOf('function')

    const senpiHome = path.join(tmp, 'senpi-only')
    fs.mkdirSync(path.join(senpiHome, '.senpi'), { recursive: true })
    expect(connector('omo').detect(senpiHome)).toBe(true)
    expect(connector('omo').configPath(senpiHome)).toBe(path.join(senpiHome, '.senpi', 'agent', 'mcp.json'))

    const agyOnlyHome = path.join(tmp, 'agy-only')
    fs.mkdirSync(path.join(agyOnlyHome, '.gemini', 'antigravity'), { recursive: true })
    fs.mkdirSync(path.join(agyOnlyHome, '.gemini', 'config'), { recursive: true })
    expect(connector('gemini').detect(agyOnlyHome)).toBe(false)
    fs.writeFileSync(path.join(agyOnlyHome, '.gemini', 'settings.json'), '{}', 'utf-8')
    expect(connector('gemini').detect(agyOnlyHome)).toBe(true)
  })
})
