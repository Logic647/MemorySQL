#!/usr/bin/env node
/* MemorySQL 官网服务(零依赖,Node ≥18) — 部署见 tools/website/DEPLOY.md
 *
 * 职责两件事:
 *  1. 静态托管 website/ (index.html + assets/)
 *  2. /api/download — 服务端拉 GitHub Releases 最新版(服务器到 api.github.com 稳定,
 *     用户浏览器直连不稳)。失败时回落 website/releases.json 静态快照
 *     (由 scripts/gen-releases-json.mjs 生成并随仓库提交),**宁标 stale 不假 live**。
 *
 * 安全:只绑 127.0.0.1(公网必须经 nginx);静态服务拒绝目录穿越与点文件;
 *       无目录列表;写请求一律 405。页面无鉴权是有意的 —— 纯静态公开内容,无可写端点。
 */
import http from 'http'
import fs from 'fs'
import crypto from 'crypto'
import path from 'path'
import { fileURLToPath } from 'url'
import { pickAssets } from './releases.mjs'
import { absolutizeManifest, platformOfYml, UPDATE_YMLS } from './update-manifest.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const STATIC_ROOT = path.resolve(__dirname, '../../website')
const RELEASES_JSON = path.join(STATIC_ROOT, 'releases.json')
const PORT = Number(process.env.PORT || 8790)
const HOST = process.env.HOST || '127.0.0.1'
const GH_LATEST =
  process.env.GH_LATEST_URL || 'https://api.github.com/repos/Logic647/MemorySQL/releases/latest'
const CACHE_MS = Number(process.env.RELEASES_CACHE_MS || 10 * 60 * 1000) // 10 分钟
const FETCH_TIMEOUT_MS = 6000

/* ── 更新清单 + 匿名使用统计 ──────────────────────────────────────────────
 * 客户端默认从 GET /updates/latest[-linux|-mac].yml 取版本清单:清单里的
 * 下载地址被改写成 GitHub 绝对 URL,所以「检查」走官网、「下载」仍走 GitHub。
 * 每次清单请求按天加盐哈希 IP 后落一行 JSONL —— 用于估算日活安装数,
 * 不存原始 IP、不含任何本机内容。STATS_DIR 指到仓库外(生产 /var/www/msql-stats)。
 */
const UPDATES_CACHE_MS = Number(process.env.UPDATES_CACHE_MS || 5 * 60 * 1000)
const STATS_DIR = process.env.STATS_DIR || path.resolve(__dirname, '../../out/website-stats')
const STATS_SALT = process.env.STATS_SALT || 'memorysql-updates'
const STATS_RETENTION_MS = 90 * 86_400_000
const STATS_FILE_DELETE_MS = 95 * 86_400_000
let latestRawCache = { at: 0, rel: null, inflight: null }
const updateTextCache = new Map()
let lastPrunedUtcDay = ''

