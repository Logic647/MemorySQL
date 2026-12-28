/**
 * NAS 黑盒探针面板 —— 浏览器里的「统一登录 + 上报情况监测」
 * ============================================================================
 * 解决两个 SSH 痛点(2026-10-25 用户提出,在 NAS 上做聚合平台):
 *   1. 五家 CLI 逐家 SSH 敲 login 命令、在终端里找 URL/扫码 —— 面板上一键发起,
 *      输出(URL/ASCII 二维码)流式显示在网页里,手机打开也能扫
 *   2. 想知道「上报到云端成没成 / 哪家登录过期了」要翻日志 —— 面板直接读
 *      ~/.memorysql-nas/versions.json 的 lastRun(nas-probe 每轮落盘)并展示
 *
 * 安全边界(刻意收敛):
 *   - 只 spawn 本文件 LOGIN_TARGETS 白名单表内的命令,POST body 的 id 必须
 *     命中表项 —— 不接受任意命令,面板不是 web shell
 *   - 默认绑 0.0.0.0 家庭内网(与 NAS 上 ollama/nas-admin 同 posture);
 *     设 PANEL_TOKEN 则启用鉴权(Bearer/?token=,同看板)。**别把它端口映射到公网**
 *   - 每个进程输出缓冲上限 256KB,防内存膨胀;进程表只留最近 20 个
 *
 * 用法(NAS,Node ≥22):
 *   node scripts/nas-panel.mjs                 # 默认 0.0.0.0:8789
 *   PANEL_PORT=8790 PANEL_TOKEN=xxx node ...   # 可选
 * 常驻:见 scripts/nas-panel.service(systemd,%h 展开为 User 的 home)
 */
import http from 'node:http'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { LOGIN_TARGETS as NAS_LOGIN_TARGETS } from './nas-targets.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..')
const HOME = os.homedir()
const NAS_DIR = process.env.NAS_PROBE_STATE_DIR ?? path.join(HOME, '.memorysql-nas')
const NAS_STATE = path.join(NAS_DIR, 'versions.json')
const PROBE_ENV = path.join(NAS_DIR, 'probe.env')
const REPORTS = process.env.NAS_REPORT_DIR ?? path.join(HOME, 'memorysql-nas-reports')
const PORT = Number(process.env.PANEL_PORT ?? 8789)
const BIND = process.env.PANEL_BIND ?? '0.0.0.0'
const TOKEN = process.env.PANEL_TOKEN ?? ''
const NODE_BIN = process.execPath

/** 每进程输出缓冲上限(字符)—— 登录输出含 ASCII 二维码,几 KB 级,256KB 绰绰有余 */
const BUF_CAP = 256 * 1024

/**
 * 登录目标 —— **从 scripts/nas-targets.mjs 派生**,不在这里另写一张表。
 * 2026-11-10 踩过:看守表加了 copilot/droid,面板还停在 5 家,界面上根本点不到
 * 新装的两家。现在两张表同源,漏不了。
 * `loginCmd === null` = 该 CLI 没有非交互登录子命令(如 droid 只能在 TUI 里认证),
 * 界面只给 SSH 指引,API 直接拒。
 */
const LOGIN_TARGETS = NAS_LOGIN_TARGETS

/**
 * 解析 probe.env 形式的 KEY=VALUE 文件(忽略注释/空行;值不剥引号——探针 env
 * 文件里没有引号形态)。行内注释按 bash source 语义剥:` #` 之后视为注释
 * (踩过:env 里留了一行 `KEY=v  # 说明`,注释被原样当值带到面板上)。
 * 导出供测试;面板用它把上报凭据注入探针子进程,凭据只经内存,面板不回显。
 */
export function parseEnvFile(text) {
  const out = {}
  for (const line of String(text ?? '').split('\n')) {
    let t = line.trim()
    if (!t || t.startsWith('#')) continue
    const hash = t.indexOf(' #')
    if (hash > 0) t = t.slice(0, hash).trim()
    const i = t.indexOf('=')
    if (i <= 0) continue
    out[t.slice(0, i)] = t.slice(i + 1)
  }
  return out
}

