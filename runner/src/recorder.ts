// Local-only telemetry sink: persists the bus's envelopes to IndexedDB.
//
// Storage design (operator-approved 2026-12-02): database `kata-telemetry`
// v1, one store `events` with out-of-line autoIncrement keys, indexed by
// session (bySession) and wall clock (byTs). The recorder buffers every
// envelope and flushes on 50 events / 3 s, and immediately on tab-hide or
// pagehide — writes are best-effort, never awaited on the hot path, and a
// failed IDB (private mode, blocked storage) disables the recorder silently.
//
// Retention: events older than 14 days are pruned on start and after each
// flush, and the store is capped at 20 000 events (oldest dropped first).
//
// Debug/live-verification hook: window.__kataTelemetry.dump() reads the
// store, .clear() wipes it. Telemetry never leaves the browser.
import type { Envelope, EventBus } from './events'

const DB_NAME = 'kata-telemetry'
const DB_VERSION = 1
const STORE = 'events'
const FLUSH_COUNT = 50 // events
const FLUSH_INTERVAL_MS = 3000
const RETENTION_DAYS = 14
const RETENTION_MAX = 20_000

declare global {
  interface Window {
    __kataTelemetry?: {
      dump: () => Promise<Envelope[]>
      clear: () => Promise<void>
    }
  }
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { autoIncrement: true })
        store.createIndex('bySession', 'sessionId')
        store.createIndex('byTs', 'ts')
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

/** Run one readwrite transaction against the store; resolves when done
 * (errors swallowed — persistence is best-effort by design). */
async function withStore(
  db: IDBDatabase | null,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => void,
): Promise<void> {
  if (!db) return
  await new Promise<void>((resolve) => {
    let tx: IDBTransaction
    try {
      tx = db.transaction(STORE, mode)
    } catch {
      resolve()
      return
    }
    run(tx.objectStore(STORE))
    tx.oncomplete = () => resolve()
    tx.onerror = () => resolve()
    tx.onabort = () => resolve()
  })
}

export function startRecorder(bus: EventBus): void {
  if (typeof indexedDB === 'undefined') return

  let buffer: Envelope[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  const dbp = openDb().catch(() => null)

  async function flush(): Promise<void> {
    if (buffer.length === 0) return
    const db = await dbp
    if (!db) return // IDB unavailable: drop silently
    const batch = buffer
    buffer = []
    await withStore(db, 'readwrite', (store) => {
      for (const envelope of batch) store.add(envelope)
    })
    void prune(db)
  }

  /** Enforce retention (age cap, then count cap) — oldest events first. */
  async function prune(db: IDBDatabase): Promise<void> {
    const cutoff = Date.now() - RETENTION_DAYS * 86_400_000
    await withStore(db, 'readwrite', (store) => {
      const req = store.index('byTs').openCursor(IDBKeyRange.upperBound(cutoff))
      req.onsuccess = () => {
        const cursor = req.result
        if (cursor) {
          cursor.delete()
          cursor.continue()
        }
      }
    })
    await withStore(db, 'readwrite', (store) => {
      const countReq = store.count()
      countReq.onsuccess = () => {
        let excess = countReq.result - RETENTION_MAX
        if (excess <= 0) return
        const req = store.index('byTs').openCursor() // ascending → oldest first
        req.onsuccess = () => {
          const cursor = req.result
          if (!cursor || excess <= 0) return
          cursor.delete()
          excess--
          cursor.continue()
        }
      }
    })
  }

  bus.onAny((envelope) => {
    buffer.push(envelope)
    if (buffer.length >= FLUSH_COUNT) {
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      void flush()
    } else if (!timer) {
      timer = setTimeout(() => {
        timer = undefined
        void flush()
      }, FLUSH_INTERVAL_MS)
    }
  })

  // The page is going away: get the tail onto disk (best effort).
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void flush()
  })
  window.addEventListener('pagehide', () => void flush())

  window.__kataTelemetry = {
    /** Everything currently persisted, oldest first. */
    dump: async () => {
      const db = await dbp
      if (!db) return []
      return new Promise<Envelope[]>((resolve) => {
        const tx = db.transaction(STORE, 'readonly')
        const req = tx.objectStore(STORE).getAll()
        req.onsuccess = () => resolve((req.result ?? []) as Envelope[])
        req.onerror = () => resolve([])
      })
    },
    /** Wipe the store and any buffered events. */
    clear: async () => {
      buffer = []
      const db = await dbp
      if (!db) return
      await withStore(db, 'readwrite', (store) => {
        store.clear()
      })
    },
  }
}
