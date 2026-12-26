// MemorySQL 页面（由 service.mjs 提供，不在 magpie 的 sandbox 里）。
// 记忆页：状态分段、搜索、项目总结、整理记忆、记忆注入、逐条确认/归档/编辑。
const state = {
  backend: '',
  agent: new URLSearchParams(location.search).get('agent') || '',
  view: 'memory',
  projects: [],
  selected: null,
  tab: 'context',
  mem: { status: 'active', tier: '', scope: '', q: '', open: null, draft: null, data: null, removing: null, timer: 0 },
  handoff: { open: false, data: null, adding: false, draft: null, removing: null },
  sess: { removing: null, renaming: null },
  search: { scope: '' },
  distill: null,
  activity: { days: 7, data: null, open: null },
  app: null,
  appOpen: false,
  appList: { sessions: [], total: 0, loading: false, error: '', filteredBy: 'all', all: false },
  appPicked: new Set(),
  appSync: null,
  appSyncOpen: false,
  guideOpen: false,
  poll: 0
}

// 给 agent 的系统提示词（页面「使用指引」里可一键复制）：
// 只讲「需要查阅记忆时主动调用」，不涉及写入/收工汇报。
// 工具名在 magpie 里带 memorysql_ 前缀；其他客户端前缀可能不同，认后半段即可。
const GUIDE_PROMPT = `# MemorySQL 使用指引

你有 MemorySQL 分层长期记忆库：L0 工作台交接卡、L1 常驻核心记忆、L2 按需经验与跨 agent 历史会话。
工具名以这些结尾（magpie 里带 memorysql_ 前缀）：
get_context / get_project_brief / get_project_digest / list_sessions / get_session / search。

需要查阅记忆时主动调用，不用等用户提醒：

1. 开始任务、进入不熟悉的项目、用户说「续接 / 接着上次 / 继续做」：
   先调用 get_context({ project: "<当前项目目录名>", task: "<本轮任务简述>" })，每个会话最多一次。
   一次拿到 L0 工作台交接、L1 核心记忆、L2 按任务召回的相关经验与改动文件。
2. 用户问「上次怎么做的 / 为什么这样定 / 踩过什么坑 / 某文件哪次改的」：
   先调用 search({ query, project }) 再回答（支持关键词、多词与文件名），结论要能指到具体会话。
3. 接手做了一半的项目、被问「这个项目进展到哪了」：
   用 get_project_brief 或 get_project_digest。
4. 需要按项目 / agent / 时间列会话：用 list_sessions；
   已有会话 id 要逐条看原文：用 get_session({ id })（超长会话可用 before_seq 向前翻页）。

查不到就直说没查到，不要凭印象编造。`

const KIND_OPTIONS = ['persona', 'preference', 'decision', 'pitfall', 'fact']
const KIND_LABEL = { persona: '画像', preference: '偏好', decision: '决策', pitfall: '踩坑', fact: '事实' }

const $ = (sel) => document.querySelector(sel)
const TOKEN =
  document.querySelector('meta[name="memorysql-token"]')?.getAttribute('content') ?? ''

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