function ghHeaders(accept, ua = 'memorysql-website') {
  const h = { Accept: accept, 'User-Agent': ua }
  if (process.env.GITHUB_TOKEN) h.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`
  return h
}

/**
 * 落实 PRIVACY.md §3.2「明细日志保留 90 天」:
 *  - 整月结束时间距今超过 95 天的月度文件直接删除
 *  - 跨 90 天边界的月度文件逐行裁剪 t < now - 90d 的旧记录(原子写回)
 */
function pruneStatsDir(dir = STATS_DIR, nowMs = Date.now()) {
  try {
    if (!dir || !fs.existsSync(dir)) return
    const deleteCutoffMs = nowMs - STATS_FILE_DELETE_MS
    const lineCutoffMs = nowMs - STATS_RETENTION_MS
    const curMonthFile = `updates-${new Date(nowMs).toISOString().slice(0, 7)}.jsonl`
    for (const f of fs.readdirSync(dir)) {
      const m = /^updates-(\d{4})-(\d{2})\.jsonl$/.exec(f)
      if (!m) continue
      const year = Number(m[1])
      const month = Number(m[2])
      if (month < 1 || month > 12) continue
      const monthStartMs = Date.UTC(year, month - 1, 1)
      const monthEndMs = Date.UTC(year, month, 1)
      const fullPath = path.join(dir, f)
      if (monthEndMs < deleteCutoffMs) {
        try {
          fs.unlinkSync(fullPath)
        } catch {}
        continue
      }
      if (monthStartMs < lineCutoffMs) {
        let raw = ''
        try {
          raw = fs.readFileSync(fullPath, 'utf-8')
        } catch {
          continue
        }
        const rawLines = raw.split('\n').filter((l) => l.trim().length > 0)
        const kept = rawLines.filter((line) => {
          try {
            const rec = JSON.parse(line)
            const ts = typeof rec?.t === 'string' ? Date.parse(rec.t) : NaN
            return Number.isFinite(ts) && ts >= lineCutoffMs
          } catch {
            return false
          }
        })
        if (kept.length === rawLines.length) continue
        if (kept.length === 0 && f !== curMonthFile) {
          try {
            fs.unlinkSync(fullPath)
          } catch {}
        } else {
          const tmp = `${fullPath}.tmp-${process.pid}`
          fs.writeFileSync(tmp, kept.length ? `${kept.join('\n')}\n` : '', 'utf-8')
          fs.renameSync(tmp, fullPath)
        }
      }
    }
  } catch (err) {
    console.warn(`[updates] stats prune failed: ${err.message}`)
  }
}

async function getLatestRaw(maxAgeMs = UPDATES_CACHE_MS) {
  if (latestRawCache.rel && Date.now() - latestRawCache.at < maxAgeMs) return latestRawCache.rel
  if (latestRawCache.inflight) return latestRawCache.inflight
  latestRawCache.inflight = (async () => {
    try {
      const res = await fetch(GH_LATEST, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: ghHeaders('application/vnd.github+json', 'memorysql-website'),
      })
      if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`)
      const rel = await res.json()
      latestRawCache = { at: Date.now(), rel, inflight: null }
      return rel
    } finally {
      latestRawCache.inflight = null
    }
  })()
  return latestRawCache.inflight
}

function clientIp(req) {
  // 取 X-Forwarded-For 的**最后一跳**:nginx 用 $proxy_add_x_forwarded_for,
  // 会把客户端自带的值原样保留在左边、真实地址追加在最后 —— 取第一个等于让
  // 任何人用伪造头刷统计。X-Real-IP 不信任(nginx 没覆盖时同样可伪造)。
  const xff = req.headers['x-forwarded-for']
  if (typeof xff === 'string' && xff.trim()) {
    const parts = xff.split(',').map((x) => x.trim()).filter(Boolean)
    if (parts.length > 0) return parts[parts.length - 1]
  }
  return req.socket.remoteAddress || ''
}

function logUpdateHit(yml, req) {
  try {
    fs.mkdirSync(STATS_DIR, { recursive: true })
    const now = new Date()
    const utcDay = now.toISOString().slice(0, 10)
    if (utcDay !== lastPrunedUtcDay) {
      lastPrunedUtcDay = utcDay
      pruneStatsDir(STATS_DIR, now.getTime())
    }
    const file = path.join(STATS_DIR, `updates-${now.toISOString().slice(0, 7)}.jsonl`)
    const ipHash = crypto
      .createHash('sha256')
      .update(`${STATS_SALT}|${clientIp(req)}`)
      .digest('hex')
      .slice(0, 16)
    const rec = {
      t: now.toISOString(),
      y: yml,
      p: platformOfYml(yml),
      ip: ipHash,
      ua: String(req.headers['user-agent'] || '').slice(0, 120),
    }
    fs.appendFile(file, `${JSON.stringify(rec)}
`, () => {})
  } catch (err) {
    // 统计失败绝不影响更新检查
    console.warn(`[updates] log failed: ${err.message}`)
  }
}

