import fs from 'node:fs'
import path from 'node:path'
import type { MemorySQLPlugin } from '../../main/core/plugin-host'
import { redact } from '../../main/core/redact'

const HANDOFF_TTL_MS = 7 * 86_400_000

const KIND_LABEL: Record<string, string> = {
  persona: '画像',
  preference: '偏好',
  decision: '决策',
  pitfall: '踩坑与规程',
  fact: '事实'
}

function safeProjectSlug(raw: string): string {
  const cleaned = raw
    .replace(/[\x00-\x1f\\/:*?"<>|\n\r]/g, '-')
    .replace(/[. ]+$/g, '')
    .trim()
  const base = cleaned || 'project'
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(base) ? `_${base}` : base.slice(0, 80)
}

/**
 * 记忆分发(v2 — 全局 + 按项目独立 MEMORY.md):
 *   1. `MEMORY.md` + `AGENTS-snippet.md`(全局画像/偏好 + 核心记忆概览)
 *   2. `projects/<项目名>/MEMORY.md`(按项目隔离的 L0 交接卡 + L1 常驻核心 + L2 踩坑经验)
 * 所有出口文件均过 `redact()` 脱敏(铁律 2)。
 */
const plugin: MemorySQLPlugin = {
  manifest: {
    id: 'memory-dispatch',
    name: 'Memory Dispatch',
    version: '0.2.0',
    requires: ['core-schema']
  },

  init(ctx) {
    ctx.ipc.handle('generate', () => {
      const sqlite = ctx.db.sqlite
      const memCols = new Set(
        (sqlite.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>).map((c) => c.name)
      )
      const hasTier = memCols.has('tier')
      const hasHandoffs = Boolean(
        sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_handoffs'").get()
      )

      const tierCol = hasTier ? 'm.tier, m.topic_key AS topicKey,' : `'core' AS tier, NULL AS topicKey,`
      const rows = sqlite
        .prepare(
          `SELECT m.id, m.kind, m.content, m.updated_at, m.scope, m.project_id AS projectId,
                  ${tierCol} p.name AS projectName
             FROM memories m
             LEFT JOIN projects p ON p.id = m.project_id
            WHERE m.status = 'active' AND m.deleted = 0
            ORDER BY CASE WHEN ${hasTier ? "m.tier = 'core'" : '1=1'} THEN 0 ELSE 1 END,
                     CASE m.kind
                       WHEN 'persona' THEN 0
                       WHEN 'preference' THEN 1
                       WHEN 'decision' THEN 2
                       WHEN 'pitfall' THEN 3
                       ELSE 4
                     END,
                     m.updated_at DESC`
        )
        .all() as Array<{
        id: number
        kind: string
        content: string
        updated_at: number
        scope: string
        projectId: number | null
        tier: string
        topicKey: string | null
        projectName: string | null
      }>

      const nowStr = new Date().toLocaleString('zh-CN')
      const globalRows = rows.filter((r) => r.scope === 'global')
      const persona = globalRows.filter((r) => r.kind === 'persona').map((r) => redact(r.content))
      const globalCore = globalRows
        .filter((r) => r.kind !== 'persona' && r.tier === 'core')
        .map((r) => ({ ...r, content: redact(r.content), topicKey: r.topicKey ? redact(r.topicKey) : null }))
      const globalRecall = globalRows
        .filter((r) => r.kind !== 'persona' && r.tier !== 'core')
        .map((r) => ({ ...r, content: redact(r.content), topicKey: r.topicKey ? redact(r.topicKey) : null }))

      const fmtItem = (r: { kind: string; content: string; topicKey: string | null }): string => {
        const label = KIND_LABEL[r.kind] ?? r.kind
        const topic = r.topicKey ? ` · ${r.topicKey}` : ''
        return `- [${label}${topic}] ${r.content.replace(/\n/g, ' ')}`
      }

      const custom = String(ctx.settings.get('dispatchDir', '') || '').trim()
      const dir = custom ? path.resolve(ctx.env.dataDir, custom) : path.join(ctx.env.vaultDir, 'dispatch')
      fs.mkdirSync(dir, { recursive: true })

      // Group project memories & recent handoffs per project
      const byProject = new Map<
        number,
        {
          id: number
          name: string
          rows: typeof rows
          handoff?: {
            done: string
            next_steps: string | null
            blockers: string | null
            touched_files: string | null
            created_at: number
          }
        }
      >()
      for (const r of rows) {
        if (r.scope !== 'project' || r.projectId == null) continue
        const entry = byProject.get(r.projectId) ?? {
          id: r.projectId,
          name: r.projectName ?? `project-${r.projectId}`,
          rows: []
        }
        entry.rows.push(r)
        byProject.set(r.projectId, entry)
      }

      if (hasHandoffs) {
        const recentHandoffs = sqlite
          .prepare(
            `SELECT h.project_id, p.name AS projectName, h.done, h.next_steps, h.blockers, h.touched_files, h.created_at
               FROM project_handoffs h
               JOIN projects p ON p.id = h.project_id AND p.deleted = 0
              WHERE h.deleted = 0 AND h.created_at >= ?
              ORDER BY h.created_at DESC, h.id DESC`
          )
          .all(Date.now() - HANDOFF_TTL_MS) as Array<{
          project_id: number
          projectName: string
          done: string
          next_steps: string | null
          blockers: string | null
          touched_files: string | null
          created_at: number
        }>
        for (const h of recentHandoffs) {
          const entry = byProject.get(h.project_id) ?? {
            id: h.project_id,
            name: h.projectName,
            rows: []
          }
          if (!entry.handoff) entry.handoff = h
          byProject.set(h.project_id, entry)
        }
      }

      const projectIndexLines: string[] = []
      const files: string[] = [path.join(dir, 'MEMORY.md'), path.join(dir, 'AGENTS-snippet.md')]

      if (byProject.size > 0) {
        const projDir = path.join(dir, 'projects')
        fs.mkdirSync(projDir, { recursive: true })
        const usedNames = new Set<string>()
        for (const proj of [...byProject.values()].sort((a, b) => a.name.localeCompare(b.name))) {
          let slug = safeProjectSlug(redact(proj.name))
          if (usedNames.has(slug.toLowerCase())) slug = `${slug}-${proj.id}`
          usedNames.add(slug.toLowerCase())

          const pCore = proj.rows
            .filter((r) => r.tier === 'core')
            .map((r) => ({ ...r, content: redact(r.content), topicKey: r.topicKey ? redact(r.topicKey) : null }))
          const pRecall = proj.rows
            .filter((r) => r.tier !== 'core')
            .slice(0, 40)
            .map((r) => ({ ...r, content: redact(r.content), topicKey: r.topicKey ? redact(r.topicKey) : null }))

          const pLines: string[] = [
            `# 项目记忆: ${redact(proj.name)}`,
            `> 生成于 ${nowStr} · 已做出口脱敏`,
            ''
          ]
          if (proj.handoff) {
            pLines.push(
              '## 当前工作台交接(7 天内)',
              `- 已完成: ${redact(proj.handoff.done).replace(/\n/g, ' ')}`,
              ...(proj.handoff.next_steps
                ? [`- 下一步: ${redact(proj.handoff.next_steps).replace(/\n/g, ' ')}`]
                : []),
              ...(proj.handoff.blockers
                ? [`- 阻塞/注意: ${redact(proj.handoff.blockers).replace(/\n/g, ' ')}`]
                : []),
              ''
            )
          }
          pLines.push(
            '## 常驻核心约束(Core)',
            ...(pCore.length > 0 ? pCore.map(fmtItem) : ['- (暂无)']),
            '',
            '## 踩坑规程与项目经验(Recall)',
            ...(pRecall.length > 0 ? pRecall.map(fmtItem) : ['- (暂无)']),
            ''
          )

          const projFile = path.join(projDir, `${slug}.md`)
          fs.writeFileSync(projFile, pLines.join('\n'), 'utf-8')
          files.push(projFile)
          projectIndexLines.push(
            `- **${redact(proj.name)}** (核心 ${pCore.length} / 经验 ${proj.rows.length - pCore.length}${proj.handoff ? ' / 含最新交接' : ''}) → \`projects/${slug}.md\``
          )
        }
      }

      const memoryMd = [
        '# MemorySQL 记忆分发总览',
        `> 生成于 ${nowStr} · 由知识库分层活跃记忆自动汇编,已做出口脱敏(密钥/令牌/邮箱等已遮蔽)。`,
        '',
        '## 开发者画像',
        ...(persona.length > 0 ? persona.map((p) => p.split('\n').map((l) => `- ${l}`).join('\n')) : ['- (暂无)']),
        '',
        '## 全局常驻核心记忆(Core)',
        ...(globalCore.length > 0 ? globalCore.map(fmtItem) : ['- (暂无)']),
        ...(globalRecall.length > 0
          ? ['', '## 全局经验补充(Recall)', ...globalRecall.slice(0, 30).map(fmtItem)]
          : []),
        '',
        '## 各项目专属记忆索引',
        ...(projectIndexLines.length > 0 ? projectIndexLines : ['- (暂无项目专属记忆)']),
        ''
      ].join('\n')

      const snippetCore = [
        ...globalCore.slice(0, 15),
        ...rows
          .filter((r) => r.scope === 'project' && r.tier === 'core')
          .slice(0, 10)
          .map((r) => ({
            kind: r.kind,
            content: `[${redact(r.projectName ?? '项目')}] ${redact(r.content)}`,
            topicKey: r.topicKey ? redact(r.topicKey) : null
          }))
      ]
      const agentsSnippet = [
        '<!-- MemorySQL 生成的开发者记忆片段,可整段粘贴进项目 AGENTS.md / CLAUDE.md(已做出口脱敏) -->',
        '<memorysql_context>',
        '## 开发者画像',
        ...(persona.length > 0 ? persona.flatMap((p) => p.split('\n')) : ['(见 vault/dispatch/MEMORY.md)']),
        '',
        '## 核心规范与偏好',
        ...(snippetCore.length > 0 ? snippetCore.map(fmtItem) : ['- (暂无)']),
        '</memorysql_context>',
        ''
      ].join('\n')

      fs.writeFileSync(files[0], memoryMd, 'utf-8')
      fs.writeFileSync(files[1], agentsSnippet, 'utf-8')
      ctx.log.info(`dispatch files generated (${files.length} files) in ${dir}`)
      return { files }
    })
  }
}

export default plugin
