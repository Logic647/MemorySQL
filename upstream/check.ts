/**
 * 上游契约黑盒检查 —— 「上游有没有变,我的适配器还读得懂吗?」
 * ============================================================================
 * 判定口径(重要):
 *   🟢 schema 匹配      —— 上游存储结构仍与台账一致,捕获不受影响
 *   🔴 schema 漂移      —— 表/列对不上,捕获大概率已失效,需要适配 → 发版
 *   🟡 源不存在        —— 本机没装该 agent,无法验证(不是故障)
 *   ⚪ 仅黑盒          —— 闭源 agent,无 changelog 可盯,只能靠这里
 *
 * 设计取舍:SQLite 源探测 schema(快、稳、直击要害),不跑完整 parser;
 * JSONL 源则真的调生产 parser 解析样本。前者正是被 opencode 2.x 咬过的那类
 * 问题(no such table: session)—— schema 探测能在解析器崩之前就发现。
 *
 * 入口:
 *   - test/upstream-contract.test.ts  → CI 自动跑,漂移即红
 *   - npm run upstream:check          → 本地看彩色表格
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { AGENTS, type AgentContract } from '../src/shared/upstream-agents.ts'

/**
 * 注意 import 带 `.ts` 扩展名:这是为了同时满足两边 ——
 *   - vitest / vite:接受
 *   - node --experimental-strip-types(Node 22+):**要求**显式扩展名
 * 探针脚本(upstream-probe)要用 node 直接跑本模块,不能走 vitest。
 */

export type Verdict =
  | 'ok' /** schema 匹配 */
  | 'drift' /** 上游漂移 —— 需要适配发版 */
  /** 检查器自身故障(模块加载失败等)—— **不是**上游问题,别照着去适配 */
  | 'checker_error'
  | 'absent' /** 本机没装该 agent */
  | 'blackbox_only' /** 闭源,只能靠这里 */
  /**
   * 数据存在且 schema 匹配,但数据早于当前 agent 版本 —— **不能当验证结论**。
   * check.ts 自身不产生它:本模块只知道"磁盘上的格式",不知道"磁盘上的格式是
   * 哪个版本写的"。由 NAS 探针(scripts/nas-probe.mjs)在上报前降级产生 ——
   * 那是陈旧数据假阴性的防线:agent 升级了但没跑出新会话(如登录过期)时,
   * schema 检查会拿旧数据报 🟢,而那个 🟢 是旧版本的格式。
   */
  | 'stale'

export interface CheckResult {
  id: string
  name: string
  agentType: string
  monitor: string
  verdict: Verdict
  source: string
  detail: string
  tables?: string[]
  missingTables?: string[]
  missingColumns?: Record<string, string[]>
  upstream: string
  notes?: string
}

/**
 * 路径探测器 —— 复用生产代码里的探测链,台账不重复实现路径逻辑。
 * 新增 resolver 时在此登记,并在 agents.ts 里按名字引用。
 */
const RESOLVERS: Record<string, () => Promise<string | null>> = {
  /**
   * 安装位置随注册表/盘符变动:配置 → 注册表 → 各盘符根 → home
   *
   * 只 import resolve-home.ts,**不要 import 插件 index** —— 那个文件会连带
   * 拉进 sqlite-ro → better-sqlite3 原生模块,纯 Node 环境下直接炸。
   * 另外 import 必须带 `.ts` 扩展名:check.ts 自己的静态 import 都带了,
   * 之前这里漏了,Node ESM 解析失败,而异常又被 resolveRoot 的 catch 吞成
   * 「未找到」,于是装着也报「本机未检测到源」—— 而 absent 的措辞还写着
   * 「(非故障)」,把一次工具崩溃说成了用户的安装状态。
   */
  hermes: async () => {
    const m = await import('../src/plugins/capture-hermes/resolve-home.ts')
    const root = m.resolveHermesHome(undefined)
    if (!root) return null
    // profiles 根下可能是根级 state.db,或 profiles/<name>/state.db
    const rootDb = path.join(root, 'state.db')
    if (fs.existsSync(rootDb)) return rootDb
    const profilesDir = path.join(root, 'profiles')
    try {
      for (const e of fs.readdirSync(profilesDir, { withFileTypes: true })) {
        if (!e.isDirectory()) continue
        const db = path.join(profilesDir, e.name, 'state.db')
        if (fs.existsSync(db)) return db
      }
    } catch {
      /* no profiles dir */
    }
    return null
  },
  /**
   * DeepSeek Harness:会话根 = ~/.dsh/sessions(DSH_HOME 可覆盖)。
   * 只 import dsh-parser(纯 Node 依赖 zlib/fs),不 import 插件 index
   * (避免连带 better-sqlite3 原生模块)。
   */
  dsh: async () => {
    const m = await import('../src/plugins/capture-dsh/dsh-parser.ts')
    const home = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')
    const root = m.dshSessionsRoot(home)
    return fs.existsSync(root) ? root : null
  }
}

