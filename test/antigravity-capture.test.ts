import Database from 'better-sqlite3'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ANTIGRAVITY_ANNOTATION_RE,
  ANTIGRAVITY_TRANSCRIPT_RE,
  cleanAntigravityUserInput,
  decodeFileUri,
  parseAnnotationPbtxt,
  parseAntigravitySessionDir,
  parseAntigravityTimestamp,
  parseAntigravityTranscript
} from '../src/plugins/capture-antigravity/antigravity-parser'
import { collectAntigravity } from '../src/plugins/capture-antigravity/index'
import { findGeminiFiles } from '../src/plugins/capture-gemini/gemini-parser'
import { AGENT_CONNECTORS } from '../src/main/core/agent-connect'
import { removeRules, resolveRulesTargets, writeRules } from '../src/main/core/rules-writer'
import { AGENT_BY_ID } from '../src/shared/upstream-agents'
import { describeEarlyAgents, pickEarlyAgents } from '../src/shared/agent-processes'

/**
 * Google Antigravity(桌面 App / IDE / agy CLI)全链路回归:
 *   1. transcript_full.jsonl / transcript.jsonl 解析、step_index 回退裁枝、tool_calls 还原
 *   2. conversation_summaries.db(title / workspace_uris / project_id / 子代理 / 归档)与 annotations sidecar
 *   3. ~/.gemini/antigravity + ~/.gemini/antigravity-cli 双根去重与 watch 过滤(排除 chunks)
 *   4. MCP Streamable HTTP 连接器、规则写入、早启进程检测、capture-gemini 隔离
 */

const tmps: string[] = []
function tmpdir(tag: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `msql-agy-${tag}-`))
  tmps.push(d)
  return d
}

afterEach(() => {
  for (const d of tmps.splice(0)) fs.rmSync(d, { force: true, recursive: true })
})

describe('antigravity-parser 基础工具', () => {
  it('cleanAntigravityUserInput: 抽出 <USER_REQUEST> 正文,剥掉元数据与设置变更', () => {
    const raw = [
      '<USER_REQUEST>',
      '帮我适配 Antigravity',
      '</USER_REQUEST>',
      '<ADDITIONAL_METADATA>',
      'The current local time is: 2026-12-20T16:07:38+08:00.',
      '</ADDITIONAL_METADATA>',
      '<USER_SETTINGS_CHANGE>',
      'The user changed setting `Model Selection`...',
      '</USER_SETTINGS_CHANGE>'
    ].join('\n')
    expect(cleanAntigravityUserInput(raw)).toBe('帮我适配 Antigravity')
  })

  it('cleanAntigravityUserInput: 无 <USER_REQUEST> 标签时仅剥已知元标签', () => {
    const raw = '直接提问\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>'
    expect(cleanAntigravityUserInput(raw)).toBe('直接提问')
  })

  it('decodeFileUri: 解码 Windows 与 POSIX 的 file:// URI(含中文与百分号编码)', () => {
    const win = decodeFileUri('file:///h%3A/%E6%A1%8C%E9%9D%A2/MemorySQL')
    expect(win?.replace(/\\/g, '/')).toBe('h:/桌面/MemorySQL')
    expect(decodeFileUri('file:///Users/alice/my%20repo')).toBe('/Users/alice/my repo')
    expect(decodeFileUri('H:\\plain\\path')).toBe('H:\\plain\\path')
  })

  it('parseAntigravityTimestamp: 兼容 ISO Z 与 SQLite 纳秒偏移格式', () => {
    expect(parseAntigravityTimestamp('2026-12-20T06:46:45Z')).toBe(
      Math.floor(Date.parse('2026-12-20T06:46:45Z') / 1000)
    )
    expect(parseAntigravityTimestamp('2026-12-20 08:09:11.1341289+00:00')).toBe(
      Math.floor(Date.parse('2026-12-20T08:09:11.134Z') / 1000)
    )
  })

  it('parseAnnotationPbtxt: 提取 title 与 archived', () => {
    const ann = parseAnnotationPbtxt(
      'title:"GitHub 行程规划 MCP" archived:true last_user_view_time:{seconds:1789468343}'
    )
    expect(ann).toEqual({ title: 'GitHub 行程规划 MCP', archived: true })
  })

  it('watch 正则匹配主转录文件并拒绝 chunks 分片', () => {
    expect(
      ANTIGRAVITY_TRANSCRIPT_RE.test(
        'C:\\Users\\u\\.gemini\\antigravity\\brain\\abc\\.system_generated\\logs\\transcript_full.jsonl'
      )
    ).toBe(true)
    expect(
      ANTIGRAVITY_TRANSCRIPT_RE.test('/home/u/.gemini/antigravity/brain/abc/.system_generated/logs/transcript.jsonl')
    ).toBe(true)
    expect(
      ANTIGRAVITY_TRANSCRIPT_RE.test(
        'C:\\Users\\u\\.gemini\\antigravity\\brain\\abc\\.system_generated\\logs\\chunks\\transcript_full\\00000000.jsonl'
      )
    ).toBe(false)
    expect(ANTIGRAVITY_ANNOTATION_RE.test('C:\\a\\annotations\\abc-123.pbtxt')).toBe(true)
  })
})