async function getUpdateManifest(name) {
  const hit = updateTextCache.get(name)
  if (hit && Date.now() - hit.at < UPDATES_CACHE_MS) return hit.text
  try {
    const rel = await getLatestRaw(UPDATES_CACHE_MS)
    const asset = (rel.assets || []).find((a) => a.name === name)
    if (!asset) throw new Error(`latest release 里没有 ${name}`)
    const res = await fetch(asset.url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: ghHeaders('application/octet-stream', 'memorysql-updates'),
    })
    if (!res.ok) throw new Error(`asset HTTP ${res.status}`)
    const text = absolutizeManifest(await res.text(), String(rel.tag_name || ''))
    updateTextCache.set(name, { at: Date.now(), text })
    return text
  } catch (err) {
    if (hit) {
      console.warn(`[updates] upstream fetch failed for ${name} (${err.message}), serving cached manifest`)
      return hit.text
    }
    throw err
  }
}

/* ── releases 缓存:内存缓存 → GitHub(与 getLatestRaw 共享上游结果) → releases.json 快照 ── */
let cache = { at: 0, data: null }

async function fetchLive() {
  const rel = await getLatestRaw(CACHE_MS)
  const assets = pickAssets(rel)
  if (!assets.length) throw new Error('no user-facing assets in latest release')
  return {
    source: 'live',
    version: String(rel.tag_name || '').replace(/^v/, ''),
    publishedAt: rel.published_at || null,
    releaseUrl: rel.html_url,
    assets,
  }
}

function readSnapshot() {
  const j = JSON.parse(fs.readFileSync(RELEASES_JSON, 'utf8'))
  return { ...j, source: 'fallback' }
}

async function getReleases() {
  if (cache.data && Date.now() - cache.at < CACHE_MS) return cache.data
  try {
    const data = await fetchLive()
    cache = { at: Date.now(), data }
    return data
  } catch (err) {
    // 回落快照 —— 但明确标 fallback,页面会显示「快照」提示,不冒充实时
    try {
      const data = readSnapshot()
      cache = { at: Date.now() - CACHE_MS + 60_000, data } // 1 分钟后重试,别每次都打 API
      console.warn(`[releases] live fetch failed (${err.message}), serving snapshot`)
      return data
    } catch (err2) {
      console.error(`[releases] snapshot also failed: ${err2.message}`)
      return null
    }
  }
}

/* ── 静态文件 ── */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
}

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end()
    return
  }
  let decoded
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    res.writeHead(400).end()
    return
  }
  if (decoded.includes('\0')) {
    res.writeHead(400).end()
    return
  }
  const filePath = path.normalize(path.join(STATIC_ROOT, decoded))
  // 穿越守卫:解析后必须仍在 STATIC_ROOT 内
  if (filePath !== STATIC_ROOT && !filePath.startsWith(STATIC_ROOT + path.sep)) {
    res.writeHead(403).end()
    return
  }
  // 目录请求 → index.html;点文件(.git/.well-known 等)一律不给
  let target = filePath
  if (decoded.endsWith('/')) target = path.join(STATIC_ROOT, 'index.html')
  const rel = path.relative(STATIC_ROOT, target)
  if (rel.split(path.sep).some((seg) => seg.startsWith('.'))) {
    res.writeHead(404).end()
    return
  }
  fs.stat(target, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('404 Not Found')
      return
    }
    const ext = path.extname(target).toLowerCase()
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      // html 不缓存(改版即时生效);assets 带 hash 语义的内容缓存一天
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, headers).end()
      return
    }
    fs.createReadStream(target)
      .on('error', () => res.destroy())
      .pipe(res.writeHead(200, headers))
  })
}

/* ── /dl?file=<资产名>:下载走服务器镜像 ──
 * 文件名必须在当前 release 资产清单里命中,否则 404 —— 不是开放代理,
 * 不能拿这个端点去拉任意 URL。
 *
 * 两级取源(2026-12-02 起):
 *  1. `DL_CACHE_DIR` 里的本地缓存 —— 命中直接发文件(实测 ECS 出网 7.6MB/s,
 *     用户体验与本地站一致),支持 Range 断点续传;
 *  2. 未命中才回源流式转发。**回源链路实测都不可靠**:ECS→github.com 资产 CDN
 *     超时(同 git 链路那个坑),ECS→gh-proxy 只有 ~60KB/s。所以生产环境务必
 *     用 `scripts/sync-downloads.mjs` 把资产预先放到缓存目录。
 * `DL_UPSTREAM` 默认 gh-proxy 前缀,设空走直连。
 */
