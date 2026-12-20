/**
 * 上游监控看板服务 —— 零依赖,Node 18+。
 *
 * 部署:阿里云 Linux,只需 node,无需编译、无 native 依赖。
 *   node server.mjs
 *
 * 环境变量:
 *   PORT          端口,默认 8788
 *   AUTH_TOKEN    必填(设了才开鉴权;未设时仅监听 127.0.0.1 供本地反代)
 *   GITHUB_TOKEN  可选,提高 API 限流额度
 *   LLM_API_KEY   可选,启用 LLM 增强(失败自动降级)
 *   LEDGER_PATH   台账 JSON 路径,默认 ../upstream/ledger.json
 *   REFRESH_HOURS 定时抓取间隔,默认 24(用户定的「一天一次」)
 *
 * 状态持久化到 state.json(零依赖,原子写)。
 */
import http from 'node:http'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { fetchUpstream } from './fetch.mjs'
import { evaluate, llmEnhance } from './evaluate.mjs'
import { summarize } from './summarize.mjs'
import { ledgerFingerprint } from './fingerprint.mjs'
import { mapLimit } from './map-limit.mjs'
import { mergeProbes, computeSourcesAgreement } from './merge-probes.mjs'
import { probeHealthView } from './probe-health.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
// STATE 可用环境变量覆盖,默认仍在 service 目录里。
// 可覆盖不是为了部署方便(生产一直用默认),而是**为了能被测试**:
// 冒烟测试要真起一个服务,若状态文件写死在仓库里,跑一次测试就会污染
// 开发机上的 state.json —— 而那正是"测试动了真实数据"最容易被忽略的一种。
const STATE = process.env.STATE_PATH ?? path.join(HERE, 'state.json')
const LEDGER = process.env.LEDGER_PATH ?? path.join(HERE, '..', '..', 'upstream', 'ledger.json')
const PORT = Number(process.env.PORT ?? 8788)
const REFRESH_HOURS = Number(process.env.REFRESH_HOURS ?? 24)
const TOKEN = process.env.AUTH_TOKEN ?? ''

let state = {
  results: [],
  // probe = 多源合并后的看板视图(结构不变,下游 summarize/UI 无感知);
  // probeSources = 各来源('dev'/'nas'/…)最后一次上报的原样存档。
  // 合并规则与"为什么不能单槽位"见 merge-probes.mjs 头注释。
  probe: null,
  probeSources: {},
  summary: null,
  lastRunAt: null,
  running: false,
  error: null
}

/**
 * 本机(云端)这份台账的契约指纹。
 *
 * 白盒在这里算,黑盒在开发机算,两边指纹一比就知道**是否在用同一套适配契约**。
 * 不一致的后果不是"数据脏了",而是「漂移」结论可能只是台账版本差 —— 而这个
 * 判断会直接触发一次发版,是整个工具最不该出错的一处。
 * 每次现算而不是缓存:台账可能被 `git pull` 换掉,缓存会让指纹变成谎言。
 */
function currentLedgerHash() {
  try {
    return ledgerFingerprint(JSON.parse(fs.readFileSync(LEDGER, 'utf-8')))
  } catch {
    return null
  }
}

/** 所有非空探针源上报的指纹 vs 本机指纹:任一活跃源不一致即报 mismatch。 */
function ledgerAgreement() {
  return computeSourcesAgreement(currentLedgerHash(), state.probeSources, state.probe?.ledgerHash ?? null)
}

function loadLedger() {
  const raw = JSON.parse(fs.readFileSync(LEDGER, 'utf-8'))
  return { agents: raw.agents ?? [], riskKeywords: raw.riskKeywords ?? [] }
}

/**
 * 台账 rules 字段 → 看板渲染视图(id → {project,user,evidence,note})。
 * 「该 agent 认哪个使用规则文件」现在也是契约的一部分 —— 哪家改了规则文件的
 * 约定(比如不再读 AGENTS.md),金丝雀复测后这里跟着变,看板上直接可见。
 */