// 页面 token 每次宿主启动都会换：旧页面调 API 会 401。自动重载一次拿新 token；
// fresh 时间戳兼作防循环（<5s 内不再重载，避免服务真不可用时来回刷）。
function reloadForToken() {
  try {
    const url = new URL(location.href)
    const at = Number(url.searchParams.get('fresh') || 0)
    if (Date.now() - at < 5000) return false
    url.searchParams.set('fresh', String(Date.now()))
    // 从搜索页触发的重载：把视图/关键词/范围带过去，重载后自动重搜
    if (state.view === 'search') {
      url.searchParams.set('view', 'search')
      const query = ($('#query')?.value || '').trim()
      if (query) url.searchParams.set('q', query)
      if (state.search.scope) url.searchParams.set('scope', state.search.scope)
    }
    location.replace(url.toString())
    return true
  } catch {
    return false
  }
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: {
      accept: 'application/json',
      'x-memorysql-token': TOKEN,
      ...(body ? { 'content-type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  })
  let data
  try {
    data = await res.json()
  } catch {
    throw new Error(`HTTP ${res.status}`)
  }
  if (!data || data.ok !== true) {
    const message = data?.error || `HTTP ${res.status}`
    if ((res.status === 401 || /unauthorized/i.test(message)) && reloadForToken()) {
      throw new Error('页面已过期，正在重新载入…')
    }
    throw new Error(message)
  }
  return data
}

function setStatus(text, kind = '') {
  const node = $('#status')
  node.textContent = text
  node.className = `pill ${kind}`.trim()
}

function notice(text, kind = '') {
  const node = $('#unavailable')
  node.hidden = !text
  node.textContent = text || ''
  node.className = kind ? `notice ${kind}` : 'notice'
}

function fmtDay(seconds) {
  return seconds ? new Date(seconds * 1000).toLocaleDateString('zh-CN') : ''
}

function ago(ms) {
  if (!ms) return ''
  const minutes = Math.floor((Date.now() - ms) / 60000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.floor(hours / 24)} 天前`
}

function firstLine(text) {
  const line = String(text ?? '')
    .split('\n')
    .find((l) => l.trim())
  return (line ?? '').trim()
}

// 折叠时只显示第一行；后面还有内容就加省略号（展开后按原样显示所有行）。
function folded(text) {
  const first = firstLine(text)
  const more = String(text ?? '')
    .split('\n')
    .filter((line) => line.trim()).length > 1
  return more ? `${first} …` : first
}

// ----- 状态 / 视图 ---------------------------------------------------------

async function loadStatus() {
  try {
    const s = await api('api/status')
    state.backend = s.backend || 'embedded'
    const stats = s.stats || {}
    const bits = [s.backend === 'embedded' ? '内置存储' : `MemorySQL v${s.version || '?'}`]
    if (s.port) bits.push(`:${s.port}`)
    if (Number.isFinite(stats.sessions)) bits.push(`${stats.sessions} 会话`)
    if (Number.isFinite(stats.memories)) bits.push(`${stats.memories} 记忆`)
    if (Number.isFinite(stats.projects)) bits.push(`${stats.projects} 项目`)
    setStatus(bits.join(' · '), 'ok')
    if (state.backend !== 'embedded') {
      notice('app 后端：记忆管理请在 MemorySQL 应用里操作；这里仍可查看项目与搜索。')
      for (const sel of ['#view-memory .controls', '#view-memory .mem-bar', '#activityPanel', '#appImportPanel', '#appSyncPanel', '#handoffPanel']) {
        const node = $(sel)
        if (node) node.hidden = true
      }
      const list = $('#memList')
      if (list) list.replaceChildren(el('div', 'mem-none', 'app 后端：请到 MemorySQL 应用里管理记忆。'))
    } else {
      notice('')
      for (const sel of ['#view-memory .controls', '#view-memory .mem-bar', '#activityPanel', '#appImportPanel', '#appSyncPanel', '#handoffPanel']) {
        const node = $(sel)
        if (node) node.hidden = false
      }
    }
    return true
  } catch (err) {
    setStatus('未连接', 'bad')
    notice(`知识库不可用：${err.message}。`)
    return false
  }
}

function switchView(view) {
  state.view = view
  for (const name of ['memory', 'projects', 'search']) {
    const node = $(`#view-${name}`)
    if (node) node.hidden = name !== view
  }
  for (const tab of document.querySelectorAll('.mtab')) {
    tab.classList.toggle('active', tab.dataset.view === view)
  }
  if (view === 'memory' && state.backend === 'embedded') {
    void loadDistill()
    void loadMemory()
    void loadHandoffs()
    void loadActivity()
    void refreshAppPanel()
    void refreshAppSyncPanel()
  }
  if (view === 'projects') void loadProjects()
  if (view === 'search') {
    if (!state.projects.length) void loadProjects()
    renderSearchScope()
    $('#query').focus()
  }
}

// ----- 记忆：控制卡 --------------------------------------------------------

function modelName(id) {
  const model = (state.distill?.models || []).find((m) => m.id === id)
  return model ? model.name : id
}

function renderDistill() {
  const d = state.distill
  if (!d) return
  $('#digestOn').checked = !!d.digestOn
  $('#dreamOn').checked = !!d.dream
  $('#quietPick').value = String(d.digestQuietMinutes || 30)
  $('#dreamEvery').value = String(d.dreamEveryHours || 24)

  const pick = $('#modelPick')
  const current = d.model || ''
  pick.replaceChildren()
  const auto = el(
    'option',
    '',
    d.defaultModel ? `自动 · ${modelName(d.defaultModel)}` : '自动（magpie 记忆的模型）'
  )
  auto.value = ''
  pick.append(auto)
  for (const model of d.models || []) {
    const option = el('option', '', `${model.name}${model.provider ? ` · ${model.provider}` : ''}`)
    option.value = model.id
    pick.append(option)
  }
  if (current && !(d.models || []).some((m) => m.id === current)) {
    const option = el('option', '', current)
    option.value = current
    pick.append(option)
  }
  pick.value = current
  pick.disabled = (d.models || []).length === 0 && !current

  const digestRunning = d.running && d.job === 'digest'
  const dreamRunning = d.running && d.job === 'dream'
  const noModels = (d.models || []).length === 0 && !current
  let digestLine
  let digestBad = false
  if (noModels) {
    digestLine = '没有可用模型：先在 magpie 里配置模型'
    digestBad = true
  } else if (digestRunning) {
    digestLine = '正在生成项目总结…'
  } else if (d.digestError) {
    digestLine = `上次失败：${d.digestError}`
    digestBad = true
  } else if (d.digestLast) {
    digestLine = `上次生成 ${ago(d.digestLast)} · 更新 ${d.digestAdded || 0} 个项目`
  } else {
    digestLine = `安静期 ${d.digestQuietMinutes || 30} 分钟；会话安静后自动生成`
  }
  if (!d.digestOn && !digestRunning && !noModels) digestLine = `关闭 · ${digestLine}`
  const digestEl = $('#digestLine')
  digestEl.textContent = digestLine
  digestEl.className = `sub${digestBad ? ' err' : ''}`

  const changes = Array.isArray(d.changes) ? d.changes : []
  const merged = changes.filter((c) => c.action === 'merge').length
  const archived = changes.length - merged
  const undoBtn = $('#dreamUndo')
  if (undoBtn) {
    // 撤销记录在库里（distill.json 丢了也还在），页面只看 undoCount。
    undoBtn.hidden = !(d.undoCount > 0)
    undoBtn.disabled = !!d.running
    undoBtn.textContent = d.undoCount > 0 ? `撤销上次整理（${d.undoCount} 项）` : '撤销上次整理'
  }
  let dreamLine
  let dreamBad = false
  if (dreamRunning) dreamLine = '整理中…'
  else if (d.dreamError) {
    dreamLine = `上次失败：${d.dreamError}`
    dreamBad = true
  } else if (!changes.length && d.dreamUndoAt) {
    dreamLine = `已撤销上次整理 · 恢复 ${d.dreamUndoRestored || 0} 条${
      d.dreamUndoKept ? ` · ${d.dreamUndoKept} 项因你之后改过而保留` : ''
    }`
  } else if (!changes.length && d.undoCount > 0) {
    dreamLine = `有 ${d.undoCount} 项整理可撤销`
  } else if (d.dreamt) {
    dreamLine = `上次整理 ${ago(d.dreamt)}${
      merged || archived ? ` · 合并 ${merged} 条 / 归档 ${archived} 条` : ' · 没有需要变更的记忆'
    }`
  } else {
    dreamLine = `每 ${d.dreamEveryHours || 24} 小时整理一次`
  }
  if (!d.dream && !dreamRunning) dreamLine = `关闭 · ${dreamLine}`
  const dreamEl = $('#dreamLine')
  dreamEl.textContent = dreamLine
  dreamEl.className = `sub${dreamBad ? ' err' : ''}`

  $('#digestRun').disabled = !!d.running
  $('#dreamRun').disabled = !!d.running
  renderInject()

  const hint = $('#distillHint')
  if (hint) {
    hint.hidden = !d.stateRecovery
    hint.textContent = d.stateRecovery || ''
    hint.className = `muted hint${d.stateRecovery ? ' err' : ''}`
  }
}

const AGENT_LABEL = {
  claudecode: 'Claude Code',
  codex: 'Codex',
  zcode: 'ZCode',
  opencode: 'OpenCode',
  gemini: 'Gemini CLI',
  qwencode: 'Qwen Code',
  kimicli: 'Kimi CLI',
  codebuddy: 'CodeBuddy',
  workbuddy: 'WorkBuddy',
  qoder: 'Qoder',
  dsh: 'DeepSeek Harness',
  hermes: 'Hermes',
  goose: 'Goose',
  droid: 'Droid',
  cline: 'Cline',
  pi: 'Pi',
  omp: 'omp',
  omo: 'OmO',
  grok: 'Grok Build',
  minimax: 'MiniMax',
  deveco: 'DevEco',
  mimocode: 'MiMo',
  copilot: 'Copilot',
  cursor: 'Cursor',
  antigravity: 'Antigravity',
  'air-ide': 'Air IDE',
  node: 'Node',
  bun: 'Bun',
  magpie: 'magpie'
}

// 「记忆注入」：开关 + 注入到哪些 agent（全部 / 指定，指定为空 = 不注入）。
function renderInject() {
  const d = state.distill
  if (!d) return
  const on = d.inject === true
  $('#injectOn').checked = on
  $('#injectPick').hidden = !on
  const agents = Array.isArray(d.agents) ? d.agents : []
  const picked = Array.isArray(d.injectAgents) ? d.injectAgents : []
  const all = d.injectAll !== false
  $('#injectAll').checked = all
  const box = $('#injectAgents')
  box.replaceChildren()
  for (const agent of agents) {
    const label = el('label', 'check agent-pick')
    const input = document.createElement('input')
    input.type = 'checkbox'
    input.checked = all || picked.includes(agent.id)
    input.addEventListener('change', () => {
      // 在「全部」状态下取消某个 agent：先展开成完整列表再减掉它
      const base = all ? agents.map((item) => item.id) : [...picked]
      const next = new Set(base)
      if (input.checked) next.add(agent.id)
      else next.delete(agent.id)
      const ids = [...next]
      // 全部选中（且非空）就回到「全部」；0 个 = 不注入，不能再变成全部
      const allNow = ids.length > 0 && ids.length === agents.length
      void saveDistill({ injectAll: allNow, injectAgents: allNow ? [] : ids })
    })
    const display = (agent.magpie && agent.name) || AGENT_LABEL[agent.id] || agent.name || agent.id
    label.title = `${display} · ${agent.sessions || 0} 场会话${
      agent.lastAt ? ` · ${fmtDay(agent.lastAt)}` : ''
    }${agent.magpie ? ' · magpie 已识别' : ''}`
    label.append(input, display)
    box.append(label)
  }
  if (!agents.length) box.append(el('span', 'muted', 'magpie 还没识别到 agent'))
  $('#injectLine').textContent = !on
    ? '关闭（默认）'
    : all
      ? '开启 · 全部 agent'
      : picked.length
        ? `开启 · ${picked.length} 个 agent`
        : '开启 · 未选 agent（不会注入）'
  $('#injectLine').className = 'sub'
}

async function loadDistill() {
  if (state.backend !== 'embedded') return
  try {
    const wasRunning = state.distill?.running === true
    state.distill = await api('api/distill')
    renderDistill()
    if (wasRunning && !state.distill.running) {
      if (state.view === 'memory') void loadMemory()
      void loadActivity()
      void loadStatus()
    }
    if (state.distill.running) {
      clearTimeout(state.poll)
      state.poll = setTimeout(() => void loadDistill(), 1500)
    }
  } catch (err) {
    notice(`整理状态读取失败：${err.message}`)
  }
}

async function saveDistill(patch) {
  try {
    state.distill = await api('api/distill', { method: 'POST', body: patch })
    renderDistill()
    if (state.distill.running) void loadDistill()
  } catch (err) {
    notice(`设置失败：${err.message}`)
  }
}

async function runJob(path) {
  try {
    const res = await api(path, { method: 'POST', body: {} })
    if (res.running) {
      notice('已经有一轮在跑了，等它结束。')
      return
    }
    clearTimeout(state.poll)
    state.poll = setTimeout(() => void loadDistill(), 500)
  } catch (err) {
    notice(`启动失败：${err.message}`)
  }
}

// ----- 记忆活动 -----------------------------------------------------------

function originName(key) {
  return { user: '你', agent: 'agent', inferred: '从会话学到', imported: '导入', you: '你', tidy: '整理', expiry: '过期' }[key] ?? key
}

const ACTIVITY_TILES = [
  {
    key: 'created',
    label: '新增记忆',
    def: '每天新增的记忆：你添加的、agent 写入的、从会话学到的。同样的内容再次保存算更新，不算新增。',
    pick: (day) => Object.values(day.created || {}).reduce((n, v) => n + v, 0),
    value: (d) => `${(d.totals.created / d.days).toFixed(1)} 条/天`,
    sub: (d) =>
      `${d.totals.created} 条 · 你 ${d.totals.createdBy.user || 0} / agent ${
        (d.totals.createdBy.agent || 0) +
        (d.totals.createdBy.inferred || 0) +
        (d.totals.createdBy.imported || 0)
      }`
  },
  {
    key: 'recall',
    label: '召回率',
    def: 'agent 搜索记忆时至少找到一条的次数占比。页面自己的搜索和翻看记忆不算，否则会把指标冲淡。',
    pick: (day) => (day.searches > 0 ? day.found / day.searches : null),
    scale: 1,
    value: (d) =>
      d.totals.searches ? `${Math.round((d.totals.found / d.totals.searches) * 100)}%` : '还没有搜索',
    sub: (d) =>
      d.totals.searches
        ? `${d.totals.found}/${d.totals.searches} 次有结果 · 返回 ${d.totals.recalled} 条`
        : 'agent 还没搜过记忆'
  },
  {
    key: 'updated',
    label: '更新率',
    def: '更新次数与现在使用中的记忆数之比：内容/标签/置顶被改、手写编辑、整理合并。只改状态不算更新。',
    pick: (day) => (day.recorded ? day.updated : null),
    value: (d) =>
      d.active
        ? `${Math.round((d.totals.updated / d.active) * 100)}%`
        : d.totals.updated
          ? `${d.totals.updated} 次`
          : '—',
    sub: (d) => `${d.totals.updated} 次更新 · ${d.active} 条使用中`
  },
  {
    key: 'cleaned',
    label: '清理率',
    def: '离开使用的记忆与现在使用中的记忆数之比：你归档/删除、整理合并或搁置。删已归档的不重复计。',
    pick: (day) => (day.recorded ? Object.values(day.cleaned || {}).reduce((n, v) => n + v, 0) : null),
    value: (d) =>
      d.active
        ? `${Math.round((d.totals.cleaned / d.active) * 100)}%`
        : d.totals.cleaned
          ? `${d.totals.cleaned} 条`
          : '—',
    sub: (d) => `${d.totals.cleaned} 条清理 · ${d.active} 条使用中`
  },
  {
    key: 'injected',
    label: '注入会话',
    def: '网关第一次把续接包注入某个会话算一次；同一会话后续请求复用同一个缓存块，不重复计。',
    pick: (day) => day.injected,
    value: (d) => `${d.totals.injected} 个会话`,
    sub: (d) => `本周期召回 ${d.used} 条记忆`
  }
]

function activityDayText(key, day) {
  if ((key === 'updated' || key === 'cleaned') && !day.recorded) {
    return '开始统计前没有记录'
  }
  if (key === 'created') {
    const parts = Object.entries(day.created || {})
      .filter(([, n]) => n > 0)
      .map(([origin, n]) => `${originName(origin)} ${n}`)
    const total = Object.values(day.created || {}).reduce((n, v) => n + v, 0)
    return `${total} 条新记忆${parts.length ? `（${parts.join(' / ')}）` : ''}`
  }
  if (key === 'recall') {
    return day.searches
      ? `${day.found}/${day.searches} 次有结果 · 返回 ${day.recalled} 条`
      : '没有 agent 搜索'
  }
  if (key === 'updated') return `${day.updated} 次更新`
  if (key === 'cleaned') {
    const parts = Object.entries(day.cleaned || {})
      .filter(([, n]) => n > 0)
      .map(([origin, n]) => `${originName(origin)} ${n}`)
    const total = Object.values(day.cleaned || {}).reduce((n, v) => n + v, 0)
    return `${total} 条离开使用${parts.length ? `（${parts.join(' / ')}）` : ''}`
  }
  return `${day.injected} 个会话注入`
}

function sparkline(series, meta) {
  const box = el('div', 'spark')
  const values = series.map((day) => meta.pick(day))
  const max = meta.scale ?? Math.max(...values.filter((v) => typeof v === 'number'), 1)
  series.forEach((day, i) => {
    const bar = document.createElement('i')
    const value = values[i]
    if (typeof value !== 'number') {
      bar.className = 'zero'
      bar.style.background = 'transparent'
      bar.style.height = '2px'
      bar.title = `${day.day} · 无数据`
    } else {
      bar.style.height = value > 0 ? `${Math.max(3, Math.round((value / max) * 24))}px` : '2px'
      if (value === 0) bar.className = 'zero'
      bar.title = `${day.day} · ${activityDayText(meta.key, day)}`
    }
    if (i === series.length - 1) bar.classList.add('today')
    box.append(bar)
  })
  return box
}

function renderActivityChart() {
  const box = $('#activityChart')
  if (!box) return
  const data = state.activity.data
  const meta = ACTIVITY_TILES.find((item) => item.key === state.activity.open)
  if (!data || !meta) {
    box.hidden = true
    box.replaceChildren()
    return
  }
  box.hidden = false
  box.replaceChildren()
  const readout = el('p', 'activity-readout', meta.def)
  const values = data.series.map((day) => meta.pick(day))
  const max = meta.scale ?? Math.max(...values.filter((v) => typeof v === 'number'), 1)
  const bars = el('div', 'activity-bars')
  data.series.forEach((day, i) => {
    const value = values[i]
    const bar = document.createElement('button')
    bar.type = 'button'
    bar.title = `${day.day} · ${activityDayText(meta.key, day)}`
    bar.setAttribute('aria-label', bar.title)
    const fill = document.createElement('i')
    if (typeof value !== 'number') {
      bar.className = 'empty'
      bar.tabIndex = -1
    } else {
      fill.style.height = value > 0 ? `${Math.max(3, Math.round((value / max) * 118))}px` : '2px'
      if (value === 0) fill.className = 'zero'
    }
    if (i === data.series.length - 1) bar.classList.add('today')
    bar.append(fill)
    const show = () => {
      readout.textContent = `${day.day} · ${activityDayText(meta.key, day)}`
    }
    const reset = () => {
      readout.textContent = meta.def
    }
    bar.addEventListener('mouseenter', show)
    bar.addEventListener('focus', show)
    bar.addEventListener('mouseleave', reset)
    bar.addEventListener('blur', reset)
    bars.append(bar)
  })
  const axis = el('div', 'activity-axis')
  axis.append(el('span', '', data.series[0].day.slice(5)))
  if (data.series.length > 2) {
    axis.append(el('span', '', data.series[Math.floor(data.series.length / 2)].day.slice(5)))
  }
  axis.append(el('span', '', data.series[data.series.length - 1].day.slice(5)))
  const note = el('p', 'activity-note')
  if (data.series.some((day) => day.backfilled)) {
    note.textContent = `从 ${data.since} 开始逐日统计；之前只有「新增」按记忆自身的日期回填，其余指标没有历史。`
  } else if (data.series.every((day) => !day.recorded)) {
    note.textContent = '还没有逐日统计；过几天再来看趋势。'
  } else {
    note.textContent = '只存计数，不存记忆内容；数据留在本机。'
  }
  box.append(readout, bars, axis, note)
}

function renderActivity() {
  const wrap = $('#activityTiles')
  if (!wrap) return
  const data = state.activity.data
  wrap.replaceChildren()
  if (!data) {
    wrap.append(el('div', 'mem-none', '正在读取…'))
    return
  }
  const since = $('#activitySince')
  const bits = [`近 ${data.days} 天`, `使用中 ${data.active} 条`]
  if (data.candidate) bits.push(`待确认 ${data.candidate} 条`)
  if (data.series.some((day) => !day.recorded)) bits.push(`${data.since} 起逐日统计`)
  since.textContent = bits.join(' · ')
  for (const meta of ACTIVITY_TILES) {
    const tile = document.createElement('button')
    tile.type = 'button'
    tile.className = `stat-tile${state.activity.open === meta.key ? ' active' : ''}`
    tile.title = meta.def
    tile.append(
      el('span', 'stat-label', meta.label),
      el('strong', 'stat-value', meta.value(data)),
      el('span', 'stat-sub', meta.sub(data)),
      sparkline(data.series, meta)
    )
    tile.addEventListener('click', () => {
      state.activity.open = state.activity.open === meta.key ? null : meta.key
      renderActivity()
    })
    wrap.append(tile)
  }
  renderActivityChart()
}

async function loadActivity() {
  if (state.backend !== 'embedded') return
  try {
    state.activity.data = await api(`api/activity?days=${state.activity.days}`)
    renderActivity()
  } catch (err) {
    const wrap = $('#activityTiles')
    if (wrap) wrap.replaceChildren(el('div', 'mem-none', `活动读取失败：${err.message}`))
  }
}

// ----- L0 工作台交接卡 ----------------------------------------------------

async function loadHandoffs() {
  if (state.backend !== 'embedded') return
  try {
    state.handoff.data = await api('api/handoffs?limit=20')
    renderHandoffPanel()
  } catch (err) {
    notice(`交接卡读取失败：${err.message}`)
  }
}

function renderHandoffPanel() {
  const panel = $('#handoffPanel')
  if (!panel) return
  const data = state.handoff.data
  const list = data?.handoffs || []
  const live = list.filter((h) => !h.expired)
  const line = $('#handoffLine')
  if (line) {
    line.textContent = live.length
      ? `${live.length} 张有效交接卡（最新：${live[0].project || '全局'} · ${ago(live[0].createdAt)}）`
      : list.length
        ? `${list.length} 张历史交接卡（均超过 7 天，续接时自动回退最近会话快照）`
        : '暂无交接卡（agent 收工调用 memorysql_log_progress 或点击展开手动记录）'
  }
  const open = state.backend === 'embedded' && state.handoff.open
  panel.classList.toggle('open', open)
  const head = $('#handoffHead')
  if (head) head.setAttribute('aria-expanded', String(open))
  const more = $('#handoffMore')
  if (more) more.textContent = open ? '收起' : '展开'
  const body = $('#handoffBody')
  if (!body) return
  body.hidden = !open
  if (!open) {
    body.replaceChildren()
    return
  }

  const wrap = el('div', 'handoff-body')
  const top = el('div', 'handoff-top')
  top.append(
    el('span', 'muted hint', '7 天内最新的项目交接卡会在续接包与项目简报首屏置顶。'),
    button(
      state.handoff.adding ? '取消填写' : '+ 写交接卡',
      () => {
        state.handoff.adding = !state.handoff.adding
        state.handoff.draft = state.handoff.adding
          ? { projectId: data?.projects?.[0]?.id ?? '', done: '', nextSteps: '', blockers: '', files: '' }
          : null
        renderHandoffPanel()
      },
      state.handoff.adding ? 'ghost' : 'primary',
      '手动记录本轮工作台交接状态'
    )
  )
  wrap.append(top)

  if (state.handoff.adding && state.handoff.draft) {
    const draft = state.handoff.draft
    const form = el('div', 'mem-form handoff-form')
    const proj = el('select', 'field select')
    const none = el('option', '', '不指定项目（全局）')
    none.value = ''
    proj.append(none)
    for (const p of data?.projects || []) {
      const opt = el('option', '', p.name)
      opt.value = String(p.id)
      proj.append(opt)
    }
    proj.value = draft.projectId != null ? String(draft.projectId) : ''
    proj.addEventListener('change', () => {
      draft.projectId = proj.value ? Number(proj.value) : ''
    })
    const done = el('textarea', 'field')
    done.placeholder = '本轮完成了什么（必填）'
    done.value = draft.done
    done.addEventListener('input', () => {
      draft.done = done.value
    })
    const next = el('input', 'field')
    next.type = 'text'
    next.placeholder = '下一步计划（可选）'
    next.value = draft.nextSteps
    next.addEventListener('input', () => {
      draft.nextSteps = next.value
    })
    const blockers = el('input', 'field')
    blockers.type = 'text'
    blockers.placeholder = '阻塞 / 风险 / 未提交项（可选）'
    blockers.value = draft.blockers
    blockers.addEventListener('input', () => {
      draft.blockers = blockers.value
    })
    const files = el('input', 'field')
    files.type = 'text'
    files.placeholder = '涉及文件路径，逗号分隔（可选）'
    files.value = draft.files
    files.addEventListener('input', () => {
      draft.files = files.value
    })
    const acts = el('div', 'acts')
    acts.append(
      el('span', 'grow'),
      button(
        '保存交接卡',
        async () => {
          try {
            await api('api/handoffs', {
              method: 'POST',
              body: {
                projectId: draft.projectId || undefined,
                done: draft.done,
                nextSteps: draft.nextSteps,
                blockers: draft.blockers,
                touchedFiles: draft.files
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean)
              }
            })
            state.handoff.adding = false
            state.handoff.draft = null
            await loadHandoffs()
            void loadStatus()
          } catch (err) {
            notice(`交接卡保存失败：${err.message}`)
          }
        },
        'primary',
        '写入 L0 工作台交接卡'
      )
    )
    form.append(proj, done, next, blockers, files, acts)
    wrap.append(form)
  }

  if (list.length === 0) {
    wrap.append(el('div', 'mem-none', '还没有交接卡。'))
  } else {
    const cards = el('div', 'handoff-list')
    for (const h of list) {
      const card = el('div', `handoff-card${h.expired ? ' expired' : ''}`)
      const ch = el('div', 'handoff-card-head')
      ch.append(
        el('strong', '', h.project || '全局交接'),
        el('b', 'sid', `#${h.id}`),
        el('span', 'tag', h.expired ? '已过 7 天' : '7 天内有效')
      )
      const metaBits = [ago(h.createdAt)]
      if (h.agent) metaBits.push(`来自 ${h.agent}`)
      if (h.sourceSessionId) metaBits.push(`会话 #${h.sourceSessionId}`)
      ch.append(el('span', 'muted', metaBits.filter(Boolean).join(' · ')))
      ch.append(el('span', 'grow'))
      const sure = state.handoff.removing === h.id
      ch.append(
        button(
          sure ? '确认删除' : '删除',
          async () => {
            if (!sure) {
              state.handoff.removing = h.id
              renderHandoffPanel()
              return
            }
            state.handoff.removing = null
            try {
              await api('api/handoffs/remove', { method: 'POST', body: { id: h.id } })
              await loadHandoffs()
              void loadStatus()
            } catch (err) {
              notice(`删除交接卡失败：${err.message}`)
            }
          },
          sure ? 'danger-fill' : 'danger',
          sure ? '再点一次删除这张交接卡' : '删除这张交接卡'
        )
      )
      card.append(ch)
      card.append(el('div', 'handoff-field', `已完成：${h.done}`))
      if (h.nextSteps) card.append(el('div', 'handoff-field', `下一步：${h.nextSteps}`))
      if (h.blockers) card.append(el('div', 'handoff-field warn', `阻塞/注意：${h.blockers}`))
      if (Array.isArray(h.touchedFiles) && h.touchedFiles.length > 0) {
        card.append(el('div', 'handoff-field muted', `涉及文件：${h.touchedFiles.join(', ')}`))
      }
      cards.append(card)
    }
    wrap.append(cards)
  }
  body.replaceChildren(wrap)
}

// ----- 记忆：列表 ----------------------------------------------------------

function memQuery() {
  const qs = new URLSearchParams()
  qs.set('status', state.mem.status)
  if (state.mem.status === 'active' && state.mem.tier) qs.set('tier', state.mem.tier)
  if (state.mem.scope) qs.set('scope', state.mem.scope)
  if (state.mem.q.trim()) qs.set('q', state.mem.q.trim())
  qs.set('limit', '300')
  return qs.toString()
}

async function loadMemory() {
  if (state.backend !== 'embedded') return
  try {
    const data = await api(`api/memories?${memQuery()}`)
    state.mem.data = data
    renderMemBar()
    renderMemList()
  } catch (err) {
    notice(`记忆加载失败：${err.message}`)
  }
}

function renderMemBar() {
  const data = state.mem.data
  if (!data) return
  const counts = data.counts || {}
  for (const button of document.querySelectorAll('#memStatus button')) {
    const status = button.dataset.status || 'active'
    const tier = button.dataset.tier || ''
    const label =
      status === 'active'
        ? tier === 'core'
          ? '常驻核心'
          : tier === 'recall'
            ? '按需经验'
            : '全部有效'
        : status === 'candidate'
          ? '待确认'
          : '已归档'
    const count =
      status === 'active' && tier === 'core'
        ? counts.core || 0
        : status === 'active' && tier === 'recall'
          ? counts.recall || 0
          : counts[status] || 0
    button.textContent = count ? `${label} · ${count}` : label
    button.classList.toggle('active', state.mem.status === status && (state.mem.tier || '') === tier)
  }

  const scope = $('#memScope')
  const current = state.mem.scope
  scope.replaceChildren()
  const all = el('option', '', '全部作用域')
  all.value = ''
  scope.append(all)
  const global = el('option', '', '全局')
  global.value = 'global'
  scope.append(global)
  for (const project of data.projects || []) {
    const option = el('option', '', `项目 · ${project.name}`)
    option.value = `project:${project.id}`
    scope.append(option)
  }
  scope.value = current
}

function memRow(memory) {
  const open = state.mem.open === memory.id
  const row = el('div', `mem${open ? ' open' : ''}`)
  const head = el('div', 'mem-head')
  const main = el('div', 'mem-main')
  main.append(el('div', `mem-name${open ? ' open' : ''}`, open ? memory.text : folded(memory.text)))
  const scope = memory.scope === 'global' ? '全局' : memory.project ? `项目 · ${memory.project}` : '项目'
  const bits = [`#${memory.id}`, scope]
  if (memory.topicKey) bits.push(`主题 ${memory.topicKey}`)
  if (memory.supersededBy) bits.push(`已被 #${memory.supersededBy} 取代`)
  bits.push(...(memory.tags || []).map((t) => `#${t}`))
  if (memory.source === 'user') bits.push('手动')
  else if (memory.agent) bits.push(`来自 ${memory.agent}`)
  if (memory.accessCount > 0) {
    bits.push(`召回 ${memory.accessCount} 次${memory.lastAccessAt ? ` · ${ago(memory.lastAccessAt)}` : ''}`)
  }
  main.append(el('div', 'mem-sub', bits.join(' · ')))
  const tags = el('div', 'mem-tags')
  tags.append(
    el(
      'span',
      `tag ${memory.tier === 'core' ? 'tier-core' : 'tier-recall'}`,
      memory.tier === 'core' ? '核心' : '经验'
    )
  )
  if (memory.source === 'user') tags.append(el('span', 'tag lock', '手写'))
  else if (memory.locked) tags.append(el('span', 'tag lock', '置顶'))
  tags.append(
    el('span', `tag${memory.kind === 'pitfall' ? ' pitfall' : ''}`, KIND_LABEL[memory.kind] || memory.kind)
  )
  head.append(main, tags, el('span', 'chev', '›'))
  head.addEventListener('click', () => {
    state.mem.removing = null
    state.mem.draft = null
    state.mem.open = open ? null : memory.id
    renderMemList()
  })
  row.append(head)
  if (open) row.append(memDetail(memory))
  return row
}

function memDetail(memory) {
  const data = state.mem.data || {}
  const projects = data.projects || []
  const draft =
    state.mem.draft ||
    (state.mem.draft = {
      id: memory ? memory.id : null,
      text: memory ? memory.text : '',
      kind: memory ? memory.kind : 'fact',
      tier: memory ? memory.tier || 'recall' : 'core',
      topicKey: memory?.topicKey ?? '',
      scope: memory ? memory.scope : 'global',
      projectId: memory?.projectId ?? projects[0]?.id ?? null,
      tags: memory ? (memory.tags || []).join(', ') : '',
      why: memory?.why ?? ''
    })
  const box = el('div', 'mem-detail')
  const form = el('div', 'mem-form')

  const text = el('textarea', 'field')
  text.value = draft.text
  text.placeholder = '要记住什么，一句话，例如：这个仓库用 pnpm，不要用 npm'
  text.addEventListener('input', () => {
    draft.text = text.value
  })
  form.append(text)

  const line = el('div', 'mem-line')
  const kind = el('select', 'field select')
  kind.title = '记忆类型：画像 / 偏好 / 决策 / 踩坑与规程 / 事实'
  for (const value of KIND_OPTIONS) {
    const option = el('option', '', KIND_LABEL[value])
    option.value = value
    kind.append(option)
  }
  kind.value = draft.kind
  kind.addEventListener('change', () => {
    draft.kind = kind.value
  })

  const tier = el('select', 'field select')
  tier.title = 'L1 常驻核心每次续接稳定带入；L2 按需经验经任务与搜索动态召回'
  const coreOpt = el('option', '', '常驻核心 (L1)')
  coreOpt.value = 'core'
  const recallOpt = el('option', '', '按需经验 (L2)')
  recallOpt.value = 'recall'
  tier.append(coreOpt, recallOpt)
  tier.value = draft.tier
  tier.addEventListener('change', () => {
    draft.tier = tier.value
  })

  const scope = el('select', 'field select')
  scope.title = '全局记忆所有项目都能用；项目记忆只在该项目续接时出现'
  const global = el('option', '', '全局')
  global.value = 'global'
  scope.append(global)
  const project = el('option', '', '项目')
  project.value = 'project'
  scope.append(project)
  scope.value = draft.scope
  scope.addEventListener('change', () => {
    draft.scope = scope.value
    projectPick.disabled = scope.value !== 'project'
  })

  const projectPick = el('select', 'field select')
  projectPick.title = '项目记忆归属的项目'
  for (const item of projects) {
    const option = el('option', '', item.name)
    option.value = String(item.id)
    projectPick.append(option)
  }
  projectPick.value = draft.projectId != null ? String(draft.projectId) : String(projects[0]?.id ?? '')
  projectPick.disabled = draft.scope !== 'project'
  projectPick.addEventListener('change', () => {
    draft.projectId = Number(projectPick.value) || null
  })

  const tags = el('input', 'field grow')
  tags.type = 'text'
  tags.placeholder = '标签，用逗号分隔'
  tags.title = '标签也会进搜索；最多 10 个'
  tags.value = draft.tags
  tags.addEventListener('input', () => {
    draft.tags = tags.value
  })

  line.append(kind, tier, scope, projectPick, tags)
  form.append(line)

  const topic = el('input', 'field')
  topic.type = 'text'
  topic.placeholder = '主题键（可选，例如 arch/storage；同主题新记忆会自动取代旧版本）'
  topic.title = '可选主题槽位键：按主题管理同一事项的演进'
  topic.value = draft.topicKey
  topic.addEventListener('input', () => {
    draft.topicKey = topic.value
  })
  form.append(topic)

  const why = el('input', 'field')
  why.type = 'text'
  why.placeholder = '为什么（可选，模型整理时会参考）'
  why.title = '为什么记这条；模型整理/合并时会参考'
  why.value = draft.why
  why.addEventListener('input', () => {
    draft.why = why.value
  })
  form.append(why)

  const acts = el('div', 'acts')
  if (memory) {
    acts.append(
      button(
        memory.tier === 'core' ? '移回经验' : '升为核心',
        () =>
          act('api/memories/tier', {
            id: memory.id,
            tier: memory.tier === 'core' ? 'recall' : 'core'
          }),
        '',
        memory.tier === 'core'
          ? '移入 L2 按需经验库（不再占常驻核心首屏，搜索与 task 仍可召回）'
          : '升入 L1 常驻核心槽（每次续接稳定带入，不做时间衰减）'
      )
    )
    if (memory.source !== 'user') {
      acts.append(
        button(
          memory.locked ? '取消置顶' : '置顶',
          async () => {
            await act('api/memories/pin', { id: memory.id, pinned: !memory.locked })
          },
          '',
          '置顶（锁定）后，模型整理永远不会改动这条'
        )
      )
    }
    if (memory.status === 'candidate') {
      acts.append(
        button(
          '确认',
          () => act('api/memories/status', { ids: [memory.id], status: 'active' }),
          '',
          '确认这条候选；确认后才会进入续接包'
        )
      )
    } else if (memory.status === 'active') {
      acts.append(
        button(
          '归档',
          () => act('api/memories/status', { ids: [memory.id], status: 'archived' }),
          '',
          '归档后不再进入续接包（可随时恢复）'
        )
      )
    } else {
      acts.append(
        button(
          '恢复',
          () => act('api/memories/status', { ids: [memory.id], status: 'active' }),
          '',
          '恢复为「使用中」，重新进入续接包'
        )
      )
    }
    const sure = state.mem.removing === memory.id
    acts.append(
      button(
        sure ? '确认删除' : '删除',
        () => {
          if (!sure) {
            state.mem.removing = memory.id
            renderMemList()
            return
          }
          state.mem.removing = null
          void act('api/memories/remove', { ids: [memory.id] })
        },
        sure ? 'danger-fill' : 'danger',
        sure ? '再点一次彻底删除这条记忆' : '删除这条记忆（打 deleted 标记，不再出现在搜索/续接包）'
      )
    )
  }
  acts.append(el('span', 'grow'))
  acts.append(
    button(
      '取消',
      () => {
        state.mem.open = null
        state.mem.draft = null
        state.mem.removing = null
        renderMemList()
      },
      '',
      '放弃这次编辑'
    )
  )
  acts.append(
    button(
      memory ? '保存' : '记住',
      async () => {
        try {
          await api('api/memories', {
            method: 'POST',
            body: {
              id: draft.id ?? undefined,
              text: draft.text,
              kind: draft.kind,
              tier: draft.tier,
              topicKey: draft.topicKey,
              scope: draft.scope,
              projectId: draft.scope === 'project' ? draft.projectId : undefined,
              tags: draft.tags
                .split(',')
                .map((t) => t.trim())
                .filter(Boolean),
              why: draft.why
            }
          })
          state.mem.open = null
          state.mem.draft = null
          await loadMemory()
          void loadActivity()
        } catch (err) {
          notice(`保存失败：${err.message}`)
        }
      },
      'primary',
      memory ? '保存修改（这条会标记为手写，整理不会改动）' : '写入本地记忆库（手写记忆，整理不会改动）'
    )
  )
  form.append(acts)
  box.append(form)
  return box
}

function button(label, onClick, className = '', title = '') {
  const node = el('button', className, label)
  if (title) node.title = title
  node.type = 'button'
  node.addEventListener('click', (event) => {
    event.stopPropagation()
    void onClick()
  })
  return node
}

async function act(path, body) {
  try {
    await api(path, { method: 'POST', body })
    await loadMemory()
    void loadActivity()
  } catch (err) {
    notice(`操作失败：${err.message}`)
  }
}

function renderMemList() {
  const list = $('#memList')
  if (!list) return
  const data = state.mem.data
  if (!data) {
    list.replaceChildren(el('div', 'mem-none', '正在加载记忆…'))
    return
  }
  list.replaceChildren()
  if (state.mem.open === 'new') {
    const wrap = el('div', 'mem open')
    wrap.append(memDetail(null))
    list.append(wrap)
  }
  for (const memory of data.memories || []) list.append(memRow(memory))
  if (!(data.memories || []).length && state.mem.open !== 'new') {
    const query = state.mem.q.trim()
    if (query) {
      const empty = el('div', 'mem-none', `没有匹配「${query}」的记忆。`)
      empty.append(
        document.createElement('br'),
        button(
          '去搜索会话和消息',
          () => {
            state.mem.q = ''
            const input = $('#memSearch')
            if (input) input.value = ''
            state.search.scope = ''
            switchView('search')
            $('#query').value = query
            $('#searchForm').requestSubmit()
          },
          'ghost',
          '到「搜索」页在会话标题、消息和记忆里搜同样的关键词'
        )
      )
      list.append(empty)
    } else {
      const text =
        state.mem.status === 'candidate'
          ? '没有待确认的记忆。'
          : state.mem.status === 'archived'
            ? '没有归档的记忆。'
            : '还没有记忆。可以告诉 agent「记住…」，或点右上角添加。'
      list.append(el('div', 'mem-none', text))
    }
  }
}

// ----- 项目 ----------------------------------------------------------------

async function loadProjects() {
  try {
    const body = await api('api/projects?limit=100')
    state.projects = Array.isArray(body.projects) ? body.projects : []
    renderProjects()
    renderSearchScope()
  } catch (err) {
    notice(`项目加载失败：${err.message}`)
  }
}

function renderProjects() {
  const filter = $('#filter').value.trim().toLowerCase()
  const list = state.projects.filter((p) => {
    if (!filter) return true
    return `${p.name ?? ''} ${p.path ?? ''}`.toLowerCase().includes(filter)
  })
  $('#projectCount').textContent = `(${state.projects.length})`
  const ul = $('#projectList')
  ul.replaceChildren()
  for (const project of list) {
    const li = document.createElement('li')
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `project${state.selected?.id === project.id ? ' active' : ''}`
    const name = el('span', 'pname', project.name || `项目 #${project.id}`)
    const path = el('span', 'ppath', project.path || '')
    const meta = el(
      'em',
      '',
      `${project.sessions ?? 0} 个会话${project.lastActive ? ` · ${fmtDay(project.lastActive)}` : ''}`
    )
    btn.append(name, path, meta)
    btn.addEventListener('click', () => selectProject(project))
    li.append(btn)
    ul.append(li)
  }
  if (list.length === 0) ul.append(el('li', 'muted pad', '没有匹配的项目'))
}

function projectArg() {
  return state.selected ? state.selected.path || state.selected.name : ''
}

async function selectProject(project) {
  state.selected = project
  $('#detailTitle').textContent = project.name || `项目 #${project.id}`
  renderProjects()
  await loadTab()
}

function setGenerateVisible(visible) {
  const node = $('#digestGenerate')
  if (node) node.hidden = !visible
}

async function loadTab() {
  if (!state.selected) return
  const body = $('#detailBody')
  body.classList.remove('empty')
  body.textContent = '加载中…'
  const project = projectArg()
  try {
    if (state.tab === 'sessions') {
      setGenerateVisible(false)
      const qs = new URLSearchParams({ project, limit: '30' })
      if (state.agent) qs.set('agent', state.agent)
      const data = await api(`api/sessions?${qs.toString()}`)
      renderSessions(data.sessions)
      return
    }
    setGenerateVisible(state.tab === 'digest')
    const qs = new URLSearchParams({ project })
    if (state.agent) qs.set('agent', state.agent)
    const path = state.tab === 'digest' ? 'api/digest' : 'api/context'
    const data = await api(`${path}?${qs.toString()}`)
    const pre = el('pre', 'result', data.text || '(没有内容)')
    body.replaceChildren(pre)
  } catch (err) {
    body.textContent = `加载失败：${err.message}`
  }
}

// ----- 从 MemorySQL 应用导入 ------------------------------------------------
// 桌面应用全量扫描各 agent 自己的存储；插件只能看到经过 magpie 网关的会话。
// 记忆页里单独一块可折叠区：列出应用库会话，勾选后合并进插件库（只读应用库）。

async function loadAppStatus() {
  if (state.backend !== 'embedded') {
    state.app = null
    return
  }
  try {
    state.app = await api('api/app/status')
  } catch {
    state.app = null
  }
}

function appLine(app) {
  if (!app) return '读取应用状态…'
  if (!app.enabled) return '未开启（打开后可浏览应用里的会话）'
  if (!app.available) return '已开启 · 未找到应用数据库'
  const bits = [`插件里 ${app.total ?? 0} 场会话`]
  if (app.dbPath) bits.push(app.dbPath)
  return bits.join(' · ')
}

async function loadAppSessions() {
  state.appList.sessions = []
  state.appList.error = ''
  state.appList.filteredBy = 'all'
  // 记忆页没有「当前项目」，列表始终跨项目
  state.appList.all = true
  if (!state.app?.enabled || !state.app?.available) return
  state.appList.loading = true
  try {
    const qs = new URLSearchParams({ limit: '50' })
    if (state.agent) qs.set('agent', state.agent)
    const data = await api(`api/app/sessions?${qs.toString()}`)
    state.appList.sessions = Array.isArray(data.sessions) ? data.sessions : []
    state.appList.filteredBy = data.filteredBy || 'all'
    state.appList.total = data.total ?? state.appList.sessions.length
  } catch (err) {
    state.appList.error = err.message
  } finally {
    state.appList.loading = false
  }
  // 丢掉已不在列表里的勾选
  const visible = new Set(state.appList.sessions.map((session) => session.appId))
  for (const id of [...state.appPicked]) if (!visible.has(id)) state.appPicked.delete(id)
}

// 记忆页打开/刷新时调用：状态总是重读；展开且可用时才读会话清单。
async function refreshAppPanel() {
  if (state.backend !== 'embedded') return
  await loadAppStatus()
  if (state.appOpen && state.app?.enabled && state.app?.available) await loadAppSessions()
  renderAppPanel()
}

function renderAppPanel() {
  const panel = $('#appImportPanel')
  if (!panel) return
  const line = $('#appImportLine')
  if (line) {
    line.textContent = appLine(state.app)
    line.title = state.app?.error || '应用全量扫描各 agent；勾选的会话会合并进插件库，不会改动应用库'
  }
  const open = state.backend === 'embedded' && state.appOpen
  panel.classList.toggle('open', open)
  const head = $('#appImportHead')
  if (head) head.setAttribute('aria-expanded', String(open))
  const more = $('#appImportMore')
  if (more) more.textContent = open ? '收起' : '展开'
  const body = $('#appImportBody')
  if (!body) return
  body.hidden = !open
  if (open) body.replaceChildren(renderAppImportBody())
  else body.replaceChildren()
}

async function toggleAppPanel() {
  state.appOpen = !state.appOpen
  await refreshAppPanel()
}

function renderAppImportBody() {
  const app = state.app
  const wrap = el('div', 'app-body')

  const top = el('div', 'app-row-top')
  const switchLabel = el('label', 'switch')
  switchLabel.title = '打开后可以浏览应用里的会话，勾选导入到插件库'
  const toggle = document.createElement('input')
  toggle.type = 'checkbox'
  toggle.id = 'appImportOn'
  toggle.checked = Boolean(app?.enabled)
  toggle.addEventListener('change', () => void saveAppImport({ enabled: toggle.checked }))
  switchLabel.append(toggle, el('span'))

  const who = el('div', 'who')
  who.append(el('span', 'sub', appLine(app)))
  const refresh = el('button', 'ghost', '刷新')
  refresh.type = 'button'
  refresh.disabled = !app?.enabled || !app?.available
  refresh.addEventListener('click', () => void refreshAppPanel())
  top.append(switchLabel, who, refresh)
  wrap.append(top)

  const actions = el('div', 'app-sync-actions')
  const dir = el('input', 'field')
  dir.type = 'text'
  dir.id = 'appSyncDir'
  dir.value = app?.dataDir || ''
  dir.placeholder = '应用数据目录（默认自动检测）'
  dir.title = '填 MemorySQL 应用的数据目录（含 memory.db）或 memory.db 的完整路径；留空自动检测'
  const save = el('button', 'ghost', '保存路径')
  save.type = 'button'
  save.addEventListener('click', () => void saveAppImport({ dataDir: dir.value.trim() }))
  const importBtn = el(
    'button',
    'primary',
    `导入所选${state.appPicked.size ? `（${state.appPicked.size}）` : ''}`
  )
  importBtn.type = 'button'
  importBtn.id = 'appImportRun'
  importBtn.disabled = !app?.enabled || !app?.available || state.appPicked.size === 0
  importBtn.addEventListener('click', () => void importPickedAppSessions(importBtn))
  actions.append(dir, save, importBtn)
  wrap.append(actions)

  if (!app?.enabled) {
    wrap.append(el('p', 'muted hint', '打开上面的开关后，这里会列出应用里的会话。'))
    return wrap
  }
  if (!app?.available) {
    wrap.append(
      el('p', 'muted hint', app?.error || '没有找到 MemorySQL 应用数据库（应用还没打开过时不会建库）')
    )
    const retry = el('button', 'ghost', '重新检测')
    retry.type = 'button'
    retry.addEventListener('click', () => void refreshAppPanel())
    wrap.append(retry)
    return wrap
  }
  if (state.appList.loading) {
    wrap.append(el('p', 'muted hint', '正在读取应用里的会话…'))
    return wrap
  }
  if (state.appList.error) {
    wrap.append(el('p', 'muted hint err', state.appList.error))
    return wrap
  }

  const sessions = state.appList.sessions
  if (sessions.length === 0) {
    wrap.append(el('p', 'muted hint', '应用里还没有可导入的会话。'))
    return wrap
  }

  const list = el('div', 'app-list')
  for (const session of sessions) list.append(renderAppSessionRow(session))
  wrap.append(list)

  const foot = el('div', 'app-sync-foot')
  foot.append(el('span', 'muted', `最近 ${sessions.length} 场（全部项目）`))
  wrap.append(foot)
  return wrap
}

function renderAppSessionRow(session) {
  const row = el('label', 'app-row')
  const cb = document.createElement('input')
  cb.type = 'checkbox'
  cb.checked = state.appPicked.has(session.appId)
  cb.title = '勾选后点「导入所选」合并进插件库；已导入的再导入会补全消息'
  cb.addEventListener('change', () => {
    if (cb.checked) state.appPicked.add(session.appId)
    else state.appPicked.delete(session.appId)
    const btn = $('#appImportRun')
    if (btn) {
      btn.textContent = `导入所选${state.appPicked.size ? `（${state.appPicked.size}）` : ''}`
      btn.disabled = state.appPicked.size === 0
    }
  })
  const body = el('span', 'app-row-body')
  body.append(el('strong', '', session.title || `应用会话 #${session.appId}`))
  const bits = [
    `#${session.appId}`,
    session.agent || '?',
    fmtDay(session.lastMessageAt || session.startedAt),
    `${session.messageCount ?? 0} 条`
  ]
  if (session.isSubagent) bits.push('子代理')
  if (session.projectName && state.appList.all) bits.push(session.projectName)
  body.append(el('span', 'app-row-meta', bits.filter(Boolean).join(' · ')))
  row.append(cb, body)
  if (session.imported) {
    const complete = Number(session.pluginMessages || 0) >= Number(session.messageCount || 0)
    row.append(el('span', 'app-badge', complete ? '已导入' : '已导入 · 可补全'))
  }
  return row
}

async function saveAppImport(body) {
  try {
    await api('api/app/config', { method: 'POST', body })
    notice('')
  } catch (err) {
    notice(`应用导入设置失败：${err.message}`)
  }
  await refreshAppPanel()
}

async function importPickedAppSessions(button) {
  const ids = [...state.appPicked]
  if (ids.length === 0) return
  if (button) {
    button.disabled = true
    button.textContent = '导入中…'
  }
  try {
    const data = await api('api/app/import', { method: 'POST', body: { ids } })
    const failed = data.failed || 0
    const n = data.imported || 0
    if (failed) {
      const first = (data.results || []).find((r) => r.error)
      notice(`已导入 ${n} 场，${failed} 场失败：${first?.error || '未知错误'}`)
    } else {
      notice(`已从应用导入 ${n} 场会话（已合并进插件库）。`)
    }
    state.appPicked.clear()
    await refreshAppPanel()
    void loadStatus()
    void loadProjects()
    void loadActivity()
  } catch (err) {
    notice(`导入失败：${err.message}`)
    if (button) {
      button.disabled = false
      button.textContent = '导入所选'
    }
  }
}

// ----- 与应用双向同步记忆 ------------------------------------------------

async function loadAppSyncStatus() {
  if (state.backend !== 'embedded') {
    state.appSync = null
    return
  }
  try {
    state.appSync = await api('api/app/sync')
  } catch {
    state.appSync = null
  }
}

function appSyncTime(ts) {
  if (!ts) return ''
  try {
    return new Date(ts).toLocaleString('zh-CN', { hour12: false })
  } catch {
    return String(ts)
  }
}

function appSyncLine(data) {
  if (!data) return '读取状态…'
  if (!data.enabled) return '未开启（打开后与应用双向合并记忆与交接卡）'
  const bits = ['已开启']
  if (data.running) bits.push('同步中…')
  else if (data.lastError) bits.push('最近同步失败')
  else if (data.lastAt) bits.push(`上次同步 ${appSyncTime(data.lastAt)}`)
  else bits.push('尚未同步')
  if (data.available === false) bits.push('未找到应用')
  return bits.join(' · ')
}

async function refreshAppSyncPanel() {
  if (state.backend !== 'embedded') return
  await loadAppSyncStatus()
  renderAppSyncPanel()
}

function renderAppSyncPanel() {
  const panel = $('#appSyncPanel')
  if (!panel) return
  const line = $('#appSyncLine')
  if (line) line.textContent = appSyncLine(state.appSync)
  const open = state.backend === 'embedded' && state.appSyncOpen
  panel.classList.toggle('open', open)
  const head = $('#appSyncHead')
  if (head) head.setAttribute('aria-expanded', String(open))
  const more = $('#appSyncMore')
  if (more) more.textContent = open ? '收起' : '展开'
  const body = $('#appSyncBody')
  if (!body) return
  body.hidden = !open
  if (open) body.replaceChildren(renderAppSyncBody())
  else body.replaceChildren()
}

async function toggleAppSyncPanel() {
  state.appSyncOpen = !state.appSyncOpen
  await refreshAppSyncPanel()
}

function renderAppSyncBody() {
  const data = state.appSync
  const wrap = el('div', 'app-body')

  const top = el('div', 'app-row-top')
  const switchLabel = el('label', 'switch')
  switchLabel.title = '开启后自动在插件与 MemorySQL 应用之间双向合并记忆和交接卡'
  const toggle = document.createElement('input')
  toggle.type = 'checkbox'
  toggle.id = 'appSyncOn'
  toggle.checked = Boolean(data?.enabled)
  toggle.addEventListener('change', () => void saveAppSync({ enabled: toggle.checked }))
  switchLabel.append(toggle, el('span'))

  const who = el('div', 'who')
  who.append(el('span', 'sub', appSyncLine(data)))
  const runBtn = el('button', 'primary', data?.running ? '同步中…' : '立即同步')
  runBtn.type = 'button'
  runBtn.id = 'appSyncRun'
  runBtn.disabled = !data?.enabled || Boolean(data?.running)
  runBtn.addEventListener('click', () => void runAppSyncNow(runBtn))
  top.append(switchLabel, who, runBtn)
  wrap.append(top)

  const result = data?.lastResult
  if (result) {
    const pushed = result.pushed || {}
    const pulled = result.pulled || {}
    const applied = result.applied || {}
    wrap.append(
      el(
        'p',
        'muted hint',
        `上次同步 ${appSyncTime(result.at)}：推送插件变更 记忆 ${pushed.memories ?? 0} · 交接卡 ${
          pushed.handoffs ?? 0
        }；从应用读取 记忆 ${pulled.memories ?? 0} · 交接卡 ${pulled.handoffs ?? 0}；应用内合并 记忆 ${
          applied.memories ?? 0
        } · 交接卡 ${applied.handoffs ?? 0}${result.appVersion ? `（应用 v${result.appVersion}）` : ''}`
      )
    )
  }
  if (data?.deviceId) wrap.append(el('p', 'muted hint', `插件同步设备 ID：${data.deviceId}`))
  if (data?.available === false) {
    wrap.append(
      el('p', 'muted hint', '未找到运行中的 MemorySQL 应用：请先打开应用，并确认设置里「MCP 服务」处于开启状态。')
    )
  }
  if (data?.lastError) wrap.append(el('p', 'muted hint err', `最近失败：${data.lastError}`))
  if (!data?.enabled) {
    wrap.append(
      el(
        'p',
        'muted hint',
        '开启后：应用里新增/整理/归档的记忆与工作台交接卡会合并进插件库；插件里通过工具写入、整理、归档的记忆与交接卡也会写回应用（按 updated_at 后写胜出，删除用墓碑传播）。两套数据库文件互不直接写对方。'
      )
    )
  }
  return wrap
}

async function saveAppSync(body) {
  try {
    const data = await api('api/app/sync/config', { method: 'POST', body })
    state.appSync = data
    if (data.enabled && data.run && !data.run.ok) {
      notice(`已开启双向同步，但首次同步未成功：${data.run.error || '应用未运行'}`)
    } else if (data.enabled) {
      notice('已开启与 MemorySQL 应用的双向记忆同步。')
    } else if (data.ok !== false) {
      notice('已关闭与应用的双向记忆同步。')
    } else {
      notice(`同步设置失败：${data.error || '未知错误'}`)
    }
  } catch (err) {
    notice(`同步设置失败：${err.message}`)
  }
  await refreshAppSyncPanel()
  if (state.appSync?.enabled) {
    await loadMemory()
    await loadHandoffs()
    await loadActivity()
  }
}

async function runAppSyncNow(button) {
  if (button) {
    button.disabled = true
    button.textContent = '同步中…'
  }
  try {
    const data = await api('api/app/sync/run', { method: 'POST', body: {} })
    if (data.ok) {
      const pushed = data.pushed || {}
      const pulled = data.pulled || {}
      const applied = data.applied || {}
      notice(
        `同步完成：读取应用 记忆 ${pulled.memories ?? 0} · 交接卡 ${pulled.handoffs ?? 0}，合并 记忆 ${
          applied.memories ?? 0
        } · 交接卡 ${applied.handoffs ?? 0}，推送插件变更 记忆 ${pushed.memories ?? 0} · 交接卡 ${
          pushed.handoffs ?? 0
        }`
      )
    } else {
      notice(`同步失败：${data.error || '未知错误'}`)
    }
  } catch (err) {
    notice(`同步失败：${err.message}`)
  }
  await refreshAppSyncPanel()
  await loadMemory()
  await loadHandoffs()
  await loadActivity()
}

// ----- 给 agent 的使用指引 -------------------------------------------------

function renderGuide() {
  const pre = $('#guidePrompt')
  if (!pre) return
  if (pre.textContent !== GUIDE_PROMPT) pre.textContent = GUIDE_PROMPT
  const open = state.guideOpen
  const panel = $('#guidePanel')
  if (panel) panel.classList.toggle('open', open)
  const head = $('#guideHead')
  if (head) head.setAttribute('aria-expanded', String(open))
  const more = $('#guideMore')
  if (more) more.textContent = open ? '收起' : '展开'
  const body = $('#guideBody')
  if (body) body.hidden = !open
}

// 沙箱 iframe 里 navigator.clipboard 常被拒：退回「选中 + execCommand」，
// 都失败就把整段选中，提示用户自己按 Ctrl+C。
async function copyGuide() {
  const btn = $('#guideCopy')
  const hint = $('#guideCopyHint')
  let ok = false
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(GUIDE_PROMPT)
      ok = true
    }
  } catch {
    /* try the fallback below */
  }
  if (!ok) {
    const pre = $('#guidePrompt')
    try {
      const range = document.createRange()
      range.selectNodeContents(pre)
      const sel = window.getSelection()
      sel.removeAllRanges()
      sel.addRange(range)
      ok = document.execCommand('copy')
    } catch {
      ok = false
    }
  }
  if (hint) {
    hint.textContent = ok ? '已复制，粘贴到 agent 的规则文件即可。' : '已选中，请按 Ctrl+C 复制。'
    hint.className = ok ? 'muted ok' : 'muted err'
  }
  if (btn) {
    const old = '复制提示词'
    btn.textContent = ok ? '已复制' : '已选中'
    setTimeout(() => {
      btn.textContent = old
      if (hint) {
        hint.textContent = ''
        hint.className = 'muted'
      }
    }, 2500)
  }
}

