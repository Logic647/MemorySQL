import fs from 'node:fs'
import path from 'node:path'
import type { MemorySQLPlugin } from '../../main/core/plugin-host'
import { listWithin, withinRoot } from '../../main/core/safe-path'
import { mergeBundle, type SyncBundle } from './sync-merge'

/**
 * Incremental two-way sync through a user-chosen folder that a cloud drive
 * (OneDrive/坚果云/Synology Drive…) replicates between machines. No server.
 * Push: writes one bundle file per sync under <folder>/memorysql-sync/<deviceId>/.
 * Pull: merges every other device's bundles not yet imported (ledger-capped).
 * MVP semantics: union by natural key + LWW — deletions do not propagate.
 */
const plugin: MemorySQLPlugin = {
  manifest: {
    id: 'sync-folder',
    name: 'Sync: Folder (incremental)',
    version: '0.1.0',
    // 设备身份与库写入都依赖 core-schema 的服务;显式声明依赖也保证初始化顺序
    requires: ['core-schema']
  },

  init(ctx) {
    // 设备身份由 core-schema 统一生成并共享(业务表的 device_id 与同步目录
    // 必须是同一个 id;过去两边各生成一个,devices 表里会出现两个身份)
    const deviceId = ctx.services.use<{ get(): string }>('device-id').get()
    if (ctx.settings.get('deviceId', '') !== deviceId) ctx.settings.set('deviceId', deviceId)
    ctx.db.sqlite
      .prepare('INSERT OR IGNORE INTO devices (id, name, created_at) VALUES (?, ?, ?)')
      .run(deviceId, process.env.COMPUTERNAME ?? 'unknown', Date.now())

    const getFolder = (): string => ctx.settings.get('folder', '')

    ctx.ipc.handle('status', () => ({
      deviceId,
      folder: getFolder(),
      lastSyncAt: ctx.settings.get('lastSyncAt', 0),
      plaintextAck: ctx.settings.get<boolean>('plaintextAck', false)
    }))

    ctx.ipc.handle('configure', (payload) => {
      const { folder } = (payload ?? {}) as { folder?: string }
      ctx.settings.set('folder', (folder ?? '').trim())
      return { folder: getFolder() }
    })

    ctx.ipc.handle('syncNow', () => {
      // iron rule 2 gate: cloud sync writes plaintext into a third-party
      // synced folder — the user must acknowledge this explicitly, once
      if (ctx.settings.get<boolean>('plaintextAck', false) !== true) {
        throw new Error('云同步明文未确认：请在设置→同步与备份中勾选「云同步不做脱敏」确认后再同步')
      }
      const folder = getFolder()
      if (!folder) throw new Error('请先在设置中配置同步文件夹')
      // 同步目录来自设置,解析后所有读写都限制在该目录内
      const syncRoot = path.resolve(folder)
      const root = withinRoot(syncRoot, path.join(syncRoot, 'memorysql-sync'), '同步根目录')
      const ownDir = withinRoot(root, path.join(root, deviceId), '本机同步目录')
      fs.mkdirSync(ownDir, { recursive: true })

      const lastSyncAt = Number(ctx.settings.get('lastSyncAt', 0))
      const since = Math.max(0, lastSyncAt - 60_000) // 1min overlap for clock skew

      // ---- push ---------------------------------------------------------
      const sessions = ctx.db.sqlite
        .prepare(
          `SELECT s.agent_type, s.external_id, s.cwd, s.started_at, s.ended_at, s.title, s.summary,
                  s.content_hash, s.message_count, s.tool_call_count, s.updated_at,
                  s.is_subagent, s.parent_external_id, p.path AS project_path
             FROM sessions s LEFT JOIN projects p ON p.id = s.project_id
            WHERE s.updated_at > ? AND s.deleted = 0`
        )
        .all(since) as SyncBundle['sessions']
      const sessionIds = new Map(
        (
          ctx.db.sqlite
            .prepare(
              `SELECT id, agent_type || char(0) || external_id AS key FROM sessions
               WHERE updated_at > ? AND deleted = 0`
            )
            .all(since) as Array<{ id: number; key: string }>
        ).map((r) => [r.key, r.id])
      )
      const messages: SyncBundle['messages'] = []
      const msgStmt = ctx.db.sqlite.prepare(
        'SELECT seq, role, content, ts, tool_name FROM session_messages WHERE session_id = ? AND deleted = 0 ORDER BY seq'
      )
      for (const s of sessions) {
        const id = sessionIds.get(`${s.agent_type}\u0000${s.external_id}`)
        if (id === undefined) continue
        for (const m of msgStmt.all(id) as Array<Record<string, unknown>>) {
          messages.push({
            session_key: `${s.agent_type}\u0000${s.external_id}`,
            seq: m.seq as number,
            role: m.role as string,
            content: m.content as string,
            ts: (m.ts as number | null) ?? null,
            tool_name: (m.tool_name as string | null) ?? null
          })
        }
      }
      const memories = ctx.db.sqlite
        .prepare(
          `SELECT m.kind, m.content, m.source, m.status, m.locked, m.scope, m.agent_type,
                  p.path AS project_path, p.name AS project_name, m.updated_at, m.device_id
             FROM memories m
             LEFT JOIN projects p ON p.id = m.project_id
            WHERE m.updated_at > ? AND m.deleted = 0`
        )
        .all(since) as SyncBundle['memories']
      const projects = ctx.db.sqlite
        .prepare(
          `SELECT path, name, tech_stack, updated_at FROM projects WHERE updated_at > ? AND deleted = 0`
        )
        .all(since) as SyncBundle['projects']

      const bundle: SyncBundle = {
        device: deviceId,
        exportedAt: Date.now(),
        since,
        sessions,
        messages,
        memories,
        projects
      }
      const bundleName = `bundle-${Date.now()}.json`
      fs.writeFileSync(
        withinRoot(ownDir, path.join(ownDir, bundleName), '同步包文件'),
        JSON.stringify(bundle),
        'utf-8'
      )

      // ---- pull ---------------------------------------------------------
      const imported: string[] = ctx.settings.get('importedFiles', [])
      const importedSet = new Set(imported)
      const report = {
        filesPulled: 0,
        sessionsAdded: 0,
        sessionsUpdated: 0,
        memoriesAdded: 0,
        projectsAdded: 0,
        projectsUpdated: 0
      }
      if (fs.existsSync(root)) {
        for (const deviceDir of listWithin(root, root)) {
          if (!deviceDir.isDirectory() || deviceDir.name === deviceId) continue
          const absDir = withinRoot(root, path.join(root, deviceDir.name), '同步设备目录')
          for (const file of fs.readdirSync(absDir).filter((f) => f.endsWith('.json')).sort()) {
            const marker = `${deviceDir.name}/${file}`
            if (importedSet.has(marker)) continue
            try {
              const bundlePath = withinRoot(absDir, path.join(absDir, file), '同步包文件')
              const remote = JSON.parse(fs.readFileSync(bundlePath, 'utf-8')) as SyncBundle
              const r = mergeBundle(ctx.db.sqlite, remote)
              report.filesPulled++
              report.sessionsAdded += r.sessionsAdded
              report.sessionsUpdated += r.sessionsUpdated
              report.memoriesAdded += r.memoriesAdded
              report.projectsAdded += r.projectsAdded
              report.projectsUpdated += r.projectsUpdated
              importedSet.add(marker)
            } catch (err) {
              ctx.log.warn(`failed to merge ${marker}:`, err)
            }
          }
        }
      }
      // cap the ledger
      const ledger = [...importedSet]
      // 滚动账本只保留**最近** 2000 个标记(插入序);被丢掉的是最早的那些,
      // 所以超限后对应旧 bundle 会在下一轮再合并一次 —— 合并按自然键 + LWW
      // 且内容哈希相同即跳过,重放是幂等的(计数不会虚高),只是多读几个文件。
      ctx.settings.set('importedFiles', ledger.slice(-2000))

      ctx.settings.set('lastSyncAt', Date.now())
      if (report.sessionsAdded + report.sessionsUpdated + report.memoriesAdded > 0) {
        ctx.events.emit('sessions:changed')
      }
      ctx.log.info(`sync done: pushed ${bundleName}, pulled ${report.filesPulled} files`)
      return { pushed: bundleName, ...report }
    })
  }
}

export default plugin