function rulesView() {
  try {
    const { agents } = loadLedger()
    const map = {}
    for (const a of agents) {
      if (!a.rules) continue
      map[a.id] = {
        project: a.rules.project ?? [],
        user: a.rules.user ?? [],
        evidence: a.rules.evidence ?? '',
        note: a.rules.note ?? ''
      }
    }
    return map
  } catch {
    return {}
  }
}

/**
 * 只把**需要跨重启保留**的字段写盘。
 *
 * `running` 是纯内存的瞬时标志,绝不能落盘 —— 它一旦被写进 state.json,
 * 就会在下次启动时被 loadState() 读回来,于是启动那轮 runOnce() 判定
 * "已经在跑了" 直接返回,此后**永远不会再抓一次**。
 * 症状极其隐蔽:服务 online、接口返 200、页面照常显示,只是数据永远停在那一刻。
 * 实测踩过:模拟"抓取途中进程被杀"(即每次部署都会发生)→ 重启后刷新 9ms 秒回旧数据,
 * 且再也刷不动。写盘与读盘两侧都做了防护,任何一侧被改动也不至于锁死。
 */
const TRANSIENT = new Set(['running'])

function loadState() {
  try {
    if (fs.existsSync(STATE)) {
      const saved = JSON.parse(fs.readFileSync(STATE, 'utf-8'))
      state = { ...state, ...saved }
    }
  } catch {
    /* 损坏则用默认值,下次刷新覆盖 */
  }
  // 读盘侧兜底:无论文件里写了什么,running 一律从 false 起步
  state.running = false
  // 旧版 state.json 只有单槽 probe(那时探针只有开发机一个来源)。
  // 收养为 dev 源,否则升级后第一次合并会把已有黑盒数据当成无源丢掉。
  if (state.probe && !state.probeSources?.dev) {
    state.probeSources = { dev: state.probe }
  }
  state.probeSources ??= {}
  const merged = mergeProbes(state.probeSources)
  if (merged) state.probe = merged
}