const DL_UPSTREAM =
  process.env.DL_UPSTREAM !== undefined ? process.env.DL_UPSTREAM : 'https://gh-proxy.com/'
const DL_CACHE_DIR = process.env.DL_CACHE_DIR ? path.resolve(process.env.DL_CACHE_DIR) : ''

/** 解析单段 Range;不合法返回 null(退回整文件)。只支持 `bytes=a-b` / `bytes=a-` / `bytes=-n` */
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim())
  if (!m) return null
  let start = m[1] === '' ? null : Number(m[1])
  let end = m[2] === '' ? null : Number(m[2])
  if (start === null) {
    if (end === null || end === 0) return null
    start = Math.max(0, size - end)
    end = size - 1
  } else {
    if (end === null || end >= size) end = size - 1
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return null
  return { start, end }
}

/** 发本地缓存文件(带 Range / HEAD 支持)。返回 true 表示已处理 */
function serveLocalCopy(req, res, file) {
  if (!DL_CACHE_DIR) return false
  const local = path.resolve(DL_CACHE_DIR, file)
  const prefix = DL_CACHE_DIR.endsWith(path.sep) ? DL_CACHE_DIR : DL_CACHE_DIR + path.sep
  // 防御:file 已过白名单正则,这里再确认解析后仍在缓存目录内
  if (!local.startsWith(prefix)) return false
  let st
  try {
    st = fs.statSync(local)
  } catch {
    return false
  }
  if (!st.isFile() || st.size === 0) return false

  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${file}"; filename*=UTF-8''${encodeURIComponent(file)}`,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  }
  const range = parseRange(req.headers.range, st.size)
  if (range) {
    headers['Content-Range'] = `bytes ${range.start}-${range.end}/${st.size}`
    headers['Content-Length'] = range.end - range.start + 1
    if (req.method === 'HEAD') {
      res.writeHead(206, headers).end()
      return true
    }
    fs.createReadStream(local, { start: range.start, end: range.end })
      .on('error', () => res.destroy())
      .pipe(res.writeHead(206, headers))
    return true
  }
  headers['Content-Length'] = st.size
  if (req.method === 'HEAD') {
    res.writeHead(200, headers).end()
    return true
  }
  fs.createReadStream(local)
    .on('error', () => res.destroy())
    .pipe(res.writeHead(200, headers))
  return true
}

async function serveDownload(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end()
    return
  }
  let parsedUrl
  try {
    parsedUrl = new URL(req.url, 'http://x')
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('400 Bad Request')
    return
  }
  const file = parsedUrl.searchParams.get('file') || ''
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,150}$/.test(file)) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('bad file name')
    return
  }
  // 本地缓存优先 —— 不查 release 清单(缓存就是权威,且省一次 GitHub API)
  if (serveLocalCopy(req, res, file)) return

  const data = await getReleases()
  const asset = data && data.assets.find((a) => a.name === file)
  if (!asset) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('asset not found')
    return
  }
  const upstream = DL_UPSTREAM + asset.url
  const ac = new AbortController()
  // 客户端断开就掐上游流,别让 100MB 的转发在后台空跑
  res.on('close', () => {
    if (!res.writableEnded) ac.abort()
  })
  let upstreamRes
  try {
    upstreamRes = await fetch(upstream, {
      signal: ac.signal,
      headers: req.headers.range ? { Range: req.headers.range } : {},
    })
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }).end(
        `upstream fetch failed: ${err.message}`
      )
    }
    return
  }
  if (!upstreamRes.ok || !upstreamRes.body) {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }).end(
        `upstream HTTP ${upstreamRes.status}`
      )
    }
    return
  }
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${file}"; filename*=UTF-8''${encodeURIComponent(file)}`,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  }
  const len = upstreamRes.headers.get('content-length')
  if (len) headers['Content-Length'] = len
  const range = upstreamRes.headers.get('content-range')
  if (range) headers['Content-Range'] = range
  if (upstreamRes.headers.get('accept-ranges')) headers['Accept-Ranges'] = 'bytes'
  if (req.method === 'HEAD') {
    res.writeHead(upstreamRes.status, headers).end()
    ac.abort()
    return
  }
  const { Readable } = await import('node:stream')
  Readable.fromWeb(upstreamRes.body)
    .on('error', () => res.destroy())
    .pipe(res.writeHead(upstreamRes.status, headers))
}


