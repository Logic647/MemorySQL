import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { Brain, Settings2, History, Sun, Moon } from 'lucide-react'
import appIcon from './assets/icon.png'
import type { MessageRow, SearchHit, SessionSummaryRow } from '../../shared/types'
import { describeEarlyAgents } from '../../shared/agent-processes'
import { api, type DigestLatest, type DigestStatusInfo, type Overview, type SessionDetail } from './api'
import { edgeScrollDelta } from './drag-autoscroll'
import { orderAgentChips } from './chips-order'
import { describeProcess, groupTimeline, type ProcessGroup } from './message-groups'
import MemoriesView from './MemoriesView'
import SettingsView from './SettingsView'

type View = 'sessions' | 'memories' | 'settings'
const VIEW_LABEL: Record<View, string> = {
  sessions: '会话',
  memories: '记忆',
  settings: '设置'
}

const VIEW_ICON: Record<View, typeof History> = {
  sessions: History,
  memories: Brain,
  settings: Settings2
}
const CAPTURE_PLUGINS: Array<{ id: string; label: string }> = [
  { id: 'capture-codex', label: 'Codex' },
  { id: 'capture-zcode', label: 'ZCode' },
  { id: 'capture-hermes', label: 'Hermes' },
  { id: 'capture-claudecode', label: 'Claude Code' },
  { id: 'capture-qwencode', label: 'Qwen Code' },
  { id: 'capture-kimicli', label: 'Kimi CLI' },
  { id: 'capture-codebuddy', label: 'CodeBuddy' },
  { id: 'capture-workbuddy', label: 'WorkBuddy' },
  { id: 'capture-qoder', label: 'Qoder CLI' },
  { id: 'capture-gemini', label: 'Gemini CLI' },
  { id: 'capture-cursor', label: 'Cursor' },
  { id: 'capture-opencode', label: 'OpenCode' },
  { id: 'capture-dsh', label: 'DeepSeek Harness' },
  { id: 'capture-goose', label: 'Goose' },
  { id: 'capture-droid', label: 'Droid' },
  { id: 'capture-cline', label: 'Cline CLI' },
  { id: 'capture-pi', label: 'Pi' },
  { id: 'capture-omp', label: 'omp' },
  { id: 'capture-omo', label: 'OmO' },
  { id: 'capture-grok', label: 'Grok Build' },
  { id: 'capture-minimax', label: 'MiniMax Code' },
  { id: 'capture-deveco', label: 'DevEco Code' },
  { id: 'capture-mimocode', label: 'MiMo Code' },
  { id: 'capture-copilot', label: 'Copilot CLI' },
  { id: 'capture-antigravity', label: 'Antigravity' }
]

function fmtTime(ts: number | null | undefined): string {
  if (!ts) return '—'
  return new Date(ts * 1000).toLocaleString('zh-CN', { hour12: false })
}

/** 单条消息卡片(对话正文与展开后的过程条目共用) */
function MessageCard({ m }: { m: MessageRow }): ReactNode {
  return (
    <div className={`msg msg-${m.role}${m.system ? ' msg-system' : ''}`}>
      <div className="msg-role">
        {m.role === 'thinking'
          ? '💭 思考过程'
          : m.role === 'tool'
            ? `🔧 ${m.toolName ?? 'tool'}`
            : m.role === 'user' && m.system
              ? 'user · 系统注入'
              : m.role}
        {m.ts ? <span className="msg-ts"> · {fmtTime(m.ts)}</span> : null}
      </div>
      <pre className="msg-content">{m.content}</pre>
    </div>
  )
}

const pad2 = (n: number): string => (n < 10 ? `0${n}` : String(n))