// 原子写:先写临时文件再 rename,避免进程被杀时留下半截 JSON
function saveState() {
  const persist = {}
  for (const [k, v] of Object.entries(state)) if (!TRANSIENT.has(k)) persist[k] = v
  const tmp = `${STATE}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(persist, null, 2), 'utf-8')
  fs.renameSync(tmp, STATE)
}

/**
 * 重算总体摘要。任何改变了 results / probe 的路径都必须走这里,否则置顶面板会
 * 停在上一次计算的结果上,和它正下方的新数据自相矛盾。
 * 永远不抛 —— 摘要坏了也不能影响上报本身的成功与否。
 */
async function recomputeSummary() {
  try {
    state.summary = await summarize(state.results, state.probe, ledgerAgreement())
  } catch (e) {
    state.summary = {
      ...(state.summary ?? {}),
      error: `摘要重算失败:${e?.message ?? e}`
    }
  }
}

/**
 * 排队重算摘要并落盘,**不阻塞调用方**。
 *
 * 为什么要排队而不是直接 `void recomputeSummary()`:
 * recomputeSummary 与 saveState 都会写同一个 state.json。两个请求同时到达
 * (比如探针上报撞上「立即刷新」)就会各自算一次,然后各写一次盘 —— 后写的
 * 可能带着**上一轮**的 summary 覆盖掉新数据。那种丢失不会报错,只会让面板
 * 停在旧结论上,而探针明明刚报上来。串行化把这种丢失变成不可能。
 */
let summaryQueue = Promise.resolve()
function refreshSummarySoon() {
  // `.catch` 不是可选的:summaryQueue 一旦 reject,后续所有 `.then` 都挂在
  // 一个已 reject 的 promise 上,**再也不会执行** —— 摘要就此永久冻结,
  // 而面板看起来只是"数据有点旧",不报任何错。
  // 这与之前 `running` 被写进 state.json 导致服务永久锁死是同一族:
  // 一个瞬时故障变成永久失效,而且症状不像故障。
  summaryQueue = summaryQueue
    .then(async () => {
      await recomputeSummary()
      saveState()
    })
    .catch((e) => {
      console.error('摘要重算落盘失败(后续重算仍会继续):', e?.message ?? e)
    })
  return summaryQueue
}

async function runOnce() {
  if (state.running) return
  state.running = true
  state.error = null
  try {
    const { agents } = loadLedger()

    // 单项失败**不中止整轮**:12 家里挂 1 家不该让另外 11 家从面板上消失。
    // 但失败必须可见 —— 收进 failed 列表,最后写进 state.error。
    // 否则就是"看起来有结论,其实缺了几家",而缺的偏偏是出问题的那几家。
    const failed = []
    const note = (stage) => (e, _agent, i) => {
      failed.push(`${stage} 第${i + 1}家(${agents[i]?.id ?? '?'}):${e?.message ?? e}`)
    }

    // ── 并发是有依据的,不是"感觉慢" ──
    // 实测一轮刷新的时间构成(2026-10-05,MiMo):
    //   12 次串行 GitHub 抓取   ≈ 15-25s
    //   3 次 llmEnhance(medium) ≈ 3 × 25s = 75s   ← 串行时
    //   1 次 summarize           ≈ 25s
    // 也就是 LLM 占了 120s 里的 100s。两段因此用不同的上限:
    //
    // 抓取 4 路:纯 GET,彼此无关,GitHub 配额本来就在 5000/小时(GITHUB_TOKEN)。
    // LLM 只给 2 路:一轮实际只有 3 家需要调用(llmEnhance 对非 medium/high 直接返回),
    // 2 路把它们从 3 轮压到 2 轮。**不上更高的并发**是因为撞服务商限流的表现
    // 是零散的 llmError,面板上看起来像"LLM 判断不出影响",很容易被当成结论忽略。
    // 这是本项目最在意的一类故障:看起来有结论,其实那个结论是缺失造成的。
    const upstreams = await mapLimit(agents, 4, (a) => fetchUpstream(a), note('抓取'))
    // 闭源 agent 的结论只能来自用户手动粘贴的 changelog;定时抓取/重启过去会把
    // 它整体覆盖回 unknown,手动评估活不过 24 小时。手动结论优先于本轮抓取结果。
    const evaluateOne = (agent, upstream) => {
      const manual = state.manualNotes?.[agent.id]
      return manual?.notes
        ? evaluate(agent, { notes: manual.notes, version: manual.version ?? '手动提供', notesProvided: true })
        : evaluate(agent, upstream)
    }
    const out = await mapLimit(
      agents,
      2,
      async (agent, i) => llmEnhance(evaluateOne(agent, upstreams[i]), agent),
      note('评估')
    )
    // 评估失败的槽位没有结果,补一条占位,保证 results 与台账**逐项对齐** ——
    // 否则面板按下标渲染时会张冠李戴,比缺一家更糟。
    for (let i = 0; i < out.length; i++) {
      if (out[i] === undefined) out[i] = { agentId: agents[i].id, risk: 'unknown', failed: true }
    }
    state.results = out
    state.error = failed.length ? failed.join('; ') : null
    // 摘要**不在这里算** —— 统一走 refreshSummarySoon()。
    //
    // 原实现是 `state.summary = await summarize(out, state.probe, …)`,直接写、
    // 绕过队列;而探针触发的重算走队列。两条路径互不串行,于是探针撞上抓取时会这样:
    //   1. runOnce 算完摘要 → 写盘
    //   2. 期间探针到达 → 队列用**新**的黑盒数据算 → 写盘
    //   3. runOnce 的 finally 再写一次 → 把探针那份更新的覆盖回旧的
    // 结果:置顶面板说「黑盒尚未上报」,而黑盒数据就在它正下方。
    // **不报错、不掉线,只是两个互相矛盾的结论同屏显示** —— 而人只会读最上面那个。
    //
    // 删掉这次直接计算后,state.summary 在整个服务里只有一个写入者,这一整类竞态消失。
    // 顺带省掉一次重复的 LLM 调用(原先这里算一遍、队列里又算一遍)。
    // 代价:running 会一直 true 到摘要写完(原先摘要是在 finally 之前算的,差别不大),
    // 期间点「立即刷新」会拿到 409 —— 那是准确的,不是坏了。
    await refreshSummarySoon()
    state.lastRunAt = new Date().toISOString()
  } catch (e) {
    state.error = String(e?.message ?? e)
  } finally {
    state.running = false
    saveState()
  }
}

/** 定长比较:字符串 === 会在第一个不同字节短路,耗时随公共前缀长度变化 */
function safeEqual(a, b) {
  const ab = Buffer.from(String(a ?? ''))
  const bb = Buffer.from(String(b ?? ''))
  if (ab.length !== bb.length) return false
  return crypto.timingSafeEqual(ab, bb)
}

function auth(req, res, url) {
  if (!TOKEN) return true
  const h = req.headers.authorization ?? ''
  const q = url.searchParams.get('token') ?? ''
  if (safeEqual(h, `Bearer ${TOKEN}`) || safeEqual(q, TOKEN)) return true
  res.writeHead(401, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ error: 'unauthorized' }))
  return false
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(obj))
}

const MAX_BODY_BYTES = 512 * 1024

/** 读取 POST JSON 请求体,硬限 512KB 防打爆内存(超限回 413)。 */
function readBody(req, res, onBody) {
  let bytes = 0
  const chunks = []
  let tooLarge = false
  let done = false
  let killTimer = null
  const reply413 = (closeNow = false) => {
    if (done) return
    done = true
    if (killTimer) clearTimeout(killTimer)
    if (!res.headersSent) {
      res.writeHead(413, {
        'Content-Type': 'application/json; charset=utf-8',
        ...(closeNow ? { Connection: 'close' } : {})
      })
      res.end(JSON.stringify({ error: 'payload too large' }))
    }
    if (closeNow) {
      res.once('finish', () => setTimeout(() => { if (!req.destroyed) req.destroy() }, 50).unref())
    }
  }
  const markTooLarge = () => {
    if (tooLarge) return
    tooLarge = true
    chunks.length = 0
    killTimer = setTimeout(() => reply413(true), 2000)
    killTimer.unref?.()
  }
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    if (declared > MAX_BODY_BYTES * 8) {
      reply413(true)
      return
    }
    markTooLarge()
  }
  req.on('data', (c) => {
    bytes += c.length
    if (bytes > MAX_BODY_BYTES * 8) {
      reply413(true)
      if (!req.destroyed) req.destroy()
      return
    }
    if (tooLarge || bytes > MAX_BODY_BYTES) {
      markTooLarge()
      return
    }
    chunks.push(c)
  })
  req.on('end', () => {
    if (killTimer) clearTimeout(killTimer)
    if (done) return
    if (tooLarge) {
      reply413(false)
      return
    }
    done = true
    onBody(Buffer.concat(chunks).toString('utf-8'))
  })
  req.on('error', () => {
    if (killTimer) clearTimeout(killTimer)
    done = true
  })
}

/* ── /updates/*:electron-updater 更新源镜像 ────────────────────────────────
 * 0.7.5 起客户端默认从阿里云拉更新包(国内下 GitHub 资产太慢)。electron-updater
 * (generic provider)会取 /updates/latest.yml、latest-mac.yml、latest-linux.yml,
 * 再按 yml 里的文件名取同目录资产。
 *
 * 安全:文件名必须**命中当前 latest release 的资产清单**,不是开放代理;
 * 且只认 GET/HEAD。鉴权交给上面的 auth():nginx 的 location / 会给请求注入
 * Authorization,所以客户端不需要知道 token。
 */
const UPDATES_REPO = 'Logic647/MemorySQL'
const UPDATE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,150}$/
let updatesReleaseCache = { at: 0, release: null }

function ghHeaders(accept) {
  const h = { 'User-Agent': 'memorysql-updates', Accept: accept }
  if (process.env.GITHUB_TOKEN) h.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`
  return h
}

