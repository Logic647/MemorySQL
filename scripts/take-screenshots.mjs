#!/usr/bin/env node
/* 经 CDP 驱动 dev Electron 捕获官网/README 用的界面截图(纯 Node,零依赖,Node ≥22 自带 WebSocket)。
 *
 * 前置流程(见 docs/promo/screenshots.md):
 *   1. npm run build                        # 截图用当前代码的 UI
 *   2. node --experimental-strip-types scripts/seed-demo.ts <数据目录> --theme=light
 *   3. node scripts/take-screenshots.mjs <数据目录> <输出目录>
 *      (脚本自动传入独立临时 --user-data-dir,不会撞上托盘里正在运行的装机版单实例锁)
 *
 * 产出:02-sessions.png(会话库)+ 03-session-detail.png(会话详情),1360x860。
 * 只碰演示库(全虚构数据),绝不连真实数据目录。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const dataDir = process.argv[2]
const outDir = process.argv[3]
if (!dataDir || !outDir) {
  console.error('usage: node scripts/take-screenshots.mjs <dataDir> <outDir>')
  process.exit(1)
}
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEBUG_PORT = 9225
const SHOT_W = 1360
const SHOT_H = 860

fs.mkdirSync(outDir, { recursive: true })

/* ── 极薄 CDP 客户端 ── */
function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    let id = 0
    const pending = new Map()
    ws.onopen = () => resolve({
      send(method, params = {}) {
        return new Promise((res2, rej2) => {
          const mid = ++id
          pending.set(mid, { res: res2, rej: rej2 })
          ws.send(JSON.stringify({ id: mid, method, params }))
        })
      },
      close() { ws.close() },
    })
    ws.onerror = (e) => reject(new Error('CDP websocket error'))
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data)
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id)
        pending.delete(msg.id)
        msg.error ? rej(new Error(`${msg.error.message}`)) : res(msg.result)
      }
    }
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(cdp, expr, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true })
    if (r.result && r.result.value) return r.result.value
    await sleep(300)
  }
  throw new Error(`timeout waiting for: ${expr}`)
}

async function shot(cdp, file) {
  const r = await cdp.send('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync(path.join(outDir, file), Buffer.from(r.data, 'base64'))
  console.log(`saved ${file}`)
}

/* ── 启动 Electron ── */
console.log('launching electron (dev build)…')
const electronBin = process.platform === 'win32' ? 'node_modules\\electron\\dist\\electron.exe' : 'node_modules/.bin/electron'
const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'msql-shots-userdata-'))
const child = spawn(
  path.join(repoRoot, electronBin),
  ['.', `--user-data-dir=${tmpUserData}`, `--remote-debugging-port=${DEBUG_PORT}`],
  {
    cwd: repoRoot,
    env: { ...process.env, MEMORYSQL_DATA_DIR: path.resolve(dataDir), ELECTRON_ENABLE_LOGGING: '0' },
    stdio: 'ignore',
  }
)
// 单实例锁会把第二个实例直接 app.exit(0) —— 提前退出必须可见,否则 30s 只能猜
child.on('error', (err) => console.error(`spawn error: ${err.message}`))
child.on('exit', (code) => console.error(`electron exited (code ${code})`))

let cdp = null
try {
  // 等调试端口就绪并找到渲染页 target
  let target = null
  const deadline = Date.now() + 30000
  while (Date.now() < deadline && !target) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json()
      target = list.find((t) => t.type === 'page' && /index\.html/.test(t.url || ''))
    } catch { /* port not up yet */ }
    if (!target) await sleep(400)
  }
  if (!target) throw new Error('renderer target not found via CDP')
  cdp = await connect(target.webSocketDebuggerUrl)
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: SHOT_W, height: SHOT_H, deviceScaleFactor: 1, mobile: false,
  })
  await sleep(1500)

  // 02 会话库:等列表真渲染出来,并选中一条演示会话(详情栏有内容,画面更饱满)
  await waitFor(cdp, `document.querySelectorAll('.session').length >= 3`)
  await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      const rows = [...document.querySelectorAll('.session')];
      const el = rows.find(r => r.textContent.includes('全文检索')) || rows[0];
      if (!el) return 'no-row';
      el.click();
      return 'ok';
    })()`,
    returnByValue: true,
  })
  await waitFor(cdp, `!!document.querySelector('.tape-id')`)
  await sleep(1200)
  await shot(cdp, '02-sessions.png')

  // 03 会话详情:换一条会话,时间线内容与 02 不同
  await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      const rows = [...document.querySelectorAll('.session')];
      const el = rows.find(r => r.textContent.includes('限流')) || rows[0];
      if (!el) return 'no-row';
      el.click();
      return 'ok';
    })()`,
    returnByValue: true,
  })
  await waitFor(cdp, `!!document.querySelector('.tape-id')`)
  await sleep(1200)
  await shot(cdp, '03-session-detail.png')
} finally {
  try { if (cdp) cdp.close() } catch {}
  child.kill()
  await sleep(800)
  try { fs.rmSync(tmpUserData, { recursive: true, force: true }) } catch {}
}
console.log('done')