describe('parseAntigravityTranscript', () => {
  it('解析对话、还原 tool_calls 参数、忽略 thinking/GENERIC/SYSTEM_MESSAGE,并正确裁掉 step_index 回退分支', () => {
    // 复现 2026-12-20 真机样本(7c377a2f):step 2 被用户编辑重发,日志里出现 step_index 2→3→4(CANCELED)→2→3→4→5
    const lines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-20T06:46:00Z',
        content: '<USER_REQUEST>\n你好\n</USER_REQUEST>'
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-20T06:46:01Z',
        thinking: '内部推理不进正文',
        content: '你好!有什么可以帮你?'
      }),
      // 旧分支(被用户改字重发)
      JSON.stringify({
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-20T06:46:32Z',
        content: '<USER_REQUEST>\n你要怎么加 MCP\n</USER_REQUEST>'
      }),
      JSON.stringify({
        step_index: 3,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-20T06:46:32Z',
        content: '<SYSTEM_MESSAGE>server restarted</SYSTEM_MESSAGE>'
      }),
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'CANCELED',
        created_at: '2026-12-20T06:46:33Z',
        thinking: '半截思考'
      }),
      // 新分支:step_index 回退到 2
      JSON.stringify({
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-20T06:46:45Z',
        content: '<USER_REQUEST>\n我要怎么加 MCP\n</USER_REQUEST>'
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-20T06:46:46Z',
        thinking: '去读文档',
        tool_calls: [{ name: 'read_file', args: { Path: '"C:\\\\docs\\\\mcp.md"', StartLine: '1' } }]
      }),
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-20T06:46:50Z',
        content: '46KB 工具大输出不进正文'
      }),
      JSON.stringify({
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-20T06:47:00Z',
        content: '编辑 ~/.gemini/config/mcp_config.json 即可。'
      }),
      '{"broken_half_line'
    ].join('\n')

    const s = parseAntigravityTranscript('conv-1', lines, '/tmp/transcript_full.jsonl')
    expect(s).not.toBeNull()
    expect(s!.agentType).toBe('antigravity')
    expect(s!.externalId).toBe('conv-1')
    expect(s!.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'tool', 'assistant'])
    // 旧分支的「你要怎么加 MCP」已被裁掉
    expect(s!.messages.map((m) => m.content)).not.toContain('你要怎么加 MCP')
    expect(s!.messages[2].content).toBe('我要怎么加 MCP')
    // tool_calls 参数还原了一层 JSON 编码
    expect(s!.messages[3].toolName).toBe('read_file')
    expect(JSON.parse(s!.messages[3].content)).toEqual({ Path: 'C:\\docs\\mcp.md', StartLine: 1 })
    // thinking 与 GENERIC 大输出不进入时间线
    expect(s!.messages.some((m) => m.content.includes('内部推理'))).toBe(false)
    expect(s!.messages.some((m) => m.content.includes('46KB'))).toBe(false)
    expect(s!.startedAt).toBe(Math.floor(Date.parse('2026-12-20T06:46:00Z') / 1000))
    expect(s!.endedAt).toBe(Math.floor(Date.parse('2026-12-20T06:47:00Z') / 1000))
  })
})