/** id → 登录表项;不命中返回 null(POST 只经这里校验,白名单的唯一入口) */
export function findLoginTarget(id) {
  return LOGIN_TARGETS.find((t) => t.id === id) ?? null
}

/** 严格报告基名白名单(与 /api/report 共用,防止异常文件名落进列表触发反射/存储型注入) */
const REPORT_NAME_RE = /^(?:\d{4}-\d{2}-\d{2}|discover-[A-Za-z0-9_.-]+)\.md$/
export function isValidReportName(name) {
  return typeof name === 'string' && REPORT_NAME_RE.test(name) && !name.includes('..')
}

/** 定长比较:防止 PANEL_TOKEN 按前缀时序被逐字符探测 */
function safeEqual(a, b) {
  const ab = Buffer.from(String(a ?? ''))
  const bb = Buffer.from(String(b ?? ''))
  if (ab.length !== bb.length) return false
  return crypto.timingSafeEqual(ab, bb)
}

/** 读面板状态:versions.json 的 lastRun + 报告文件列表。坏/缺文件都给空态,不抛 */
export function loadPanelState(reportsDir = REPORTS) {
  let lastRun = null
  try {
    lastRun = JSON.parse(fs.readFileSync(NAS_STATE, 'utf-8')).lastRun ?? null
  } catch {
    /* 首次运行前文件不存在 */
  }
  let reports = []
  try {
    reports = fs
      .readdirSync(reportsDir)
      .filter((f) => isValidReportName(f))
      .sort()
      .reverse()
      .slice(0, 7)
  } catch {
    /* 目录还没建 */
  }
  let endpoint = ''
  try {
    endpoint = parseEnvFile(fs.readFileSync(PROBE_ENV, 'utf-8')).PROBE_ENDPOINT ?? ''
  } catch {
    /* env 文件不存在 */
  }
  return { lastRun, reports, endpoint, rules: loadLedgerRules() }
}

/**
 * 台账 rules 字段 → { id → {project,user,evidence,note} }。
 * 「该 agent 认哪个使用规则文件」现在也是契约的一部分:连接向导照它写入,
 * 这里展示让 NAS 侧与云端看板同源可见。每次现读 —— 仓库可能刚 git pull 过。
 */
function loadLedgerRules() {
  try {
    const ledger = JSON.parse(fs.readFileSync(path.join(REPO, 'upstream', 'ledger.json'), 'utf-8'))
    const map = {}
    for (const a of ledger.agents ?? []) {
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

// ── 子进程管理(登录/探针共用) ─────────────────────────────────────────────
const procs = new Map() // key -> { child, buf, done, exitCode, startedAt, cmd }

function startProc(key, cmd, env, cwd) {
  if (procs.has(key) && !procs.get(key).done) return { started: false, why: 'already-running' }
  const child = spawn(cmd[0], cmd.slice(1), {
    env: { ...process.env, ...env },
    cwd: cwd ?? HOME,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const rec = { child, buf: '', done: false, exitCode: null, startedAt: new Date().toISOString(), cmd }
  const push = (d) => {
    rec.buf += d.toString('utf-8')
    if (rec.buf.length > BUF_CAP) rec.buf = rec.buf.slice(-BUF_CAP)
  }
  child.stdout.on('data', push)
  child.stderr.on('data', push)
  // spawn 失败(ENOENT/EPERM)走 'error' 而非 'exit';不监听的话这是
  // uncaughtException,直接杀掉整个面板进程(systemd 再拉起,表现为「点登录
  // 面板就断连/没反应」)。必须转成可展示的输出 + 正常收尾。
  child.on('error', (e) => {
    push(`\n=== 启动失败: ${e?.message ?? e}(命令不存在或无权限执行)===\n`)
    rec.done = true
    rec.exitCode = -1
    setTimeout(() => procs.delete(key), 30 * 60_000).unref()
  })
  child.on('exit', (code) => {
    rec.done = true
    rec.exitCode = code
    // 完成的进程保留 30 分钟供轮询,然后清掉;表满 20 个先丢最旧
    setTimeout(() => procs.delete(key), 30 * 60_000).unref()
  })
  procs.set(key, rec)
  // 简单的表容量控制
  if (procs.size > 20) {
    const oldest = [...procs.entries()].sort((a, b) => String(a[1].startedAt).localeCompare(String(b[1].startedAt)))[0]
    if (oldest && oldest[1].done) procs.delete(oldest[0])
  }
  return { started: true }
}

function procView(key) {
  const rec = procs.get(key)
  if (!rec) return null
  return { running: !rec.done, done: rec.done, exitCode: rec.exitCode, startedAt: rec.startedAt, out: rec.buf }
}

// ── HTTP ────────────────────────────────────────────────────────────────────
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(obj))
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = ''
    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      resolve(v)
    }
    req.on('data', (c) => {
      b += c
      if (b.length > 4096) {
        // 防垃圾大包。req.destroy() 不带 error 只触发 'close'(不触发 end/error);
        // 过去只监听 end/error,这个 promise 永远不 settle,请求一直吊到客户端超时。
        req.destroy()
        finish(b)
      }
    })
    req.on('end', () => finish(b))
    req.on('error', () => finish(b))
    req.on('close', () => finish(b))
  })
}