function renderSessions(sessions) {
  const body = $('#detailBody')
  const wrap = el('div', 'sessions')
  const list = Array.isArray(sessions) ? sessions : []
  let focusInput = null
  for (const session of list) {
    const row = el('div', 'session-row')
    if (state.sess.renaming === session.id) {
      const input = el('input', 'field session-rename')
      input.type = 'text'
      input.maxLength = 200
      input.value = session.title || ''
      input.placeholder = '会话标题'
      input.title = '回车保存，Esc 取消'
      const save = () => void renameSession(session.id, input.value)
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          save()
        } else if (event.key === 'Escape') {
          state.sess.renaming = null
          renderSessions(list)
        }
      })
      row.append(
        input,
        button('保存', save, 'primary', '保存标题（回车也可以）'),
        button(
          '取消',
          () => {
            state.sess.renaming = null
            renderSessions(list)
          },
          'session-del',
          '放弃这次改名'
        )
      )
      focusInput = input
      wrap.append(row)
      continue
    }
    const btn = el('button', 'session')
    btn.type = 'button'
    btn.title = `打开会话 #${session.id}，看最近 200 条消息`
    const title = el('strong', '', session.title || `会话 #${session.id}`)
    const meta = el('span', '')
    meta.append(
      el('b', 'sid', `#${session.id}`),
      ` · ${session.agent || '?'} · ${fmtDay(session.lastMessageAt || session.startedAt)} · ${
        session.messageCount ?? 0
      } 条`
    )
    btn.append(title, meta)
    btn.addEventListener('click', () => void openSession(session.id, session.title))
    row.append(btn)

    row.append(
      button(
        '改名',
        () => {
          state.sess.renaming = session.id
          state.sess.removing = null
          renderSessions(list)
        },
        'session-ren',
        `重命名会话 #${session.id} 的标题（只改插件库，不影响 agent 自己的存储）`
      )
    )

    const sure = state.sess.removing === session.id
    row.append(
      button(
        sure ? '确认删除' : '删除',
        () => {
          if (!sure) {
            state.sess.removing = session.id
            state.sess.renaming = null
            renderSessions(list)
            return
          }
          state.sess.removing = null
          void removeSession(session.id)
        },
        `session-del${sure ? ' danger-fill' : ''}`,
        sure
          ? '再点一次彻底删除这个会话'
          : `删除会话 #${session.id}：不再出现在列表/搜索/续接包；同一会话后续回写默认不会恢复`
      )
    )
    wrap.append(row)
  }
  if (list.length === 0) {
    wrap.append(
      el('p', 'muted', '这个项目还没有会话。agent 经 magpie 网关跑一轮后会自动回写；也可以到「记忆」页的「从 MemorySQL 应用导入」里勾选。')
    )
  }
  body.replaceChildren(wrap)
  if (focusInput) focusInput.focus()
}