async function handleRequest(req, res) {
  let parsedUrl
  try {
    parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('400 Bad Request')
    return
  }
  const pathname = parsedUrl.pathname

  if (pathname === '/health') {
    // 同时探静态目录与快照文件是否可读 —— 两者任一缺失,服务等于残废
    const okStatic = fs.existsSync(path.join(STATIC_ROOT, 'index.html'))
    // 本地下载缓存:目录不存在/为空意味着全部走不可靠回源,必须能一眼看出来
    let cached = null
    if (DL_CACHE_DIR) {
      try {
        cached = fs.readdirSync(DL_CACHE_DIR).filter((f) => !f.startsWith('.')).length
      } catch {
        cached = -1
      }
    }
    const body = JSON.stringify({
      ok: okStatic,
      releasesCache: cache.data ? (cache.data.source === 'live' ? 'live' : 'snapshot') : 'cold',
      dlCacheDir: DL_CACHE_DIR || null,
      dlCachedFiles: cached,
      statsDir: STATS_DIR,
    })
    res.writeHead(okStatic ? 200 : 500, { 'Content-Type': 'application/json; charset=utf-8' }).end(body)
    return
  }

  if (pathname.startsWith('/updates/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' }).end()
      return
    }
    const name = pathname.slice('/updates/'.length)
    if (!UPDATE_YMLS.has(name)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('404 Not Found')
      return
    }
    // 先记一笔:即使上游取清单失败,这台机器「今天做过更新检查」也是事实
    logUpdateHit(name, req)
    let text
    try {
      text = await getUpdateManifest(name)
    } catch (err) {
      // 客户端收到失败会回退 GitHub provider(checkWithFeed),更新不会失联
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' }).end(
        JSON.stringify({ error: `update manifest unavailable: ${String(err.message || err)}` })
      )
      return
    }
    const headers = {
      'Content-Type': 'text/yaml; charset=utf-8',
      'Content-Length': Buffer.byteLength(text),
      // 不缓存:每次检查都要能计到数;清单只有几 KB
      'Cache-Control': 'no-cache, no-store',
      'X-Content-Type-Options': 'nosniff',
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, headers).end()
      return
    }
    res.writeHead(200, headers).end(text)
    return
  }

  if (pathname === '/api/download') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' }).end()
      return
    }
    const data = await getReleases()
    if (!data) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' }).end(
        JSON.stringify({ error: 'release info unavailable' })
      )
      return
    }
    const payload = JSON.stringify(data)
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
      'Cache-Control': 'no-cache',
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, headers).end()
      return
    }
    res.writeHead(200, headers).end(payload)
    return
  }

  if (pathname === '/dl') {
    await serveDownload(req, res)
    return
  }

  serveStatic(req, res, pathname)
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    console.error(`[website] unhandled request error: ${err?.message || err}`)
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }).end('500 Internal Server Error')
    } else {
      res.destroy()
    }
  })
})

// 启动即清理超期统计日志(90 天留存),此后每日复查一次
lastPrunedUtcDay = new Date().toISOString().slice(0, 10)
pruneStatsDir(STATS_DIR)
setInterval(() => {
  lastPrunedUtcDay = new Date().toISOString().slice(0, 10)
  pruneStatsDir(STATS_DIR)
}, 24 * 3600 * 1000).unref()

// listen 回调打印**实际生效**的地址(PORT=0 / 被占时的教训:打印变量会输出谁也连不上的端口而日志看起来正常)
server.listen(PORT, HOST, () => {
  const addr = server.address()
  const shown = typeof addr === 'object' ? `${addr.address}:${addr.port}` : String(addr)
  console.log(`[website] serving ${STATIC_ROOT} at http://${shown}`)
})