/** compact stamp for the dense session list: "10-22 13:02" */
function fmtShort(ts: number | null | undefined): string {
  if (!ts) return '—'
  const d = new Date(ts * 1000)
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/**
 * Same compact stamp, with the year when it is not the current one — a session
 * that last spoke 8 months ago is exactly the case where "03-15" is ambiguous.
 */
function fmtShortYear(ts: number | null | undefined): string {
  if (!ts) return '—'
  const d = new Date(ts * 1000)
  const md = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  return d.getFullYear() === new Date().getFullYear() ? md : `${d.getFullYear()}-${md}`
}

/**
 * "how long ago did this session last talk" — the signal that tells a session
 * that started last week but ended this morning apart from one that has been
 * quiet since the day it started. Beyond 30 days the relative form stops
 * helping, so it falls back to an absolute stamp (year included when needed).
 */
function fmtRelative(ts: number | null | undefined): string {
  if (!ts) return '—'
  const diff = Date.now() / 1000 - ts
  // a future timestamp is not "just now": a clock that jumped backwards or a
  // peer device reporting ahead would otherwise read as live activity
  if (diff < -60) return '时间异常'
  if (diff < 0) return '刚刚'
  if (diff < 60) return '刚刚'
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`
  if (diff < 86400 * 30) return `${Math.floor(diff / 86400)} 天前`
  return fmtShortYear(ts)
}

function AgentBadge({ type }: { type: string }) {  return <span className={`badge badge-${type}`}>{type}</span>
}

/**
 * 重命名输入框自己持有草稿。
 *
 * 之前草稿存在 App 的 state 里,每敲一个字符都重渲染整棵树(含上百条会话行,
 * 实测 5.29ms/次 @131 行)——输入框本身应该只重渲染自己。
 */
function RenameEditor({
  initial,
  onCommit,
  onCancel
}: {
  initial: string
  onCommit: (value: string) => void
  onCancel: () => void
}) {
  const [draft, setDraft] = useState(initial)
  return (
    <>
      <input
        autoFocus
        value={draft}
        onClick={(e) => e.stopPropagation()}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') onCommit(draft)
          if (e.key === 'Escape') onCancel()
        }}
      />
      <button className="btn btn-small" onClick={(e) => { e.stopPropagation(); onCommit(draft) }}>
        保存
      </button>
      <button className="btn btn-small" onClick={(e) => { e.stopPropagation(); onCancel() }}>
        取消
      </button>
    </>
  )
}

/** digest 徽标四态(会话组头与「项目总结」弹窗共用) */
function digestBadgeOf(dst?: {
  status: string
  lastDigestAt: number | null
  lastError: string | null
}): { cls: string; text: string; title: string } {
  if (dst?.status === 'running') return { cls: 'running', text: '⟳ 总结中', title: '正在生成滚动总结' }
  if (dst?.lastDigestAt) {
    return {
      cls: 'ok',
      text: `✓ ${fmtRelative(dst.lastDigestAt / 1000)}`,
      title: `上次总结: ${fmtTime(dst.lastDigestAt / 1000)}${dst.lastError ? `\n${dst.lastError}` : ''}`
    }
  }
  return { cls: 'dim', text: '未总结', title: '有会话待总结;新会话安静期后自动生成,或点「总结」立即生成' }
}

/**
 * Drag near the top/bottom edge of a scrollable list and it scrolls for you.
 *
 * The wheel does not work while an HTML5 drag is in flight — the browser owns
 * the pointer once dragstart fires, so the only way to reach sessions beyond
 * the fold is to scroll the container from code. The per-frame math lives in
 * ./drag-autoscroll (unit-tested there); this hook is the DOM side.
 *
 * onEdgeHover(id, below) reports the row currently under the pointer while the
 * list scrolls under it, so the drop indicator follows the drag instead of
 * freezing on whatever row happened to be there when the scrolling began.
 */
function useDragAutoScroll(
  scrollRef: React.RefObject<HTMLDivElement | null>,
  active: boolean,
  onEdgeHover: (id: number, below: boolean) => void
): void {
  // keep the callback in a ref so the effect does not restart every render
  const hoverRef = useRef(onEdgeHover)
  hoverRef.current = onEdgeHover

  useEffect(() => {
    if (!active) return
    const el = scrollRef.current
    if (!el) return
    let raf = 0
    let x = 0
    let y = 0

    const track = (e: PointerEvent): void => {
      x = e.clientX
      y = e.clientY
    }
    const tick = (): void => {
      const delta = edgeScrollDelta(y, el.getBoundingClientRect())
      if (delta !== 0) {
        const before = el.scrollTop
        el.scrollTop += delta
        // the list moved under a stationary pointer: re-read the row so the
        // drop indicator tracks the drag instead of sticking to one row
        if (el.scrollTop !== before) {
          const row = document.elementFromPoint(x, y)?.closest('.session')
          const id = Number(row?.getAttribute('data-id'))
          if (id) {
            const r = (row as HTMLElement).getBoundingClientRect()
            hoverRef.current(id, y - r.top > r.height / 2)
          }
        }
      }
      raf = requestAnimationFrame(tick)
    }

    window.addEventListener('pointermove', track, true)
    raf = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('pointermove', track, true)
    }
  }, [scrollRef, active])
}

export default function App() {
  const [filter, setFilter] = useState<string>('all')
  // 主题的展示态跟随 <html data-theme>(主进程在 main.tsx 里已落定),
  // 这里只是为了让按钮图标跟着换
  const [theme, setTheme] = useState<'dark' | 'light'>(() =>
    document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'
  )
  const [sessions, setSessions] = useState<SessionSummaryRow[]>([])
  const [selected, setSelected] = useState<SessionDetail | null>(null)
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchHit[] | null>(null)
  const [overview, setOverview] = useState<Overview | null>(null)
  const [statuses, setStatuses] = useState<Record<string, string>>({})
  const [scanning, setScanning] = useState(false)
  // 扫描进度 + 结果标签:以前点「立即扫描」只有一个「扫描中…」,扫完没有任何回执,
  // 用户只能切页面看列表是否变了(2026-11-12 反馈)。
  const [scanProgress, setScanProgress] = useState<{ done: number; total: number } | null>(null)
  const [scanNote, setScanNote] = useState<string | null>(null)
  const scanNoteTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [devlogBusy, setDevlogBusy] = useState(false)
  const [devlogNote, setDevlogNote] = useState<string | null>(null)
  const [devlogDir, setDevlogDir] = useState<string | null>(null)
  const [mcp, setMcp] = useState<{ port: number; running: boolean; toolCount: number } | null>(null)
  const [kbMsg, setKbMsg] = useState('')
  // 导出/导入结果提示 6 秒后自动消失,不再常驻侧栏底部
  useEffect(() => {
    if (!kbMsg) return
    const timer = setTimeout(() => setKbMsg(''), 6000)
    return () => clearTimeout(timer)
  }, [kbMsg])
  const [importOpen, setImportOpen] = useState(false)
  const [importText, setImportText] = useState('')
  const [importTitle, setImportTitle] = useState('')
  const [importSource, setImportSource] = useState('')
  const [importBusy, setImportBusy] = useState(false)
  const [importErr, setImportErr] = useState<string | null>(null)
  const [view, setView] = useState<View>('sessions')
  const [enabledCaptures, setEnabledCaptures] = useState<Record<string, boolean>>({})
  const [showArchived, setShowArchived] = useState(false)
  const [rename, setRename] = useState<{ id: number; value: string } | null>(null)
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  const [expandedChains, setExpandedChains] = useState<Set<number>>(new Set())
  // 子代理会话:默认折叠在父会话下面(它们过去直接把列表挤满 —— 真机 100 条
  // zcode 里 37 条是子代理),点开才按需拉取,不占列表分页的名额
  const [expandedSubs, setExpandedSubs] = useState<Set<number>>(new Set())
  /** 会话详情过程折叠组(思考过程 / 工具调用 / 系统注入):默认收起,按组首条消息 id 记展开态 */
  const [expandedProcesses, setExpandedProcesses] = useState<Set<number>>(new Set())
  // 会话详情时间线:把连续的过程消息归并成一个折叠组(真正对话内容不再被淹没)
  const timeline = useMemo(() => (selected ? groupTimeline(selected.messages) : []), [selected])
  const processKeys = useMemo(
    () => timeline.filter((e): e is ProcessGroup => e.kind === 'process').map((e) => e.key),
    [timeline]
  )
  const allProcessesOpen = processKeys.length > 0 && processKeys.every((k) => expandedProcesses.has(k))
  // 切到另一个会话时收起全部过程组;同会话刷新/加载更早消息保留展开态
  useEffect(() => {
    setExpandedProcesses(new Set())
  }, [selected?.session.id])
  const toggleProcess = useCallback((key: number): void => {
    setExpandedProcesses((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])
  const toggleAllProcesses = useCallback((): void => {
    setExpandedProcesses(allProcessesOpen ? new Set() : new Set(processKeys))
  }, [allProcessesOpen, processKeys])
  const [subagentRows, setSubagentRows] = useState<Record<number, SessionSummaryRow[]>>({})
  const [draggingId, setDraggingId] = useState<number | null>(null)
  const [dropLine, setDropLine] = useState<{ afterId: number; below: boolean } | null>(null)
  /** the scrolling session list — drag auto-scroll needs its DOM node */
  const sessionListRef = useRef<HTMLDivElement | null>(null)
  // dragging: the wheel is dead during an HTML5 drag, so the list scrolls itself
  // when the pointer nears its top/bottom edge
  useDragAutoScroll(sessionListRef, draggingId != null, (id, below) =>
    setDropLine((prev) => (prev?.afterId === id && prev.below === below ? prev : { afterId: id, below }))
  )
  const [upBanner, setUpBanner] = useState<{
    available?: boolean
    version?: string
    downloaded?: boolean
    downloading?: boolean
    error?: string
    progress?: { percent: number; transferred: number; total: number }
  } | null>(null)
  /**
   * 「有 agent 比 MemorySQL 先启动」的提示。MCP 客户端(ZCode 0.18 实测)是会话
   * 打开时连一次、失败不重试:MemorySQL 起晚了,那些已经打开的会话里就没有
   * memorysql 工具,而失败的连接到不了服务端 —— 只能靠 mcp-server 启动时回头查
   * 进程表(见 shared/agent-processes.ts)。放壳横幅是因为用户不知道该去设置里找。
   */
  const [mcpHint, setMcpHint] = useState<string | null>(null)
  /** 端口被占用自动顺延时的提示 —— 否则 agent 配置里的旧端口会连不上 */
  const [mcpPortNote, setMcpPortNote] = useState<string | null>(null)
  useEffect(() => {
    void api
      .mcpStatus()
      .then((m) => {
        setMcpHint(describeEarlyAgents(m))
        setMcpPortNote(m.portNote ?? null)
      })
      .catch(() => {})
  }, [])
  const mcpBanner = [mcpPortNote, mcpHint].filter(Boolean).join(' · ')
  // "later" dismissal of the ready-to-install dialog, keyed by version so a
  // NEWLY downloaded version re-asks instead of staying silenced
  const [updateAskDismissed, setUpdateAskDismissed] = useState<string | null>(null)

  const [relayPick, setRelayPick] = useState<{ id: number; project: string } | null>(null)

  // 项目滚动总结:总开关关闭时 digestInfo.enabled=false,组头不渲染任何总结 UI
  const [digestInfo, setDigestInfo] = useState<DigestStatusInfo | null>(null)
  /** 插件未启用/加载失败时的错误(用于弹窗错误态,避免永久「加载中」) */
  const [digestErr, setDigestErr] = useState<string | null>(null)
  const [digestCards, setDigestCards] = useState<Record<number, DigestLatest | null>>({})
  const [openDigest, setOpenDigest] = useState<Set<number>>(new Set())
  const openDigestRef = useRef<Set<number>>(new Set())
  // 「项目总结」弹窗(顶栏入口):选中项目 + 内容懒取
  const [digestModal, setDigestModal] = useState(false)
  const [digestModalSel, setDigestModalSel] = useState<number | null>(null)
  // 项目组折叠(纯 UI 偏好,localStorage 记住;undefined = 展开为默认)
  const [closedGroups, setClosedGroups] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(localStorage.getItem('msql.projectGroups') ?? '{}') as Record<string, boolean>
    } catch {
      return {}
    }
  })

  // 会话列表分页:LIMIT 从 200 起按需翻倍,避免把超出部分藏起来(真库 307 条时
  // 旧代码写死 200 且无入口,107 条在界面上根本不存在)
  const [listLimit, setListLimit] = useState(200)
  // 首帧 sessions 恒为空数组,不加这个标记会把「加载中」渲染成「暂无会话」
  const [listLoaded, setListLoaded] = useState(false)
  /** 列表读取失败:不能把失败渲染成「暂无会话」(用户会去反复点「立即扫描」) */
  const [listError, setListError] = useState<string | null>(null)

  // 首帧图标要与 <html data-theme> 同源:localStorage 缓存可能落后于
  // 主进程解析出的真实值(跟随系统 + 系统在应用没运行期间换过主题)
  useEffect(() => {
    void api
      .theme()
      .then((t) => setTheme(t.effective))
      .catch(() => {})
  }, [])

  // 主进程切换主题后同步按钮图标(实际配色由 main.tsx 的桥接改 data-theme)
  useEffect(() => {
    return window.memorysql.on('push:theme', (state) => {
      const effective = (state as { effective?: unknown } | undefined)?.effective
      if (effective === 'dark' || effective === 'light') setTheme(effective)
    })
  }, [])

  const refreshSeqRef = useRef(0)
  const refresh = useCallback(async () => {
    const seq = ++refreshSeqRef.current
    try {
      // three independent reads — run them together instead of a serial waterfall
      const [rows, ov, hp] = await Promise.all([
        api.listSessions(filter, { archived: showArchived, limit: listLimit }),
        api.overview(),
        api.hostPlugins().catch(() => null)
      ])
      if (seq !== refreshSeqRef.current) return
      setSessions(rows)
      setOverview(ov)
      setListError(null)
      if (hp) {
        const map: Record<string, boolean> = {}
        for (const p of hp.plugins) if (p.id.startsWith('capture-')) map[p.id] = p.enabled
        // 内容相同就保留旧对象引用:否则 loadCaptureStatuses 的 useCallback
        // 每次 refresh 都变 → 挂载 effect 被拆掉重挂 → 24 个 captureStatus
        // 被反复重拉(一次扫描可打出上千次 IPC)
        setEnabledCaptures((prev) => {
          const keys = Object.keys(map)
          return keys.length === Object.keys(prev).length && keys.every((k) => prev[k] === map[k]) ? prev : map
        })
      }
    } catch (err) {
      if (seq !== refreshSeqRef.current) return
      setListError(err instanceof Error ? err.message : String(err))
    } finally {
      // even on failure stop claiming "loading" — otherwise the empty state
      // stays hidden forever
      if (seq === refreshSeqRef.current) setListLoaded(true)
    }
  }, [filter, showArchived, listLimit])

  /**
   * 捕获状态与列表数据是两件事:之前写在同一个 `[refresh]` effect 里,导致
   * 点一次 agent 筛选 chip 会连打 13 个 captureStatus(共 16 次 IPC)。拆开后
   * 筛选只重取列表,状态只在挂载与 sessions:changed 时刷新。
   */
  const loadCaptureStatuses = useCallback(async (): Promise<void> => {
    await Promise.all(
      CAPTURE_PLUGINS.filter(({ id }) => enabledCaptures[id] !== false).map(async ({ id }) => {
        try {
          const s = await api.captureStatus(id)
          const detail = s.lastError
            ? `错误: ${s.lastError}`
            : s.lastScanAt
              ? `新增 ${s.sessionsNew ?? s.sessionsImported} / 扫描 ${s.sessionsFound}`
              : '本次运行未扫描(数据已在库)'
          setStatuses((prev) => ({ ...prev, [id]: detail }))
        } catch {
          setStatuses((prev) => ({ ...prev, [id]: '不可用' }))
        }
      })
    )
  }, [enabledCaptures])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    void loadCaptureStatuses()
    // 抓取可能连续触发多条 sessions:changed(一次扫描多个插件),状态查询
    // 合并到 1.5s 后再打,避免每个事件都刷 20 多次 IPC
    let timer: ReturnType<typeof setTimeout> | undefined
    const off = api.onSessionsChanged(() => {
      void refresh()
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => void loadCaptureStatuses(), 1500)
    })
    return () => {
      off()
      if (timer) clearTimeout(timer)
    }
  }, [loadCaptureStatuses, refresh])

  useEffect(() => {
    if (view !== 'sessions') return
    void api.mcpStatus().then(setMcp).catch(() => setMcp(null))
  }, [view])

  const refreshDigest = useCallback(async (): Promise<void> => {
    try {
      setDigestInfo(await api.digestStatus())
      setDigestErr(null)
      // 展开中的卡片同步刷新内容(总结刚完成时能看到新产物)
      const pids = new Set(openDigestRef.current)
      // 弹窗里选中的项目也要刷新:它不在 openDigestRef 里,过去点「立即总结」
      // 后卡片永远停在「还没生成」(表现为「点了没反应」)
      if (digestModalSel != null) pids.add(digestModalSel)
      for (const pid of pids) {
        void api
          .digestLatest(pid)
          .then((d) => setDigestCards((prev) => ({ ...prev, [pid]: d })))
          .catch(() => {})
      }
    } catch (err) {
      // 插件被禁用时 channel 根本不存在(不是 enabled=false),必须单独记错误态 ——
      // 否则弹窗永久停在「加载中」(2026-11-23 测试报告 P2-4)
      setDigestInfo(null)
      setDigestErr(err instanceof Error ? err.message : String(err))
    }
  }, [digestModalSel])

  // 总结开始/完成都会推 digest:changed —— 徽标与卡片跟着刷新
  useEffect(() => {
    void refreshDigest()
    return api.onDigestChanged(() => void refreshDigest())
  }, [refreshDigest])

  const fetchDigest = useCallback((projectId: number): void => {
    void api
      .digestLatest(projectId)
      .then((d) => setDigestCards((prev) => ({ ...prev, [projectId]: d })))
      .catch(() => {})
  }, [])

  const toggleDigestCard = useCallback((projectId: number): void => {
    setOpenDigest((prev) => {
      const next = new Set(prev)
      if (next.has(projectId)) next.delete(projectId)
      else next.add(projectId)
      openDigestRef.current = next
      return next
    })
    fetchDigest(projectId)
  }, [fetchDigest])

  const runDigestNow = useCallback(
    (projectId: number): void => {
      void api
        .digestRun(projectId)
        .then(() => void refreshDigest())
        .catch((err) => setKbMsg(`触发项目总结失败: ${String(err)}`))
    },
    [refreshDigest]
  )

  // startup auto-check pushes state here — show a non-blocking banner outside Settings
  useEffect(() => {
    const show = (s: {
      available?: boolean
      version?: string
      downloaded?: boolean
      downloading?: boolean
      error?: string
      progress?: { percent: number; transferred: number; total: number }
    }): void => {
      setUpBanner(s.available || s.downloaded ? s : null)
    }
    void api.updateStatus().then(show).catch(() => {})
    return api.onUpdateStatus(show)
  }, [])

  /** 会话详情请求序号:慢响应不能覆盖用户后点的会话 */
  const openSeq = useRef(0)
  const openSession = useCallback(async (id: number) => {
    const seq = ++openSeq.current
    try {
      const detail = await api.getSession(id)
      if (seq !== openSeq.current) return // 用户已点开别的会话,丢弃过期响应
      setSelected(detail)
    } catch (err) {
      if (seq !== openSeq.current) return
      setKbMsg(`读取会话 #${id} 失败: ${String(err)}`)
    }
  }, [])

  /** 「加载更早的消息」防重入(过去按钮在请求返回前一直可点,同一页会拼两遍) */
  const loadingEarlier = useRef(false)

  // walk back one page of messages (tail-first paging keeps big sessions out
  // of the renderer until the user asks for them)
  const loadEarlier = useCallback(async () => {
    // 请求不能再放进 setSelected 的更新函数里:更新函数必须是纯函数,
    // StrictMode 会双调用它 → 同一页消息被追加两次(P+P+M)。
    const cur = selected
    if (!cur || !cur.hasMore || cur.firstSeq == null || loadingEarlier.current) return
    loadingEarlier.current = true
    try {
      const prev = await api.getSession(cur.session.id, { beforeSeq: cur.firstSeq })
      setSelected((c) =>
        c && c.session.id === cur.session.id ? { ...prev, messages: [...prev.messages, ...c.messages] } : c
      )
    } catch (err) {
      setKbMsg(`加载更早消息失败: ${String(err)}`)
    } finally {
      loadingEarlier.current = false
    }
  }, [selected])

  // Ctrl+1..3 switch views (command-driven navigation)
  useEffect(() => {
    const handler = (e: KeyboardEvent): void => {
      if (!e.ctrlKey || e.shiftKey || e.altKey) return
      const views: View[] = ['sessions', 'memories', 'settings']
      const i = ['1', '2', '3'].indexOf(e.key)
      if (i >= 0) {
        e.preventDefault()
        setView(views[i])
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [])

  // spotlight result → open the session or memories view in the main window
  useEffect(() => {
    const off = window.memorysql.on('push:open-session', (...args: unknown[]) => {
      const id = Number(args[0])
      if (!id) return
      setView('sessions')
      void openSession(id)
    })
    return off
  }, [openSession])

  useEffect(() => {
    return api.onOpenMemories(() => setView('memories'))
  }, [])

  const searchSeqRef = useRef(0)
  const runSearch = useCallback(async () => {
    const seq = ++searchSeqRef.current
    if (!query.trim()) {
      setHits(null)
      return
    }
    setView('sessions')
    try {
      const res = await api.search(query)
      if (seq !== searchSeqRef.current) return
      setHits(res)
    } catch (err) {
      if (seq !== searchSeqRef.current) return
      setKbMsg(`搜索失败: ${String(err)}`)
    }
  }, [query])

  const scanAll = useCallback(async () => {
    setScanning(true)
    setScanNote(null)
    // 上一次的回执定时器要撤掉,否则它会把本次的结果提前清空
    if (scanNoteTimer.current) {
      clearTimeout(scanNoteTimer.current)
      scanNoteTimer.current = null
    }
    // 必须在点击时取最新的启用表:旧实现的 useCallback 依赖里没有
    // enabledCaptures,闭包里永远是初始的 {} → 会去调用没有 scanNow 的
    // 禁用插件,第一个抛错就把整轮扫描截断(后面的 agent 永远不会被扫)。
    const targets = CAPTURE_PLUGINS.filter(({ id }) => enabledCaptures[id] !== false)
    let imported = 0
    let added = 0
    let found = 0
    let failed = 0
    try {
      setScanProgress({ done: 0, total: targets.length })
      for (let i = 0; i < targets.length; i++) {
        setScanProgress({ done: i, total: targets.length })
        try {
          const s = await api.scanNow(targets[i].id)
          imported += s.sessionsImported
          // 旧主进程没有 sessionsNew 字段 —— 退回 imported 口径,至少不显示 0
          added += s.sessionsNew ?? s.sessionsImported
          found += s.sessionsFound
          if (s.lastError) failed++
        } catch {
          // 单个插件失败不能截断整轮(禁用/未注册 IPC 就在这里)
          failed++
        }
        setScanProgress({ done: i + 1, total: targets.length })
      }
      await refresh()
      // 侧栏/设置页的「N 新导入 / M 扫描」也刷新,不然要切页面才更新
      await loadCaptureStatuses()
      const parts: string[] = []
      if (added > 0) parts.push(`新增 ${added} 条会话`)
      if (imported > added) parts.push(`更新 ${imported - added} 条`)
      if (parts.length === 0) parts.push('没有新会话')
      parts.push(`共读 ${found} 条`)
      if (failed > 0) parts.push(`${failed} 个插件失败`)
      setScanNote(parts.join(' · '))
    } finally {
      setScanning(false)
      setScanProgress(null)
      // 回执留一会儿再消失;新的一次扫描会先撤掉这个定时器
      scanNoteTimer.current = setTimeout(() => {
        scanNoteTimer.current = null
        setScanNote(null)
      }, 8000)
    }
  }, [refresh, loadCaptureStatuses, enabledCaptures])

  const devlog = useCallback(async () => {
    setDevlogBusy(true)
    try {
      const res = await api.generateDevlog()
      setDevlogNote(
        res.files.length > 0
          ? `已生成 ${res.files.length} 个项目日志 → vault/devlog/`
          : (res.message ?? '没有可生成的项目')
      )
      // the vault is no longer an in-app note library — the generated files
      // are only reachable from disk, so offer the folder right away.
      // devlogDir lives in its own state (NOT devlogNote): the note is a 4s
      // toast, but this button has to outlive it or the folder is unreachable.
      if (res.files.length > 0) {
        void api
          .paths()
          .then((pp) => setDevlogDir(pp.devlogDir))
          .catch(() => setDevlogDir(null))
      } else {
        setDevlogDir(null)
      }
      await refresh()
    } catch {
      setDevlogNote('生成失败')
      setDevlogDir(null)
    } finally {
      setDevlogBusy(false)
      setTimeout(() => setDevlogNote(null), 4000)
    }
  }, [refresh])

  const openDevlogDir = useCallback(() => {
    void api.openPath(devlogDir ?? '').catch((e) =>
      setKbMsg(`打开日志目录失败: ${String(e)}`)
    )
  }, [devlogDir])

  const doImport = useCallback(async () => {
    if (!importText.trim()) return
    setImportBusy(true)
    setImportErr(null)
    try {
      const res = await api.importChat({
        text: importText,
        title: importTitle.trim() || undefined,
        source: importSource.trim() || undefined
      })
      setImportOpen(false)
      setImportText('')
      setImportTitle('')
      setImportSource('')
      setKbMsg(
        res.imported === 0 && res.skipped > 0
          ? '同样的内容已经导入过,无需重复'
          : `已导入为会话 #${res.sessionId}(${res.messages} 条消息)`
      )
      await refresh()
    } catch (err) {
      setImportErr(String(err instanceof Error ? err.message : err))
    } finally {
      setImportBusy(false)
    }
  }, [importText, importTitle, importSource, refresh])

  const commitRename = useCallback(
    async (id: number, value: string) => {
      try {
        await api.renameSession(id, value)
        setRename(null)
        await refresh()
        if (selected?.session.id === id) setSelected(await api.getSession(id))
      } catch (e) {
        setKbMsg(`重命名失败: ${String(e)}`)
      }
    },
    [refresh, selected]
  )

  // stable per-project hue so adjacent projects are visually distinct
  const projectHue = (name: string): number => {
    let h = 0
    for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360
    return h
  }

  // 子代理会话展开:首次展开才拉取,折叠不重复请求
  const toggleSubagents = useCallback(
    (parentId: number): void => {
      const willOpen = !expandedSubs.has(parentId)
      setExpandedSubs((prev) => {
        const next = new Set(prev)
        if (willOpen) next.add(parentId)
        else next.delete(parentId)
        return next
      })
      if (willOpen && !subagentRows[parentId]) {
        void api
          .subagents(parentId)
          .then((kids) => setSubagentRows((cur) => ({ ...cur, [parentId]: kids })))
          .catch((err) => setKbMsg(`子会话加载失败: ${String(err)}`))
      }
    },
    [expandedSubs, subagentRows]
  )

  const sessionRow = (
    s: SessionSummaryRow,
    depth = 0,
    listCtx?: { ordered: SessionSummaryRow[]; projectId: number | null; stagger?: number },
    draggingId?: number | null,
    dropLine?: { afterId: number; below: boolean } | null
  ): ReactNode => {
    const selectedRow = selected?.session.id === s.id
    const isDragging = draggingId === s.id
    const dropHere = dropLine?.afterId === s.id
    return (
      <div
        key={s.id}
        className={`session ${selectedRow ? 'selected' : ''} ${
          dropHere ? (dropLine?.below ? 'drop-below' : 'drop-above') : ''
        } ${isDragging ? 'dragging' : ''} ${s.isSubagent ? 'sub' : ''}`}
        data-agent={s.agentType}
        data-id={s.id}
        data-dragging={isDragging ? '1' : '0'}
        draggable
        style={
          {
            marginLeft: depth > 0 ? depth * 16 : undefined,
            '--i': String(Math.min(listCtx?.stagger ?? 0, 10))
          } as CSSProperties
        }
        onDragStart={(e) => {
          setDraggingId(s.id)
          e.dataTransfer.setData('text/session-id', String(s.id))
          e.dataTransfer.effectAllowed = 'move'
        }}
        onDragEnd={() => {
          setDraggingId(null)
          setDropLine(null)
        }}
        onDragOver={(e) => {
          if (!listCtx) return
          e.preventDefault()
          e.stopPropagation()
          const rect = e.currentTarget.getBoundingClientRect()
          const below = e.clientY - rect.top > rect.height / 2
          if (dropLine?.afterId !== s.id || dropLine?.below !== below) {
            setDropLine({ afterId: s.id, below })
          }
        }}
        onDragLeave={() => setDropLine(null)}
        onDrop={(e) => {
          e.preventDefault()
          e.stopPropagation()
          const below = dropLine?.below ?? false
          setDropLine(null)
          setDraggingId(null)
          if (!listCtx) return
          const sid = Number(e.dataTransfer.getData('text/session-id'))
          if (!sid || sid === s.id) return
          const i = listCtx.ordered.findIndex((x) => x.id === s.id)
          const prevId = below ? s.id : i > 0 ? listCtx.ordered[i - 1].id : null
          const nextId = below ? listCtx.ordered[i + 1]?.id ?? null : s.id
          void api
            .moveSession(sid, { projectId: listCtx.projectId, prevId, nextId })
            .then(refresh)
            .catch((err) => setKbMsg(`移动失败: ${String(err)}`))
        }}
        onClick={() => void openSession(s.id)}
      >
        <div className="session-head">
          <AgentBadge type={s.agentType} />
          {rename?.id === s.id ? (
            <span className="session-title" onClick={(e) => e.stopPropagation()}>
              <RenameEditor
                initial={rename.value}
                onCommit={(v) => void commitRename(s.id, v)}
                onCancel={() => setRename(null)}
              />
            </span>
          ) : (
            <span className="session-title">
              {s.title ?? s.externalId}
              {s.titleLocked ? ' 🖊' : ''}
              {s.similarTo != null && <span className="relay-tag">↩ #{s.similarTo}</span>}
            </span>
          )}
          <span className="sess-id">#{s.id}</span>
          <span className="session-times">
            <span className="session-time" title={`会话开始: ${fmtTime(s.startedAt)}`}>
              <span className="session-time-key">开始</span>
              {fmtShort(s.startedAt)}
            </span>
            <span
              className="session-time session-time-last"
              title={`最后一次对话: ${fmtTime(s.lastMessageAt)}`}
            >
              <span className="session-time-key">最后</span>
              {fmtRelative(s.lastMessageAt)}
            </span>
          </span>
        </div>
        {s.summary && <div className="session-summary">{s.summary.split('\n')[0]}</div>}
        <div className="session-meta">
          {s.project && <span>{s.project}</span>}
          {s.similarTo != null && <span className="relay-tag">↩ 续 #{s.similarTo}</span>}
          <span>{s.messageCount} msg</span>
          <span>{s.toolCallCount} tool</span>
          <span className="mem-actions" onClick={(e) => e.stopPropagation()}>
            <button className="link" onClick={() => setRename({ id: s.id, value: s.title ?? '' })}>
              重命名
            </button>
            {s.similarTo != null ? (
              <button
                className="link"
                onClick={() =>
                  void api
                    .setRelay(s.id, null)
                    .then(refresh)
                    .catch((err) => setKbMsg(`取消续接失败: ${String(err)}`))
                }
              >
                取消续接
              </button>
            ) : (
              <button
                className="link"
                onClick={() => setRelayPick({ id: s.id, project: s.project ?? '(未分配项目)' })}
              >
                设为续接
              </button>
            )}
            <button
              className="link"
              onClick={() =>
                void api
                  .archiveSession(s.id, s.archived !== 1)
                  .then(refresh)
                  .catch((err) => setKbMsg(`${s.archived === 1 ? '取消归档' : '归档'}失败: ${String(err)}`))
              }
            >
              {s.archived === 1 ? '取消归档' : '归档'}
            </button>
          </span>
        </div>
      </div>
    )
  }

  return (
    <div className="app">
      <div className="aurora" aria-hidden />
      <nav className="rail">
        <div className="rail-brand" title="MemorySQL">
          <img className="brand-icon" src={appIcon} alt="MemorySQL" />
        </div>
        <div className="rail-nav">
          {(['sessions', 'memories'] as View[]).map((v) => {
            const Icon = VIEW_ICON[v]
            return (
              <button
                key={v}
                className={`rail-btn rail-btn-fill ${view === v ? 'active' : ''}`}
                aria-label={VIEW_LABEL[v]}
                title={VIEW_LABEL[v]}
                onClick={() => setView(v)}
              >
                <Icon size={18} strokeWidth={1.8} />
              </button>
            )
          })}
        </div>
        <div className="rail-bottom">
          <button
            className={`rail-btn ${view === 'settings' ? 'active' : ''}`}
            aria-label={VIEW_LABEL.settings}
            onClick={() => setView('settings')}
          >
            <Settings2 size={18} strokeWidth={1.8} />
          </button>
        </div>
      </nav>
      <div className="app-main">
      <header className="topbar">
        <div className="brand">MemorySQL</div>
        <input
          className="search"
          placeholder="全文搜索会话与消息 (Enter 搜索)…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void runSearch()
            if (e.key === 'Escape') {
              searchSeqRef.current++
              setQuery('')
              setHits(null)
            }
          }}
        />
        <button className="btn" onClick={() => void runSearch()}>
          搜索
        </button>
        {hits && (
          <button
            className="btn btn-ghost"
            onClick={() => {
              searchSeqRef.current++
              setHits(null)
              setQuery('')
            }}
          >
            清除
          </button>
        )}
        <button className="btn" onClick={() => { setImportOpen(true); setImportErr(null) }}>
          导入对话
        </button>
        <button
          className="btn"
          title="浏览各项目的滚动总结(摘要/待办/决策),可立即总结"
          onClick={() => {
            setDigestModal(true)
            void refreshDigest()
          }}
        >
          项目总结
        </button>
        <button className="btn btn-accent" disabled={scanning} onClick={() => void scanAll()}>
          {scanning
            ? scanProgress
              ? `扫描中 ${scanProgress.done}/${scanProgress.total}…`
              : '扫描中…'
            : '立即扫描'}
        </button>
        {scanNote && <span className="devlog-note">{scanNote}</span>}
        <button className="btn" disabled={devlogBusy} onClick={() => void devlog()}>
          {devlogBusy ? '生成中…' : '生成项目日志'}
        </button>
        {devlogNote && <span className="devlog-note">{devlogNote}</span>}
        {devlogDir && (
          <button
            className="btn btn-small"
            title={devlogDir}
            onClick={openDevlogDir}
          >
            打开日志目录
          </button>
        )}
        <button
          className="btn btn-ghost theme-toggle"
          title={theme === 'light' ? '切换到深色模式' : '切换到浅色模式'}
          aria-label={theme === 'light' ? '切换到深色模式' : '切换到浅色模式'}
          onClick={() =>
            void api
              .setTheme(theme === 'light' ? 'dark' : 'light')
              .catch((e) => console.warn('[theme] setTheme failed:', e))
          }
        >
          {theme === 'light' ? <Moon size={16} /> : <Sun size={16} />}
        </button>
      </header>

      {upBanner && (upBanner.downloaded || upBanner.available) && (
        <div className="update-banner" role="status">
          {upBanner.downloaded
            ? `新版本 v${upBanner.version ?? ''} 已下载,是否立即安装?`
            : upBanner.downloading
              ? `正在下载 v${upBanner.version ?? ''}…${
                  upBanner.progress ? ` ${Math.round(upBanner.progress.percent)}%` : ''
                }`
              : upBanner.error
                ? `发现新版本 v${upBanner.version ?? ''},下载失败——${upBanner.error}`
                : `发现新版本 v${upBanner.version ?? ''}`}
          {upBanner.downloading && upBanner.progress && (
            <div className="update-progress" style={{ marginLeft: 10 }}>
              <div
                className="update-progress-fill"
                style={{ width: `${Math.min(100, Math.max(0, upBanner.progress.percent))}%` }}
              />
            </div>
          )}
          {upBanner.downloaded && (
            <button
              className="btn btn-accent btn-small"
              style={{ marginLeft: 10 }}
              onClick={() =>
                void api.updateInstallNow().catch((e) => {
                  setUpBanner((b) => (b ? { ...b, error: `安装失败: ${String(e)}` } : b))
                  setKbMsg(`安装更新失败: ${String(e)}`)
                })
              }
            >
              立即重启安装
            </button>
          )}
          {!upBanner.downloaded && !upBanner.downloading && (
            <button
              className="btn btn-accent btn-small"
              style={{ marginLeft: 10 }}
              onClick={() =>
                void api
                .updateNow()
                .then((r) => {
                  if (!r.ok) setUpBanner((b) => (b ? { ...b, error: r.reason ?? '下载失败' } : b))
                })
                .catch((e) => setUpBanner((b) => (b ? { ...b, error: String(e) } : b)))
              }
            >
              {upBanner.error ? '重试下载' : '下载更新'}
            </button>
          )}
          <button
            className="btn btn-small"
            style={{ marginLeft: 10 }}
            onClick={() => setView('settings')}
          >
            查看
          </button>
          <button className="btn btn-ghost btn-small" onClick={() => setUpBanner(null)}>
            稍后
          </button>
        </div>
      )}

      {mcpBanner && (
        <div className="update-banner mcp-early-banner" role="status">
          <span className="mcp-early-text">{mcpBanner}</span>
          <button className="btn btn-small" style={{ marginLeft: 10 }} onClick={() => setView('settings')}>
            查看
          </button>
          <button
            className="btn btn-ghost btn-small"
            onClick={() => {
              setMcpHint(null)
              setMcpPortNote(null)
            }}
          >
            知道了
          </button>
        </div>
      )}

      <div className="body">
        {view === 'sessions' && (
        <aside className="sidebar">
            <>
          <div className="side-section">
            <div className="side-title">Agent</div>
            {/*「显示取决于检测到了多少」:数量降序,0 条沉底弱化(捕获对所有已启用
                agent 默认开启,0 条 = 本机未装/未用到,不是故障) */}
            {(() => {
              const counts = new Map((overview?.byAgent ?? []).map((x) => [x.agent_type, x.sessions]))
              const enabledAgents = CAPTURE_PLUGINS.filter(({ id }) => enabledCaptures[id] !== false).map(({ id }) =>
                id.replace('capture-', '')
              )
              const known = new Set(enabledAgents)
              for (const x of overview?.byAgent ?? []) {
                if (x.sessions > 0 && !known.has(x.agent_type)) {
                  known.add(x.agent_type)
                  enabledAgents.push(x.agent_type)
                }
              }
              // 「显示取决于检测到了多少」:数量降序;未检测到(0 条)的 agent 不占位
              const chips = orderAgentChips(enabledAgents, counts).filter((c) => c.count > 0)
              return ['all', ...chips.map((c) => c.agent)].map((a) => {
                const count = a === 'all'
                  ? overview?.byAgent.reduce((n, x) => n + x.sessions, 0) ?? 0
                  : counts.get(a) ?? 0
                const label = a === 'all' ? '全部' : a === 'imported' ? '导入' : a
                return (
                  <button
                    key={a}
                    className={`side-item ${filter === a ? 'active' : ''}`}
                    onClick={() => setFilter(a)}
                  >
                    {label}
                    <span className="count">{count}</span>
                  </button>
                )
              })
            })()}
          </div>

          {/* 捕获插件全关时(演示/精简配置)整段不渲染 —— 只剩一个空标题会像坏了 */}
          {(() => {
            const counts = new Map((overview?.byAgent ?? []).map((x) => [x.agent_type, x.sessions]))
            const ordered = [...CAPTURE_PLUGINS.filter(({ id }) => enabledCaptures[id] !== false)].sort(
              (x, y) => (counts.get(y.id.replace('capture-', '')) ?? 0) - (counts.get(x.id.replace('capture-', '')) ?? 0)
            )
            if (ordered.length === 0) return null
            return (
              <div className="side-section">
                <div className="side-title">捕获状态</div>
                {ordered.map(({ id, label }) => {
                  const n = counts.get(id.replace('capture-', '')) ?? 0
                  return (
                    <div key={id} className={`capture-status ${n === 0 ? 'dim' : ''}`}>
                      <span
                        className={`dot ${
                          statuses[id]?.startsWith('错误') || statuses[id] === '不可用' ? 'err' : 'ok'
                        }`}
                      />
                      <div>
                        <div className="capture-name">{label}</div>
                        <div className="capture-detail">{statuses[id] ?? '…'}</div>
                      </div>
                    </div>
                  )
                })}
              </div>
            )
          })()}

          <div className="side-section">
            <div className="side-title">知识库</div>
            <div className="kb-stat">记忆条目: {overview?.memories ?? 0}</div>
            <div className="kb-actions">
              <button
                className="btn btn-small"
                onClick={() => {
                  void api.exportArchive().then(
                    async (r) => {
                      let opened = false
                      try {
                        const pp = await api.paths()
                        await api.openPath(pp.backupsDir)
                        opened = true
                      } catch {
                        /* 自定义备份目录在 dataDir 之外或打开失败时仍展示落盘路径 */
                      }
                      setKbMsg(
                        `已导出 ${(r.bytes / 1024 / 1024).toFixed(1)} MB → ${r.path}(整库备份含会话/记忆明文,API key 已打码)${
                          opened ? ' · 已打开备份文件夹' : ''
                        }`
                      )
                    },
                    (e) => setKbMsg(`导出失败: ${String(e)}`)
                  )
                }}
              >
                导出备份
              </button>
              <button
                className="btn btn-small"
                onClick={() => {
                  void api.importArchive().then(
                    (r) => {
                      if (!r.relaunched) setKbMsg('导入已取消')
                    },
                    (e) => setKbMsg(`导入失败: ${String(e)}`)
                  )
                }}
              >
                导入备份
              </button>
            </div>
            {kbMsg && <div className="kb-stat kb-msg">{kbMsg}</div>}
            <div className="kb-stat">
              MCP: {mcp ? (mcp.running ? `127.0.0.1:${mcp.port} · ${mcp.toolCount} 工具` : '未运行') : '—'}
            </div>
          </div>
            </>
        </aside>
          )}

        {view === 'memories' ? (
          <MemoriesView />
        ) : view === 'settings' ? (
          <SettingsView />
        ) : (
        <main className="main">
          {hits ? (
            <div className="list-pane">
              <div className="pane-title">搜索结果 ({hits.length})</div>
              <div className="session-list">
                {hits.map((h) => (
                  <button
                    key={`${h.kind}-${h.id}`}
                    className="hit"
                    data-agent={h.agentType ?? undefined}
                    onClick={() => {
                      if (h.kind === 'memory') {
                        searchSeqRef.current++
                        setHits(null)
                        setView('memories')
                      } else if (h.sessionId) {
                        void openSession(h.sessionId)
                      }
                    }}
                  >
                    <div className="hit-head">
                      <AgentBadge type={h.agentType ?? '?'} />
                      <span className="hit-kind">
                        {({ session: '会话', message: '消息', memory: '记忆' } as const)[h.kind]}
                      </span>
                      <span className="hit-title">{h.title ?? ''}</span>
                    </div>
                    <div className="hit-snippet">{h.snippet}</div>
                  </button>
                ))}
                {hits.length === 0 && <div className="empty">无匹配结果</div>}
              </div>
            </div>
          ) : (
            <div className="list-pane">
              <div className="pane-title">
                会话 ({sessions.length}{sessions.length === listLimit ? '+' : ''})
                <label className="hint" style={{ marginLeft: 10, display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                  <input
                    type="checkbox"
                    checked={showArchived}
                    onChange={(e) => setShowArchived(e.target.checked)}
                  />
                  显示已归档
                </label>
              </div>
              <div className="session-list" ref={sessionListRef}>
                {(() => {
                  // group by project; a relay session always sits right after
                  // the session it continues (chain order, multi-hop safe)
                  const groups = new Map<string, SessionSummaryRow[]>()
                  for (const s of sessions) {
                    const key = s.project ?? '(未分配项目)'
                    const bucket = groups.get(key)
                    if (bucket) bucket.push(s)
                    else groups.set(key, [s])
                  }
                  // 每组的最新活动时间只算一次(按最后消息排:还在聊的会话/项目浮顶,
                  // 不再按 started_at 让老会话压住今天活跃的)。原来是 sort 比较器里
                  // 对每组重新 Math.max(...map()) —— 分组多+行多时是 O(组×行) 的重复扫描
                  const newestAt = new Map<string, number>()
                  for (const [k, list] of groups) {
                    let m = 0
                    for (const r of list) {
                      const t = r.lastMessageAt ?? r.startedAt ?? 0
                      if (t > m) m = t
                    }
                    newestAt.set(k, m)
                  }
                  const keys = [...groups.keys()].sort((x, y) => {
                    if (x === '(未分配项目)') return 1
                    if (y === '(未分配项目)') return -1
                    return (newestAt.get(y) ?? 0) - (newestAt.get(x) ?? 0)
                  })
                  return keys.flatMap((project) => {
                    const rows = groups.get(project)!
                    const byId = new Map(rows.map((r) => [r.id, r]))
                    const children = new Map<number, SessionSummaryRow[]>()
                    const origins: SessionSummaryRow[] = []
                    for (const r of rows) {
                      if (r.similarTo != null && byId.has(r.similarTo)) {
                        const arr = children.get(r.similarTo) ?? []
                        arr.push(r)
                        children.set(r.similarTo, arr)
                      } else origins.push(r)
                    }
                    // 手动拖动的 sortKey 优先;否则按最后消息排(与列表口径一致)
                    const effKey = (r: SessionSummaryRow): number =>
                      r.sortKey ?? r.lastMessageAt ?? r.startedAt ?? 0
                    const byTime = (x: SessionSummaryRow, y: SessionSummaryRow): number =>
                      effKey(y) - effKey(x)
                    origins.sort(byTime)
                    for (const arr of children.values()) arr.sort(byTime)
                    const entries: Array<
                      | { kind: 'row'; r: SessionSummaryRow; depth: number }
                      | { kind: 'toggle'; r: SessionSummaryRow; depth: number; open: boolean; count: number }
                    > = []
                    const seen = new Set<number>()
                    const pushChain = (r: SessionSummaryRow, depth: number): void => {
                      if (seen.has(r.id)) return
                      seen.add(r.id)
                      entries.push({ kind: 'row', r, depth })
                      const kids = children.get(r.id) ?? []
                      const open = expandedChains.has(r.id)
                      if (kids.length > 0 && !open) {
                        entries.push({ kind: 'toggle', r, depth, open: false, count: kids.length })
                        const stack = [...kids]
                        while (stack.length) {
                          const c = stack.shift()!
                          if (seen.has(c.id)) continue
                          seen.add(c.id)
                          for (const g of children.get(c.id) ?? []) {
                            if (!seen.has(g.id)) stack.push(g)
                          }
                        }
                        return
                      }
                      if (kids.length > 0 && open) {
                        for (const c of kids) pushChain(c, depth + 1)
                        entries.push({ kind: 'toggle', r, depth, open: true, count: kids.length })
                        return
                      }
                    }
                    for (const r of [...origins].sort(byTime)) pushChain(r, 0)
                    rows.forEach((r) => {
                      if (!seen.has(r.id)) pushChain(r, 0)
                    })
                    const body: ReactNode[] = []
                    let staggerIdx = 0
                    for (const e of entries) {
                      if (e.kind === 'toggle') {
                        body.push(
                          <button
                            key={`${e.r.id}-fold`}
                            className="relay-fold chain"
                            style={{ marginLeft: 14 + e.depth * 16 }}
                            onClick={() =>
                              setExpandedChains((prev) => {
                                const next = new Set(prev)
                                if (e.open) next.delete(e.r.id)
                                else next.add(e.r.id)
                                return next
                              })
                            }
                          >
                            {e.open
                              ? '↑ 收起续接会话'
                              : `↩ ${e.count} 条续接会话 — 展开`}
                          </button>
                        )
                        continue
                      }
                      body.push(
                        sessionRow(
                          e.r,
                          e.depth,
                          {
                            ordered: entries.filter((x) => x.kind === 'row').map((x) => x.r),
                            projectId: rows[0]?.projectId ?? null,
                            stagger: staggerIdx++
                          },
                          draggingId,
                          dropLine
                        )
                      )
                      // 子代理会话折叠在父会话下面 —— 默认不占列表位置
                      const subCount = e.r.subagentCount ?? 0
                      if (subCount > 0) {
                        const subOpen = expandedSubs.has(e.r.id)
                        body.push(
                          <button
                            key={`${e.r.id}-subs`}
                            className="relay-fold subs"
                            style={{ marginLeft: 14 + (e.depth + 1) * 16 }}
                            title="这些是子代理/子任务会话(由源库 parent/task_type 标注),默认折叠以免挤占列表"
                            onClick={() => toggleSubagents(e.r.id)}
                          >
                            {subOpen
                              ? `↑ 收起 ${subCount} 个子代理会话`
                              : `↳ ${subCount} 个子代理会话 — 展开`}
                          </button>
                        )
                        if (subOpen) {
                          for (const c of subagentRows[e.r.id] ?? []) {
                            body.push(
                              sessionRow(
                                c,
                                e.depth + 1,
                                {
                                  ordered: entries.filter((x) => x.kind === 'row').map((x) => x.r),
                                  projectId: rows[0]?.projectId ?? null,
                                  stagger: 0
                                },
                                draggingId,
                                dropLine
                              )
                            )
                          }
                        }
                      }
                    }
                    // 项目滚动总结徽标(总开关开启才渲染;未分配项目组无 projectId 不参与)
                    const dPid = rows[0]?.projectId ?? null
                    const dOn = digestInfo?.enabled === true && dPid != null
                    const dst = dPid != null ? digestInfo?.projects.find((p) => p.projectId === dPid) : undefined
                    const badge = digestBadgeOf(dst)
                    const card = dPid != null ? digestCards[dPid] : undefined
                    const groupOpen = closedGroups[project] !== false
                    const toggleGroup = (): void => {
                      setClosedGroups((prev) => {
                        const next = { ...prev, [project]: !(prev[project] !== false) }
                        try {
                          localStorage.setItem('msql.projectGroups', JSON.stringify(next))
                        } catch {
                          /* 隐私模式写不进只影响本会话 */
                        }
                        return next
                      })
                    }
                    const digestCardNode =
                      dOn && dPid != null && openDigest.has(dPid) && groupOpen ? (
                        <div key={`${project}-digest`} className="digest-card">
                          {card ? (
                            <>
                              <div className="digest-card-head">
                                <span className="mono-tag">滚动总结 · {card.model}</span>
                                <span className="hint">
                                  覆盖 {fmtShort(card.periodStart)} ~ {fmtShort(card.periodEnd)} · {card.sessionsCovered} 会话 · 生成于{' '}
                                  {fmtTime(card.createdAt / 1000)}
                                </span>
                              </div>
                              <pre className="digest-summary">{card.summary}</pre>
                              {card.recent && (
                                <>
                                  <div className="digest-sessions-title">最近进展</div>
                                  <pre className="digest-summary">{card.recent}</pre>
                                </>
                              )}
                              {card.perSession?.length > 0 && (
                                <div className="digest-sessions">
                                  <div className="digest-sessions-title">按会话</div>
                                  {card.perSession.map((p, i) => (
                                    <div key={i} className="digest-session">
                                      <span className="sess-id">#{p.id}</span> {p.title || '(无标题)'} — {p.note}
                                    </div>
                                  ))}
                                </div>
                              )}
                              {card.todos.length > 0 && (
                                <div className="digest-todos">
                                  {card.todos.map((t, i) => (
                                    <div key={i} className={`digest-todo ${t.status === 'done' ? 'done' : ''}`}>
                                      [{t.status === 'done' ? 'x' : ' '}] {t.content}
                                    </div>
                                  ))}
                                </div>
                              )}
                              {card.decisions.length > 0 && (
                                <div className="digest-decisions">
                                  {card.decisions.map((d, i) => (
                                    <div key={i}>· {d}</div>
                                  ))}
                                </div>
                              )}
                            </>
                          ) : (
                            <div className="empty">该项目的总结还没生成 —— 点组头右侧「总结」立即生成一次</div>
                          )}
                        </div>
                      ) : null

                    return [
                      <div
                        key={`${project}-head`}
                        className={`group-head ${dropTarget === project ? 'drop-target' : ''}`}
                        style={
                          {
                            '--ph': String(projectHue(project)),
                            '--ps': project === '(未分配项目)' ? '14%' : '55%'
                          } as CSSProperties
                        }
                        title="点击折叠/展开该项目的会话"
                        onClick={() => toggleGroup()}
                        onDragOver={(e) => {
                          e.preventDefault()
                          setDropTarget(project)
                        }}
                        onDragLeave={() => setDropTarget((prev) => (prev === project ? null : prev))}
                        onDrop={(e) => {
                          e.preventDefault()
                          setDropTarget(null)
                          const sid = Number(e.dataTransfer.getData('text/session-id'))
                          if (!sid) return
                          const clear = project === '(未分配项目)'
                          void api
                            .assignProject(sid, clear ? '' : project)
                            .then(() => refresh())
                            .catch((err) => setKbMsg(`移动失败: ${String(err)}`))
                        }}
                      >
                        <span className={`chev ${groupOpen ? 'open' : ''}`}>▸</span>
                        {project}
                        <span className="group-count">{rows.length}</span>
                        {dOn && (
                          <span
                            className={`digest-badge ${badge.cls}`}
                            title={badge.title}
                            onClick={(e) => {
                              e.stopPropagation()
                              toggleDigestCard(dPid as number)
                            }}
                          >
                            {badge.text}
                          </span>
                        )}
                        {dOn && (
                          <button
                            className="btn btn-small digest-now"
                            title="立即总结该项目的新会话(LLM 引擎未配置时为本地规则总结,零外发)"
                            onClick={(e) => {
                              e.stopPropagation()
                              runDigestNow(dPid as number)
                            }}
                          >
                            总结
                          </button>
                        )}
                      </div>,
                      ...(groupOpen ? [...(digestCardNode ? [digestCardNode] : []), ...body] : []),
                    ]
                  })
                })()}
                {sessions.length === listLimit && (
                  <div style={{ padding: '10px 12px', textAlign: 'center' }}>
                    <button className="btn btn-small" onClick={() => setListLimit((n) => n + 200)}>
                      加载更多(已显示 {sessions.length} 条)
                    </button>
                  </div>
                )}
                {!listLoaded && <div className="empty">正在加载会话…</div>}
                {listLoaded && listError && (
                  <div className="empty">会话列表读取失败:{listError}</div>
                )}
                {listLoaded && !listError && sessions.length === 0 && (
                  <div className="empty">暂无会话 — 点击右上角「立即扫描」导入 agent 会话</div>
                )}
              </div>
            </div>
          )}

          <div className="detail-pane">
            {selected ? (
              <>
                <div className="detail-head">
                  <div className="detail-title">
                    <AgentBadge type={selected.session.agent_type} />
                    {selected.session.title ?? selected.session.external_id}
                    <span className="tape-id">{selected.session.external_id}</span>
                    {selected.session.is_subagent ? (
                      <span className="subagent-tag" title="该会话由父会话派生的子代理/子任务产生">
                        子代理
                      </span>
                    ) : null}
                  </div>
                  <div className="detail-meta">
                    <button
                      className="sess-id copyable"
                      title="复制会话 id(agent 可用 memory_get_session 读取)"
                      onClick={() =>
                        void navigator.clipboard
                          .writeText(String(selected.session.id))
                          .then(() => setKbMsg(`已复制会话 id: ${selected.session.id}`))
                          .catch((err) => setKbMsg(`复制失败: ${String(err)}`))
                      }
                    >
                      #{selected.session.id} ⧉
                    </button>
                    {selected.session.project && <span>项目: {selected.session.project}</span>}
                    <span>开始: {fmtTime(selected.session.started_at)}</span>
                    <span>最后: {fmtTime(selected.session.last_message_at)}</span>
                    <span>
                      消息: {selected.messages.length}
                      {selected.total > selected.messages.length ? ` / ${selected.total}` : ''}
                    </span>
                    <button
                      className="btn btn-small"
                      onClick={() =>
                        void api
                          .exportSession(selected.session.id)
                          .then((r) => {
                            if (r.saved) setKbMsg(`已导出(脱敏 ${r.redactions ?? 0} 处): ${r.filePath}`)
                          })
                          .catch((err) => setKbMsg(`导出会话失败: ${String(err)}`))
                      }
                    >
                      导出 MD(脱敏)
                    </button>
                    {processKeys.length > 0 && (
                      <button
                        className="btn btn-small"
                        title="过程 = 模型思考过程 + 工具调用 + 系统注入,默认折叠;点这里一次展开/收起全部"
                        onClick={toggleAllProcesses}
                      >
                        {allProcessesOpen ? '收起全部过程' : `展开全部过程(${processKeys.length})`}
                      </button>
                    )}
                  </div>
                  {selected.session.summary && (
                    <pre className="detail-summary">{selected.session.summary}</pre>
                  )}
                </div>
                <div className="messages">
                  {selected.hasMore && (
                    <button className="btn btn-small load-earlier" onClick={() => void loadEarlier()}>
                      加载更早的消息(已显示 {selected.messages.length} / {selected.total})
                    </button>
                  )}
                  {timeline.map((entry) => {
                    if (entry.kind === 'message') return <MessageCard key={entry.msg.id} m={entry.msg} />
                    const open = expandedProcesses.has(entry.key)
                    const tsRange =
                      entry.firstTs != null
                        ? `${fmtTime(entry.firstTs)}${entry.lastTs != null && entry.lastTs !== entry.firstTs ? ` ~ ${fmtTime(entry.lastTs)}` : ''}`
                        : null
                    return (
                      <div key={`p-${entry.key}`} className={`process-group${open ? ' open' : ''}`}>
                        <button
                          className="process-head"
                          aria-expanded={open}
                          title="模型思考过程、工具调用与系统注入默认折叠,点击展开查看原内容"
                          onClick={() => toggleProcess(entry.key)}
                        >
                          <span className="process-caret">{open ? '▾' : '▸'}</span>
                          <span className="process-title">{describeProcess(entry)}</span>
                          {tsRange && <span className="process-ts">{tsRange}</span>}
                          <span className="process-hint">{open ? '收起' : '展开'}</span>
                        </button>
                        {open && (
                          <div className="process-body">
                            {entry.items.map((m) => (
                              <MessageCard key={m.id} m={m} />
                            ))}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              </>
            ) : (
              <div className="empty detail-empty">左侧选择一个会话查看完整时间线</div>
            )}
          </div>
        </main>
        )}
      </div>
        {upBanner?.downloaded && upBanner.version !== updateAskDismissed && (
          <div className="modal-overlay" onClick={() => setUpdateAskDismissed(upBanner.version ?? '')}>
            <div className="modal" onClick={(e) => e.stopPropagation()}>
              <div className="modal-title">更新已就绪 — v{upBanner.version ?? ''}</div>
              <p className="hint">
                安装包已下载完成。立即重启并安装,或稍后手动重启——退出应用时也会自动安装。
              </p>
              <div className="field-row" style={{ justifyContent: 'flex-end' }}>
                <button className="btn btn-small" onClick={() => setUpdateAskDismissed(upBanner.version ?? '')}>
                  稍后手动重启
                </button>
                <button
                  className="btn btn-accent btn-small"
                  onClick={() =>
                    void api.updateInstallNow().catch((e) => {
                      setUpdateAskDismissed(upBanner.version ?? '')
                      setUpBanner((b) => (b ? { ...b, error: `安装失败: ${String(e)}` } : b))
                      setKbMsg(`安装更新失败: ${String(e)}`)
                    })
                  }
                >
                  立即重启安装
                </button>
              </div>
            </div>
          </div>
        )}
        {digestModal && (
          <div className="modal-overlay" onClick={() => setDigestModal(false)}>
            <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
              <div className="modal-title">项目总结 · 各项目滚动摘要</div>
              {digestErr ? (
                <p className="hint">
                  项目总结插件未启用或加载失败 —— 在 设置 → 插件 中开启「项目总结」后重启应用。({digestErr})
                </p>
              ) : digestInfo == null ? (
                <p className="hint">加载中…</p>
              ) : !digestInfo.enabled ? (
                <p className="hint">
                  项目总结未开启 —— 在 设置 → 智能引擎 → 项目总结 中开启后,这里会显示各项目的滚动总结。
                </p>
              ) : (
                <div className="digest-modal-body">
                  <div className="digest-modal-list">
                    {digestInfo.projects.map((p) => {
                      const b = digestBadgeOf(p)
                      return (
                        <button
                          key={p.projectId}
                          className={`modal-item digest-modal-item ${digestModalSel === p.projectId ? 'sel' : ''}`}
                          onClick={() => {
                            setDigestModalSel(p.projectId)
                            fetchDigest(p.projectId)
                          }}
                        >
                          <span className="digest-modal-name">{p.name}</span>
                          <span className={`digest-badge ${b.cls}`} title={b.title}>
                            {b.text}
                          </span>
                        </button>
                      )
                    })}
                    {digestInfo.projects.length === 0 && <div className="empty">还没有带会话的项目</div>}
                  </div>
                  <div className="digest-modal-detail">
                    {(() => {
                      const d = digestModalSel != null ? digestCards[digestModalSel] : undefined
                      if (digestModalSel == null) return <div className="empty">左侧选择项目查看最新总结</div>
                      if (!d) {
                        return (
                          <div className="empty">
                            该项目还没有总结 —— 点下方「立即总结该项目」生成一次
                          </div>
                        )
                      }
                      return (
                        <>
                          <div className="digest-card-head">
                            <span className="mono-tag">
                              {d.projectName} · {d.model}
                            </span>
                            <span className="hint">
                              覆盖 {fmtShort(d.periodStart)} ~ {fmtShort(d.periodEnd)} · {d.sessionsCovered} 会话 · 生成于{' '}
                              {fmtTime(d.createdAt / 1000)}
                            </span>
                          </div>
                          <pre className="digest-summary">{d.summary}</pre>
                          {d.recent && (
                            <>
                              <div className="digest-sessions-title">最近进展</div>
                              <pre className="digest-summary">{d.recent}</pre>
                            </>
                          )}
                          {d.perSession?.length > 0 && (
                            <div className="digest-sessions">
                              <div className="digest-sessions-title">按会话</div>
                              {d.perSession.map((p, i) => (
                                <div key={i} className="digest-session">
                                  <span className="sess-id">#{p.id}</span> {p.title || '(无标题)'} — {p.note}
                                </div>
                              ))}
                            </div>
                          )}
                          {d.todos.length > 0 && (
                            <div className="digest-todos">
                              {d.todos.map((t, i) => (
                                <div key={i} className={`digest-todo ${t.status === 'done' ? 'done' : ''}`}>
                                  [{t.status === 'done' ? 'x' : ' '}] {t.content}
                                </div>
                              ))}
                            </div>
                          )}
                          {d.decisions.length > 0 && (
                            <div className="digest-decisions">
                              {d.decisions.map((x, i) => (
                                <div key={i}>· {x}</div>
                              ))}
                            </div>
                          )}
                        </>
                      )
                    })()}
                    {digestModalSel != null && (
                      <div className="field-row" style={{ justifyContent: 'flex-end' }}>
                        <button
                          className="btn btn-accent btn-small"
                          onClick={() => {
                            runDigestNow(digestModalSel as number)
                            fetchDigest(digestModalSel as number)
                          }}
                        >
                          立即总结该项目
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}
              <div className="field-row" style={{ justifyContent: 'flex-end' }}>
                <button className="btn btn-small" onClick={() => setDigestModal(false)}>
                  关闭
                </button>
              </div>
            </div>
          </div>
        )}

        {relayPick && (
          <div className="modal-overlay" onClick={() => setRelayPick(null)}>
            <div className="modal" onClick={(e) => e.stopPropagation()}>
              <div className="modal-title">把会话 #{relayPick.id} 设为哪条会话的续接?</div>
              <div className="modal-list">
                {(() => {
                  const candidates = sessions.filter(
                    (r) =>
                      r.id !== relayPick.id && (r.project ?? '(未分配项目)') === relayPick.project
                  )
                  if (candidates.length === 0) {
                    return <p className="hint">该项目下暂无其他可选会话</p>
                  }
                  return candidates.map((r) => (
                    <button
                      key={r.id}
                      className="modal-item"
                      onClick={() => {
                        void api
                          .setRelay(relayPick.id, r.id)
                          .then(() => {
                            setRelayPick(null)
                            return refresh()
                          })
                          .catch((err) => setKbMsg(`设置失败: ${String(err)}`))
                      }}
                    >
                      <span className="sess-id">#{r.id}</span>
                      <span className="session-title">{r.title ?? '(无标题)'}</span>
                      <span className="session-times">
                        <span className="session-time">
                          <span className="session-time-key">开始</span>
                          {fmtShortYear(r.startedAt)}
                        </span>
                        <span
                          className="session-time session-time-last"
                          title={`最后一次对话: ${fmtTime(r.lastMessageAt)}`}
                        >
                          <span className="session-time-key">最后</span>
                          {fmtRelative(r.lastMessageAt)}
                        </span>
                      </span>
                    </button>
                  ))
                })()}
              </div>
              <button className="btn btn-small" onClick={() => setRelayPick(null)}>
                取消
              </button>
            </div>
          </div>
        )}

        {importOpen && (
          <div className="modal-overlay" onClick={() => setImportOpen(false)}>
            <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
              <div className="modal-title">导入对话</div>
              <p className="hint">
                粘贴聊天记录(识别「用户 / Assistant:」等角色标记,支持中英文与 Markdown 加粗/标题)或导入
                agent 导出的 md / txt / json 文件。同一内容重复导入会自动去重。
              </p>
              <input
                className="import-input"
                placeholder="标题(可选,默认取首条消息开头)"
                value={importTitle}
                onChange={(e) => setImportTitle(e.target.value)}
              />
              <textarea
                className="import-textarea"
                placeholder={'粘贴对话内容,例如:\n\n用户:帮我看看这个报错\n助手:这是因为…\n\n或拖入/选择导出的对话文件'}
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
              />
              <div className="field-row">
                <label className="btn btn-small">
                  选择文件…
                  <input
                    type="file"
                    accept=".md,.txt,.json,.log"
                    style={{ display: 'none' }}
                    onChange={async (e) => {
                      const f = e.target.files?.[0]
                      if (!f) return
                      setImportText(await f.text())
                      setImportSource(f.name)
                    }}
                  />
                </label>
                {importSource && <span className="hint">{importSource}</span>}
                <span style={{ flex: 1 }} />
                <button className="btn btn-small" onClick={() => setImportOpen(false)}>
                  取消
                </button>
                <button
                  className="btn btn-accent btn-small"
                  disabled={importBusy || !importText.trim()}
                  onClick={() => void doImport()}
                >
                  {importBusy ? '导入中…' : '导入'}
                </button>
              </div>
              {importErr && <p className="hint">导入失败:{importErr}</p>}
            </div>
          </div>
        )}

      </div>
    </div>
  )
}