async function renameSession(id, title) {
  const text = String(title ?? '')
    .trim()
    .replace(/\s+/g, ' ')
  if (!text) {
    notice('标题不能为空。')
    return
  }
  try {
    await api('api/sessions/rename', { method: 'POST', body: { id, title: text } })
    state.sess.renaming = null
    notice(`会话 #${id} 已重命名为「${text}」。`, 'ok')
    await loadTab()
  } catch (err) {
    notice(`重命名失败：${err.message}`)
  }
}

async function removeSession(id) {
  try {
    await api('api/sessions/remove', { method: 'POST', body: { ids: [id] } })
    await loadTab()
    await loadStatus()
    void loadProjects()
    notice(`已删除会话 #${id}：不会再出现在列表、搜索或续接包里。`)
  } catch (err) {
    notice(`删除失败：${err.message}`)
  }
}

async function openSession(id, title) {
  const body = $('#detailBody')
  body.textContent = '加载中…'
  try {
    const data = await api(`api/session?id=${encodeURIComponent(id)}&tail=200`)
    const back = el('button', 'back', '← 返回会话列表')
    back.type = 'button'
    back.title = '回到该项目的会话列表'
    back.addEventListener('click', () => void loadTab())
    const head = el('div', 'session-detail-head')
    head.append(el('strong', '', title || `会话 #${id}`), el('b', 'sid', `#${id}`))
    body.replaceChildren(back, head, el('pre', 'result', data.text || '(空会话)'))
  } catch (err) {
    body.textContent = `读取失败：${err.message}`
  }
}