/**
 * 解析本地数据源。三种结果必须分开,这是本文件最重要的一条不变式:
 *
 *   { path }        找到了
 *   { path: null }  解析器正常跑完,本机确实没有 → 才是「未装」
 *   { error }       **解析器自己崩了** → 必须是 checker_error,不能记成未装
 *
 * 旧实现是 `catch {}` 之后当作未找到,注释还写着「resolver 失败视为未找到」。
 * 那正是 checker_error 判定本来要防的事,只是漏在 resolveRoot 这一层:
 * 一句 catch 把「工具坏了」翻译成了「用户没装」,看板上两者都是一行黄字,
 * 谁也看不出区别。实测代价:Hermes 明明装在 D 盘、state.db 15MB,黑盒却报
 * 「本机未检测到源(非故障)」—— 一个装着且有真实数据的 agent 被当成未验证,
 * 盲区白白留了多天。修好后首次实跑:19 张表全部匹配,布局与列都对得上。
 */
type RootResolution =
  | { path: string; error?: undefined }
  | { path: null; error?: undefined }
  | { path: null; error: string }

async function resolveRoot(contract: AgentContract): Promise<RootResolution> {
  for (const r of contract.localRoots) {
    if (typeof r !== 'string') {
      const fn = RESOLVERS[r.resolver]
      if (!fn) continue
      try {
        const hit = await fn()
        if (hit && fs.existsSync(hit)) return { path: hit }
      } catch (e) {
        // 解析器崩了 ≠ 没装。上抛,由 checkOne 归为 checker_error
        return {
          path: null,
          error: `resolver <${r.resolver}> 失败: ${String((e as Error)?.message ?? e).split('\n')[0]}`
        }
      }
      continue
    }
    const abs = path.isAbsolute(r) ? r : path.join(os.homedir(), r)
    if (fs.existsSync(abs)) return { path: abs }
  }
  return { path: null }
}

function tableNames(db: Database.Database): string[] {
  return (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>
  ).map((r) => r.name)
}

function columnsOf(db: Database.Database, table: string): string[] {
  try {
    return (db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as Array<{ name: string }>).map(
      (r) => r.name
    )
  } catch {
    return []
  }
}

function base(c: AgentContract, source: string): CheckResult {
  return {
    id: c.id,
    name: c.name,
    agentType: c.agentType,
    monitor: c.monitor,
    verdict: 'absent',
    source,
    detail: '',
    upstream: c.upstream.repo ?? c.upstream.kind
  }
}

