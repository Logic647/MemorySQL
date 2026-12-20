/**
 * 本机黑盒探针 —— 把「确定答案」送上云端 + 落一份可 review 的 Markdown
 * ============================================================================
 * 为什么需要它:云端看板只有白盒(关键词粗筛),必然有误报;黑盒探测真实数据
 * 才有确定答案。但黑盒只能在**有 agent 数据的机器**上跑(通常是本机),
 * 而看板在云端。探针负责把两边接起来。
 *
 * 每次运行做三件事:
 *   1. 跑黑盒契约检查(通过 CLI 子进程,不 import —— 保持工具与生产代码解耦)
 *   2. 上报云端,让看板同时显示白盒 + 黑盒两栏
 *   3. 写一份 Markdown 报告到 docs/upstream-reports/,进 git 可 review
 *
 * 刻意**不**直接写 memories 表:那是应用的数据目录,CLI 直写有并发风险。
 * 结论落 memories 由 agent 在收工时用 memory_log_progress 做(见 DEVLOG)。
 *
 * 用法(Node ≥22):
 *   node --experimental-strip-types scripts/upstream-probe.mjs
 *   PROBE_ENDPOINT=https://watch.logic-yjb.top PROBE_TOKEN=xxx node ... --dry-run
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ledgerFingerprint } from '../tools/upstream-watch/fingerprint.mjs'
import { shouldRetryUpload, uploadBackoffMs } from '../tools/upstream-watch/retry.mjs'
import { scanLatestMtime } from '../tools/upstream-watch/nas-freshness.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..')
const REPORTS = path.join(REPO, 'docs', 'upstream-reports')
const LEDGER = path.join(REPO, 'upstream', 'ledger.json')

const argv = process.argv.slice(2)
const dryRun = argv.includes('--dry-run')
const endpoint = process.env.PROBE_ENDPOINT ?? ''
const token = process.env.PROBE_TOKEN ?? ''

function log(...a) {
  console.log(`[probe] ${a.join(' ')}`)
}

// 探针通过子进程跑 TS 检查器,需要 Node ≥22.6(strip-types)。
// 提前给明确提示,而不是让用户看一堆 ERR_UNKNOWN_FILE_EXTENSION 栈
const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 22 || (major === 22 && minor < 6)) {
  console.error(
    `[probe] 需要 Node ≥22.6(当前 ${process.versions.node})——` +
      `本机探针要执行 TypeScript 检查器。\n` +
      `        升级 Node 后重跑,或改在装有 agent 数据的机器上执行。`
  )
  process.exit(2)
}

/** 跑黑盒检查,拿 JSON。用子进程而非 import,避免工具与生产代码耦合 */
function runBlackbox() {
  let out
  try {
    out = execFileSync(
      process.execPath,
      ['--experimental-strip-types', path.join(REPO, 'upstream', 'check.ts'), '--json'],
      {
        cwd: REPO,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
        // 检查器要打开各家 SQLite / 扫 jsonl 目录;某个库被独占时不能无限期挂住
        // (本机探针由每日 10:07 的计划任务触发,挂住会让当天报告与上报全部缺席)
        timeout: 120_000
      }
    )
  } catch (e) {
    // 退出码 1/2 是 check.ts 的**设计行为**(1=发现漂移 2=检查器故障),stdout
    // 仍带完整 JSON。此前把非零当崩溃:真发生漂移的当天探针直接死掉 ——
    // 报告不写、云端不上报,恰好在最需要它工作的那天缺席。潜伏两周后由
    // NAS 探针首跑当场撞出(同型函数一起修)。只在无 stdout 时才真抛。
    if (e.stdout) {
      log(`⚠ 检查器以退出码 ${e.status} 结束(1=漂移 2=检查器故障),照常处理其输出`)
      out = e.stdout
    } else {
      throw e
    }
  }
  return JSON.parse(out)
}

/**
 * 给每条判定附 `dataAt`(本机该 agent 最新数据的 mtime)。
 *
 * 为什么需要:黑盒 🟢 只证明"**磁盘上这份数据**读得懂",不证明"当前上游版本
 * 写出来的东西读得懂"。实测 hermes v0.23.0 把会话改成单一 gateway 持有
 * (LLM 判捕获可能受影响),而本机装的是 0.21 —— 黑盒照样 🟢,因为那是旧数据。
 * 云端拿 dataAt 与上游 publishedAt 一比,就能标出"🟢 只覆盖旧版本"
 * (见 summarize.mjs 的 versionGap)。**只标注,不降级** —— 用户多半只是最近
 * 没用过该 agent,降成黄字会让看板天天满屏黄。
 *
 * 路径取自 check.ts 的 `source`(已解析的绝对路径;sqlite 是 db 文件,
 * jsonl/json 是目录)。未解析的合成串(如 "a | b")忽略。
 */