const server = http.createServer(async (req, res) => {
  let url
  try {
    url = new URL(req.url, 'http://x')
  } catch {
    return json(res, 400, { error: 'bad url' })
  }

  // 静态页面骨架不含任何动态数据或密钥:允许直接打开以便前端持久化 ?token= 或在 401 时弹框输入
  if (url.pathname === '/' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    return res.end(PAGE)
  }

  // 鉴权(可选):设了 PANEL_TOKEN 才启用,与看板同一套 Bearer/?token= 形态(定长比较)
  if (TOKEN) {
    const h = req.headers.authorization ?? ''
    const q = url.searchParams.get('token') ?? ''
    if (!safeEqual(h, `Bearer ${TOKEN}`) && !safeEqual(q, TOKEN)) {
      return json(res, 401, { error: 'unauthorized' })
    }
  }

  if (url.pathname === '/api/state' && req.method === 'GET') {
    const running = [...procs.entries()].filter(([, r]) => !r.done).map(([k]) => k)
    return json(res, 200, { ...loadPanelState(), targets: LOGIN_TARGETS, running, port: PORT })
  }

  // 发起某家 CLI 登录:只跑白名单命令,输出进缓冲供前端轮询
  if (url.pathname === '/api/login' && req.method === 'POST') {
    let id = ''
    try {
      id = String(JSON.parse((await readBody(req)) || '{}').id ?? '')
    } catch {
      return json(res, 400, { error: 'bad json' })
    }
    const t = findLoginTarget(id)
    if (!t) return json(res, 400, { error: 'unknown target' })
    // 没有非交互登录子命令(如 droid:只能在 TUI 里认证)—— 明确拒绝并给出 SSH 指引,
    // 不要硬 spawn 一个会卡住的交互式 TUI。
    if (!t.loginCmd) {
      return json(res, 400, { error: 'interactive-only', hint: t.sshFallback })
    }
    const r = startProc(`login:${t.id}`, t.loginCmd, {}, HOME)
    return json(res, r.started ? 202 : 409, r.started ? { started: true, key: `login:${t.id}` } : { error: r.why })
  }

  // 手动跑一轮探针(完整流程,同 cron;凭据从 probe.env 注入,不回显)
  if (url.pathname === '/api/probe' && req.method === 'POST') {
    let env = {}
    try {
      env = parseEnvFile(fs.readFileSync(PROBE_ENV, 'utf-8'))
    } catch {
      /* 无 env 也能跑(只是不上报) */
    }
    const r = startProc('probe', [NODE_BIN, path.join(REPO, 'scripts', 'nas-probe.mjs')], env, REPO)
    return json(res, r.started ? 202 : 409, r.started ? { started: true, key: 'probe' } : { error: r.why })
  }

  // 轮询进程输出(登录/探针共用)
  if (url.pathname === '/api/proc' && req.method === 'GET') {
    const key = url.searchParams.get('key') ?? ''
    if (!/^(login:[a-z]+|probe)$/.test(key)) return json(res, 400, { error: 'bad key' })
    const v = procView(key)
    return json(res, 200, v ?? { running: false, done: null, exitCode: null, startedAt: null, out: '' })
  }

  // 报告正文(文件名白名单:必须是 REPORTS 下的 .md 基名,防路径穿越)
  if (url.pathname === '/api/report' && req.method === 'GET') {
    const f = url.searchParams.get('file') ?? ''
    // 两种报告:每日探针 `YYYY-MM-DD.md` 与发现器 `discover-<stamp>.md`。
    // 仍只接受**基名**(无路径分隔符)防穿越。
    if (!isValidReportName(f)) return json(res, 400, { error: 'bad file' })
    const p = path.join(REPORTS, f)
    if (!fs.existsSync(p)) return json(res, 404, { error: 'not found' })
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
    return res.end(fs.readFileSync(p, 'utf-8'))
  }

  res.writeHead(404)
  res.end('not found')
})