function checkSqlite(c: AgentContract, dbPath: string): CheckResult {
  const b = base(c, dbPath)
  if (c.source.kind !== 'sqlite') return b
  const exp = c.source.sqlite

  // 只读打开;库可能正被该 agent 运行实例占用
  let db: Database.Database
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true })
  } catch (e) {
    return { ...b, verdict: 'drift', detail: `无法打开库(可能被占用): ${String(e).slice(0, 120)}` }
  }
  try {
    const present = tableNames(db)
    b.tables = present

    // tablesAnyOf:任一组合命中即视为布局识别成功;**在场的每一种布局都算命中** ——
    // opencode 从 ≤1.x 升到 ≥2.4 后 legacy 三表原地保留、新表另起,两代布局同库并存
    // (2026-12-05 实测),只认第一组会漏检另一组的列漂移
    const matchedGroups = exp.tablesAnyOf.filter((g) => g.every((t) => present.includes(t)))
    if (matchedGroups.length === 0) {
      return {
        ...b,
        verdict: 'drift',
        missingTables: exp.tablesAnyOf.flat(),
        detail: `表结构对不上!期望任一组 ${JSON.stringify(exp.tablesAnyOf)},实际 ${present.join(',') || '(空)'}`
      }
    }

    // 列校验:所有在场布局里声明了列的表
    const matched = new Set(matchedGroups.flat())
    const missingColumns: Record<string, string[]> = {}
    for (const [table, required] of Object.entries(exp.requiredColumns)) {
      if (!matched.has(table)) continue
      const miss = required.filter((col) => !columnsOf(db, table).includes(col))
      if (miss.length) missingColumns[table] = miss
    }
    // 可选表:在场才校验(如 opencode ≥2.4 的 session_part —— 解析器靠它的列还原助手消息)
    for (const [table, required] of Object.entries(exp.optionalColumns ?? {})) {
      if (!present.includes(table)) continue
      const miss = required.filter((col) => !columnsOf(db, table).includes(col))
      if (miss.length) missingColumns[table] = miss
    }
    if (Object.keys(missingColumns).length > 0) {
      return {
        ...b,
        verdict: 'drift',
        missingColumns,
        detail: `表在但列变了:${Object.entries(missingColumns)
          .map(([t, ms]) => `${t} 缺 ${ms.join(',')}`)
          .join('; ')}`
      }
    }

    const layoutText = matchedGroups.map((g) => `[${g.join(',')}]`).join(' + ')
    const optionalPresent = Object.keys(exp.optionalColumns ?? {}).filter((t) => present.includes(t))
    return {
      ...b,
      verdict: 'ok',
      detail:
        `布局 ${layoutText} 与列均匹配(共 ${present.length} 张表)` +
        (optionalPresent.length ? ` + ${optionalPresent.join(',')}` : '') +
        migrationWatermark(db, present)
    }
  } finally {
    db.close()
  }
}

/**
 * 库里有 `migration` 表就带出「迁移到哪一条了」。
 * opencode 系的 schema 变更从不写进 release notes(2026-12-05:≥2.4 把助手消息拆进
 * session_part,changelog 只字未提),这条水位是看板上一眼能看出「库还停在旧 schema」的地方。
 */
function migrationWatermark(db: Database.Database, present: string[]): string {
  if (!present.includes('migration') || !columnsOf(db, 'migration').includes('id')) return ''
  try {
    const row = db.prepare('SELECT count(*) AS c, max(id) AS m FROM migration').get() as
      | { c: number; m: string | null }
      | undefined
    return row?.m ? ` · 迁移 ${row.c} 条,末条 ${row.m}` : ''
  } catch {
    return ''
  }
}

/**
 * 黑盒检查每次最多试几个样本文件。
 *
 * 取 8 是折中:足够跨过「前几个恰好是子 agent 会话/空会话」的情形,又不至于在
 * 一个有几百个会话文件的 dsh 根目录上把整个目录读完(检查器要每天跑)。
 */
const JSONL_SAMPLE_LIMIT = 8

/** 收集最多 `limit` 个匹配文件(深度优先)。 */
function findMany(root: string, exts: string[], limit: number, depth = 0): string[] {
  if (depth > 6 || limit <= 0) return []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  const out: string[] = []
  for (const e of entries) {
    const p = path.join(root, e.name)
    if (e.isFile() && exts.some((x) => p.toLowerCase().endsWith(x))) {
      out.push(p)
      if (out.length >= limit) return out
    } else if (e.isDirectory()) {
      out.push(...findMany(p, exts, limit - out.length, depth + 1))
      if (out.length >= limit) return out
    }
  }
  return out
}