describe('collectAntigravity: SQLite 元数据、sidecar 与双根去重', () => {
  function writeTranscript(root: string, id: string, fileName: string, prompt: string, at: string): void {
    const dir = path.join(root, 'brain', id, '.system_generated', 'logs')
    fs.mkdirSync(dir, { recursive: true })
    const lines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: at,
        content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>`
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: at,
        content: '收到'
      })
    ]
    fs.writeFileSync(path.join(dir, fileName), lines.join('\n'), 'utf-8')
  }

  it('优先 transcript_full.jsonl,合并 conversation_summaries.db(title/cwd/子代理/归档)与 project.json 兜底', () => {
    const home = tmpdir('home')
    const appRoot = path.join(home, '.gemini', 'antigravity')
    const cliRoot = path.join(home, '.gemini', 'antigravity-cli')
    fs.mkdirSync(path.join(home, '.gemini', 'config', 'projects'), { recursive: true })

    // project.json 兜底(s2 的 workspace_uris 为空)
    fs.writeFileSync(
      path.join(home, '.gemini', 'config', 'projects', 'proj-2.json'),
      JSON.stringify({
        id: 'proj-2',
        name: 'FallbackRepo',
        projectResources: {
          resources: [{ gitFolder: { folderUri: 'file:///Users/dev/FallbackRepo' } }]
        }
      }),
      'utf-8'
    )

    // s1 同时写 transcript.jsonl(旧/短)与 transcript_full.jsonl(完整),校验优先读 full
    writeTranscript(appRoot, 's1', 'transcript.jsonl', '精简版', '2026-12-20T08:00:00Z')
    writeTranscript(appRoot, 's1', 'transcript_full.jsonl', '完整版提问', '2026-12-20T08:00:00Z')
    // s2: 子代理 + 归档 + 无 workspace_uris(走 project.json 兜底)
    writeTranscript(appRoot, 's2', 'transcript_full.jsonl', '子代理调研', '2026-12-20T08:05:00Z')
    // s3: 仅在 antigravity-cli 下,无 DB 行,靠 annotations/*.pbtxt 补标题
    writeTranscript(cliRoot, 's3', 'transcript.jsonl', 'CLI 提问', '2026-12-20T08:10:00Z')
    fs.mkdirSync(path.join(cliRoot, 'annotations'), { recursive: true })
    fs.writeFileSync(path.join(cliRoot, 'annotations', 's3.pbtxt'), 'title:"CLI 独立会话"\n', 'utf-8')
    // s1 在 cliRoot 也有一份更旧的副本 → 去重保留 appRoot 版
    writeTranscript(cliRoot, 's1', 'transcript_full.jsonl', '更旧的 CLI 副本', '2026-12-20T07:00:00Z')

    const db = new Database(path.join(appRoot, 'conversation_summaries.db'))
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT '[]',
        project_id TEXT NOT NULL DEFAULT '',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        nesting_depth INTEGER NOT NULL DEFAULT 0,
        last_modified_time DATETIME NOT NULL DEFAULT ''
      );
      CREATE TABLE conversations_fts (
        conversation_id TEXT,
        chunk_index INTEGER,
        archived INTEGER
      );
    `)
    db.prepare(
      `INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?)`
    ).run(
      's1',
      'Antigravity 适配',
      JSON.stringify(['file:///h%3A/%E6%A1%8C%E9%9D%A2/MemorySQL']),
      'proj-1',
      '',
      0,
      '2026-12-20 08:01:00.000+00:00'
    )
    db.prepare(
      `INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?)`
    ).run('s2', '调研子任务', '[]', 'proj-2', 's1', 1, '2026-12-20 08:06:00.000+00:00')
    db.prepare(`INSERT INTO conversations_fts VALUES ('s2', -1, 1)`).run()
    db.close()

    const sessions = collectAntigravity(appRoot, home)
    expect(sessions).toHaveLength(3)

    const s1 = sessions.find((s) => s.externalId === 's1')!
    expect(s1.title).toBe('Antigravity 适配')
    expect(s1.cwd?.replace(/\\/g, '/')).toBe('h:/桌面/MemorySQL')
    expect(s1.messages[0].content).toBe('完整版提问')
    expect(s1.isSubagent).toBeUndefined()
    expect(s1.archived).toBeUndefined()

    const s2 = sessions.find((s) => s.externalId === 's2')!
    expect(s2.title).toBe('调研子任务')
    expect(s2.cwd).toBe('/Users/dev/FallbackRepo')
    expect(s2.isSubagent).toBe(true)
    expect(s2.parentExternalId).toBe('s1')
    expect(s2.archived).toBe(true)

    const s3 = sessions.find((s) => s.externalId === 's3')!
    expect(s3.title).toBe('CLI 独立会话')
    expect(s3.messages[0].content).toBe('CLI 提问')
  })

  it('parseAntigravitySessionDir 无 transcript 时返回 null', () => {
    const dir = tmpdir('empty-dir')
    expect(parseAntigravitySessionDir(dir)).toBeNull()
  })
})

