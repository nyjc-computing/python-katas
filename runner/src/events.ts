// Typed telemetry event bus, local to the browser session.
//
// Every event travels in one uniform envelope (see {@link Envelope}) with a
// monotonically increasing sequence number and a context snapshot provided by
// main at emit time. The bus itself is storage-free — consumers subscribe via
// {@link EventBus.onAny}; the IndexedDB recorder (src/recorder.ts) is the
// only sink and attaches in a later change.
//
// Payload privacy: stdin/program-input content never enters an envelope —
// console.input carries charLength only. Editor before/after line text is
// approved (local-only telemetry, operator decision 2026-12-02).

import type { StructuredError } from './protocol'

export type { StructuredError }

export interface EventContext {
  /** 'global' = the learner's own file set; 'kata' = a kata codebase. */
  mode: 'global' | 'kata'
  kataId: string | null
  kataSlug: string | null
  /** Active file name in the editor. */
  file: string
  /** Digest of the corpus snapshot the app runs against. */
  corpusDigest: string
  buildId: string
}

export type EditFlushReason =
  | 'cursor-left' // caret moved off the dirty lines
  | 'newline' // Enter split the line
  | 'idle' // 1.5 s without further edits
  | 'run' // Run pressed
  | 'verify' // Verify pressed
  | 'switch' // file or kata switched (programmatic swap)
  | 'reset' // progress reset (programmatic swap)
  | 'corpus-refresh' // corpus update accepted (programmatic swap)
  | 'blur' // editor lost focus
  | 'hidden' // tab hidden / page unloading

export type LimitHitKind = 'width' | 'height' | 'rejected'

export type RunSource = 'button' | 'hotkey' | 'verify'
export type StopSource = 'button' | 'hotkey' | 'watchdog'
export type HotkeyScope = 'global' | 'editor' | 'console' | 'file-input'

// ── event surface ────────────────────────────────────────────────────────────
// The keyof of this interface IS the EventName union; adding an event means
// adding a documented payload type here.

export interface EventPayloads {
  'session.start': Record<string, never>
  'session.visibility': { hidden: boolean }
  'session.focus': { focused: boolean }
  'session.idle': { idleMs: number }
  'session.end': { ageMs: number }

  'kata.select': { kataId: string; source: 'browser' | 'restore' | 'boot' }
  'kata.leave': { kataId: string }
  'kata.hint_toggle': { kataId: string; index: number; open: boolean }
  'kata.reset_all': Record<string, never>
  'kata.reset': { kataId: string }
  'corpus.update': {
    action: 'shown' | 'refreshed' | 'kept'
    added: number
    removed: number
    updated: number
  }

  'editor.line_edit': {
    /** 1-based inclusive line span the edit touched. */
    lineStart: number
    lineEnd: number
    /** The span's text before the first edit of the burst. */
    before: string
    /** The span's text after the last edit so far. */
    after: string
    /** Short origins of every edit op in the burst (type/delete/paste/…). */
    origins: string[]
    durationMs: number
    editOpsCount: number
    charsInserted: number
    charsDeleted: number
    flushReason: EditFlushReason
  }
  'editor.paste': { chars: number; lines: number }
  'editor.limit_hit': { kind: LimitHitKind; userEvent?: string }
  'editor.snapshot': {
    trigger: 'kata-select' | 'verify-pass'
    kataId: string | null
    chars: number
    lines: number
  }
  'editor.focus': { focused: boolean }
  'editor.save': { file: string }

  'run.start': { runId: number; source: RunSource }
  'run.stop': { runId: number; source: StopSource }
  'run.finish': {
    runId: number
    exitCode: number
    interrupted: boolean
    restart: boolean
    durationMs: number
    stdoutBytes: number
    stderrBytes: number
    stdinLineCount: number
    error?: StructuredError
  }

  'verify.start': { runId: number; kataId: string; testCount: number }
  'verify.test_finish': { runId: number; index: number; pass: boolean; durationMs: number }
  'verify.finish': { runId: number; pass: boolean; testCount: number; timeSpentMs?: number }

  'console.input': {
    runId: number | null
    /** How long the input row waited for this line. */
    waitMs: number
    /** Length of the submitted line — never its content. */
    charLength: number
    eof?: boolean
  }
  'console.clear': { source: 'button' }

  'runtime.load': {
    stage: 'started' | 'ready' | 'slow' | 'stuck' | 'error' | 'worker-error'
    elapsedMs?: number
  }

  'file.select': { name: string }
  'file.create': { name: string }
  'file.rename': { from: string; to: string }
  'file.delete': { name: string }
  'file.import': { name: string; chars: number; source: 'upload' | 'drop' }
  'file.export': { name: string; workspace: boolean }

  'hotkey.used': { combo: string; scope: HotkeyScope; action: string; handled: boolean }

  'ui.panel_toggle': { panel: 'sidebar' | 'katapane'; open: boolean }
  'ui.side_tab': { tab: 'files' | 'katas' }
  'ui.layout_change': { layout: 'stack' | 'side' }
  'ui.indent_change': { width: number }
  'ui.update_badge': { action: 'shown' | 'update' | 'dismiss' }
}

export type EventName = keyof EventPayloads

export interface Envelope<N extends EventName = EventName> {
  /** Envelope schema version. */
  v: 1
  /** Per-session monotonic counter. */
  seq: number
  /** Random id generated per page load. */
  sessionId: string
  /** Wall-clock time. */
  ts: number
  /** Monotonic clock (performance.now()) — safe across clock changes. */
  monoMs: number
  name: N
  context: EventContext
  payload: EventPayloads[N]
}

export type EventListener = (envelope: Envelope) => void

/** Idle span after which session.idle fires; re-fires every span while the
 * session stays idle (heartbeat). Any emit or explicit touch() resets it. */
const SESSION_IDLE_MS = 60_000

function randomId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID()
  // non-secure contexts: not cryptographically random, but unique enough
  return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export class EventBus {
  readonly sessionId = randomId()
  private seq = 0
  private listeners = new Set<EventListener>()
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private idleStartedAt = performance.now()

  constructor(private readonly contextProvider: () => EventContext) {
    this.armIdle()
  }

  emit<N extends EventName>(name: N, payload: EventPayloads[N]): void {
    const envelope: Envelope<N> = {
      v: 1,
      seq: ++this.seq,
      sessionId: this.sessionId,
      ts: Date.now(),
      monoMs: performance.now(),
      name,
      context: this.contextProvider(),
      payload,
    }
    for (const listener of this.listeners) listener(envelope)
    this.touch()
  }

  /** Subscribe to every event; returns an unsubscribe function. */
  onAny(listener: EventListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Mark activity (also called by emit) — restarts the idle heartbeat. */
  touch(): void {
    this.idleStartedAt = performance.now()
    this.armIdle()
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      const idleMs = Math.round(performance.now() - this.idleStartedAt)
      // emit → touch → armIdle: the heartbeat repeats while idle
      this.emit('session.idle', { idleMs })
    }, SESSION_IDLE_MS)
  }
}
