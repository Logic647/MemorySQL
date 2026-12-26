/**
 * NAS 黑盒探针 —— 在常驻 NAS(Ubuntu)上看守闭源/开发机未装的 agent
 * ============================================================================
 * 背景:闭源 agent(qoder/codebuddy)无任何公开 changelog,开发机又没装,
 * 黑盒检查只能报 ⚪「仅黑盒」—— 等于无人看守。本脚本把它们(以及三家
 * 开发机未装的开源 CLI:qwencode/kimicli/gemini)装到 NAS 上,每天:
 *
 *     逐家探测版本 → 有更新就升级并跑一个最小会话(逼出新格式的数据)
 *   → 跑 upstream/check.ts 黑盒 → 新鲜度降级(见 nas-freshness.mjs)
 *   → 上报云端(source:'nas',与开发机探针按 agent 合并,互不覆盖)
 *
 * 两个与 scripts/upstream-probe.mjs(开发机)的关键区别:
 *   - 多了「升级 + 产生新会话」步骤。没有新会话,检查到的只是旧格式 ——
 *     agent 升级本身不会触发任何检测,格式变更只在该版本实际写数据时暴露
 *   - 本地报告写 NAS_REPORT_DIR(仓库外),保持 clone 干净,git pull 不因
 *     脏工作区失败
 *
 * 隐私铁律不变:只上传 verdict / 版本号 / mtime,不读也不传任何会话内容。
 *
 * 用法(NAS,Node ≥22.6):
 *   node scripts/nas-probe.mjs              # 完整流程,crontab 用这个
 *   node scripts/nas-probe.mjs --dry-run    # 不上报、不写报告,其余照跑
 *   node scripts/nas-probe.mjs --skip-update # 跳过升级/会话,只检查+上报(调试用)
 *   PROBE_ENDPOINT=https://watch.logic-yjb.top PROBE_TOKEN=xxx node scripts/nas-probe.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ledgerFingerprint } from '../tools/upstream-watch/fingerprint.mjs'
import { shouldRetryUpload, uploadBackoffMs } from '../tools/upstream-watch/retry.mjs'
import { applyFreshness, scanLatestMtime } from '../tools/upstream-watch/nas-freshness.mjs'
import { NAS_AGENTS, decideUpgrade, normalizeVersion, shouldRunSession } from './nas-targets.mjs'
import { runStep } from './nas-run-step.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..')
const HOME = os.homedir()
const NAS_STATE_DIR = process.env.NAS_PROBE_STATE_DIR ?? path.join(HOME, '.memorysql-nas')
const NAS_STATE = path.join(NAS_STATE_DIR, 'versions.json')
const REPORTS = process.env.NAS_REPORT_DIR ?? path.join(HOME, 'memorysql-nas-reports')
const LEDGER = path.join(REPO, 'upstream', 'ledger.json')

const argv = process.argv.slice(2)
const dryRun = argv.includes('--dry-run')
const skipUpdate = argv.includes('--skip-update')
const endpoint = process.env.PROBE_ENDPOINT ?? ''
const token = process.env.PROBE_TOKEN ?? ''

function log(...a) {
  console.log(`[nas-probe] ${a.join(' ')}`)
}

// 同 dev 探针:TS 检查器要 node ≥22.6(strip-types),提前给明确提示
{
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major < 22 || (major === 22 && minor < 6)) {
    console.error(
      `[nas-probe] 需要 Node ≥22.6(当前 ${process.versions.node})。` +
        `NAS 上用 NodeSource 装 Node 22 LTS(见 tools/upstream-watch/DEPLOY.md)。`
    )
    process.exit(2)
  }
}

// 看守表在 scripts/nas-targets.mjs(与面板共用一份,避免两边漂移)。

function firstLine(s) {
  return String(s ?? '').split('\n')[0].trim().slice(0, 80)
}

function loadNasState() {
  try {
    return JSON.parse(fs.readFileSync(NAS_STATE, 'utf-8'))
  } catch {
    return { versions: {}, lastRunAt: null, lastError: null }
  }
}

function saveNasState(st) {
  fs.mkdirSync(NAS_STATE_DIR, { recursive: true })
  const tmp = `${NAS_STATE}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(st, null, 2), 'utf-8')
  fs.renameSync(tmp, NAS_STATE)
}
/** 台账 → 每 agent 的数据根。被赞助的 agent 必须在台账里,否则跳过并记录 */
function dataRootsFromLedger() {
  const raw = JSON.parse(fs.readFileSync(LEDGER, 'utf-8'))
  const byId = new Map((raw.agents ?? []).map((a) => [a.id, a]))
  const roots = {}
  for (const a of NAS_AGENTS) {
    const entry = byId.get(a.id)
    if (!entry) {
      log(`⚠ 台账里没有 ${a.id},跳过(台账与 NAS_AGENTS 失同步?)`)
      continue
    }
    roots[a.id] = (entry.localRoots ?? []).filter((r) => typeof r === 'string')
  }
  return roots
}