async function checkJsonl(c: AgentContract, root: string): Promise<CheckResult> {
  const b = base(c, root)
  if (c.source.kind !== 'jsonl') return b
  const exp = c.source.jsonl
  const exts = exp.fileSuffixes ?? ['.jsonl']
  const files = findMany(root, exts, JSONL_SAMPLE_LIMIT)
  if (files.length === 0) return { ...b, detail: `源目录存在但没找到 ${exts.join('/')} 文件` }
  // 动态载入生产 parser —— 不做二次实现,避免检查器与适配器行为分叉
  // import 一律带 .ts:node --experimental-strip-types 要求,vitest 也接受
  const parsers: Record<string, (fp: string, text: string) => Promise<unknown>> = {
    claude: async (fp, text) => {
      const m = await import('../src/plugins/capture-claudecode/claude-parser.ts')
      return m.parseClaudeJsonl(fp, text, c.agentType as never)
    },
    codex: async (fp, text) => {
      const m = await import('../src/plugins/capture-codex/codex-parser.ts')
      return m.parseCodexRollout(fp, text)
    },
    qwen: async (fp, text) => {
      const m = await import('../src/plugins/capture-qwencode/qwencode-parser.ts')
      return m.parseQwenJsonl(fp, text)
    },
    kimi: async (_fp, text) => {
      const m = await import('../src/plugins/capture-kimicli/kimicli-parser.ts')
      return m.parseKimiContext(text)
    },
    workbuddy: async (fp, text) => {
      const m = await import('../src/plugins/capture-workbuddy/workbuddy-parser.ts')
      return m.parseWorkbuddyJsonl(fp, text)
    },
    qoder: async (fp) => {
      const m = await import('../src/plugins/capture-qoder/index.ts')
      return m.parseQoderSession(fp)
    },
    droid: async (fp) => {
      const m = await import('../src/plugins/capture-droid/droid-parser.ts')
      return m.parseDroidSession(fp)
    },
    pi: async (fp) => {
      const m = await import('../src/plugins/_lib/pi-jsonl.ts')
      return m.parsePiSessionFile(fp, 'pi')
    },
    grok: async (fp) => {
      const m = await import('../src/plugins/capture-grok/grok-parser.ts')
      return m.parseGrokSessionDir(path.dirname(fp))
    },
    minimax: async (fp) => {
      const m = await import('../src/plugins/capture-minimax/minimax-parser.ts')
      return m.parseMinimaxSessionDir(path.dirname(fp))
    },
    copilot: async (fp) => {
      const m = await import('../src/plugins/capture-copilot/copilot-parser.ts')
      return m.parseCopilotSessionDir(path.dirname(fp))
    },
    antigravity: async (fp) => {
      const m = await import('../src/plugins/capture-antigravity/antigravity-parser.ts')
      // fp = <root>/brain/<id>/.system_generated/logs/transcript[_full].jsonl
      return m.parseAntigravitySessionDir(path.dirname(path.dirname(path.dirname(fp))))
    },
    dsh: async (fp) => {
      const m = await import('../src/plugins/capture-dsh/dsh-parser.ts')
      const text = m.decodeDshFile(fp)
      if (text === null) throw new Error(`无法解码会话日志:${path.basename(fp)}`)
      const parsed = m.parseDshSession(fp, text)
      if (parsed) return parsed
      // 解析不出会话时要区分**按设计跳过**与**读不懂**:
      //   子 agent 碎片(delegationDepth>0)/ 没有真人提示的空会话 → 正常,不算漂移
      //   没有会话头 → 格式真的变了
      const why = m.classifyDshText(text)
      if (why === 'subagent' || why === 'empty') return null
      throw new Error(`缺少会话头或结构不符(${why}):${path.basename(fp)}`)
    }
  }

  const load = parsers[exp.parser]
  if (!load) return { ...b, verdict: 'checker_error', detail: `未注册的 parser: ${exp.parser}` }

  // 解析器对「合法的空结果」返回 null/[] 是正常状态,不是漂移:
  //   - dsh 的子 agent 会话(delegationDepth>0)与空会话按设计跳过
  //   - 一个 sessions 根下可能有成百个独立会话文件,其中一部分必然是空的/子会话
  // 所以必须**试多个文件**,且「全部样本都被解析器按设计跳过」要算通过。
  // 只看第一个文件会让判定取决于目录遍历顺序(实测 a-child/z-parent 红、
  // a-parent/z-child 绿),那是检查器的 bug 伪装成上游问题。
  let lastError: unknown = null
  let legitSkips = 0
  for (const file of files) {
    try {
      const text = fs.readFileSync(file, 'utf-8')
      const parsed = await load(file, text)
      const got = Array.isArray(parsed) ? parsed.length : parsed ? 1 : 0
      if (got > 0) {
        const sampled = files.length > 1 ? `(${files.length} 个样本中首个可解析)` : ''
        return { ...b, verdict: 'ok', detail: `解析 ${path.basename(file)} → ${got} 条${sampled}` }
      }
      // 解析器明确返回空 = 该样本按设计没有可采内容(子 agent / 空会话)
      legitSkips += 1
    } catch (e) {
      lastError = e
      const msg = e instanceof Error ? e.message : String(e)
      // 加载/编译类故障是检查器自身问题,立刻上报,不要被后续样本掩盖
      if (/Cannot find module|ERR_MODULE_NOT_FOUND|is not exported|SyntaxError/.test(msg)) {
        return {
          ...b,
          verdict: 'checker_error',
          detail: `检查器自身故障(非上游问题):${msg.slice(0, 140)}`
        }
      }
    }
  }

  if (lastError !== null) {
    const msg = lastError instanceof Error ? lastError.message : String(lastError)
    return { ...b, verdict: 'drift', detail: `parser 抛错: ${msg.slice(0, 160)}` }
  }
  // 全部样本都被解析器**按设计跳过** → 格式没变,只是这个根里暂时没有可采会话。
  // 判成 drift 会让一个健康的安装每次跑都变红,白触发一次适配发版。
  if (legitSkips === files.length && files.length > 0) {
    return {
      ...b,
      verdict: 'ok',
      detail: `${files.length} 个样本均按设计跳过(子 agent / 空会话),格式可读`
    }
  }
  return {
    ...b,
    verdict: 'drift',
    detail: `${files.length} 个样本文件全部解析为 0 条 —— 格式可能已变`
  }
}

