import { describe, expect, it } from 'vitest'
import { parseAgentSqliteSessions } from '../src/plugins/_lib/agent-db-parser'
import Database from 'better-sqlite3'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** build a minimal opencode-lineage store; withSequence mirrors zcode's extra column */
function buildFixture(withSequence: boolean): string {
  const file = path.join(os.tmpdir(), `agent-db-${Math.random().toString(36).slice(2)}.db`)
  const db = new Database(file)
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT${withSequence ? ', sequence INTEGER' : ''});
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);
  `)
  db.prepare('INSERT INTO session VALUES (?,?,?,?,?)').run(
    'sess_money-1', 'H:\\桌面\\temp\\money', 'money 调研', 1789990000000, 1789990600000
  )
  db.prepare('INSERT INTO session VALUES (?,?,?,?,?)').run(
    'sess_empty', 'X:\\empty', '(no turns)', 1789990000000, 1789990000000
  )
  const insMsg = withSequence
    ? db.prepare('INSERT INTO message VALUES (?,?,?,?)')
    : db.prepare('INSERT INTO message VALUES (?,?,?)')
  const msg = (id: string, sid: string, data: string, seq: number): void => {
    if (withSequence) insMsg.run(id, sid, data, seq)
    else insMsg.run(id, sid, data)
  }
  msg('m1', 'sess_money-1', JSON.stringify({ role: 'user', time: { created: 1789990010000 } }), 1)
  msg('m2', 'sess_money-1', JSON.stringify({ role: 'assistant', time: { created: 1789990020000 } }), 2)
  msg('m3', 'sess_money-1', JSON.stringify({ role: 'system', time: { created: 1789990030000 } }), 3)
  db.prepare('INSERT INTO part VALUES (?,?,?,?)').run(
    'p1', 'm1', 'sess_money-1',
    JSON.stringify({ type: 'text', text: '帮我统计收支' })
  )
  db.prepare('INSERT INTO part VALUES (?,?,?,?)').run(
    'p2', 'm2', 'sess_money-1',
    JSON.stringify({ type: 'reasoning', text: '内心独白' })
  )
  db.prepare('INSERT INTO part VALUES (?,?,?,?)').run(
    'p3', 'm2', 'sess_money-1',
    JSON.stringify({ type: 'text', text: '好的，', extra: 1 })
  )
  db.prepare('INSERT INTO part VALUES (?,?,?,?)').run(
    'p4', 'm2', 'sess_money-1',
    JSON.stringify({ type: 'text', text: '先建表。' })
  )
  db.prepare('INSERT INTO part VALUES (?,?,?,?)').run(
    'p5', 'm2', 'sess_money-1',
    JSON.stringify({ type: 'tool', tool: 'Bash', state: { status: 'completed', input: { command: 'ls money' } } })
  )
  db.close()
  return file
}

/** build an opencode ≥2.0 v2 store: session_v2 + session_message with embedded content */
function buildV2Fixture(): string {
  const file = path.join(os.tmpdir(), `agent-db-v2-${Math.random().toString(36).slice(2)}.db`)
  const db = new Database(file)
  db.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, directory TEXT, title TEXT,
      time_created INTEGER, time_updated INTEGER, model TEXT, agent TEXT);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
      time_created INTEGER, time_updated INTEGER, data TEXT);
  `)
  db.prepare('INSERT INTO session_v2 (id,project_id,directory,title,time_created,time_updated) VALUES (?,?,?,?,?,?)').run(
    'ses_svg1', 'proj1', 'F:/桌面/temp', '鹈鹕骑自行车的 SVG', 1790311305000, 1790316900000
  )
  const ins = db.prepare('INSERT INTO session_message (id,session_id,type,seq,time_created,data) VALUES (?,?,?,?,?,?)')
  ins.run(
    'msg_u1', 'ses_svg1', 'user', 4, 1790311305133,
    JSON.stringify({ metadata: { displayText: '生成一张鹈鹕' }, time: { created: 1790311305133 }, text: '生成一张鹈鹕骑自行车的 SVG' })
  )
  ins.run(
    'msg_a1', 'ses_svg1', 'assistant', 5, 1790311305276,
    JSON.stringify({
      time: { created: 1790311305276 },
      agent: 'build',
      content: [
        { type: 'reasoning', text: '内心独白不应出现' },
        { type: 'text', text: '已生成 SVG 文件。' },
        { type: 'tool', id: 'call_1', name: 'write', executed: true, state: { status: 'completed', input: { path: 'pelican.svg' } } }
      ]
    })
  )
  ins.run('msg_i1', 'ses_svg1', 'idle', 6, 1790311305400, JSON.stringify({ time: { created: 1790311305400 } }))
  ins.run('msg_s1', 'ses_svg1', 'synthetic', 7, 1790311305500, JSON.stringify({ time: { created: 1790311305500 }, text: '系统注入' }))
  db.close()
  return file
}