/**
 * 步骤一:逐家「探测版本 → 问上游有没有新版 → 升级 → 逼会话」。
 * 升级与否由 decideUpgrade 决定(nas-targets.mjs):npm 类先 `npm view` 比远端,
 * 二进制安装器类按周期强制重装。跑不跑会话由 shouldRunSession 决定:本轮装过,
 * 或当前版本还没有自己的数据。单家任何失败都不中断其他家,失败进 sponsored[id]
 * 的 error 字段,由 applyFreshness 把对应的 🟢 降级成 🟠(宁可黄也不假绿)。
 *
 * ⚠ 版本水位**逐家落盘**,不等整轮结束:一轮可能跑一小时以上(omp 的 300MB
 * 安装器 NAS 实测 40 分钟),中途被单元超时/人工 stop 打断时,已跑完的几家不能
 * 白跑 —— 不落盘的话 versions.json 还是旧的,第二天安装器类又判「距上次升级
 * 满 7 天」再强制重装,天天如此,上报永远走不到最后一步。dry-run 不写盘。
 */
function updateAndSession(ledgerRoots, nasState) {
  const sponsored = {}
  for (const a of NAS_AGENTS) {
    if (!ledgerRoots[a.id]) continue
    const fact = processAgent(a, ledgerRoots[a.id], nasState.versions?.[a.id])
    sponsored[a.id] = fact
    nasState.versions ??= {}
    // 版本探测失败且重装也没恢复时 fact 里是 null/null —— 不能把上一轮的水位
    // 覆盖掉:decideUpgrade 的 prevUpdatedAt 变 null 后 ageDays=Infinity,
    // 安装器类下一轮就判「满 7 天」强制重装(omp 一次 300MB / 40 分钟)。
    const prev = nasState.versions[a.id]
    if (fact.version != null || fact.updatedAt != null) {
      nasState.versions[a.id] = {
        version: fact.version ?? prev?.version ?? null,
        updatedAt: fact.updatedAt ?? prev?.updatedAt ?? null
      }
    }
    if (!dryRun) saveNasState({ ...nasState, lastError: null })
  }
  return sponsored
}

/**
 * 单家处理。返回运行时事实(applyFreshness / 报告 / 面板的输入),任何失败都不抛。
 */