async function generateDigest() {
  if (!state.selected) return
  const btn = $('#digestGenerate')
  const old = btn.textContent
  btn.disabled = true
  btn.textContent = '生成中…'
  try {
    const data = await api('api/digest/generate', {
      method: 'POST',
      body: { project: projectArg() }
    })
    if (data.ok === false) throw new Error(data.error || '生成失败')
    await loadTab()
  } catch (err) {
    notice(`项目总结生成失败：${err.message}`)
  } finally {
    btn.disabled = false
    btn.textContent = old
  }
}

// ----- 搜索 ----------------------------------------------------------------

function renderSearchScope() {
  const pick = $('#searchScope')
  if (!pick) return
  pick.replaceChildren()
  const all = el('option', '', '全部项目')
  all.value = ''
  pick.append(all)
  for (const project of state.projects || []) {
    const option = el('option', '', project.name || `项目 #${project.id}`)
    option.value = project.path || project.name
    pick.append(option)
  }
  // 项目还没加载完（例如 token 重载后从 URL 恢复搜索）时保留 scope，
  // 等 loadProjects 回来再对齐，别把它清成「全部项目」。
  if (!(state.projects || []).length) {
    pick.value = ''
    pick.hidden = true
    return
  }
  const values = [...pick.options].map((option) => option.value)
  pick.value = values.includes(state.search.scope) ? state.search.scope : ''
  state.search.scope = pick.value
  pick.hidden = false
}