function attachDataAt(blackbox) {
  for (const r of blackbox.results ?? []) {
    if (r.verdict === 'absent' || r.verdict === 'blackbox_only') continue
    const src = typeof r.source === 'string' && fs.existsSync(r.source) ? r.source : null
    r.dataAt = src ? scanLatestMtime([src], os.homedir()) : null
  }
  return blackbox
}

/**
 * 报告要进 git(public 仓库):本机绝对路径必须脱敏,只留 `~` 起的相对位置。
 * 同时兼容 os.homedir() 的 `\` 与 `/` 两种分隔符及大小写差异,并覆盖带空格的盘符路径。
 */
export function scrubPath(text, homeDir = os.homedir()) {
  let t = String(text ?? '')
  if (homeDir) {
    const parts = homeDir.replace(/[\\/]+$/, '').split(/[\\/]+/).filter(Boolean)
    if (parts.length > 0) {
      const escParts = parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      const homeRe = new RegExp(escParts.join('[\\\\/]+'), 'gi')
      t = t.replace(homeRe, '~')
    }
  }
  t = t.replace(/[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'`|,;():]+/gi, '~')
  // 整条就是本机绝对路径(G 盘的 Hermes 路径还带空格)→ 整体替换,不能按「遇到空格停」切
  if (/^[A-Za-z]:[\\/][^"'`|\r\n]*$/.test(t)) return '<path>'
  return t.replace(
    /[A-Za-z]:[\\/](?:[^\\/"'`|,;:\r\n]+[\\/])*[^\\/\s"'`|,;():\r\n]+(?: +[A-Za-z0-9._-]+)*/g,
    '<path>'
  )
}

/** 生成 Markdown 报告(进 git,供 review 与追溯) */
function renderReport(data) {
  const now = new Date()
  const day = now.toISOString().slice(0, 10)
  const L = []
  L.push(`# 上游契约黑盒报告 · ${day}`)
  L.push('')
  L.push(`> 由 \`scripts/upstream-probe.mjs\` 自动生成,勿手改。`)
  L.push(`> 判定:🟢 匹配 · 🔴 上游漂移(需适配发版) · 🟣 检查器自身故障 · 🟡 本机未装 · ⚪ 闭源仅黑盒`)
  L.push('')

  const drift = data.results.filter((r) => r.verdict === 'drift')
  const broken = data.results.filter((r) => r.verdict === 'checker_error')
  const ok = data.results.filter((r) => r.verdict === 'ok')
  const skip = data.results.filter((r) => r.verdict === 'absent' || r.verdict === 'blackbox_only')

  L.push(`**结论**:🟢 ${ok.length} 正常 · 🔴 ${drift.length} 漂移 · 🟣 ${broken.length} 检查器故障 · 🟡⚪ ${skip.length} 未验证`)
  L.push('')

  if (drift.length) {
    L.push('## ⚠ 需要适配发版')
    L.push('')
    for (const r of drift) {
      L.push(`### ${r.id} (${r.name})`)
      L.push('')
      L.push(`- 结论:**上游格式漂移,现有适配器已读不懂**`)
      L.push(`- 源:\`${scrubPath(r.source)}\``)
      L.push(`- 详情:${scrubPath(r.detail)}`)
      if (r.missingTables?.length) L.push(`- 缺失表:${r.missingTables.join(', ')}`)
      if (r.missingColumns) {
        for (const [t, ms] of Object.entries(r.missingColumns)) L.push(`- \`${t}\` 缺失列:${ms.join(', ')}`)
      }
      L.push('')
      L.push('**处理**:更新 `src/shared/upstream-agents.ts` 台账 → 改对应 `capture-*` 适配器 → `npm test` → 发版')
      L.push('')
    }
  }
  if (broken.length) {
    L.push('## 🟣 检查器自身故障(**不是上游问题**)')
    L.push('')
    L.push('以下失败源自检查工具本身(模块加载/导入错误),**不要照着去适配上游**。')
    L.push('')
    for (const r of broken) L.push(`- **${r.id}**: ${scrubPath(r.detail)}`)
    L.push('')
  }

  L.push('## 全量明细')
  L.push('')
  L.push('| agent | 监控 | 判定 | 源 | 详情 |')
  L.push('|---|---|---|---|---|')
  const ICON = { ok: '🟢', drift: '🔴', checker_error: '🟣', absent: '🟡', blackbox_only: '⚪' }
  for (const r of data.results) {
    const detail = scrubPath(String(r.detail)).replace(/\|/g, '\\|').slice(0, 120)
    L.push(`| ${r.id} | ${r.monitor} | ${ICON[r.verdict]} ${r.verdict} | \`${scrubPath(r.source)}\` | ${detail} |`)
  }
  L.push('')
  L.push('---')
  L.push('')
  L.push(`生成时间:${now.toLocaleString('zh-CN')}`)
  L.push('')
  return { day, text: L.join('\n') }
}

async function report(blackbox) {
  if (!endpoint) {
    log('未设 PROBE_ENDPOINT,跳过云端上报')
    return
  }
  // 端点补全:用户通常只给站点根地址,这里补上 /api/probe。
  // 踩过的坑:曾直接 POST 根路径,而服务端的 `/` 分支不检查 method、照常返回
  // index.html + 200,探针据此报「上报成功」而数据根本没进去 —— 假成功最坏,
  // 因为它会让人以为黑盒结果已经在云端上了。
  const url = /\/api\/probe\/?$/.test(endpoint)
    ? endpoint
    : endpoint.replace(/\/+$/, '') + '/api/probe'

  try {
    // 带上**本机**台账的契约指纹。服务器拿它和自己的那份比:不一致时,白盒与黑盒
    // 就是在用两套不同的适配契约评判,那些「漂移」结论不可比。
    // 不带也能上报(旧版服务端会忽略),但那样就失去了这条校验。
    let hash = null
    try {
      hash = ledgerFingerprint(JSON.parse(fs.readFileSync(LEDGER, 'utf-8')))
    } catch (e) {
      log(`读不到本机台账,契约指纹留空: ${e?.message ?? e}`)
    }
    // source:'dev' —— 云端按 agent 合并多源(dev/nas),见 merge-probes.mjs。
    // 旧版服务端忽略未知字段,向后兼容。
    // 只上传判定需要的字段:本机绝对路径与会话文件名不出机器
    // (source 是本机目录,detail 带会话文件名;公开仓库 + 公网看板,
    //  隐私铁律要求只传 verdict / 版本 / mtime)
    const scrubbed = (blackbox.results ?? []).slice(0, 64).map((r) => ({
      id: r.id,
      verdict: r.verdict,
      version: r.version ?? null,
      dataAt: r.dataAt ?? null,
      ...(Array.isArray(r.hits) ? { hits: r.hits.slice(0, 10) } : {})
    }))
    const payload = { ...blackbox, results: scrubbed, ledgerHash: hash, source: 'dev' }

    // ── 分类型重试(分类逻辑在 tools/upstream-watch/retry.mjs,可单测)──
    // 为什么要重试:本机到云端的链路**实测约一半的时候会 `fetch failed`**
    // (出口走透明代理,长连接被掐)。每日跑一次的探针如果 50% 失败,
    // 平均两天才落一次数据 —— 而这个功能存在的意义就是**尽快发现漂移**。
    // 加了重试后实测 4/4 成功,其中一次连挂两次后第三次成功。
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
        // 传输层失败:请求根本没拿到响应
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
      return
    }
    if (!res.ok) {
      // 日志里带上"该不该重试"的判断:凭据错时不该让人以为是网络抖动
      log(`云端上报失败 HTTP ${res.status}(${url}) —— ${lastWhy}`)
      return
    }
    // 必须校验响应体 —— 只看 status 会被「返回 HTML 但状态 200」骗过去
    const ack = await res.json().catch(() => null)
    if (!ack || ack.ok !== true) {
      log(`云端未确认接收:响应不是预期 JSON(${url})`)
      return
    }
    log(`云端上报成功:已接收 ${ack.accepted} 条`)
  } catch (e) {
    log(`云端上报失败(不影响本地报告):${e?.message ?? e}`)
  }
}

async function main() {
  const blackbox = attachDataAt(runBlackbox())
  const { day, text } = renderReport(blackbox)

  const file = path.join(REPORTS, `${day}.md`)
  if (dryRun) {
    console.log('\n--- (dry-run,未写盘) ---')
    console.log(text)
  } else {
    fs.mkdirSync(REPORTS, { recursive: true })
    fs.writeFileSync(file, text, 'utf-8')
    log(`报告已写入 ${path.relative(REPO, file)}`)
  }

  if (!dryRun) await report(blackbox)

  const drift = blackbox.results.filter((r) => r.verdict === 'drift')
  const broken = blackbox.results.filter((r) => r.verdict === 'checker_error')
  log(
    `完成:🔴 ${drift.length} 漂移 · 🟣 ${broken.length} 检查器故障` +
      (drift.length ? ` —— 见报告,需适配发版` : '')
  )
  process.exit(drift.length ? 1 : 0)
}

const invokedDirectly =
  process.argv[1] != null && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  await main()
}
