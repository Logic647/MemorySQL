import os from 'node:os'
import { createCapturePlugin } from '../_lib/capture-factory'
import { userDataDir } from '../../main/core/safe-path'
import { findCursorDbs, parseCursorDb } from './cursor-parser'

// Cursor stores chats inside SQLite databases, not a watchable file tree —
// manual rescan only.
export default createCapturePlugin({
  id: 'capture-cursor',
  name: 'Capture: Cursor (experimental)',
  agentType: 'cursor',
  defaultRoot: os.homedir(),
  sourceExists: (home) => findCursorDbs(home, userDataDir('roaming')).length > 0,
  collect: (home) => {
    const dbs = findCursorDbs(home, userDataDir('roaming'))
    const sessions = []
    let openedAny = false
    let firstError: unknown = null
    for (const dbPath of dbs) {
      try {
        sessions.push(...parseCursorDb(dbPath))
        openedAny = true
      } catch (err) {
        if (firstError === null) firstError = err
      }
    }
    if (dbs.length > 0 && !openedAny && firstError !== null) {
      throw firstError
    }
    return sessions
  }
})