const isMain =
  process.argv[1] != null && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  server.listen(PORT, BIND, () => {
    // 打实际端口而不是 PORT 变量:PORT=0(系统分配)时打变量会输出一个
    // 谁也连不上的地址,而日志看起来完全正常 —— 与看板 server.mjs 同一条教训
    const actual = server.address()?.port ?? PORT
    console.log(`NAS 探针面板 → http://${BIND}:${actual}`)
    console.log(`状态: ${NAS_STATE} · 报告: ${REPORTS}`)
    console.log(TOKEN ? '鉴权: 已启用(Bearer / ?token=)' : '鉴权: 未设 PANEL_TOKEN(仅内网使用,勿映射公网)')
  })
}

// ── 页面(内联,与云端看板同一套浅色主题) ───────────────────────────────────
const PAGE = `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>NAS 黑盒探针面板</title>
<style>
:root{--bg:#f7f8fa;--surface:#fff;--surface-2:#fafbfc;--border:#e4e7ec;--border-strong:#d0d5dd;
--fg:#1a202c;--fg-2:#475467;--fg-3:#8a94a6;--accent:#2563eb;--accent-soft:#eff4ff;
--high:#d92d20;--high-soft:#fef3f2;--med:#b54708;--med-soft:#fffaeb;--ok:#067647;--ok-soft:#ecfdf3;
--shadow:0 1px 2px rgba(16,24,40,.05),0 1px 3px rgba(16,24,40,.06);--radius:10px;
--mono:'JetBrains Mono','Cascadia Code',Consolas,monospace}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.55 -apple-system,'Segoe UI','Microsoft YaHei',sans-serif;
padding:24px 24px 60px;max-width:1100px;margin-inline:auto}
h1{font-size:19px;font-weight:650;margin:0 0 3px}
.sub{color:var(--fg-3);font-size:13px;margin-bottom:18px}
.sub b{color:var(--fg-2);font-weight:600}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:10px;margin-bottom:18px}
.card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);box-shadow:var(--shadow);padding:13px 16px}
.card .nm{font-weight:650;font-size:14px;display:flex;align-items:center;gap:8px}
.card .row{display:flex;gap:7px;align-items:baseline;margin-top:5px;font-size:12px}
.card .k{color:var(--fg-3);width:56px;flex:none}
.card .v{color:var(--fg-2);font-variant-numeric:tabular-nums;word-break:break-all}
.dot{width:9px;height:9px;border-radius:50%;flex:none;display:inline-block}
.dot.ok{background:#12b76a}.dot.bad{background:var(--high)}.dot.unknown{background:#c7cdd6}
.badge{font-size:11px;font-weight:600;padding:2px 8px;border-radius:5px;border:1px solid transparent;white-space:nowrap}
.b-ok{color:var(--ok);background:var(--ok-soft);border-color:#abefc6}
.b-high{color:var(--high);background:var(--high-soft);border-color:#fecdca}
.b-medium{color:var(--med);background:var(--med-soft);border-color:#fedf89}
.b-none{color:var(--fg-3);background:var(--surface-2);border-color:var(--border)}
.b-bb{color:#667085;background:var(--surface-2);border-color:var(--border-strong)}
.b-checker{color:#6941c6;background:#f4f3ff;border-color:#d9d6fe}
button{font:inherit;font-size:12.5px;font-weight:550;cursor:pointer;border:1px solid var(--border-strong);
background:var(--surface);color:var(--fg-2);padding:6px 13px;border-radius:8px;transition:.14s}
button:hover:not(:disabled){border-color:var(--accent);color:var(--accent);background:var(--accent-soft)}
button:disabled{opacity:.55;cursor:not-allowed}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
button.primary:hover:not(:disabled){background:#1d4ed8;color:#fff}
.actions{display:flex;gap:8px;align-items:center;margin-top:10px;flex-wrap:wrap}
.hint{color:var(--fg-3);font-size:11.5px}
pre.term{background:#0f172a;color:#d5dae2;border-radius:8px;padding:12px 14px;font:11.5px/1.5 var(--mono);
overflow:auto;max-height:320px;white-space:pre-wrap;word-break:break-all;margin:10px 0 0}
.term .dim{color:#64748b}
.sect{font-weight:650;font-size:14px;margin:22px 0 10px}
.rep{display:flex;gap:10px;flex-wrap:wrap;font-size:12.5px}
.rep a{font-family:var(--mono);font-size:12px}
@media (max-width:720px){body{padding:16px 14px 48px}}
</style>
</head>
<body>
<h1>NAS 黑盒探针面板</h1>
<div class="sub" id="sub">加载中…</div>

<div class="sect">五家 CLI · 登录态与判定</div>
<div class="grid" id="agents"></div>

<div class="sect">探针</div>
<div class="card">
  <div class="actions">
    <button class="primary" id="runProbe">跑一轮探针(升级→会话→检查→上报)</button>
    <span class="hint" id="probeHint">与每日 10:37 的 cron 同一条链路</span>
  </div>
  <pre class="term" id="probeOut" style="display:none"></pre>
</div>

<div class="sect">历史报告</div>
<div class="rep" id="reports"></div>

<script>
const $ = (s) => document.querySelector(s);
const esc = (t) => String(t ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const VERDICT = { ok:['b-ok','🟢 匹配'], drift:['b-high','🔴 漂移'], checker_error:['b-checker','🟣 检查器故障'],
  stale:['b-medium','🟠 数据过期'], absent:['b-none','🟡 本机未装'], blackbox_only:['b-bb','⚪ 仅黑盒'] };
const pollers = {};

const TOKEN_KEY = 'msql_nas_panel_token';
let panelToken = (() => {
  const q = new URLSearchParams(location.search).get('token');
  if (q) {
    try { localStorage.setItem(TOKEN_KEY, q); } catch {}
    try {
      const clean = new URL(location.href);
      clean.searchParams.delete('token');
      history.replaceState(null, '', clean.pathname + clean.search + clean.hash);
    } catch {}
    return q;
  }
  try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; }
})();

function authHeaders(extra) {
  const h = Object.assign({}, extra || {});
  if (panelToken) h.Authorization = 'Bearer ' + panelToken;
  return h;
}

async function authFetch(p, opts) {
  const init = Object.assign({}, opts || {});
  init.headers = authHeaders(init.headers);
  let r = await fetch(p, init);
  if (r.status === 401) {
    const entered = (window.prompt('面板已启用 PANEL_TOKEN 鉴权,请输入 token:') || '').trim();
    if (entered) {
      panelToken = entered;
      try { localStorage.setItem(TOKEN_KEY, entered); } catch {}
      init.headers = authHeaders(opts && opts.headers);
      r = await fetch(p, init);
    }
  }
  return r;
}

async function api(p, opts) { const r = await authFetch(p, opts); if (!r.ok && r.status !== 409) throw new Error(p + ' ' + r.status); return r; }

function sessionDot(ok) {
  if (ok === true) return '<span class="dot ok" title="最近一轮最小会话成功"></span>登录有效';
  if (ok === false) return '<span class="dot bad" title="最小会话失败,多半登录过期"></span>疑似过期';
  return '<span class="dot unknown" title="本轮版本未变没跑会话,无新信号"></span>未测';
}

const RULE_EV = { canary: '🧪 实测', source: '📙 源码', docs: '📄 文档', family: '🔗 同族', convention: '📚 约定' };

function rulesRow(st, id) {
  const ru = (st.rules || {})[id];
  if (!ru) return '';
  const paths = [
    ...ru.project.map((x) => (x.endsWith('/') ? x + '<文件>' : x + '(项目)')),
    ...ru.user.map((x) => '~/' + x + '(用户)')
  ];
  return '<div class="row"><span class="k">规则</span><span class="v" title="' + esc(ru.note) + '">' +
    esc(paths.join(' · ') || '—') + ' · ' + (RULE_EV[ru.evidence] || esc(ru.evidence)) + '</span></div>';
}

function renderAgents(st) {
  const last = st.lastRun;
  $('#agents').innerHTML = st.targets.map(t => {
    const a = last?.agents?.[t.id] ?? {};
    const [cls, label] = VERDICT[a.verdict] ?? ['b-none', a.verdict ?? '未上报'];
    /**
     * 没有非交互登录子命令的(loginCmd:null,如 droid)只给 SSH 指引 ——
     * 按钮禁用而不是隐藏:保留位置,让人知道"这家要靠 SSH 上 TUI"。
     */
    const loginBtn = t.loginCmd
      ? '<button onclick="startLogin(\\'' + esc(t.id) + '\\')">发起登录</button>'
      : '<button disabled title="该 CLI 没有非交互登录子命令,需 SSH 进 TUI">仅 SSH 登录</button>';
    // 注意:这里是**字符串拼接**,不是数组 —— 中途漏掉 `+` 会变成逗号表达式,
    // 整个 return 只保留最后一段(曾因此丢掉整张卡片的头部与 rulesRow)。
    return '<div class="card">' +
      '<div class="nm">' + esc(t.label) + ' <span class="badge ' + esc(cls) + '">' + esc(label) + '</span></div>' +
      '<div class="row"><span class="k">版本</span><span class="v">' + esc(a.version ?? '—') + '</span></div>' +
      '<div class="row"><span class="k">登录</span><span class="v">' + sessionDot(a.sessionOk) + (a.sessionAt ? ' · ' + esc(String(a.sessionAt).slice(5, 10)) : '') + '</span></div>' +
      '<div class="row"><span class="k">数据</span><span class="v">' + (a.dataAt ? esc(String(a.dataAt).slice(0, 10)) : '—') + '</span></div>' +
      rulesRow(st, t.id) +
      '<div class="actions">' + loginBtn +
      '<span class="hint">不行就 SSH:' + esc(t.sshFallback) + '</span></div>' +
      '<pre class="term" id="out-' + esc(t.id) + '" style="display:none"></pre>' +
      '</div>';
  }).join('');
}

function renderSub(st) {
  const up = st.lastRun?.upload;
  const bits = [];
  if (st.lastRun?.at) bits.push('上轮探针 <b>' + esc(String(st.lastRun.at).slice(0, 16).replace('T',' ')) + '</b>');
  if (up) bits.push('云端上报 ' + (up.ok ? '<b style="color:var(--ok)">成功</b>' : '<b style="color:var(--high)">失败</b>(' + esc(up.error ?? '') + ')'));
  else bits.push('尚未上报过云端');
  if (st.endpoint) bits.push('看板 <a href="' + esc(st.endpoint) + '/probe" target="_blank" rel="noreferrer">' + esc(st.endpoint) + '/probe</a>');
  $('#sub').innerHTML = bits.join(' · ') || '尚无探针数据 —— 点下方「跑一轮探针」';
  $('#reports').innerHTML = st.reports.length
    ? st.reports.map(f => '<a href="#" onclick="showReport(\\'' + esc(f) + '\\');return false">' + esc(f) + '</a>').join(' · ')
    : '<span class="hint">还没有报告</span>';
}

async function showReport(f) {
  const r = await authFetch('/api/report?file=' + encodeURIComponent(f));
  if (!r.ok) return;
  const t = await r.text();
  const el = $('#probeOut');
  el.style.display = 'block';
  el.textContent = t;
  $('#probeHint').textContent = '报告 ' + f;
}

function poll(key, elId) {
  clearInterval(pollers[key]);
  // 每 tick 按 id 现取元素,不持有引用:30s 自动 load() 会重绘卡片 innerHTML,
  // 旧引用会变成脱离文档的孤儿节点 —— 输出继续写到没人看得见的节点上,
  // 表现恰是「点了登录,黑框闪一下就消失/没反应」
  const el0 = document.getElementById(elId);
  if (el0) el0.style.display = 'block';
  pollers[key] = setInterval(async () => {
    const el = document.getElementById(elId);
    if (!el) return; // 元素还没渲染出来,下一 tick 再试
    let v = null;
    try { v = await authFetch('/api/proc?key=' + encodeURIComponent(key)).then(r => r.ok ? r.json() : null); } catch (e) { v = null; }
    if (!v) return;
    el.textContent = v.out || '(等待输出…)';
    el.scrollTop = el.scrollHeight;
    if (v.done) {
      clearInterval(pollers[key]);
      el.textContent += '\\n=== 进程结束,退出码 ' + v.exitCode + ' ' + (v.exitCode === 0 ? '✅' : '—— 失败/被拒,看上面输出') + ' ===';
      if (key === 'probe') { $('#runProbe').disabled = false; load(); }
      else load();
    }
  }, 1000);
}

window.startLogin = async (id) => {
  const elId = 'out-' + id;
  try {
    const r = await authFetch('/api/login', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ id }) });
    // 409 = 该家登录已在进行中(可能上一轮还挂着等 OAuth):**直接附加到现有输出**
    // —— 那里面就是等着的授权 URL。旧版这里弹 alert,用户侧被抑制时表现为
    // 「点了没反应」,而他要的链接其实一直在服务端躺着
    if (r.status !== 202 && r.status !== 409) {
      const el = document.getElementById(elId);
      // 交互式登录(droid 这类没有 login 子命令的)由服务端回 400 interactive-only
      // + SSH 指引,直接显示在输出框里,别让人对着 HTTP 400 猜
      let hint = ''
      try {
        const body = await r.json();
        if (body?.hint) hint = '\\n' + body.hint;
      } catch { /* 非 JSON,忽略 */ }
      if (el) { el.style.display = 'block'; el.textContent = '发起失败 HTTP ' + r.status + hint; }
      return;
    }
  } catch (e) {
    const el = document.getElementById(elId);
    if (el) { el.style.display = 'block'; el.textContent = '发起失败:' + e.message + '\\n(面板进程可能重启中,几秒后重试)'; }
    return;
  }
  poll('login:' + id, elId);
};

$('#runProbe').onclick = async () => {
  try { await api('/api/probe', { method: 'POST' }); } catch (e) { /* 已在跑或网络抖动:直接开始看输出 */ }
  $('#runProbe').disabled = true;
  $('#probeHint').textContent = '探针运行中(完整流程可能要几分钟:升级+会话每家最长 5 分钟)…';
  poll('probe', 'probeOut');
};

async function load() {
  let st;
  try {
    const r = await authFetch('/api/state');
    if (r.status === 401) { $('#sub').textContent = '未授权(401):请刷新页面输入有效 PANEL_TOKEN'; return; }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    st = await r.json();
  }
  catch (e) { $('#sub').textContent = '加载失败:' + e.message; return; }
  renderAgents(st);
  renderSub(st);
  // 刷新页面后,把仍在跑的进程输出接回来(挂着的登录里可能正是等授权的 URL)
  for (const key of st.running ?? []) {
    if (key === 'probe') { $('#runProbe').disabled = true; poll('probe', 'probeOut'); }
    else if (/^login:[a-z]+$/.test(key)) poll(key, 'out-' + key.slice(6));
  }
}

load();
setInterval(load, 30000);
</script>
</body>
</html>`