function processAgent(a, root, prev) {
  const fact = { version: null, updatedAt: null, dataAt: null, versionError: null, sessionError: null, sessionRan: false }
  const timeout = a.updateTimeoutMs ?? 300_000
  const runSession = (why) => {
    fact.sessionRan = true
    log(`${a.id}: ${why},跑最小会话逼新格式…`)
    const sess = runStep(a.sessionCmd, 180_000, a.sessionEnv ?? null)
    if (!sess.ok) {
      fact.sessionError = sess.out
      log(`⚠ ${a.id}: 最小会话失败(${sess.out})—— 若是登录过期,需人工重新登录`)
    }
  }

  const v1 = runStep(a.versionCmd, 20_000)
  let version = v1.ok ? firstLine(v1.out) : null

  if (skipUpdate) {
    // 调试路径:沿用持久化的版本元数据,不升级不跑会话
    fact.version = version ?? prev?.version ?? null
    fact.updatedAt = prev?.updatedAt ?? null
    fact.dataAt = scanLatestMtime(root, HOME)
    return fact
  }

  // 本轮跑过 updateCmd 的时刻(重装恢复 / 升级);没跑过就是 null
  let installedAt = null

  // 版本探测失败不直接放弃:可能 CLI 坏了/被卸了,试着装回来
  if (!v1.ok) {
    const fix = runStep(a.updateCmd, timeout)
    const v2 = runStep(a.versionCmd, 20_000)
    if (v2.ok) {
      version = firstLine(v2.out)
      installedAt = new Date().toISOString()
      log(`${a.id}: 版本探测失败后重装恢复 → ${version}`)
    } else {
      fact.versionError = v1.out
      log(`⚠ ${a.id}: 版本探测失败(${v1.out}),重装也未恢复(${fix.out})`)
      fact.dataAt = scanLatestMtime(root, HOME)
      return fact
    }
  }

  // 先问上游再决定装不装(decideUpgrade)。旧实现只比较「当前版本 vs 上次
  // 记录」—— 可探针自己从不升级,当前版本永远不变,等于从不升级:11-22 到
  // 12-05 这 11 家一次没升过,「0 漂移」验的全是旧格式。
  let remote = null
  if (a.latestCmd) {
    const r = runStep(a.latestCmd, 60_000)
    if (r.ok) remote = firstLine(r.out)
    else log(`⚠ ${a.id}: 远端版本探测失败(${r.out}),退回按周期强制升级`)
  }
  const { upgrade, reason } = decideUpgrade({
    current: version,
    remote,
    // 重装恢复也算本轮升过:安装器类不能再按旧水位强制重装第二遍(omp 一遍 40 分钟)
    prevUpdatedAt: installedAt ?? prev?.updatedAt,
    forceUpgradeDays: a.forceUpgradeDays
  })

  fact.version = version
  if (upgrade) {
    const upd = runStep(a.updateCmd, timeout)
    if (!upd.ok) {
      // 装的还是旧版本:水位不动,明天接着试(安装器类按周期、npm 类按远端版本)
      fact.updatedAt = prev?.updatedAt ?? null
      fact.versionError = `升级失败: ${upd.out}`
      log(`⚠ ${a.id}: 升级失败(${upd.out})`)
      fact.dataAt = scanLatestMtime(root, HOME)
      return fact
    }
    const v2 = runStep(a.versionCmd, 20_000)
    fact.version = v2.ok ? firstLine(v2.out) : version
    installedAt = new Date().toISOString()
  }

  const dataBefore = scanLatestMtime(root, HOME)
  // 重装恢复之前装的是什么版本无从得知,拿上次记录的比
  const before = v1.ok ? version : prev?.version
  const versionChanged = normalizeVersion(fact.version) !== normalizeVersion(before)
  const installed = Boolean(installedAt)
  if (shouldRunSession({ installed, versionChanged, dataAt: dataBefore, updatedAt: prev?.updatedAt })) {
    // 版本没变还跑会话只有两种原因,日志里要分清(数据新不新与「装过」无关)
    const why = versionChanged
      ? `${before ?? '?'} → ${fact.version}(${v1.ok ? reason : '重装恢复'})`
      : installed
        ? `重装后仍是 ${fact.version}(版本没变)`
        : `仍是 ${fact.version},但数据早于该版本的更新时间`
    runSession(why)
  } else {
    log(`${a.id}: 已是最新(${fact.version},${reason}),跳过升级与会话`)
  }
  fact.updatedAt = installedAt ?? prev?.updatedAt ?? null
  fact.dataAt = fact.sessionRan ? scanLatestMtime(root, HOME) : dataBefore
  return fact
}