async function latestReleaseForUpdates() {
  if (updatesReleaseCache.release && Date.now() - updatesReleaseCache.at < 60_000) {
    return updatesReleaseCache.release
  }
  const res = await fetch(`https://api.github.com/repos/${UPDATES_REPO}/releases/latest`, {
    headers: ghHeaders('application/vnd.github+json')
  })
  if (!res.ok) throw new Error(`GitHub releases HTTP ${res.status}`)
  const rel = await res.json()
  updatesReleaseCache = { at: Date.now(), release: rel }
  return rel
}

async function serveUpdateAsset(req, res, name) {
  if (!UPDATE_NAME_RE.test(name)) return json(res, 400, { error: 'bad asset name' })
  let rel
  try {
    rel = await latestReleaseForUpdates()
  } catch (e) {
    return json(res, 502, { error: `上游获取失败: ${String(e?.message ?? e)}` })
  }
  const asset = (rel.assets ?? []).find((a) => a.name === name)
  if (!asset) return json(res, 404, { error: `latest release 里没有 ${name}` })
  // 头之后任何异常都不能冒泡成 unhandled rejection(见路由处的说明)
  res.on('error', () => {})

  const ac = new AbortController()
  res.on('close', () => {
    if (!res.writableEnded) ac.abort()
  })
  const headers = ghHeaders('application/octet-stream')
  if (req.headers.range) headers.Range = req.headers.range
  let upstream
  try {
    upstream = await fetch(asset.url, { headers, signal: ac.signal, redirect: 'follow' })
  } catch (e) {
    if (!res.headersSent) return json(res, 502, { error: `下载上游失败: ${String(e?.message ?? e)}` })
    return
  }
  if (!upstream.ok || !upstream.body) {
    if (!res.headersSent) return json(res, 502, { error: `下载上游 HTTP ${upstream.status}` })
    return
  }
  const out = {
    'Content-Type': name.endsWith('.yml') ? 'text/yaml; charset=utf-8' : asset.content_type || 'application/octet-stream',
    'Cache-Control': 'public, max-age=300',
    'X-Content-Type-Options': 'nosniff'
  }
  const len = upstream.headers.get('content-length')
  if (len) out['Content-Length'] = len
  const cr = upstream.headers.get('content-range')
  if (cr) out['Content-Range'] = cr
  if (upstream.headers.get('accept-ranges')) out['Accept-Ranges'] = 'bytes'
  if (req.method === 'HEAD') {
    res.writeHead(upstream.status, out).end()
    ac.abort()
    return
  }
  const { Readable } = await import('node:stream')
  if (!res.headersSent) res.writeHead(upstream.status, out)
  Readable.fromWeb(upstream.body)
    .on('error', () => res.destroy())
    .pipe(res)
}

