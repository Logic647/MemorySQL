/**
 * nas-probe 端到端自检:用假 CLI 把主流程真跑两轮。
 * ============================================================================
 * 为什么需要:nas-probe.mjs 是一跑到底的主模块 —— import 即 `git pull`、装 CLI、
 * 跑会话,**在开发机上连 --dry-run 都不能跑**(版本探测失败就 npm install -g 往本机
 * 装)。于是它 2026-11-22 → 12-05 静默地「从不升级」两周没人发现;而纯函数单测
 * (decideUpgrade / shouldRunSession)只能证明零件对,证明不了装配对。
 *
 * 做法:临时 HOME + 假 PATH(git / npm / curl / 各家 CLI 全是 shim,见
 * nas-probe-selftest-stub.mjs),让**真的** nas-probe.mjs 跑两轮 —— 不联网
 * (PROBE_ENDPOINT 留空)、不碰仓库(git 是假的)、状态与报告只写沙盒。
 *  - 第一轮:全部升级;注入三处故障 —— codebuddy 装失败、copilot 会话失败、
 *    droid 版本探测失败(走「重装恢复」)
 *  - 第二轮:故障清除 → 只有失败过的那两家重试;其余不重装、不重跑会话
 *  - 第三轮:把 omp 的水位拨回 10 天前 → 满 7 天强制重装(版本没变,照旧跑会话)
 *
 * 只在 POSIX 上跑(要 sh / coreutils timeout / chmod);Windows 直接退出 2。
 * 用法:node scripts/nas-probe-selftest.mjs      exit 0 = 通过(失败时保留沙盒并打印路径)
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { NAS_AGENTS, normalizeVersion } from './nas-targets.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const RUNNER = path.join(HERE, 'nas-probe.mjs')
const STUB = path.join(HERE, 'nas-probe-selftest-stub.mjs')

if (process.platform === 'win32') {
  console.error('[selftest] 只在 POSIX 上跑(要 sh / coreutils timeout / chmod)')
  process.exit(2)
}

// 版本表:看守表加人/删人时这里会红,提醒同步自检
const OLD = {
  qoder: '1.0.0',
  codebuddy: '2.0.0',
  copilot: '1.0.1',
  droid: '1.0.0',
  qwencode: '0.1.0',
  gemini: '0.1.0',
  kimicli: '2.0.0',
  pi: '1.0.0',
  omp: '19.0.0',
  omo: '5.0.0',
  cline: '3.0.0'
}
const NEW = {
  qoder: '1.1.0',
  codebuddy: '2.1.0',
  copilot: '1.0.2',
  droid: '1.1.0',
  qwencode: '0.2.0',
  gemini: '0.2.0',
  kimicli: '2.1.0',
  pi: '1.1.0',
  omp: '19.1.0',
  omo: '5.1.0',
  cline: '3.1.0'
}
assert.deepEqual(
  [...NAS_AGENTS.map((a) => a.id)].sort(),
  Object.keys(OLD).sort(),
  '看守表变了:自检的版本表(OLD/NEW)要同步'
)

const npmIds = NAS_AGENTS.filter((a) => a.updateCmd[0] === 'npm').map((a) => a.id)
const installerIds = NAS_AGENTS.filter((a) => a.updateCmd[0] === 'sh').map((a) => a.id)
assert.ok(npmIds.includes('codebuddy') && npmIds.includes('copilot') && installerIds.includes('droid'),
  '自检往 codebuddy/copilot/droid 注入故障,它们得还在看守表的对应类别里')

// ── 沙盒 ──────────────────────────────────────────────────────────────────────
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nas-probe-selftest-'))
const bin = path.join(sandbox, 'bin')
const home = path.join(sandbox, 'home')
const stateDir = path.join(sandbox, 'state')
const reports = path.join(sandbox, 'reports')
const WORLD = path.join(sandbox, 'world.json')
for (const d of [bin, home, stateDir, reports]) fs.mkdirSync(d, { recursive: true })

const ledger = JSON.parse(fs.readFileSync(path.join(REPO, 'upstream', 'ledger.json'), 'utf8'))
const rootsOf = (id) =>
  (ledger.agents.find((a) => a.id === id)?.localRoots ?? []).filter((r) => typeof r === 'string')

const shimNames = [...new Set(['git', 'npm', 'curl', ...NAS_AGENTS.map((a) => path.basename(a.versionCmd[0]))])]
for (const n of shimNames) {
  const f = path.join(bin, n)
  fs.writeFileSync(f, `#!/bin/sh\nexec "$NAS_SELFTEST_NODE" "$NAS_SELFTEST_STUB" ${n} "$@"\n`)
  fs.chmodSync(f, 0o755)
}

const env = {
  ...process.env,
  HOME: home,
  // 假命令排最前;真 PATH 留在后面是为了 sh / timeout / node
  PATH: `${bin}${path.delimiter}${process.env.PATH}`,
  NAS_PROBE_STATE_DIR: stateDir,
  NAS_REPORT_DIR: reports,
  PROBE_ENDPOINT: '',
  PROBE_TOKEN: '',
  NAS_SELFTEST_NODE: process.execPath,
  NAS_SELFTEST_STUB: STUB,
  NAS_SELFTEST_WORLD: WORLD
}

const world = () => JSON.parse(fs.readFileSync(WORLD, 'utf8'))
const setWorld = (w) => fs.writeFileSync(WORLD, JSON.stringify(w))
const state = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'versions.json'), 'utf8'))
/** 造一份「ageMs 之前」写的会话数据(探针按数据 mtime 判新鲜度) */
const seedData = (id, ageMs) => {
  for (const root of rootsOf(id)) {
    const dir = path.join(home, root)
    fs.mkdirSync(dir, { recursive: true })
    // 用 .marker 而非 .jsonl:scanLatestMtime 扫全部文件测新鲜度,但 check.ts 对无法解析的 .jsonl 会如实报漂移
    const f = path.join(dir, 'stub-session.marker')
    fs.writeFileSync(f, 'old session\n')
    const t = new Date(Date.now() - ageMs)
    fs.utimesSync(f, t, t)
  }
}