/** 跑黑盒检查,拿 JSON。子进程而非 import,与 dev 探针同款(工具与生产代码解耦) */
function runBlackbox() {
  let out
  try {
    out = execFileSync(
      process.execPath,
      ['--experimental-strip-types', path.join(REPO, 'upstream', 'check.ts'), '--json'],
      { cwd: REPO, encoding: 'utf-8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] }
    )
  } catch (e) {
    // check.ts 用退出码表达「发现漂移(1)/检查器故障(2)」—— 这是**设计行为**,
    // stdout 照样携带完整 JSON。把非零当崩溃的话,探针恰好死在最需要它工作的
    // 事件上:一次真漂移 = 探针 crash = 不写报告、不上报,日志里只有一坨栈。
    // 只在连 stdout 都没有时才真抛(检查器根本没跑起来)。
    if (e.stdout) {
      log(`⚠ 检查器以退出码 ${e.status} 结束(1=漂移 2=检查器故障),照常处理其输出`)
      out = e.stdout
    } else {
      throw e
    }
  }
  return JSON.parse(out)
}

/** Markdown 报告。写仓库外(NAS_REPORT_DIR),别弄脏 clone 的 git pull */
function renderReport(data, sponsored, downgraded) {
  const now = new Date()
  const day = now.toISOString().slice(0, 10)
  const L = []
  L.push(`# NAS 上游黑盒报告 · ${day}`)
  L.push('')
  L.push(`> 由 \`scripts/nas-probe.mjs\` 自动生成,勿手改。NAS 侧看守:闭源 + 开发机未装的 CLI。`)
  L.push(`> 判定:🟢 匹配 · 🔴 漂移 · 🟣 检查器故障 · 🟠 数据过期(不作为验证结论) · 🟡 未装`)
  L.push('')
  const results = data.results
  const drift = results.filter((r) => r.verdict === 'drift')
  const broken = results.filter((r) => r.verdict === 'checker_error')
  const stale = results.filter((r) => r.verdict === 'stale')
  const ok = results.filter((r) => r.verdict === 'ok')
  L.push(
    `**结论**:🟢 ${ok.length} · 🔴 ${drift.length} 漂移 · 🟣 ${broken.length} 检查器故障 · ` +
      `🟠 ${stale.length} 数据过期`
  )
  L.push('')
  if (downgraded.length) {
    L.push(`## 🟠 本轮降级(数据早于当前版本,别当已验证)`)
    L.push('')
    for (const id of downgraded) {
      const r = results.find((x) => x.id === id)
      L.push(`- **${id}**: ${r?.detail ?? ''}`)
    }
    L.push('')
  }
  if (drift.length) {
    L.push(`## ⚠ 需要适配发版`)
    L.push('')
    for (const r of drift) {
      L.push(`### ${r.id} (${r.name})`)
      L.push('')
      L.push(`- 结论:**上游格式漂移,现有适配器已读不懂**`)
      L.push(`- 源:\`${r.source}\``)
      L.push(`- 详情:${r.detail}`)
      L.push('')
    }
  }
  L.push(`## 全量明细`)
  L.push('')
  L.push(`| agent | 判定 | 版本 | 数据截至 | 详情 |`)
  L.push(`|---|---|---|---|---|`)
  const ICON = { ok: '🟢', drift: '🔴', checker_error: '🟣', absent: '🟡', blackbox_only: '⚪', stale: '🟠' }
  for (const r of results) {
    const s = sponsored[r.id]
    const detail = String(r.detail).replace(/\|/g, '\\|').slice(0, 100)
    L.push(
      `| ${r.id} | ${ICON[r.verdict] ?? r.verdict} ${r.verdict} | ${s?.version ?? '—'} | ` +
        `${r.dataAt ? String(r.dataAt).slice(0, 10) : '—'} | ${detail} |`
    )
  }
  L.push('')
  const sessFail = Object.entries(sponsored).filter(([, s]) => s.sessionError)
  if (sessFail.length) {
    L.push(`## ⚠ 会话失败(多半是登录过期,需人工 SSH 上 NAS 重登)`)
    L.push('')
    for (const [id, s] of sessFail) L.push(`- **${id}**: ${s.sessionError}`)
    L.push('')
  }
  L.push(`---`)
  L.push(`生成时间:${now.toLocaleString('zh-CN')} · 主机:${os.hostname()}`)
  return { day, text: L.join('\n') }
}

/**
 * 上传云端前的隐私清洗:剥掉本机 home 目录、绝对路径与会话 UUID/rollout 文件名,
 * 且不传本地 `source` 路径字段(与 dev 探针对齐)。
 */
export function scrubNasText(text, homeDir = HOME) {
  let t = String(text ?? '')
  if (homeDir) {
    const parts = homeDir.replace(/[\\/]+$/, '').split(/[\\/]+/).filter(Boolean)
    if (parts.length > 0) {
      const escParts = parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      const prefix = homeDir.startsWith('/') ? '\\/' : ''
      const homeRe = new RegExp(prefix + escParts.join('[\\\\/]+'), 'gi')
      t = t.replace(homeRe, '~')
    }
  }
  t = t.replace(/\/(?:home|Users)\/[^/\s"'`|,;():]+/g, '~')
  t = t.replace(/[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'`|,;():]+/gi, '~')
  t = t.replace(
    /[A-Za-z]:[\\/](?:[^\\/"'`|,;:\r\n]+[\\/])*[^\\/\s"'`|,;():\r\n]+(?: +[A-Za-z0-9._-]+)*/g,
    '<path>'
  )
  t = t.replace(/rollout-[0-9T:-]+-[0-9a-f-]{8,}(\.[A-Za-z0-9._-]+)?/gi, '<session>$1')
  t = t.replace(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.[A-Za-z0-9._-]+)?/gi,
    '<uuid>$1'
  )
  return t
}

export function scrubNasProbePayload(data, homeDir = HOME) {
  const scrubbed = (data?.results ?? []).slice(0, 64).map((r) => ({
    id: r.id,
    verdict: r.verdict,
    version: r.version ?? null,
    dataAt: r.dataAt ?? null,
    ...(r.detail != null ? { detail: scrubNasText(r.detail, homeDir).slice(0, 240) } : {}),
    ...(Array.isArray(r.missingTables) ? { missingTables: r.missingTables } : {}),
    ...(r.missingColumns && typeof r.missingColumns === 'object' ? { missingColumns: r.missingColumns } : {}),
    ...(Array.isArray(r.hits) ? { hits: r.hits.slice(0, 10) } : {})
  }))
  return {
    checkedAt: data?.checkedAt ?? new Date().toISOString(),
    results: scrubbed
  }
}

async function report(data) {
  if (!endpoint) {
    log('未设 PROBE_ENDPOINT,跳过云端上报')
    return { ok: null }
  }
  const url = /\/api\/probe\/?$/.test(endpoint)
    ? endpoint
    : endpoint.replace(/\/+$/, '') + '/api/probe'
  try {
    let hash = null
    try {
      hash = ledgerFingerprint(JSON.parse(fs.readFileSync(LEDGER, 'utf-8')))
    } catch (e) {
      log(`读不到台账,契约指纹留空: ${e?.message ?? e}`)
    }
    // source:'nas' —— 云端按 agent 合并两源(dev/nas),谁也不能整体覆盖谁;
    // 上传前剥掉本机路径与会话文件名
    const payload = { ...scrubNasProbePayload(data), ledgerHash: hash, source: 'nas' }

    // 同 dev 探针:链路抖动按「重试是正常路径」处理
    const MAX_ATTEMPTS = 4
    let res = null
    let lastErr = null
    let lastWhy = ''
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {})
          },
          body: JSON.stringify(payload)
        })
        lastErr = null
      } catch (e) {
        res = null
        lastErr = e?.message ?? String(e)
      }
      const verdict = shouldRetryUpload(res?.status)
      lastWhy = verdict.why
      if (!verdict.retry) break
      if (attempt === MAX_ATTEMPTS) break
      const wait = uploadBackoffMs(attempt)
      log(`上报第 ${attempt} 次失败(${res ? `HTTP ${res.status}` : lastErr}),${wait / 1000}s 后重试`)
      await new Promise((r) => setTimeout(r, wait))
    }

    if (!res) {
      log(`云端上报失败(不影响本地报告):${lastErr}`)
      return { ok: false, error: lastErr }
    }
    if (!res.ok) {
      log(`云端上报失败 HTTP ${res.status}(${url}) —— ${lastWhy}`)
      return { ok: false, error: `HTTP ${res.status} ${lastWhy}` }
    }
    const ack = await res.json().catch(() => null)
    if (!ack || ack.ok !== true) {
      log(`云端未确认接收:响应不是预期 JSON(${url})`)
      return { ok: false, error: '响应不是预期 JSON' }
    }
    log(`云端上报成功(source=${ack.source ?? 'nas'},已接收 ${ack.accepted} 条)`)
    return { ok: true }
  } catch (e) {
    log(`云端上报失败(不影响本地报告):${e?.message ?? e}`)
    return { ok: false, error: e?.message ?? String(e) }
  }
}

