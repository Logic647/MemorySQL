import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import {
  api,
  type CurationBatchRow,
  type HandoffRow,
  type MemoryRow,
  type MemoryTier
} from './api'

const KINDS = ['persona', 'preference', 'decision', 'pitfall', 'fact'] as const
const KIND_LABEL: Record<string, string> = {
  persona: '画像',
  preference: '偏好',
  decision: '决策',
  pitfall: '踩坑与规程',
  fact: '事实'
}

type ScopeFilter = 'all' | 'global' | 'project'
type TierTab = 'active' | 'core' | 'recall' | 'retired'

interface Draft {
  id?: number
  kind: string
  tier: MemoryTier
  content: string
  scope: 'global' | 'project'
  projectId: number | null
  topicKey: string
  locked: boolean
}

interface HandoffDraft {
  id?: number
  projectId: number | null
  done: string
  nextSteps: string
  blockers: string
  touchedFilesText: string
}

const PAGE = 500
const HANDOFF_TTL_MS = 7 * 24 * 60 * 60 * 1000

function parseTouchedFiles(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const arr = JSON.parse(raw) as unknown
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : []
  } catch {
    return []
  }
}

function formatTs(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return ''
  const d = new Date(ms)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${d.getFullYear()}-${mm}-${dd} ${hh}:${mi}`
}

export default function MemoriesView() {
  const [rows, setRows] = useState<MemoryRow[]>([])
  const [projects, setProjects] = useState<Array<{ id: number; name: string; count: number }>>([])
  const [handoffs, setHandoffs] = useState<HandoffRow[]>([])
  const [showAllHandoffs, setShowAllHandoffs] = useState(false)
  const [handoffDraft, setHandoffDraft] = useState<HandoffDraft | null>(null)
  const [hasMore, setHasMore] = useState(false)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [msg, setMsg] = useState('')
  const [kindFilter, setKindFilter] = useState<string>('all')
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>('all')
  const [projectFilter, setProjectFilter] = useState<number | null>(null)
  const [tierTab, setTierTab] = useState<TierTab>('active')
  const [detecting, setDetecting] = useState(false)
  const [showBatches, setShowBatches] = useState(false)
  const [batches, setBatches] = useState<CurationBatchRow[]>([])
  const [undoingBatchId, setUndoingBatchId] = useState<number | null>(null)
  /** 读取失败不能渲染成「暂无记忆」(库里有数据,界面却说没有) */
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [conflicts, setConflicts] = useState<
    Array<{ aId: number; bId: number; reason: string; aExcerpt: string; bExcerpt: string }>
  >([])

  const loadSeqRef = useRef(0)
  const loadingMoreRef = useRef(false)

  const buildQueryOpts = useCallback(
    (offset?: number) => {
      const scope = scopeFilter === 'all' ? undefined : scopeFilter
      const base = {
        limit: PAGE,
        offset,
        scope,
        projectId: projectFilter ?? undefined
      }
      if (tierTab === 'core') return { ...base, tier: 'core' as MemoryTier, includeArchived: false }
      if (tierTab === 'recall') return { ...base, tier: 'recall' as MemoryTier, includeArchived: false }
      if (tierTab === 'retired') return { ...base, status: 'retired', includeArchived: true }
      return { ...base, includeArchived: false }
    },
    [scopeFilter, projectFilter, tierTab]
  )

  const loadBatches = useCallback(async (): Promise<void> => {
    try {
      const list = await api.curatorBatches({ projectId: projectFilter ?? undefined, limit: 20 })
      setBatches(list)
    } catch {
      setBatches([])
    }
  }, [projectFilter])

  const load = useCallback(async (): Promise<void> => {
    const seq = ++loadSeqRef.current
    try {
      const first = await api.memories(buildQueryOpts(0))
      if (seq !== loadSeqRef.current) return
      setRows(first)
      setHasMore(first.length >= PAGE)
      setLoadErr(null)
    } catch (err) {
      if (seq !== loadSeqRef.current) return
      setLoadErr(err instanceof Error ? err.message : String(err))
      return
    }
    try {
      const projs = await api.memoriesProjects()
      if (seq === loadSeqRef.current) setProjects(projs)
    } catch {
      /* projects list is optional UI sugar */
    }
    if (scopeFilter !== 'global') {
      try {
        const hs = await api.handoffsList({ projectId: projectFilter ?? undefined, limit: 12 })
        if (seq === loadSeqRef.current) setHandoffs(hs)
      } catch {
        if (seq === loadSeqRef.current) setHandoffs([])
      }
    } else if (seq === loadSeqRef.current) {
      setHandoffs([])
    }
    if (showBatches) void loadBatches()
  }, [buildQueryOpts, scopeFilter, projectFilter, showBatches, loadBatches])

  const loadMore = useCallback(async (): Promise<void> => {
    if (loadingMoreRef.current) return
    loadingMoreRef.current = true
    const seq = loadSeqRef.current
    try {
      const more = await api.memories(buildQueryOpts(rows.length))
      if (seq !== loadSeqRef.current) return
      setRows((cur) => {
        const seen = new Set(cur.map((x) => x.id))
        return [...cur, ...more.filter((x) => !seen.has(x.id))]
      })
      setHasMore(more.length >= PAGE)
    } catch (err) {
      setMsg(`加载更多失败: ${String(err)}`)
    } finally {
      loadingMoreRef.current = false
    }
  }, [buildQueryOpts, rows.length])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (showBatches) void loadBatches()
  }, [showBatches, loadBatches])

  // 自动整理/扫描/MCP 写入都会发 sessions:changed;1.5s 防抖后重载
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const off = api.onSessionsChanged(() => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => void load(), 1500)
    })
    return () => {
      off()
      if (timer) clearTimeout(timer)
    }
  }, [load])

  const runAction = useCallback(
    (promise: Promise<unknown>, okMsg?: string): void => {
      void promise
        .then(() => {
          if (okMsg) setMsg(okMsg)
          return load()
        })
        .catch((e) => setMsg(`操作失败: ${String(e)}`))
    },
    [load]
  )

  const save = useCallback(async (): Promise<void> => {
    if (!draft) return
    try {
      await api.memoriesSave({
        id: draft.id,
        kind: draft.kind,
        tier: draft.tier,
        content: draft.content,
        scope: draft.scope,
        projectId: draft.scope === 'project' ? draft.projectId : null,
        topicKey: draft.topicKey.trim() || null,
        locked: draft.locked
      })
      setDraft(null)
      setMsg('')
      await load()
    } catch (e) {
      setMsg(`保存失败: ${String(e)}`)
    }
  }, [draft, load])

  const saveHandoff = useCallback(async (): Promise<void> => {
    if (!handoffDraft) return
    const files = handoffDraft.touchedFilesText
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean)
    try {
      await api.handoffsSave({
        id: handoffDraft.id,
        projectId: handoffDraft.projectId,
        done: handoffDraft.done,
        nextSteps: handoffDraft.nextSteps.trim() || null,
        blockers: handoffDraft.blockers.trim() || null,
        touchedFiles: files.length > 0 ? files : null
      })
      setHandoffDraft(null)
      setMsg('工作台交接卡已保存')
      await load()
    } catch (e) {
      setMsg(`保存交接卡失败: ${String(e)}`)
    }
  }, [handoffDraft, load])

  const detect = useCallback(async (): Promise<void> => {
    setDetecting(true)
    try {
      const r = await api.memoriesDetectConflicts({
        scope: scopeFilter,
        projectId: projectFilter
      })
      setConflicts(r.conflicts)
      setMsg(r.message)
    } catch (e) {
      setMsg(`检测失败: ${String(e)}`)
    } finally {
      setDetecting(false)
    }
  }, [scopeFilter, projectFilter])

  const undoBatch = useCallback(
    async (batchId: number): Promise<void> => {
      setUndoingBatchId(batchId)
      try {
        const res = await api.curatorUndoBatch(batchId)
        setMsg(res.message)
        await load()
        await loadBatches()
      } catch (e) {
        setMsg(`撤销失败: ${String(e)}`)
      } finally {
        setUndoingBatchId(null)
      }
    },
    [load, loadBatches]
  )

  const sourceLabel = (s: string | null): string => {
    if (!s || s === 'manual') return '手动'
    if (s === 'mcp') return 'MCP 写入'
    if (s.startsWith('llm-curator')) return '自动整理'
    if (s.startsWith('project-digest')) return '总结提炼'
    if (s.startsWith('hermes')) return 'Hermes 记忆'
    if (s.startsWith('distill')) return '历史规则'
    return s
  }

  const multiProject = scopeFilter === 'all' || (scopeFilter === 'project' && projectFilter == null)
  const filteredCount = kindFilter === 'all' ? rows.length : rows.filter((r) => r.kind === kindFilter).length

  const projectGroups = (() => {
    if (!multiProject) return []
    const order = new Map<string, number>()
    projects.forEach((p, i) => order.set(`p${p.id}`, i + 1))
    const map = new Map<string, { key: string; label: string; order: number; rows: MemoryRow[] }>()
    for (const r of rows) {
      const key = r.scope === 'global' ? 'global' : `p${r.projectId ?? 0}`
      const label = r.scope === 'global' ? '全局记忆' : (r.projectName ?? '未归属项目')
      const g = map.get(key) ?? {
        key,
        label,
        order: key === 'global' ? 0 : (order.get(key) ?? 900),
        rows: []
      }
      g.rows.push(r)
      map.set(key, g)
    }
    return [...map.values()].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label))
  })()

  const visibleHandoffs = showAllHandoffs ? handoffs : handoffs.slice(0, 3)

  const renderRow = (r: MemoryRow) => {
    const tier: MemoryTier = r.tier === 'core' ? 'core' : 'recall'
    return (
      <div key={r.id} className={`mem-row ${r.status !== 'active' ? 'mem-retired' : ''}`}>
        <pre className="mem-content">{r.content}</pre>
        <div className="mem-meta">
          <span className="mono-tag">#{r.id}</span>
          <span className={`tier-pill ${tier}`}>{tier === 'core' ? '常驻核心' : '按需经验'}</span>
          <span className={`mem-scope ${r.scope}`}>
            {r.scope === 'project' ? (r.projectName ?? '项目') : '全局'}
          </span>
          {r.topicKey && <span className="topic-tag">{r.topicKey}</span>}
          {r.supersededBy != null && <span className="superseded-tag">已被 #{r.supersededBy} 取代</span>}
          <span className="mem-source">{sourceLabel(r.source)}</span>
          {r.agentType && <span className="mono-tag">· {r.agentType}</span>}
          {r.locked === 1 && <span className="mono-tag">· 已锁定</span>}
          {r.accessCount > 0 && <span className="mono-tag">· 引用 {r.accessCount} 次</span>}
          {r.status !== 'active' && <span className="mono-tag">· 已归档</span>}
          <span className="mem-actions">
            <button
              className="link"
              onClick={() =>
                setDraft({
                  id: r.id,
                  kind: r.kind,
                  tier,
                  content: r.content,
                  scope: r.scope,
                  projectId: r.projectId,
                  topicKey: r.topicKey ?? '',
                  // 用户编辑即接管:默认锁定,避免自动整理覆盖这次修改
                  locked: true
                })
              }
            >
              编辑
            </button>
            {r.status === 'active' && (
              <button
                className="link"
                onClick={() =>
                  runAction(
                    api.memoriesSetTier(r.id, tier === 'core' ? 'recall' : 'core'),
                    tier === 'core' ? `已将 #${r.id} 移回按需经验库` : `已将 #${r.id} 置顶为常驻核心`
                  )
                }
              >
                {tier === 'core' ? '移回经验库' : '置顶核心'}
              </button>
            )}
            {r.status === 'active' ? (
              <button
                className="link"
                onClick={() => runAction(api.memoriesSetStatus(r.id, 'retired'), `已归档 #${r.id}`)}
              >
                归档
              </button>
            ) : (
              <button
                className="link"
                onClick={() => runAction(api.memoriesSetStatus(r.id, 'active'), `已恢复 #${r.id}`)}
              >
                恢复
              </button>
            )}
            <button
              className="link"
              onClick={() => runAction(api.memoriesSetLocked(r.id, r.locked !== 1))}
            >
              {r.locked === 1 ? '解锁' : '锁定'}
            </button>
            <button
              className="link danger"
              onClick={() => runAction(api.memoriesDelete(r.id), `已删除 #${r.id}`)}
            >
              删除
            </button>
          </span>
        </div>
      </div>
    )
  }

  const renderKindGroups = (list: MemoryRow[], headerClass: string) =>
    (kindFilter === 'all' ? KINDS : [kindFilter as (typeof KINDS)[number]]).map((kind) => {
      const group = list.filter((r) => r.kind === kind)
      if (group.length === 0) return null
      return (
        <div key={kind}>
          <div className={headerClass}>
            {KIND_LABEL[kind] ?? kind} ({group.length})
          </div>
          {group.map(renderRow)}
        </div>
      )
    })

  const nowMs = Date.now()

  return (
    <div className="memories-pane">
      <aside className="sidebar mem-sidebar">
        <div className="side-section">
          <div className="side-title">范围</div>
          <button
            className={`side-item ${scopeFilter === 'all' ? 'active' : ''}`}
            onClick={() => {
              setScopeFilter('all')
              setProjectFilter(null)
              setKindFilter('all')
            }}
          >
            全部 <span className="count">{rows.length}</span>
          </button>
          <button
            className={`side-item ${scopeFilter === 'global' ? 'active' : ''}`}
            onClick={() => {
              setScopeFilter('global')
              setProjectFilter(null)
              setKindFilter('all')
            }}
          >
            全局记忆
          </button>
          <button
            className={`side-item ${scopeFilter === 'project' && projectFilter == null ? 'active' : ''}`}
            onClick={() => {
              setScopeFilter('project')
              setProjectFilter(null)
              setKindFilter('all')
            }}
          >
            全部项目记忆
          </button>
          {projects.map((p) => {
            const current = scopeFilter === 'project' && projectFilter === p.id
            return (
              <Fragment key={p.id}>
                <button
                  className={`side-item ${current ? 'active' : ''}`}
                  onClick={() => {
                    setScopeFilter('project')
                    setProjectFilter(p.id)
                    setKindFilter('all')
                  }}
                  title={p.name}
                >
                  <span className="mem-project-name">{p.name}</span>
                  <span className="count">{p.count}</span>
                </button>
                {current && (
                  <div className="mem-subkinds">
                    <button
                      className={`side-item side-sub ${kindFilter === 'all' ? 'active' : ''}`}
                      onClick={() => setKindFilter('all')}
                    >
                      全部分类 <span className="count">{rows.length}</span>
                    </button>
                    {KINDS.map((k) => {
                      const n = rows.filter((r) => r.kind === k).length
                      return (
                        <button
                          key={k}
                          className={`side-item side-sub ${kindFilter === k ? 'active' : ''} ${n === 0 ? 'dim' : ''}`}
                          onClick={() => setKindFilter(k)}
                        >
                          {KIND_LABEL[k]} <span className="count">{n}</span>
                        </button>
                      )
                    })}
                  </div>
                )}
              </Fragment>
            )
          })}
        </div>
      </aside>
      <div className="mem-main">
        <div className="pane-title">
          记忆 ({rows.length})
          <button
            className="btn btn-small"
            style={{ marginLeft: 12 }}
            onClick={() =>
              setDraft({
                kind: 'decision',
                tier: 'core',
                content: '',
                scope: scopeFilter === 'project' ? 'project' : 'global',
                projectId: scopeFilter === 'project' ? (projectFilter ?? projects[0]?.id ?? null) : null,
                topicKey: '',
                locked: true
              })
            }
          >
            + 新增记忆
          </button>
          {scopeFilter !== 'global' && (
            <button
              className="btn btn-small"
              style={{ marginLeft: 6 }}
              onClick={() =>
                setHandoffDraft({
                  projectId: projectFilter ?? projects[0]?.id ?? null,
                  done: '',
                  nextSteps: '',
                  blockers: '',
                  touchedFilesText: ''
                })
              }
            >
              + 交接卡
            </button>
          )}
          <button
            className="btn btn-small"
            style={{ marginLeft: 6 }}
            onClick={() =>
              void api.dispatchGenerate().then(
                async (r) => {
                  let opened = false
                  try {
                    const pp = await api.paths()
                    await api.openPath(pp.dispatchDir)
                    opened = true
                  } catch {
                    /* 目录打不开不影响生成结果 */
                  }
                  setMsg(`已生成 ${r.files.length} 个分发文件${opened ? ',已打开分发文件夹' : ''}`)
                },
                (e) => setMsg(`生成失败: ${String(e)}`)
              )
            }
          >
            生成分发文件
          </button>
          <button className="btn btn-small" style={{ marginLeft: 6 }} disabled={detecting} onClick={() => void detect()}>
            {detecting ? '检测中…' : '冲突检测'}
          </button>
          <button
            className={`btn btn-small ${showBatches ? 'btn-accent' : ''}`}
            style={{ marginLeft: 6 }}
            onClick={() => setShowBatches((v) => !v)}
          >
            整理记录
          </button>
          {msg && <span className="pane-msg">{msg}</span>}
        </div>

        {/* 服务端分页感知的层级页签 */}
        <div className="mem-toolbar-tabs">
          {(
            [
              ['active', '全部有效'],
              ['core', '常驻核心 (L1)'],
              ['recall', '按需经验 (L2)'],
              ['retired', '已归档 / 已取代']
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              className={`tier-tab ${tierTab === id ? 'active' : ''}`}
              onClick={() => setTierTab(id)}
            >
              {label}
            </button>
          ))}
        </div>

        {/* 整理记录（可一键撤销） */}
        {showBatches && (
          <div className="batch-panel">
            <div className="mem-edit-actions" style={{ justifyContent: 'space-between' }}>
              <strong>自动整理批次记录（每批均可一键撤销，还原所有改动）</strong>
              <button className="btn btn-small" onClick={() => setShowBatches(false)}>
                收起
              </button>
            </div>
            {batches.length === 0 ? (
              <div className="handoff-sub">暂无自动整理批次记录</div>
            ) : (
              batches.map((b) => (
                <div key={b.id} className={`batch-row ${b.revertedAt ? 'reverted' : ''}`}>
                  <span className="mono-tag">#{b.id}</span>
                  <span>{formatTs(b.createdAt)}</span>
                  <span className={`mem-scope ${b.scope}`}>
                    {b.scope === 'project' ? (b.projectName ?? `项目#${b.projectId ?? ''}`) : '全局'}
                  </span>
                  {b.model && <span className="mono-tag">{b.model}</span>}
                  <span className="batch-stats">
                    +{b.added} / ~{b.updated} / -{b.archived}
                  </span>
                  <span className="mem-actions">
                    {b.revertedAt ? (
                      <span className="mono-tag">已于 {formatTs(b.revertedAt)} 撤销</span>
                    ) : (
                      <button
                        className="link danger"
                        disabled={undoingBatchId === b.id}
                        onClick={() => void undoBatch(b.id)}
                      >
                        {undoingBatchId === b.id ? '撤销中…' : '撤销本批'}
                      </button>
                    )}
                  </span>
                </div>
              ))
            )}
          </div>
        )}

        {/* 疑似冲突报告 */}
        {conflicts.length > 0 && (
          <div className="mem-edit">
            <div className="mem-edit-actions" style={{ justifyContent: 'space-between' }}>
              <strong>疑似矛盾记忆({conflicts.length} 组)— 请人工裁决:归档旧版本或改写</strong>
              <button className="btn btn-small" onClick={() => setConflicts([])}>
                知道了
              </button>
            </div>
            {conflicts.map((c) => (
              <div key={`${c.aId}-${c.bId}`} className="mem-row">
                <pre className="mem-content">
                  {`#${c.aId}: ${c.aExcerpt.slice(0, 160)}\n#${c.bId}: ${c.bExcerpt.slice(0, 160)}`}
                </pre>
                <div className="mem-meta">
                  <span className="mem-source">⚠ {c.reason}</span>
                  <span className="mem-actions">
                    <button
                      className="link danger"
                      onClick={() => runAction(api.memoriesSetStatus(c.bId, 'retired'), `已归档 #${c.bId}`)}
                    >
                      归档 #{c.bId}
                    </button>
                    <button
                      className="link danger"
                      onClick={() => runAction(api.memoriesSetStatus(c.aId, 'retired'), `已归档 #${c.aId}`)}
                    >
                      归档 #{c.aId}
                    </button>
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* L0 交接卡新增/编辑表单 */}
        {handoffDraft && (
          <div className="mem-edit">
            <div className="mem-edit-row">
              <strong>{handoffDraft.id ? `编辑工作台交接卡 #${handoffDraft.id}` : '新建工作台交接卡 (L0)'}</strong>
              <select
                value={handoffDraft.projectId ?? ''}
                onChange={(e) =>
                  setHandoffDraft({
                    ...handoffDraft,
                    projectId: e.target.value ? Number(e.target.value) : null
                  })
                }
              >
                <option value="">(不指定项目)</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
            <textarea
              placeholder="已完成什么（必填）…"
              value={handoffDraft.done}
              onChange={(e) => setHandoffDraft({ ...handoffDraft, done: e.target.value })}
              rows={2}
            />
            <textarea
              placeholder="下一步计划（可选）…"
              value={handoffDraft.nextSteps}
              onChange={(e) => setHandoffDraft({ ...handoffDraft, nextSteps: e.target.value })}
              rows={2}
            />
            <input
              type="text"
              placeholder="阻塞点 / 未决事项（可选）"
              value={handoffDraft.blockers}
              onChange={(e) => setHandoffDraft({ ...handoffDraft, blockers: e.target.value })}
            />
            <input
              type="text"
              placeholder="涉及的关键文件路径（可选，逗号分隔）"
              value={handoffDraft.touchedFilesText}
              onChange={(e) => setHandoffDraft({ ...handoffDraft, touchedFilesText: e.target.value })}
            />
            <div className="mem-edit-actions">
              <button
                className="btn btn-accent btn-small"
                disabled={!handoffDraft.done.trim()}
                onClick={() => void saveHandoff()}
              >
                保存交接卡
              </button>
              <button className="btn btn-small" onClick={() => setHandoffDraft(null)}>
                取消
              </button>
            </div>
          </div>
        )}

        {/* 记忆新增/编辑表单 */}
        {draft && (
          <div className="mem-edit">
            <div className="mem-edit-row">
              <select value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value })}>
                {KINDS.map((k) => (
                  <option key={k} value={k}>
                    {KIND_LABEL[k]} ({k})
                  </option>
                ))}
              </select>
              <select
                value={draft.tier}
                onChange={(e) => setDraft({ ...draft, tier: e.target.value as MemoryTier })}
                title="常驻核心始终注入上下文且不衰减；按需经验按任务检索动态召回"
              >
                <option value="core">常驻核心 (L1)</option>
                <option value="recall">按需经验 (L2)</option>
              </select>
              <select
                value={draft.scope}
                onChange={(e) => {
                  const scope = e.target.value as 'global' | 'project'
                  setDraft({
                    ...draft,
                    scope,
                    projectId: scope === 'project' ? (draft.projectId ?? projectFilter ?? projects[0]?.id ?? null) : null
                  })
                }}
              >
                <option value="global">全局记忆</option>
                <option value="project">项目记忆</option>
              </select>
              {draft.scope === 'project' && (
                <select
                  value={draft.projectId ?? ''}
                  onChange={(e) => setDraft({ ...draft, projectId: e.target.value ? Number(e.target.value) : null })}
                >
                  <option value="">(选择项目)</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              )}
              <input
                type="text"
                style={{ width: 170 }}
                placeholder="主题键(可选 如 db.migration)"
                value={draft.topicKey}
                onChange={(e) => setDraft({ ...draft, topicKey: e.target.value })}
                title="同项目同主题键的新记忆会自动将旧记忆标记为已取代"
              />
              <label className="mem-lock">
                <input
                  type="checkbox"
                  checked={draft.locked}
                  onChange={(e) => setDraft({ ...draft, locked: e.target.checked })}
                />
                锁定(自动整理不覆盖)
              </label>
            </div>
            <textarea
              placeholder="记忆内容…（画像、偏好、决策、踩坑与规程、事实）"
              value={draft.content}
              onChange={(e) => setDraft({ ...draft, content: e.target.value })}
              rows={4}
            />
            <div className="mem-edit-actions">
              <button
                className="btn btn-accent btn-small"
                disabled={!draft.content.trim() || (draft.scope === 'project' && draft.projectId == null)}
                onClick={() => void save()}
              >
                保存
              </button>
              <button className="btn btn-small" onClick={() => setDraft(null)}>
                取消
              </button>
            </div>
          </div>
        )}

        {/* L0 工作台交接卡展示区 */}
        {scopeFilter !== 'global' && handoffs.length > 0 && (
          <div className="handoff-section">
            <div className="handoff-head">
              <span className="handoff-title">L0 工作台交接卡 ({handoffs.length})</span>
              <span className="handoff-sub">7 天内最新一条自动置顶注入 memory_get_context</span>
              {handoffs.length > 3 && (
                <button
                  className="link"
                  style={{ marginLeft: 'auto' }}
                  onClick={() => setShowAllHandoffs((v) => !v)}
                >
                  {showAllHandoffs ? '收起' : `展开全部 (${handoffs.length})`}
                </button>
              )}
            </div>
            <div className="handoff-list">
              {visibleHandoffs.map((h) => {
                const isFresh = nowMs - h.createdAt <= HANDOFF_TTL_MS
                const files = parseTouchedFiles(h.touchedFiles)
                return (
                  <div key={h.id} className={`handoff-card ${isFresh ? '' : 'stale'}`}>
                    <div className="handoff-card-top">
                      <span className={`handoff-badge ${isFresh ? 'fresh' : 'stale'}`}>
                        {isFresh ? '生效中 · 续接置顶' : '已过 7 天'}
                      </span>
                      {(h.projectName || h.projectHint) && (
                        <span className="mem-scope">{h.projectName ?? h.projectHint}</span>
                      )}
                      <span className="mono-tag">{formatTs(h.createdAt)}</span>
                      {h.agentType && <span className="mono-tag">· {h.agentType}</span>}
                      <span className="mem-actions">
                        <button
                          className="link"
                          onClick={() =>
                            setHandoffDraft({
                              id: h.id,
                              projectId: h.projectId,
                              done: h.done,
                              nextSteps: h.nextSteps ?? '',
                              blockers: h.blockers ?? '',
                              touchedFilesText: files.join(', ')
                            })
                          }
                        >
                          编辑
                        </button>
                        <button
                          className="link danger"
                          onClick={() => runAction(api.handoffsDelete(h.id), `已删除交接卡 #${h.id}`)}
                        >
                          删除
                        </button>
                      </span>
                    </div>
                    <div className="handoff-field">
                      <strong>已完成:</strong>
                      {h.done}
                    </div>
                    {h.nextSteps && (
                      <div className="handoff-field">
                        <strong>下一步:</strong>
                        {h.nextSteps}
                      </div>
                    )}
                    {h.blockers && (
                      <div className="handoff-field">
                        <strong>阻塞点:</strong>
                        {h.blockers}
                      </div>
                    )}
                    {files.length > 0 && (
                      <div className="handoff-files">
                        {files.map((f) => (
                          <span key={f} className="handoff-file">
                            {f}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        )}

        <div className="mem-list">
          {loadErr && <div className="empty">记忆读取失败:{loadErr}</div>}
          {!loadErr && filteredCount === 0 && (
            <div className="empty">
              {tierTab === 'retired'
                ? '暂无已归档或被取代的记忆'
                : kindFilter !== 'all'
                  ? '该分类暂无记忆'
                  : '暂无记忆 — 通过 MCP memory_write、项目总结自动整理或手动新增'}
            </div>
          )}
          {multiProject
            ? projectGroups.map((g) => (
                <div key={g.key} className="mem-project-group">
                  <div className="mem-project-head">
                    {g.label} <span className="count">{g.rows.length}</span>
                  </div>
                  {renderKindGroups(g.rows, 'mem-group mem-group-sub')}
                </div>
              ))
            : renderKindGroups(rows, 'mem-group')}
          {hasMore && (
            <button className="btn btn-small" style={{ alignSelf: 'center' }} onClick={() => void loadMore()}>
              加载更多(已显示 {rows.length} 条)
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