const logs = []
function runProbe(label) {
  const out = execFileSync(process.execPath, [RUNNER], {
    cwd: REPO,
    env,
    encoding: 'utf8',
    timeout: 240_000,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  logs.push(`----- ${label} -----\n${out}`)
  return out
}

let passed = false
try {
  // 先立好一个无故障的「世界」:安全闸里的 shim 也要读它,且闸要逐个问 `--version`
  const faults = {
    failInstall: ['codebuddy'],
    failSession: ['copilot'],
    probeBroken: ['droid'],
    snapshotOn: 'omp'
  }
  setWorld({
    installed: { ...OLD },
    remote: { ...NEW },
    ...Object.fromEntries(Object.keys(faults).map((k) => [k, Array.isArray(faults[k]) ? [] : null])),
    installerRuns: {},
    sessionRuns: {}
  })

  // 安全闸:真 runner 一旦跑起来就会 git pull / 装包,先确认它将调用的每个命令都是 shim
  const idOfCli = new Map(NAS_AGENTS.map((a) => [path.basename(a.versionCmd[0]), a.id]))
  for (const n of shimNames) {
    const out = execFileSync(n, ['--version'], { env, encoding: 'utf8' })
    if (['git', 'npm', 'curl'].includes(n)) assert.match(out, /stub/, `${n} 的 shim 没有排在 PATH 最前`)
    else assert.ok(out.includes(OLD[idOfCli.get(n)]), `${n} 的 shim 输出不像假版本: ${out}`)
  }

  // ── 第一轮:全部升级 + 三处故障 ────────────────────────────────────────────
  // copilot 再放一份两天前的旧数据(第二轮验证「数据过期 → 重试会话」)
  seedData('copilot', 2 * 86_400_000)
  setWorld({ ...world(), ...faults })
  const out1 = runProbe('run 1')
  const w1 = world()
  const s1 = state()
  const r1 = s1.lastRun.agents

  // 8 家 npm 全部尝试升级(7 成功);3 家安装器各恰好跑一次 —— droid 走的是
  // 「版本探测失败 → 重装恢复」,恢复后不能再被 decideUpgrade 强制重装第二遍
  assert.equal(w1.npmInstallAttempts, npmIds.length)
  for (const id of installerIds) assert.equal(w1.installerRuns[id], 1, `${id} 的安装器应恰好跑一次`)
  assert.match(out1, /droid: 版本探测失败后重装恢复/)
  assert.match(out1, /droid: \? → 1\.1\.0\(重装恢复\),跑最小会话/)
  for (const id of npmIds.filter((x) => x !== 'codebuddy')) {
    // versions.json 存的是 --version 的原始首行(各家前缀不同),比之前先归一
    assert.equal(normalizeVersion(s1.versions[id].version), NEW[id], `${id} 应已升到远端版本`)
    assert.ok(s1.versions[id].updatedAt, `${id} 应记下水位`)
  }
  // 装失败的:版本还是旧的,水位不动(没有历史 → null),明天才会重试
  assert.equal(normalizeVersion(s1.versions.codebuddy.version), OLD.codebuddy)
  assert.equal(s1.versions.codebuddy.updatedAt, null)
  for (const id of installerIds) assert.equal(normalizeVersion(s1.versions[id].version), NEW[id])

  // 装过的都跑会话(codebuddy 没装上不跑);copilot 跑了但失败,原因要带出来
  for (const a of NAS_AGENTS) assert.equal(w1.sessionRuns[a.id] ?? 0, a.id === 'codebuddy' ? 0 : 1)
  assert.equal(r1.copilot.sessionOk, false)
  assert.match(r1.copilot.sessionError, /please login/)
  assert.equal(r1.qoder.sessionOk, true)

  // 逐家落盘:轮到 omp(第 9 家)跑会话时,qoder 已写入新版本;omo / cline 还没有记录
  const snap = JSON.parse(fs.readFileSync(path.join(sandbox, 'snapshot-omp.json'), 'utf8'))
  assert.equal(normalizeVersion(snap.versions.qoder.version), NEW.qoder)
  assert.equal(snap.versions.omo, undefined)
  assert.equal(snap.versions.cline, undefined)

  // 报告只写沙盒;没配端点就不上报
  const files = fs.readdirSync(reports).filter((f) => f.endsWith('.md'))
  assert.equal(files.length, 1)
  assert.match(fs.readFileSync(path.join(reports, files[0]), 'utf8'), /copilot.*please login/)
  assert.equal(s1.lastRun.upload.ok, null)

  // ── 第二轮:故障清除 ───────────────────────────────────────────────────────
  setWorld({ ...w1, failInstall: [], failSession: [], probeBroken: [], snapshotOn: null })
  const out2 = runProbe('run 2')
  const w2 = world()
  const s2 = state()
  const r2 = s2.lastRun.agents

  // 只重试上次失败的 codebuddy;安装器一次都不重跑(距上次升级不满 7 天)
  assert.equal(w2.npmInstallAttempts, npmIds.length + 1)
  for (const id of installerIds) assert.equal(w2.installerRuns[id], 1, `${id} 不该重装`)
  // 会话:copilot 的数据早于其版本更新时间 → 重试并成功;codebuddy 装上后首次;
  // 其余数据是新的,不重跑
  assert.match(out2, /copilot: 仍是 .*数据早于该版本的更新时间,跑最小会话/)
  for (const a of NAS_AGENTS) assert.equal(w2.sessionRuns[a.id] ?? 0, a.id === 'copilot' ? 2 : 1)
  assert.equal(r2.copilot.sessionOk, true)
  assert.equal(r2.copilot.sessionError, null)
  assert.equal(r2.codebuddy.sessionOk, true)
  assert.equal(normalizeVersion(s2.versions.codebuddy.version), NEW.codebuddy)
  // 没装的家水位不动
  assert.equal(s2.versions.qoder.updatedAt, s1.versions.qoder.updatedAt)

  // ── 第三轮:把 omp 的水位拨回 10 天前 → 满 7 天强制重装,但版本没变 ──────────
  const aged = state()
  aged.versions.omp.updatedAt = new Date(Date.now() - 10 * 86_400_000).toISOString()
  fs.writeFileSync(path.join(stateDir, 'versions.json'), JSON.stringify(aged))
  const out3 = runProbe('run 3')
  const w3 = world()
  const s3 = state()
  assert.equal(w3.installerRuns.omp, 2, 'omp 距上次升级满 7 天 → 重装一次')
  for (const id of installerIds.filter((x) => x !== 'omp')) {
    assert.equal(w3.installerRuns[id], 1, `${id} 不该重装`)
  }
  assert.equal(w3.npmInstallAttempts, npmIds.length + 1, 'npm 类没有新版就不装')
  // 重装后照旧跑会话:不跑的话 updatedAt=now 会让旧数据立刻「过期」,🟢 被误降成 🟠
  assert.match(out3, /omp: 重装后仍是 omp\/19\.1\.0\(版本没变\),跑最小会话/)
  assert.equal(w3.sessionRuns.omp ?? 0, 2)
  assert.equal(s3.lastRun.agents.omp.sessionOk, true)

  passed = true
  console.log(
    `[selftest] ok:三轮通过 —— 首轮 ${npmIds.length} 家 npm 全部尝试升级 + ${installerIds.length} 家安装器各一次` +
      `(droid 走重装恢复);第二轮只重试失败过的两家(codebuddy 补装并首次会话、copilot 因数据过期重跑会话);` +
      `第三轮只有水位满 7 天的 omp 强制重装`
  )
} catch (e) {
  console.error(logs.join('\n').split('\n').slice(-40).join('\n'))
  console.error(`[selftest] 失败,沙盒保留在 ${sandbox}`)
  throw e
} finally {
  if (passed) fs.rmSync(sandbox, { recursive: true, force: true })
}