// ── 主流程 ───────────────────────────────────────────────────────────────────

async function main() {
  // 台账/检查器跟随 main:NAS 的契约判定必须与看板服务端同源,否则指纹校验
  // 会报「契约不一致」。github 的 git 链路抖动是常态(见 DEPLOY.md),重试 3 次;
  // 全部失败用本地版本继续 —— 检查不能因链路问题整体罢工,报告里可见。
  for (let i = 1; i <= 3; i++) {
    const pull = runStep(['git', '-C', REPO, 'pull', '--ff-only'], 120_000)
    if (pull.ok) {
      log(`git pull: ${firstLine(pull.out) || '已是最新'}`)
      break
    }
    log(`⚠ git pull 第 ${i}/3 次失败(${pull.out})${i < 3 ? ',6s 后重试' : ' —— 用本地版本继续'}`)
    if (i < 3) await new Promise((r) => setTimeout(r, 6_000))
  }

  const nasState = loadNasState()
  const ledgerRoots = dataRootsFromLedger()
  const sponsored = updateAndSession(ledgerRoots, nasState)
  // versions 已在 updateAndSession 里逐家写入,这里只清掉已不在看守表/台账里的旧条目
  nasState.versions = Object.fromEntries(
    Object.entries(nasState.versions ?? {}).filter(([id]) => id in sponsored)
  )
  nasState.lastRunAt = new Date().toISOString()

  const blackbox = runBlackbox()
  const { results, downgraded } = applyFreshness(blackbox.results, sponsored)
  const data = { ...blackbox, results }

  /**
   * lastRun:面板(scripts/nas-panel.mjs)的唯一数据源 —— 每轮结束把「这轮发生了
   * 什么」压成结构化摘要落盘。没有它,面板只能解析 markdown 报告或 SSH 翻日志。
   * 登录态信号 = sessionOk:本轮跑了最小会话(版本变了)记本轮成败;没跑(版本
   * 未变)沿用上轮值 —— 没跑会话就没有新信号,不能把「没测」写成「通过」。
   * upload 由 report() 回填(上报发生在写盘之后)。
   */
  const prevAgents = nasState.lastRun?.agents ?? {}
  nasState.lastRun = {
    at: nasState.lastRunAt,
    agents: Object.fromEntries(
      Object.entries(sponsored).map(([id, s]) => {
        const ran = s.sessionRan === true
        return [
          id,
          {
            version: s.version,
            verdict: results.find((r) => r.id === id)?.verdict ?? null,
            sessionOk: ran ? !s.sessionError : (prevAgents[id]?.sessionOk ?? null),
            sessionAt: ran ? nasState.lastRunAt : (prevAgents[id]?.sessionAt ?? null),
            sessionError: ran && s.sessionError ? s.sessionError : null,
            dataAt: s.dataAt ?? null
          }
        ]
      })
    )
  }

  if (!dryRun) saveNasState({ ...nasState, lastError: null })

  const rep = renderReport(data, sponsored, downgraded)
  if (dryRun) {
    console.log('\n--- (dry-run,未写盘未上报) ---')
    console.log(rep.text)
  } else {
    fs.mkdirSync(REPORTS, { recursive: true })
    const file = path.join(REPORTS, `${rep.day}.md`)
    fs.writeFileSync(file, rep.text, 'utf-8')
    log(`报告已写入 ${file}`)
    // 上报结果回填 lastRun 并再落一次盘 —— 面板要能显示「上报到云端成没成」
    const upload = await report(data)
    const st = loadNasState()
    st.lastRun = nasState.lastRun
    st.lastRun.upload = { at: new Date().toISOString(), ok: upload.ok, error: upload.error ?? null }
    saveNasState({ ...st, lastError: null })
  }

  const drift = results.filter((r) => r.verdict === 'drift')
  const stale = results.filter((r) => r.verdict === 'stale')
  log(
    `完成:🔴 ${drift.length} 漂移 · 🟠 ${stale.length} 数据过期` +
      (drift.length ? ` —— 需适配发版` : '') +
      (stale.length ? ` —— 过期家需人工检查登录态` : '')
  )
  process.exit(drift.length ? 1 : 0)
}

const invokedDirectly =
  process.argv[1] != null && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  await main()
}
