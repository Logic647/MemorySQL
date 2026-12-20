#!/usr/bin/env node
/**
 * 更新检查日志的聚合:从 STATS_DIR 的 updates-YYYY-MM.jsonl 算
 * 日活安装(按天去重的 ip hash)、WAU/MAU、平台分布。
 *
 * 口径与局限(必须知道):
 *  - 一条记录 = 一次「版本清单」请求(客户端启动 + 每 12h)。
 *  - 去重键是「加盐 hash(IP)」:同一出口 IP 的多台机器会算成 1,NAT/公司网会低估。
 *  - 显式配了自建镜像(updater:feed)的用户、或官网不可达回退 GitHub 的检查,计不到。
 *  - 只回答「有多少安装在做更新检查」,不能精确到人。
 *
 * 用法:
 *   node tools/website/usage.mjs [--dir=路径] [--days=30]
 *   STATS_DIR=/var/www/msql-stats node tools/website/usage.mjs
 */
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const dirArg = args.find((a) => a.startsWith('--dir='))
const daysArg = args.find((a) => a.startsWith('--days='))
const dir = path.resolve(dirArg ? dirArg.split('=')[1] : process.env.STATS_DIR || 'out/website-stats')
const days = Number(daysArg ? daysArg.split('=')[1] : 30) || 30

if (!fs.existsSync(dir)) {
  console.error(`没有统计目录: ${dir}(生产默认 /var/www/msql-stats)`)
  process.exit(2)
}

const files = fs
  .readdirSync(dir)
  .filter((f) => /^updates-\d{4}-\d{2}\.jsonl$/.test(f))
  .sort()
if (files.length === 0) {
  console.error(`${dir} 里还没有 updates-*.jsonl`)
  process.exit(2)
}

const byDay = new Map() // day → Set(ipHash)
const ipPlatform = new Map() // ipHash → platform(以最后一条记录为准:一台机器只有一个平台)
const lastSeen = new Map() // ipHash → day
let total = 0
let bad = 0
for (const f of files) {
  for (const line of fs.readFileSync(path.join(dir, f), 'utf-8').split('\n')) {
    if (!line.trim()) continue
    let r
    try {
      r = JSON.parse(line)
    } catch {
      bad++
      continue
    }
    if (typeof r.t !== 'string' || typeof r.ip !== 'string') {
      bad++
      continue
    }
    total++
    const day = r.t.slice(0, 10)
    if (!byDay.has(day)) byDay.set(day, new Set())
    byDay.get(day).add(r.ip)
    ipPlatform.set(r.ip, r.p || 'unknown')
    lastSeen.set(r.ip, day)
  }
}

const dayList = [...byDay.keys()].sort()
const cutoff = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)
const firstDay = dayList[0]
const recentStart = dayList.find((d) => d >= cutoff) ?? dayList[dayList.length - 1]

const unionSince = (startDay) => {
  const s = new Set()
  for (const d of dayList) if (d >= startDay) for (const ip of byDay.get(d)) s.add(ip)
  return s
}
const last7 = new Set()
const last30 = new Set()
const now = Date.now()
for (const [d, ips] of byDay) {
  const age = (now - Date.parse(`${d}T00:00:00Z`)) / 86_400_000
  if (age <= 7) for (const ip of ips) last7.add(ip)
  if (age <= 30) for (const ip of ips) last30.add(ip)
}

console.log(`统计目录: ${dir}`)
console.log(`记录范围: ${firstDay} ~ ${dayList[dayList.length - 1]}(共 ${total} 次检查请求,坏行 ${bad})`)
console.log('')
console.log('| 日期 | 日活安装(去重 IP) |')
console.log('|---|---|')
for (const d of dayList.slice(-14)) console.log(`| ${d} | ${byDay.get(d).size} |`)
console.log('')
console.log(`近 7 天去重安装: **${last7.size}**`)
console.log(`近 30 天去重安装: **${last30.size}**`)
console.log(`窗口(≥${recentStart})去重安装: **${unionSince(recentStart).size}**`)
console.log('')
const platformCount = new Map()
for (const p of ipPlatform.values()) platformCount.set(p, (platformCount.get(p) ?? 0) + 1)
console.log('| 平台 | 去重安装(全期) |')
console.log('|---|---|')
for (const [p, n] of [...platformCount.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`| ${p} | ${n} |`)
}