describe('Antigravity 连接器、使用规则、进程检测与 Gemini 隔离', () => {
  it('agent-connect: 写入 Streamable HTTP url,保留已有 server,并通过台账回读校验', () => {
    const dir = tmpdir('mcp')
    const cfg = path.join(dir, 'mcp_config.json')
    fs.writeFileSync(
      cfg,
      JSON.stringify({ mcpServers: { '12306-mcp': { command: 'npx', args: ['-y', '12306-mcp'] } } }, null, 2),
      'utf-8'
    )
    const conn = AGENT_CONNECTORS.find((c) => c.id === 'antigravity')!
    expect(conn).toBeDefined()
    conn.apply(cfg, 'http://127.0.0.1:8642/mcp', 'bridge.mjs')

    const parsed = JSON.parse(fs.readFileSync(cfg, 'utf-8')) as { mcpServers: Record<string, unknown> }
    expect(parsed.mcpServers['12306-mcp']).toEqual({ command: 'npx', args: ['-y', '12306-mcp'] })
    expect(parsed.mcpServers.memorysql).toEqual({ url: 'http://127.0.0.1:8642/mcp' })
    expect(conn.verify?.(cfg, 'http://127.0.0.1:8642/mcp')).toBeNull()
    expect(conn.snippet('http://127.0.0.1:8642/mcp', 'bridge.mjs')).toContain('agy mcp add --type http')
    expect(fs.existsSync(`${cfg}.bak-memorysql`)).toBe(true)
  })

  it('agent-connect detect: 只认 antigravity 痕迹,不误认只有 ~/.gemini 的 Gemini CLI', () => {
    const home = tmpdir('detect')
    fs.mkdirSync(path.join(home, '.gemini'), { recursive: true })
    const conn = AGENT_CONNECTORS.find((c) => c.id === 'antigravity')!
    expect(conn.detect(home)).toBe(false)
    fs.mkdirSync(path.join(home, '.gemini', 'antigravity'), { recursive: true })
    expect(conn.detect(home)).toBe(true)
  })

  it('rules-writer: 项目级写 AGENTS.md(已有 GEMINI.md 时续写),用户级落 ~/.gemini/config/AGENTS.md', () => {
    const rules = AGENT_BY_ID.get('antigravity')!.rules!
    expect(rules.evidence).toBe('docs')
    const proj = tmpdir('proj-rules')
    const w = writeRules('antigravity', rules, { projectDir: proj })
    expect(w.ok).toBe(true)
    expect(w.written).toContain(path.join(proj, 'AGENTS.md'))
    const r = removeRules('antigravity', rules, { projectDir: proj })
    expect(r.ok).toBe(true)
    expect(r.removed).toContain(path.join(proj, 'AGENTS.md'))

    const t = resolveRulesTargets('antigravity', rules, {})
    expect(t.user?.file.replace(/\\/g, '/')).toMatch(/\.gemini\/(?:config\/)?(?:AGENTS|GEMINI)\.md$/)
  })

  it('agent-processes: 识别比 MCP 先启动的 Antigravity 进程', () => {
    const listening = new Date(2026, 11, 20, 16, 0, 0).getTime()
    const early = pickEarlyAgents([{ name: 'antigravity', startedAt: listening - 10_000 }], listening)
    expect(early).toEqual([{ agent: 'Antigravity', startedAt: listening - 10_000 }])
    const msg = describeEarlyAgents({ running: true, listeningSince: listening, earlyAgents: early })
    expect(msg).toContain('Antigravity 比它先启动')
    expect(msg).toContain('MCP Servers')
  })

  it('capture-gemini: 跳过 ~/.gemini 下的 antigravity / antigravity-cli / config 目录', () => {
    const geminiRoot = tmpdir('gemini-skip')
    for (const rel of [
      'antigravity/plugin_data/a.json',
      'antigravity-cli/settings.json',
      'config/mcp_config.json',
      'tmp/proj/chats/session.json'
    ]) {
      const full = path.join(geminiRoot, rel)
      fs.mkdirSync(path.dirname(full), { recursive: true })
      fs.writeFileSync(full, '{}', 'utf-8')
    }
    const found = findGeminiFiles(geminiRoot).map((f) => path.relative(geminiRoot, f).replace(/\\/g, '/'))
    expect(found).toEqual(['tmp/proj/chats/session.json'])
  })
})