const HIT_LABEL = { session: '会话', message: '消息', memory: '记忆', artifact: '文件' }

// 把命中的关键词包成 <mark>（textContent 方式，不拼 innerHTML）。
function highlighted(text, query) {
  const frag = document.createDocumentFragment()
  const raw = String(text ?? '')
  const needle = String(query ?? '').trim()
  if (!needle) {
    frag.append(document.createTextNode(raw))
    return frag
  }
  const lower = raw.toLowerCase()
  const q = needle.toLowerCase()
  let at = 0
  while (at < raw.length) {
    const idx = lower.indexOf(q, at)
    if (idx < 0) break
    if (idx > at) frag.append(document.createTextNode(raw.slice(at, idx)))
    frag.append(el('mark', '', raw.slice(idx, idx + needle.length)))
    at = idx + needle.length
  }
  if (at < raw.length) frag.append(document.createTextNode(raw.slice(at)))
  return frag
}

function renderSearchHits(hits, query, showAll = false) {
  const pre = $('#searchResult')
  const box = $('#searchHits')
  pre.hidden = true
  pre.textContent = ''
  box.hidden = false
  box.replaceChildren()
  if (!hits.length) {
    const empty = el(
      'div',
      'mem-none',
      `没有找到「${query}」相关的记录。试试更短的关键词${
        state.search.scope ? '，或把范围改成「全部项目」' : ''
      }。`
    )
    if (state.search.scope) {
      empty.append(
        document.createElement('br'),
        button(
          '在全部项目中搜索',
          () => {
            state.search.scope = ''
            renderSearchScope()
            $('#searchForm').requestSubmit()
          },
          'ghost',
          '清除项目范围，重新在全库搜索'
        )
      )
    }
    box.append(empty)
    return
  }
  // 同一场会话的消息最多先展示 3 条，避免 20 条结果全来自同一个长会话。
  const kept = []
  const perSession = new Map()
  let hidden = 0
  for (const hit of hits) {
    if (showAll || hit.kind !== 'message' || !hit.sessionId) {
      kept.push(hit)
      continue
    }
    const seen = perSession.get(hit.sessionId) || 0
    if (seen >= 3) {
      hidden += 1
      continue
    }
    perSession.set(hit.sessionId, seen + 1)
    kept.push(hit)
  }
  const head = el('div', 'muted hint')
  head.append(
    `共 ${hits.length} 条命中（按相关度排序）` +
      (hidden ? `，先展示 ${kept.length} 条：同一会话最多 3 条消息` : '')
  )
  if (hidden) {
    head.append(
      button(
        '显示全部',
        () => renderSearchHits(hits, query, true),
        'ghost small',
        '展开同一会话里的其余命中'
      )
    )
  }
  box.append(head)
  for (const hit of kept) {
    const card = el('div', `hit hit-${hit.kind}`)
    const head = el('div', 'hit-head')
    head.append(el('span', `tag hit-tag ${hit.kind}`, HIT_LABEL[hit.kind] || hit.kind))
    if (hit.sessionId) head.append(el('b', 'sid', `#${hit.sessionId}`))
    if (hit.title) head.append(el('strong', 'hit-title', hit.title))
    const bits = []
    if (hit.agent) bits.push(`来自 ${hit.agent}`)
    if (hit.scope) bits.push(hit.scope === 'project' ? '项目记忆' : '全局记忆')
    if (hit.lastMessageAt) bits.push(fmtDay(hit.lastMessageAt))
    else if (hit.updatedAt) bits.push(fmtDay(Math.floor(hit.updatedAt / 1000)))
    if (bits.length) head.append(el('span', 'hit-meta', bits.join(' · ')))
    card.append(head)

    const snip = el('div', 'hit-snippet')
    snip.append(highlighted(hit.snippet || '', query))
    card.append(snip)

    if (hit.sessionId) {
      const acts = el('div', 'hit-acts')
      const toggle = button(
        '看会话',
        async () => {
          const shown = card.querySelector('.hit-session')
          if (shown) {
            shown.remove()
            toggle.textContent = '看会话'
            return
          }
          toggle.disabled = true
          const view = el('pre', 'result hit-session', '读取中…')
          card.append(view)
          try {
            const data = await api(`api/session?id=${encodeURIComponent(hit.sessionId)}&tail=200`)
            view.textContent = data.text || '(空会话)'
            toggle.textContent = '收起'
          } catch (err) {
            view.textContent = `读取失败：${err.message}`
          } finally {
            toggle.disabled = false
          }
        },
        'ghost',
        `展开会话 #${hit.sessionId} 最近 200 条消息`
      )
      acts.append(toggle)
      card.append(acts)
    }
    box.append(card)
  }
}