describe('parseAgentSqliteSessions (opencode-lineage stores)', () => {
  it('builds sessions with cwd/title/timestamps and text+tool messages', () => {
    for (const file of [buildFixture(true), buildFixture(false)]) {
      const sessions = parseAgentSqliteSessions(file, 'zcode')
      expect(sessions).toHaveLength(1) // session without turns is skipped
      const s = sessions[0]
      expect(s.externalId).toBe('sess_money-1')
      expect(s.agentType).toBe('zcode')
      expect(s.cwd).toBe('H:\\桌面\\temp\\money')
      expect(s.title).toBe('money 调研')
      expect(s.startedAt).toBe(1789990000)
      expect(s.endedAt).toBe(1789990600)
      const roles = s.messages.map((m) => m.role)
      expect(roles).toEqual(['user', 'thinking', 'assistant', 'tool'])
      expect(s.messages[0].content).toBe('帮我统计收支')
      // reasoning part 单独成 role:'thinking'(界面折叠;读侧过滤),不并进 assistant 正文
      expect(s.messages[1].content).toBe('内心独白')
      expect(s.messages[1].ts).toBe(1789990020)
      expect(s.messages[2].content).toBe('好的，\n先建表。')
      expect(s.messages[2].ts).toBe(1789990020)
      expect(s.messages[3].toolName).toBe('Bash')
      expect(s.messages[3].content).toContain('ls money')
      fs.rmSync(file, { force: true })
    }
  })

  it('filters by session id when onlySessionId is given', () => {
    const file = buildFixture(true)
    expect(parseAgentSqliteSessions(file, 'zcode', 'sess_empty')).toHaveLength(0)
    const one = parseAgentSqliteSessions(file, 'zcode', 'sess_money-1')
    expect(one).toHaveLength(1)
    expect(one[0].externalId).toBe('sess_money-1')
    fs.rmSync(file, { force: true })
  })

  it('filters by time_updated when since is given (incremental startup scan)', () => {
    const file = path.join(os.tmpdir(), `agent-db-since-${Math.random().toString(36).slice(2)}.db`)
    const db = new Database(file)
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);
    `)
    const ins = db.prepare('INSERT INTO session VALUES (?,?,?,?,?)')
    ins.run('old', '/p', 'old', 1000000000000, 1000000000000)
    ins.run('new', '/p', 'new', 1000000500000, 1000000500000)
    const msg = db.prepare('INSERT INTO message VALUES (?,?,?)')
    msg.run('m-old', 'old', JSON.stringify({ role: 'user', time: { created: 1000000000000 } }))
    msg.run('m-new', 'new', JSON.stringify({ role: 'user', time: { created: 1000000500000 } }))
    // legacy layout keeps the body in part rows
    const part = db.prepare('INSERT INTO part VALUES (?,?,?,?)')
    part.run('p-old', 'm-old', 'old', JSON.stringify({ type: 'text', text: 'old turn' }))
    part.run('p-new', 'm-new', 'new', JSON.stringify({ type: 'text', text: 'new turn' }))
    db.close()

    expect(
      parseAgentSqliteSessions(file, 'zcode', undefined, { since: 1000000200000 }).map((s) => s.externalId)
    ).toEqual(['new'])
    // no watermark → everything (first run)
    expect(parseAgentSqliteSessions(file, 'zcode')).toHaveLength(2)
    fs.rmSync(file, { force: true })
  })

  it('returns an empty list when the db does not exist', () => {
    expect(parseAgentSqliteSessions(path.join(os.tmpdir(), 'no-such-db-x9.db'), 'opencode')).toEqual([])
  })

  it('parses the opencode v2 layout (session_v2 + session_message with embedded content)', () => {
    const file = buildV2Fixture()
    const sessions = parseAgentSqliteSessions(file, 'opencode')
    expect(sessions).toHaveLength(1)
    const s = sessions[0]
    expect(s.externalId).toBe('ses_svg1')
    expect(s.cwd).toBe('F:/桌面/temp')
    expect(s.title).toBe('鹈鹕骑自行车的 SVG')
    expect(s.startedAt).toBe(1790311305)
    expect(s.endedAt).toBe(1790316900)
    // idle/synthetic rows are not turns; reasoning becomes role:'thinking', not assistant text
    expect(s.messages.map((m) => m.role)).toEqual(['user', 'thinking', 'assistant', 'tool'])
    expect(s.messages[0].content).toBe('生成一张鹈鹕骑自行车的 SVG')
    expect(s.messages[1].content).toBe('内心独白不应出现')
    expect(s.messages[2].content).toBe('已生成 SVG 文件。')
    expect(s.messages[2].ts).toBe(1790311305)
    expect(s.messages[3].toolName).toBe('write')
    expect(s.messages[3].content).toContain('pelican.svg')
    const one = parseAgentSqliteSessions(file, 'opencode', 'ses_svg1')
    expect(one).toHaveLength(1)
    fs.rmSync(file, { force: true })
  })

  it('returns [] (not a throw) for a store with neither session nor session_v2', () => {
    const file = path.join(os.tmpdir(), `agent-db-future-${Math.random().toString(36).slice(2)}.db`)
    const db = new Database(file)
    db.exec(`CREATE TABLE something_else (id TEXT)`)
    db.close()
    expect(parseAgentSqliteSessions(file, 'opencode')).toEqual([])
    fs.rmSync(file, { force: true })
  })
})

/**
 * opencode ≥2.4(迁移 20261029002625_session_part,2026-12-05 巡检发现):
 * 默认写路径把 assistant 的每个 part 单独写一行 `session_part`,`session_message.data.content`
 * 置成 `[]`;从 ≤1.x 升级时旧 `session`/`message`/`part` 表原地保留 —— 两种布局并存。
 * release notes 一个字没提(只写了 MCP 断线容错),看板的 LLM 复核因此判了「表结构未受影响」。
 */
describe('opencode ≥2.4 split layout (session_part)', () => {
  /** session_v2 + session_message(content=[]) + session_part;parts 故意乱序插入 */
  function buildSplitFixture(prefix = 'ses_new'): string {
    const file = path.join(os.tmpdir(), `agent-db-split-${Math.random().toString(36).slice(2)}.db`)
    const db = new Database(file)
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, directory TEXT NOT NULL, title TEXT,
        version TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL,
        time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL,
        call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY (message_id, ordinal));
    `)
    db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?)').run(
      prefix, 'proj1', 'F:/桌面/temp', '拆分布局', '2.4.5', 1796000000000, 1796000100000
    )
    const msg = db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)')
    msg.run(
      `${prefix}_u1`, prefix, 'user', 1, 1796000001000, 1796000001000,
      JSON.stringify({ time: { created: 1796000001000 }, text: '列出目录' })
    )
    // assistant 信封:content 已被搬走(上游 prepareAssistantParts 置 [])
    msg.run(
      `${prefix}_a1`, prefix, 'assistant', 2, 1796000002000, 1796000005000,
      JSON.stringify({ time: { created: 1796000002000, completed: 1796000005000 }, agent: 'build', content: [] })
    )
    const part = db.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)')
    // ordinal 1 先插、0 后插:必须按 ordinal 而不是 rowid 还原顺序
    part.run(`${prefix}_a1`, prefix, 1, 'text', null, 1796000005000, 1796000005000,
      JSON.stringify({ type: 'text', text: '一共两个文件。' }))
    part.run(`${prefix}_a1`, prefix, 0, 'tool', 'call_1', 1796000002000, 1796000004000,
      JSON.stringify({ type: 'tool', id: 'call_1', name: 'bash', state: { status: 'completed', input: { command: 'ls' } } }))
    db.close()
    return file
  }

  it('assistant 的正文与工具调用从 session_part 还原(只读 session_message 会得到空回复)', () => {
    const file = buildSplitFixture()
    const sessions = parseAgentSqliteSessions(file, 'opencode')
    expect(sessions).toHaveLength(1)
    const s = sessions[0]
    expect(s.externalId).toBe('ses_new')
    expect(s.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool'])
    expect(s.messages[0].content).toBe('列出目录')
    expect(s.messages[1].content).toBe('一共两个文件。')
    expect(s.messages[2].toolName).toBe('bash')
    expect(s.messages[2].content).toContain('"command":"ls"')
    fs.rmSync(file, { force: true })
  })

  it('旧 build 把内联 content 写在已拆分的行上:parts 在前、内联在后(同上游 hydrateParts)', () => {
    const file = buildSplitFixture('ses_mixed')
    const db = new Database(file)
    // 给已拆分的 assistant 行补一段内联文本
    db.prepare('UPDATE session_message SET data = ? WHERE id = ?').run(
      JSON.stringify({ time: { created: 1796000002000 }, content: [{ type: 'text', text: '内联补写' }] }),
      'ses_mixed_a1'
    )
    db.close()
    const s = parseAgentSqliteSessions(file, 'opencode')[0]
    expect(s.messages[1].content).toBe('一共两个文件。\n内联补写')
    fs.rmSync(file, { force: true })
  })

  it('从 ≤1.x 升级:旧 session 表原地保留 + 新 session_v2 —— 两个布局都要读到', () => {
    const file = buildSplitFixture('ses_new')
    const db = new Database(file)
    // 旧布局的历史(升级后不再更新,但仍可读)
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);
    `)
    db.prepare('INSERT INTO session VALUES (?,?,?,?,?)').run('ses_old', 'F:/legacy', '旧会话', 1790000000000, 1790000000000)
    db.prepare('INSERT INTO message VALUES (?,?,?)').run('m_old', 'ses_old', JSON.stringify({ role: 'user', time: { created: 1790000000000 } }))
    db.prepare('INSERT INTO part VALUES (?,?,?,?)').run('p_old', 'm_old', 'ses_old', JSON.stringify({ type: 'text', text: '升级前的提问' }))
    db.close()

    const all = parseAgentSqliteSessions(file, 'opencode')
    // 旧行为:detectLayout 见到 `session` 就判 legacy → 新会话一条都进不来
    expect(all.map((s) => s.externalId).sort()).toEqual(['ses_new', 'ses_old'])
    expect(all.find((s) => s.externalId === 'ses_old')?.messages[0].content).toBe('升级前的提问')
    expect(all.find((s) => s.externalId === 'ses_new')?.messages[1].content).toBe('一共两个文件。')

    // 水位过滤:旧历史不重读,只返回水位之后动过的新会话
    const recent = parseAgentSqliteSessions(file, 'opencode', undefined, { since: 1795000000000 })
    expect(recent.map((s) => s.externalId)).toEqual(['ses_new'])

    // 按 id 取单会话:两张表都能命中
    expect(parseAgentSqliteSessions(file, 'opencode', 'ses_old')).toHaveLength(1)
    expect(parseAgentSqliteSessions(file, 'opencode', 'ses_new')).toHaveLength(1)
    fs.rmSync(file, { force: true })
  })

  it('同一 id 两张表都有时留消息多的那份(空壳不盖掉有内容的)', () => {
    const file = buildSplitFixture('ses_dup')
    const db = new Database(file)
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);
    `)
    // 旧表里同 id 的会话没有任何可解析消息
    db.prepare('INSERT INTO session VALUES (?,?,?,?,?)').run('ses_dup', 'F:/legacy', '旧壳', 1790000000000, 1790000000000)
    db.close()
    const all = parseAgentSqliteSessions(file, 'opencode')
    expect(all).toHaveLength(1)
    expect(all[0].messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool'])
    fs.rmSync(file, { force: true })
  })

  it('同一 id 两张表都有:按 time_updated 选活表,不按消息条数(旧表冻结后条数反而更多)', () => {
    const file = buildSplitFixture('ses_dual')
    const db = new Database(file)
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);
    `)
    // 旧表:升级那一刻冻结(2026-10-15),但有 4 条消息(含 compaction 行,v2 侧被跳过)
    db.prepare('INSERT INTO session VALUES (?,?,?,?,?)').run(
      'ses_dual',
      'F:/legacy',
      '旧标题',
      1790000000000,
      1792040142723
    )
    for (let i = 0; i < 4; i++) {
      db.prepare('INSERT INTO message VALUES (?,?,?)').run(
        `old_m${i}`,
        'ses_dual',
        JSON.stringify({ role: i === 0 ? 'user' : 'assistant', time: { created: 1790000000000 + i } })
      )
      db.prepare('INSERT INTO part VALUES (?,?,?,?)').run(
        `old_p${i}`,
        `old_m${i}`,
        'ses_dual',
        JSON.stringify({ type: 'text', text: `旧表消息 ${i}` })
      )
    }
    db.close()

    const s = parseAgentSqliteSessions(file, 'opencode').find((x) => x.externalId === 'ses_dual')!
    // v2 是活表(2026-12-09 更新):必须选它,否则升级后写进 session_message 的新消息永远读不到
    expect(s.endedAt).toBe(1796000100)
    expect(s.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool'])
    expect(s.messages.map((m) => m.content).join('|')).not.toContain('旧表消息')
    fs.rmSync(file, { force: true })
  })

  it('没有 session_part 表的旧 v2 库不受影响(parts 仍在 data.content)', () => {
    const file = buildV2Fixture()
    // user + thinking + assistant + tool
    expect(parseAgentSqliteSessions(file, 'opencode')[0].messages).toHaveLength(4)
    fs.rmSync(file, { force: true })
  })
})

/**
 * 真实样本:2026-12-05 在隔离环境(临时 HOME/XDG + 本地 mock 模型端点)用 opencode 2.4.5
 * 跑了一轮 user → shell 工具 → 文本回复。下面的 DDL 与行内容取自它写出的库
 * (DDL 仅去掉了标识符上的反引号)。旧解析器在同一个库上只剩 `[user]` 一条。
 */
describe('真实样本:opencode 2.4.5 写出的拆分布局', () => {
  const REAL_245_DDL = `
    CREATE TABLE session_v2 (
      id text PRIMARY KEY, project_id text NOT NULL, workspace_id text, parent_id text,
      fork_session_id text, fork_boundary text, slug text NOT NULL, directory text NOT NULL,
      path text, title text, version text NOT NULL, share_url text, summary_additions integer,
      summary_deletions integer, summary_files integer, summary_diffs text, metadata text,
      cost real DEFAULT 0 NOT NULL, tokens_input integer DEFAULT 0 NOT NULL,
      tokens_output integer DEFAULT 0 NOT NULL, tokens_reasoning integer DEFAULT 0 NOT NULL,
      tokens_cache_read integer DEFAULT 0 NOT NULL, tokens_cache_write integer DEFAULT 0 NOT NULL,
      revert text, permission text, agent text, model text, time_created integer NOT NULL,
      time_updated integer NOT NULL, time_busy integer, time_idle integer, time_viewed integer,
      idle_outcome text, time_compacting integer, time_archived integer, time_suspended integer,
      resume_attempts integer DEFAULT 0 NOT NULL
    );
    CREATE TABLE session_message (
      id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL,
      time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL
    );
    CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message (session_id, seq);
    CREATE TABLE session_part (
      message_id text NOT NULL, session_id text NOT NULL, ordinal integer NOT NULL, type text NOT NULL,
      call_id text, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL,
      CONSTRAINT session_part_pk PRIMARY KEY (message_id, ordinal)
    );
    CREATE TABLE migration (id text PRIMARY KEY, time_completed integer);
  `

  function buildReal245(): string {
    const file = path.join(os.tmpdir(), `agent-db-real245-${Math.random().toString(36).slice(2)}.db`)
    const db = new Database(file)
    db.exec(REAL_245_DDL)
    db.prepare('INSERT INTO session_v2 (id,project_id,slug,directory,title,version,time_created,time_updated) VALUES (?,?,?,?,?,?,?,?)').run(
      'ses_dbb29eb5affebVfkBcj1ZNAZRF', 'proj', 'crisp-river', 'H:/桌面/MemorySQL/out/tmp/opencode-2.4.5/work',
      'memorysql probe', '2.4.5', 1796451210407, 1796451211623
    )
    const msg = db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)')
    msg.run('msg_244d614ae001dp1WdyHu25VodC', 'ses_dbb29eb5affebVfkBcj1ZNAZRF', 'user', 5, 1796451210741, 1796451210742,
      '{"time":{"created":1796451210741},"text":"Reply with exactly: ok","files":[]}')
    msg.run('msg_244d615fb001nMt5jX7aqaA992', 'ses_dbb29eb5affebVfkBcj1ZNAZRF', 'assistant', 6, 1796451210749, 1796451211552,
      '{"time":{"created":1796451210749,"firstToken":1796451210894,"streamed":1796451210901,"completed":1796451211551},' +
      '"agent":"build","model":{"id":"mock-model","providerID":"mockllm","variant":"default"},"content":[],' +
      '"snapshot":{"start":"4a130bc53710b5573093d1a6f06382bf1a914990","end":"4a130bc53710b5573093d1a6f06382bf1a914990","files":[]},' +
      '"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":20,"output":8,"reasoning":0,"cache":{"read":0,"write":0}}}')
    msg.run('msg_244d61926001Rp2ypCRT9rRw8v', 'ses_dbb29eb5affebVfkBcj1ZNAZRF', 'assistant', 14, 1796451211562, 1796451211624,
      '{"time":{"created":1796451211562,"firstToken":1796451211592,"streamed":1796451211595,"completed":1796451211623},' +
      '"agent":"build","model":{"id":"mock-model","providerID":"mockllm","variant":"default"},"content":[],' +
      '"snapshot":{"start":"4a130bc53710b5573093d1a6f06382bf1a914990","end":"4a130bc53710b5573093d1a6f06382bf1a914990","files":[]},' +
      '"finish":"stop","rawFinish":"stop","cost":0,"tokens":{"input":20,"output":8,"reasoning":0,"cache":{"read":0,"write":0}}}')
    msg.run('msg_244d6196b0012U7ceFrim6ZIIF', 'ses_dbb29eb5affebVfkBcj1ZNAZRF', 'idle', 20, 1796451211627, 1796451211627,
      '{"time":{"created":1796451211627},"outcome":"succeeded"}')
    const part = db.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)')
    part.run('msg_244d615fb001nMt5jX7aqaA992', 'ses_dbb29eb5affebVfkBcj1ZNAZRF', 0, 'tool', 'call_mock_1', 1796451210895, 1796451211524,
      '{"type":"tool","id":"call_mock_1","name":"shell","executed":false,"state":{"status":"completed",' +
      '"input":{"command":"echo memorysql-probe"},"content":[{"type":"text","text":"memorysql-probe\\r\\n"}],' +
      '"metadata":{"status":"completed","truncated":false,"exit":0}},"time":{"created":1796451210895,"ran":1796451210899,"completed":1796451211524}}')
    part.run('msg_244d61926001Rp2ypCRT9rRw8v', 'ses_dbb29eb5affebVfkBcj1ZNAZRF', 0, 'text', null, 1796451211593, 1796451211594,
      '{"type":"text","text":"ok"}')
    db.close()
    return file
  }

  it('助手回复与工具调用从 session_part 还原(两条 assistant 信封的 content 都是 [])', () => {
    const file = buildReal245()
    const sessions = parseAgentSqliteSessions(file, 'opencode')
    expect(sessions).toHaveLength(1)
    const s = sessions[0]
    expect(s.externalId).toBe('ses_dbb29eb5affebVfkBcj1ZNAZRF')
    expect(s.title).toBe('memorysql probe')
    expect(s.cwd).toBe('H:/桌面/MemorySQL/out/tmp/opencode-2.4.5/work')
    // 第一条 assistant 只有工具调用,第二条只有文本;idle 行不是对话轮次
    expect(s.messages.map((m) => m.role)).toEqual(['user', 'tool', 'assistant'])
    expect(s.messages[0].content).toBe('Reply with exactly: ok')
    expect(s.messages[1].toolName).toBe('shell')
    expect(JSON.parse(s.messages[1].content ?? '')).toEqual({ command: 'echo memorysql-probe' })
    expect(s.messages[2].content).toBe('ok')
    fs.rmSync(file, { force: true })
  })

  /**
   * 设 MEMORYSQL_OPENCODE_DB=<某个真实的 opencode 系库> 才跑:真机升级后用来确认
   * 「助手消息没有变空、会话 id 没有重复」。不设就跳过,CI 不依赖任何人的真实数据。
   */
  const realDb = process.env.MEMORYSQL_OPENCODE_DB
  it.skipIf(!realDb)('真实 opencode 系库:逐会话可解析、id 不重复', () => {
    const sessions = parseAgentSqliteSessions(realDb!, 'opencode')
    const ids = sessions.map((s) => s.externalId)
    expect(new Set(ids).size, '同一会话 id 不应出现两次').toBe(ids.length)
    let withAssistant = 0
    for (const s of sessions) {
      expect(s.messages.length, `${s.externalId} 一条消息都没解析出来`).toBeGreaterThan(0)
      for (const m of s.messages) {
        expect(String(m.content ?? '').trim(), `${s.externalId} 的 ${m.role} 消息内容为空`).not.toBe('')
      }
      if (s.messages.some((m) => m.role === 'assistant')) withAssistant++
    }
    console.log(
      `[MEMORYSQL_OPENCODE_DB] ${sessions.length} 个会话,其中 ${withAssistant} 个含助手消息;` +
        `末 5 个:${sessions
          .slice(-5)
          .map((s) => `${s.externalId}=${s.messages.map((m) => m.role[0]).join('')}`)
          .join(' ')}`
    )
  })
})
