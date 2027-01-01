import test from 'node:test'
import assert from 'node:assert/strict'
import { startService, stopService } from '../service.mjs'
import { resetEndpointCache } from '../lib/endpoint.mjs'
import { fakeMemorySQL } from './helpers.mjs'

test('页面服务：状态/项目/静态页/token/CORS/来源校验', async (t) => {
  const fake = await fakeMemorySQL({
    memory_stats: () => JSON.stringify({ sessions: 7, memories: 9, projects: 2 }),
    memory_list_projects: () =>
      JSON.stringify([{ id: 1, name: 'Demo', path: 'H:/demo', sessions: 3, lastActive: 1700000000, digest: null }])
  })
  // pagePort 0：由系统分配空闲端口，不和并行跑的其他测试抢端口（#2445）
  const svc = startService({ pagePort: 0, port: fake.port, backend: 'app' })
  t.after(async () => {
    stopService()
    await fake.close()
  })
  resetEndpointCache()

  const port = await svc.ready
  assert.ok(Number.isInteger(port) && port > 0)
  const base = `http://127.0.0.1:${port}`

  // 页面 HTML 注入 token（sandbox iframe 的 Origin 是 null，API 必须带它）
  const page = await fetch(`${base}/`)
  assert.equal(page.status, 200)
  // magpie 的插件页是 sandbox iframe，带路页会导航到本服务；frame-ancestors 'none'
  // 会让整个页面被浏览器拒绝（实机症状：插件页打不开）。
  const csp = page.headers.get('content-security-policy') ?? ''
  // 但只放行 magpie 自己的窗口：不写或写 * 的话，任何网站都能把带 token 的页面盖在自己页面上骗人点击。
  // wails.localhost 只有在 Windows 上才是 magpie 的窗口，其他系统上谁都能冒用。
  assert.equal(csp.split('; ').find((d) => d.startsWith('frame-ancestors ')), `frame-ancestors 'self' http://127.0.0.1:* http://localhost:* ${process.platform === "win32" ? "http://wails.localhost:*" : "wails:"}`)
  assert.match(csp, /connect-src 'self' http:\/\/127\.0\.0\.1:/)
  const html = await page.text()
  assert.match(html, /MemorySQL/)
  // 应用导入和应用指引都放在「记忆」页（不在项目/会话页），且默认折叠
  assert.match(html, /id="appImportPanel"[^>]*class="panel extras"/)
  assert.match(html, /id="appImportBody" class="extra-body" hidden/)
  assert.match(html, /id="appSyncPanel"[^>]*class="panel extras"/)
  assert.match(html, /id="appSyncBody" class="extra-body" hidden/)
  assert.match(html, /id="guidePrompt"/)
  // v0.9.0：L0 交接卡折叠面板、五段式核心/经验分段、无内联 script
  assert.match(html, /id="handoffPanel"/)
  assert.match(html, /data-tier="core"/)
  assert.match(html, /data-tier="recall"/)
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), 'UI HTML 不能含内联 <script>')
  const token = html.match(/name="memorysql-token" content="([^"]+)"/)?.[1]
  assert.ok(token && token.length >= 32)
  const auth = { 'x-memorysql-token': token }

  // 没 token → 401
  assert.equal((await fetch(`${base}/api/status`)).status, 401)

  // OPTIONS 预检（浏览器带自定义头会先发它）
  const preflight = await fetch(`${base}/api/status`, {
    method: 'OPTIONS',
    headers: {
      origin: 'null',
      'access-control-request-method': 'GET',
      'access-control-request-headers': 'x-memorysql-token'
    }
  })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'null')

  const status = await (await fetch(`${base}/api/status`, { headers: auth })).json()
  assert.equal(status.ok, true)
  assert.equal(status.stats.sessions, 7)
  assert.equal(status.version, '0.7.8')

  const projects = await (await fetch(`${base}/api/projects`, { headers: auth })).json()
  assert.equal(projects.ok, true)
  assert.equal(projects.projects[0].name, 'Demo')

  const unknown = await fetch(`${base}/api/nope`, { headers: auth })
  assert.equal(unknown.status, 404)

  const foreign = await fetch(`${base}/api/status`, {
    headers: { ...auth, origin: 'https://evil.example' }
  })
  assert.equal(foreign.status, 403)
})
