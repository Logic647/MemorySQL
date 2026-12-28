/**
 * nas-probe-selftest 的假 CLI —— 按 world.json 扮演 git / npm / curl 与看守表里的各家 CLI。
 * 只被 nas-probe-selftest.mjs 生成的 shim 调用(靠 NAS_SELFTEST_* 环境变量找到现场),
 * 不单独使用,也不进打包产物。
 *
 * 约定:world.json 是唯一的「世界状态」,每个假命令读写它:
 *   installed / remote        各家版本
 *   failInstall               npm 装不上的家(id)
 *   failSession               最小会话失败的家(id),stderr 报「please login」
 *   probeBroken               `--version` 直接失败的家(id)→ 触发探针的「重装恢复」路径
 *   snapshotOn                轮到这家跑会话时,把此刻的 versions.json 存一份(验证逐家落盘)
 *   npmInstallAttempts        npm install 被调用的次数
 *   installerRuns             curl|sh 安装器被调用的次数(按家)
 *   sessionRuns               最小会话被调用的次数(按家)
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NAS_AGENTS } from './nas-targets.mjs'

const [name, ...args] = process.argv.slice(2)
const WORLD = process.env.NAS_SELFTEST_WORLD
if (!WORLD) {
  console.error('stub: 缺 NAS_SELFTEST_WORLD(只能由 nas-probe-selftest 调用)')
  process.exit(97)
}
const w = JSON.parse(fs.readFileSync(WORLD, 'utf8'))
const save = () => fs.writeFileSync(WORLD, JSON.stringify(w))

if (name === 'git') {
  console.log(args[0] === '--version' ? 'stub git' : 'Already up to date.')
  process.exit(0)
}

if (name === 'npm') {
  if (args[0] === '--version') {
    console.log('stub npm')
    process.exit(0)
  }
  // view <pkg> version | install -g [--ignore-scripts] <pkg>@latest
  const pkg = args
    .find((x) => !x.startsWith('-') && x !== 'view' && x !== 'install' && x !== 'version')
    ?.replace(/@latest$/, '')
  const target = NAS_AGENTS.find((a) =>
    a.updateCmd.some((x) => x === `${pkg}@latest`)
  )
  if (!target) {
    console.error(`stub npm: 不认识的包 ${pkg}`)
    process.exit(98)
  }
  if (args[0] === 'view') {
    console.log(w.remote[target.id])
    process.exit(0)
  }
  w.npmInstallAttempts = (w.npmInstallAttempts ?? 0) + 1
  if (w.failInstall.includes(target.id)) {
    save()
    console.error('stub npm: network timeout')
    process.exit(1)
  }
  w.installed[target.id] = w.remote[target.id]
  // 装好了就不再是「坏了的 CLI」:探针的「版本探测失败 → 重装恢复」要能恢复
  w.probeBroken = w.probeBroken.filter((x) => x !== target.id)
  save()
  console.log('added 1 package')
  process.exit(0)
}

if (name === 'curl') {
  if (args[0] === '--version') {
    console.log('stub curl')
    process.exit(0)
  }
  // curl -fsSL <安装器地址>:按主机名认出是哪一家
  const url = args.find((x) => /^https?:/.test(x)) ?? ''
  let host = ''
  try {
    host = new URL(url).host
  } catch {
    /* 下面按不认识处理 */
  }
  const target = { 'app.factory.ai': 'droid', 'omp.sh': 'omp', 'get.omo.dev': 'omo' }[host]
  if (!target) {
    console.error(`stub curl: 不认识的地址 ${url}`)
    process.exit(98)
  }
  w.installerRuns[target] = (w.installerRuns[target] ?? 0) + 1
  w.installed[target] = w.remote[target]
  w.probeBroken = w.probeBroken.filter((x) => x !== target)
  save()
  // 「安装器脚本」正文:交给管道后面的 sh 执行,只留一行痕迹
  console.log('echo "stub installer ran"')
  process.exit(0)
}

const agent = NAS_AGENTS.find((a) => path.basename(a.versionCmd[0]) === name)
if (!agent) {
  console.error(`stub: 不认识的命令 ${name}`)
  process.exit(98)
}
const id = agent.id
// 各家 --version 的前缀五花八门,照着真实形态输出,顺带压一压 normalizeVersion
const show = {
  copilot: (v) => `GitHub Copilot CLI ${v}.`,
  omp: (v) => `omp/${v}`,
  omo: (v) => `omo ${v} (engine: stub 1.0; scheme x)`
}[id]
const showVersion = show ?? ((v) => v)

if (args[0] === '--version') {
  if (w.probeBroken.includes(id)) {
    console.error(`stub: ${name}: command not found`)
    process.exit(127)
  }
  console.log(showVersion(w.installed[id]))
  process.exit(0)
}

// 其余一律当最小会话(-p <msg> 或位置参数)
w.sessionRuns[id] = (w.sessionRuns[id] ?? 0) + 1
if (w.snapshotOn === id) {
  // 快照此刻的版本水位:跑到这家时,前面几家应已落盘,后面的还没有
  const st = path.join(process.env.NAS_PROBE_STATE_DIR ?? '', 'versions.json')
  if (process.env.NAS_PROBE_STATE_DIR) fs.copyFileSync(st, path.join(path.dirname(WORLD), `snapshot-${id}.json`))
}
if (w.failSession.includes(id)) {
  save()
  console.error('Error: please login first')
  process.exit(1)
}
// 会话成功 = 在该 agent 的数据根下写一行数据(数据 mtime 变成现在)
const ledger = JSON.parse(fs.readFileSync(new URL('../upstream/ledger.json', import.meta.url), 'utf8'))
for (const root of ledger.agents.find((x) => x.id === id)?.localRoots ?? []) {
  if (typeof root !== 'string') continue
  const dir = path.isAbsolute(root) ? root : path.join(os.homedir(), root)
  fs.mkdirSync(dir, { recursive: true })
  // 用 .marker 推进数据目录 mtime 而不往 .jsonl 里写非 JSON 文本(避免触发真实 JSONL 漂移检查)
  fs.appendFileSync(path.join(dir, 'stub-session.marker'), `${new Date().toISOString()} stub session for ${id}\n`)
}
save()
console.log('ok')