/**
 * JSON 形态的源(gemini)。2026-11-06 之前这里是**空检查** —— 无条件 return ok,
 * 详情却写着「逐条 parseGeminiHistory」:本机 ~/.gemini 连 history 目录都没有,
 * 探针照样报 🟢(用户当场质问「探针检查的是存储结构,和登不登录没关系吧」)。
 * 一个永远返回 ok 的检查器等于没有检查器,改成真的调生产 parser:
 *
 *   - 有会话文件且解析出消息         → ok(报出文件名与条数)
 *   - 文件自称会话(顶层有 messages/history 数组)却解析出 0 条 → **drift**
 *     (这正是"上游改了消息形状"的形态,与 jsonl 源同一判据)
 *   - 一个会话文件都没有(只有 oauth_creds/settings 之类) → absent
 *     ("源目录在,但没有会话数据"——不是故障,也不能算验证通过)
 *
 * 注意:**登录与否从不参与判定**。检查只读磁盘文件;登录只影响"能不能产生新数据",
 * 那是探针侧的新鲜度降级(tools/upstream-watch/nas-freshness.mjs)负责的事。
 */
async function checkJson(c: AgentContract, root: string): Promise<CheckResult> {
  const b = base(c, root)
  if (c.source.kind !== 'json') return b

  // 按台账的 `json.entry` 选解析器 —— 以前这里写死 gemini,cline 的
  // <id>.messages.json(顶层也有 messages 数组、条目形状不同)会被判成漂移假红。
  const entry = c.source.json.entry
  let files: string[]
  let parse: (file: string) => { messages?: unknown[] } | null
  try {
    if (entry === 'messages') {
      // Cline:<sessions>/<id>/<id>.messages.json,目录级解析后取主会话
      const m = await import('../src/plugins/capture-cline/cline-parser.ts')
      files = findMany(root, ['.messages.json'], 8)
      parse = (file) =>
        m.parseClineSessionDir(path.dirname(file)).find((s) => !s.isSubagent) ?? null
    } else {
      // Gemini(默认):history 形状,文件级解析
      const m = await import('../src/plugins/capture-gemini/gemini-parser.ts')
      files = m.findGeminiFiles(root)
      parse = (file) => {
        let json: unknown
        try {
          json = JSON.parse(fs.readFileSync(file, 'utf-8'))
        } catch {
          return null
        }
        return m.parseGeminiHistory(path.basename(file), json)
      }
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return { ...b, verdict: 'checker_error', detail: `检查器自身故障(非上游问题):${msg.slice(0, 140)}` }
  }

  if (files.length === 0) {
    return { ...b, verdict: 'absent', detail: '源目录存在但没有 JSON 文件(尚未产生会话)' }
  }

  // 与 dsh 分支同款:多试几个样本,别让结论取决于目录遍历顺序
  const sample = files.slice(0, 8)
  let parsedOk: { file: string; n: number } | null = null
  const suspicious: string[] = []
  let readError: string | null = null

  for (const f of sample) {
    let got: { messages?: unknown[] } | null
    try {
      got = parse(f)
    } catch (e) {
      readError = `${path.basename(f)}: ${(e as Error).message.slice(0, 80)}`
      continue
    }
    const n = got?.messages?.length ?? 0
    if (n > 0) {
      parsedOk = { file: path.basename(f), n }
      break
    }
    // 「有 messages/history 却解析出 0 条」只在 gemini 形状下才可疑;
    // cline 的空会话/只有 manifest 是正常状态。
    if (entry !== 'messages') {
      try {
        const obj = JSON.parse(fs.readFileSync(f, 'utf-8')) as Record<string, unknown> | null
        if (obj && (Array.isArray(obj.messages) || Array.isArray(obj.history))) suspicious.push(path.basename(f))
      } catch {
        /* 读不出就不算可疑 */
      }
    }
  }

  if (parsedOk) {
    return { ...b, verdict: 'ok', detail: `解析 ${parsedOk.file} → ${parsedOk.n} 条消息` }
  }
  if (suspicious.length) {
    return {
      ...b,
      verdict: 'drift',
      detail: `${suspicious.length} 个会话文件有 messages/history 却解析出 0 条 —— 消息形状可能已变(样本:${suspicious[0]})`
    }
  }
  // 有 JSON 但都不是会话(oauth_creds/settings/空会话等):未验证,不是故障
  return {
    ...b,
    verdict: 'absent',
    detail: `只找到非会话 JSON(${sample.length} 个样本),没有会话数据${readError ? `;首个读取错误: ${readError}` : ''}`
  }
}

export async function checkOne(c: AgentContract): Promise<CheckResult> {
  const resolved = await resolveRoot(c)
  // 解析器崩了 → 检查器故障,绝不能报成「本机未装」。
  // 「用户没装」和「我们没测出来」在看板上是两行不同的黄字,处置方式也相反。
  if (resolved.error) {
    return {
      ...base(c, c.localRoots.map((r) => (typeof r === 'string' ? r : `<${r.resolver}>`)).join(' | ')),
      verdict: 'checker_error',
      detail: resolved.error,
      notes: c.notes
    }
  }
  if (!resolved.path) {
    return {
      ...base(c, c.localRoots.map((r) => (typeof r === 'string' ? r : `<${r.resolver}>`)).join(' | ')),
      verdict: c.monitor === 'blackbox_only' ? 'blackbox_only' : 'absent',
      detail: '本机未检测到源(探测已正常执行,不是故障)',
      notes: c.notes
    }
  }
  const r =
    c.source.kind === 'sqlite'
      ? checkSqlite(c, resolved.path)
      : c.source.kind === 'jsonl'
        ? await checkJsonl(c, resolved.path)
        : await checkJson(c, resolved.path)
  return { ...r, notes: c.notes }
}

export async function runChecks(only?: string[]): Promise<CheckResult[]> {
  const targets = only?.length ? AGENTS.filter((a) => only.includes(a.id)) : AGENTS
  const out: CheckResult[] = []
  for (const c of targets) out.push(await checkOne(c))
  return out
}

const ICON: Record<Verdict, string> = {
  ok: '🟢',
  drift: '🔴',
  checker_error: '🟣',
  absent: '🟡',
  blackbox_only: '⚪',
  stale: '🟠'
}

export function render(results: CheckResult[]): string {
  const L: string[] = []
  L.push('', '=== 上游契约黑盒检查 ===', '')
  for (const r of results) {
    L.push(`${ICON[r.verdict]} ${r.id.padEnd(12)} ${r.name}  [${r.monitor}]`)
    L.push(`     源   : ${r.source}`)
    L.push(`     结果 : ${r.detail}`)
    if (r.missingTables?.length) L.push(`     缺表 : ${r.missingTables.join(', ')}`)
    if (r.missingColumns) {
      for (const [t, ms] of Object.entries(r.missingColumns)) L.push(`     缺列 : ${t} → ${ms.join(', ')}`)
    }
    if (r.notes) L.push(`     备注 : ${r.notes}`)
    L.push('')
  }
  const drift = results.filter((r) => r.verdict === 'drift')
  const broken = results.filter((r) => r.verdict === 'checker_error')
  const ok = results.filter((r) => r.verdict === 'ok')
  const stale = results.filter((r) => r.verdict === 'stale')
  const skip = results.filter((r) => r.verdict === 'absent' || r.verdict === 'blackbox_only')
  L.push(
    `汇总: 🟢 ${ok.length} 正常 · 🔴 ${drift.length} 漂移 · 🟣 ${broken.length} 检查器故障` +
      (stale.length ? ` · 🟠 ${stale.length} 数据过期` : '') +
      ` · 🟡⚪ ${skip.length} 未验证`
  )
  if (stale.length) {
    L.push('', `🟠 ${stale.length} 家的数据早于当前版本,本次不作为验证结论:`)
    for (const r of stale) L.push(`   - ${r.id}: ${r.detail}`)
  }
  if (drift.length) {
    L.push('', `⚠ ${drift.length} 家疑似格式漂移,需适配后发版:`)
    for (const r of drift) L.push(`   - ${r.id}: ${r.detail}`)
  }
  if (broken.length) {
    L.push('', `🟣 检查器自身有 ${broken.length} 处故障(**这不是上游问题**,先修检查器):`)
    for (const r of broken) L.push(`   - ${r.id}: ${r.detail}`)
  }
  L.push('')
  return L.join('\n')
}

/**
 * CLI 入口(Node ≥22):`node --experimental-strip-types upstream/check.ts [agentId...]`
 * 加 --json 输出机器可读,供本机探针消费。
 * 保留这个入口而不是让探针走 vitest —— 探针是日常工具,不该依赖测试运行器。
 */
const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop() ?? '')
if (isMain) {
  const argv = process.argv.slice(2)
  const asJson = argv.includes('--json')
  const only = argv.filter((a) => !a.startsWith('--'))
  const results = await runChecks(only.length ? only : undefined)
  if (asJson) {
    console.log(JSON.stringify({ checkedAt: new Date().toISOString(), results }))
  } else {
    console.log(render(results))
  }
  // 退出码:drift=1 需处理;checker_error=2 是工具自身问题,要在 CI 里区分对待
  process.exit(results.some((r) => r.verdict === 'drift') ? 1 : results.some((r) => r.verdict === 'checker_error') ? 2 : 0)
}