function wire() {
  for (const tab of document.querySelectorAll('.mtab')) {
    tab.addEventListener('click', () => switchView(tab.dataset.view || 'memory'))
  }
  $('#refresh').addEventListener('click', async () => {
    await loadStatus()
    if (state.view === 'memory') {
      await loadDistill()
      await loadMemory()
      await loadHandoffs()
      await loadActivity()
      await refreshAppPanel()
      await refreshAppSyncPanel()
    } else if (state.view === 'projects') {
      await loadProjects()
      if (state.selected) await loadTab()
    }
  })

  // memory 页的可折叠区：应用导入 / 使用指引 / 工作台交接卡
  $('#handoffHead').addEventListener('click', () => {
    state.handoff.open = !state.handoff.open
    renderHandoffPanel()
  })
  $('#appImportHead').addEventListener('click', () => void toggleAppPanel())
  $('#appSyncHead').addEventListener('click', () => void toggleAppSyncPanel())
  $('#guideHead').addEventListener('click', () => {
    state.guideOpen = !state.guideOpen
    renderGuide()
  })
  $('#guideCopy').addEventListener('click', () => void copyGuide())
  renderGuide()

  // memory controls
  $('#digestOn').addEventListener('change', (event) => {
    void saveDistill({ digestOn: event.target.checked })
  })
  $('#quietPick').addEventListener('change', (event) => {
    const n = Number(event.target.value)
    void saveDistill({ digestQuietMinutes: Number.isFinite(n) ? n : 30 })
  })
  $('#dreamOn').addEventListener('change', (event) => {
    void saveDistill({ dream: event.target.checked })
  })
  $('#dreamEvery').addEventListener('change', (event) => {
    const n = Number(event.target.value)
    void saveDistill({ dreamEveryHours: Number.isFinite(n) ? n : 24 })
  })
  $('#injectOn').addEventListener('change', (event) => {
    void saveDistill({ inject: event.target.checked })
  })
  $('#injectAll').addEventListener('change', (event) => {
    const agents = state.distill?.agents || []
    // 勾「全部」= 全部（列表清空）；取消后展开成逐个 agent，便于再取消某几个
    void saveDistill(
      event.target.checked
        ? { injectAll: true, injectAgents: [] }
        : { injectAll: false, injectAgents: agents.map((agent) => agent.id) }
    )
  })
  $('#modelPick').addEventListener('change', (event) => {
    void saveDistill({ model: event.target.value })
  })
  $('#digestRun').addEventListener('click', () => void runJob('api/digest/run'))
  $('#dreamRun').addEventListener('click', () => void runJob('api/dream/run'))
  $('#dreamUndo').addEventListener('click', async () => {
    try {
      const res = await api('api/dream/undo', { method: 'POST', body: {} })
      notice(
        `已撤销上次整理：恢复 ${res.restored || 0} 条记忆${
          res.removed ? ` · 删除 ${res.removed} 条合并结果` : ''
        }${res.kept ? ` · ${res.kept} 项因你之后改过而保留` : ''}。`
      )
      await loadDistill()
      await loadMemory()
      await loadActivity()
    } catch (err) {
      notice(`撤销失败：${err.message}`)
    }
  })
  for (const button of document.querySelectorAll('#activityRange button')) {
    button.addEventListener('click', () => {
      state.activity.days = Number(button.dataset.days) === 30 ? 30 : 7
      for (const other of document.querySelectorAll('#activityRange button')) {
        other.classList.toggle('active', other === button)
      }
      void loadActivity()
    })
  }
  $('#memAdd').addEventListener('click', () => {
    state.mem.open = 'new'
    state.mem.draft = null
    state.mem.removing = null
    renderMemList()
  })
  $('#memSearch').addEventListener('input', (event) => {
    state.mem.q = event.target.value
    clearTimeout(state.mem.timer)
    state.mem.timer = setTimeout(() => void loadMemory(), 250)
  })
  $('#memScope').addEventListener('change', (event) => {
    state.mem.scope = event.target.value
    void loadMemory()
  })
  for (const button of document.querySelectorAll('#memStatus button')) {
    button.addEventListener('click', () => {
      state.mem.status = button.dataset.status || 'active'
      state.mem.tier = button.dataset.tier || ''
      state.mem.open = null
      state.mem.draft = null
      void loadMemory()
    })
  }

  // projects
  $('#filter').addEventListener('input', renderProjects)
  for (const tab of document.querySelectorAll('#view-projects .tab')) {
    tab.addEventListener('click', () => {
      for (const other of document.querySelectorAll('#view-projects .tab')) {
        other.classList.toggle('active', other === tab)
      }
      state.tab = tab.dataset.tab || 'context'
      void loadTab()
    })
  }
  $('#digestGenerate').addEventListener('click', () => void generateDigest())

  // search
  $('#searchScope').addEventListener('change', (event) => {
    state.search.scope = event.target.value
    if ($('#query').value.trim()) $('#searchForm').requestSubmit()
  })
  $('#searchForm').addEventListener('submit', async (event) => {
    event.preventDefault()
    const query = $('#query').value.trim()
    if (!query) return
    const out = $('#searchResult')
    const hits = $('#searchHits')
    hits.hidden = true
    hits.replaceChildren()
    out.hidden = false
    out.textContent = '搜索中…'
    const qs = new URLSearchParams({ q: query })
    if (state.agent) qs.set('agent', state.agent)
    if (state.search.scope) qs.set('project', state.search.scope)
    try {
      const data = await api(`api/search?${qs.toString()}`)
      if (Array.isArray(data.hits)) renderSearchHits(data.hits, query)
      else out.textContent = data.text || '(没有结果)'
    } catch (err) {
      out.textContent = `搜索失败：${err.message}`
    }
  })

  if (state.agent) {
    const chip = $('#agentChip')
    chip.hidden = false
    chip.textContent = `agent: ${state.agent}`
  }
}

wire()
void (async () => {
  const params = new URLSearchParams(location.search)
  const wantView = params.get('view')
  const wantQuery = (params.get('q') || '').trim()
  const wantScope = params.get('scope') || ''
  if (wantScope) state.search.scope = wantScope
  const ok = await loadStatus()
  if (!ok) return
  if (wantView === 'search') {
    switchView('search')
    if (wantQuery) {
      $('#query').value = wantQuery
      $('#searchForm').requestSubmit()
    }
  } else {
    switchView('memory')
  }
})()