const server = http.createServer((req, res) => {
  let url
  try {
    url = new URL(req.url, 'http://x')
  } catch {
    return json(res, 400, { error: 'bad url' })
  }
  if (!auth(req, res, url)) return

  if (url.pathname.startsWith('/updates/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'GET only' })
    // decodeURIComponent 对畸形百分号编码(如 %E0%A4%A)抛 URIError —— 这段在
    // 请求回调里同步执行,不接住就是 uncaughtException,**整个服务进程退出**。
    let name
    try {
      name = decodeURIComponent(url.pathname.slice('/updates/'.length))
    } catch {
      return json(res, 400, { error: 'bad asset name' })
    }
    // 客户端断流时 res.writeHead 可能抛错 → 异步函数 rejection;Node 15+ 默认
    // 未处理 rejection 会终止进程,所以必须显式兜住。
    serveUpdateAsset(req, res, name).catch((e) => {
      if (!res.headersSent) json(res, 500, { error: String(e?.message ?? e) })
      else res.destroy()
    })
    return
  }

  if (url.pathname === '/api/state') {
    // probeHealth 现算不落盘:age 随时间流逝,存进 state.json 的 age 会撒谎
    // (state 每次写盘都会把它带上,读回来就是旧时刻的"健康")。
    // rules 同理现读:台账可能被 git pull 换掉,缓存会让"该 agent 认哪个规则文件"过时。
    return json(res, 200, { ...state, probeHealth: probeHealthView(state.probeSources), rules: rulesView() })
  }

  /**
   * 本机黑盒探针上报。云端只有白盒(关键词粗筛,必然有误报),黑盒探测真实
   * 数据才是确定答案 —— 但它只能在有 agent 数据的机器上跑,所以由探针送上来。
   * 合并进 state.probe,看板据此显示双栏(白盒 / 黑盒)。
   */
  if (url.pathname === '/api/probe' && req.method === 'POST') {
    readBody(req, res, (body) => {
      try {
        const data = JSON.parse(body || '{}')
        if (!Array.isArray(data.results)) return json(res, 400, { error: 'bad payload' })
        // 来源标识:开发机探针旧版不传,按 dev;NAS 探针传 nas。
        // 未知来源也照收(将来第三台探测机不必改这里),限长防垃圾。
        const source =
          typeof data.source === 'string' && data.source.trim()
            ? data.source.trim().slice(0, 24)
            : 'dev'
        state.probeSources[source] = {
          checkedAt: data.checkedAt ?? new Date().toISOString(),
          // 探针带上的是**它那台机器**台账的指纹;没有这个字段(旧版探针)时为 null,
          // 面板会显示"未知"而不是"冲突" —— 见 compareFingerprints
          ledgerHash: typeof data.ledgerHash === 'string' ? data.ledgerHash : null,
          results: data.results.slice(0, 64) // 防御:别让人往 state 里灌垃圾
        }
        // 重新合成看板视图。某源回传空 results 时 mergeProbes 返回 null,
        // 此时保留旧视图 —— 空上报只存档,不把面板清空。
        state.probe = mergeProbes(state.probeSources) ?? state.probe
        // 探针到达后必须重算摘要 —— 但**回执不等它**。
        //
        // 原实现在 `recomputeSummary().finally()` 里回 200,于是每次上报都要等
        // summarizer 跑完一次 LLM。实测空 results 也要 26 秒,带 12 条更久;
        // nginx 的 proxy_read_timeout 是 30 秒,于是探针稳定吃到 **504**。
        // 而数据其实**已经存好了** —— 调用方只看到一个超时,合理地以为失败、
        // 于是重试、再超时。「失败要看起来像失败」在这里反过来了:
        // **成功看起来像失败**,而且从面板上看不出数据其实是好的。
        //
        // 所以顺序改成:先落盘、先回执,摘要随后自己追上。
        // 代价是那 26 秒内面板显示的是上一轮的结论,所以回执里明说
        // summary:'pending',不假装已经一致。
        saveState()
        json(res, 200, {
          ok: true,
          accepted: state.probeSources[source].results.length,
          source,
          summary: 'pending'
        })
        // 刻意不 await:探针方要的是「收下了」,不是「顺便帮我算完摘要」。
        // 串行化在 refreshSummarySoon 里,这里不阻塞响应。
        void refreshSummarySoon()
      } catch (e) {
        json(res, 400, { error: String(e?.message ?? e) })
      }
    })
    return
  }

  /**
   * 手动触发一轮抓取。
   *
   * 已在跑时必须回 **409** 而不是 200 + 旧状态 —— 旧实现直接 `return`,
   * 客户端拿到 200 和一份陈旧数据,页面看起来一切正常,用户以为自己刚刷新过。
   * 这正是本项目反复吃的"静默失败":**失败要看起来像失败。**
   */
  if (url.pathname === '/api/refresh' && req.method === 'POST') {
    if (state.running) {
      return json(res, 409, { error: '正在抓取中,请稍候再试', running: true, state })
    }
    // **立刻回执,抓取在后台跑。**
    //
    // 旧实现在 `runOnce().then(...)` 里回 200,而 runOnce 是**串行**遍历 12 家、
    // 每家都可能调一次 LLM —— 实测这一轮要几十秒到几分钟,稳稳超过 nginx 的
    // proxy_read_timeout。于是页面等来一个网关超时,显示「刷新失败」,
    // 而抓取其实完成了:又是一次**成功看起来像失败**,而且用户没有任何办法
    // 判断该不该再点一次(再点会撞上 409「已有抓取在进行」,更像坏了)。
    //
    // 改回 202 + 页面轮询 `running` 之后,这个请求的时长与抓取时长解耦,
    // 中间层掐断连接也不会让一次成功的抓取变成"失败"。
    // running 由 runOnce 自己维护(进入 true、finally 里 false),页面据此判断结束。
    void runOnce()
    return json(res, 202, { started: true })
  }

  // 闭源 agent:手动粘贴 changelog,让「无法评估」变成「可评估」
  if (url.pathname === '/api/manual' && req.method === 'POST') {
    readBody(req, res, (body) => {
      try {
        const { agentId, notes } = JSON.parse(body || '{}')
        const { agents } = loadLedger()
        const agent = agents.find((a) => a.id === agentId)
        if (!agent) return json(res, 400, { error: 'unknown agent' })
        const r = evaluate(agent, { notes, version: '手动提供', notesProvided: true })
        state.results = state.results.filter((x) => x.agentId !== agentId).concat(r)
        // 手动结论要单独存档:runOnce 下次定时抓取用它代替空 notes(否则又变回 unknown)
        state.manualNotes = state.manualNotes ?? {}
        state.manualNotes[agentId] = { notes: String(notes ?? ''), version: '手动提供', at: new Date().toISOString() }
        // 先落盘先回执,摘要走队列异步追(与 /api/probe 同一条教训:
        // 写端点的回执不得等 LLM,且 state.summary 只能有一个写入者)
        saveState()
        json(res, 200, { ok: true, agentId, accepted: true, summary: 'pending' })
        void refreshSummarySoon()
      } catch (e) {
        json(res, 400, { error: String(e?.message ?? e) })
      }
    })
    return
  }

  // 只允许 GET —— 曾因不检查 method,探针误 POST 到根路径时被当作正常请求
  // 返回 index.html + 200,探针据此误判「上报成功」。假成功比直接失败更糟。
  if ((url.pathname === '/' || url.pathname === '/index.html') && req.method === 'GET') {
    const html = fs.readFileSync(path.join(HERE, 'web', 'index.html'), 'utf-8')
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    return res.end(html)
  }

  // 黑盒探针中心(聚合平台):源心跳 + agent×源 判定矩阵 + 登录态面板。
  // 与主看板同一 token(统一登录),只允许 GET,理由同上。
  if ((url.pathname === '/probe' || url.pathname === '/probe.html') && req.method === 'GET') {
    const html = fs.readFileSync(path.join(HERE, 'web', 'probe.html'), 'utf-8')
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    return res.end(html)
  }

  res.writeHead(404)
  res.end('not found')
})

loadState()
server.listen(PORT, '127.0.0.1', () => {
  // 打**实际绑定的端口**,不是 PORT 变量。PORT=0(让系统分配)或将来做端口顺延时,
  // 打变量会输出一个谁也连不上的地址 —— 而日志看起来完全正常。
  const actual = server.address()?.port ?? PORT
  console.log(`上游监控看板 → http://127.0.0.1:${actual}`)
  console.log(`台账: ${LEDGER}`)
  console.log(`鉴权: ${TOKEN ? '已启用(Bearer / ?token=)' : '未设 AUTH_TOKEN(仅本机可访问)'}`)
})

// 启动即抓一次,之后按 REFRESH_HOURS 定时(用户定的一天一次)
void runOnce()
// setInterval 的延时是 32 位有符号毫秒,超过 2147483647 会被**静默截断成 1ms**
// (Node 只打一条 TimeoutOverflowWarning)—— 实测 REFRESH_HOURS=9999 会变成
// 每毫秒抓一次,把 GitHub 配额和自己的 CPU 一起烧光。夹到上限即可:
// 反正是"约等于永不",语义没丢。
const MAX_INTERVAL_MS = 2147483647
const intervalMs = Math.min(REFRESH_HOURS * 3600 * 1000, MAX_INTERVAL_MS)
if (REFRESH_HOURS * 3600 * 1000 > MAX_INTERVAL_MS) {
  console.warn(
    `REFRESH_HOURS=${REFRESH_HOURS} 超过 setInterval 上限,已夹到 ${Math.round(MAX_INTERVAL_MS / 3600000)} 小时`
  )
}
setInterval(() => void runOnce(), intervalMs).unref()
