// Per-line edit telemetry: coalesces rapid CodeMirror transactions into one
// editor.line_edit event per dirty line span ("burst"), with the span's text
// before the first edit and after the last one.
//
// A burst starts at the first edit touching a line span and stays open while
// further edits keep hitting it (each transaction remaps the held span into
// its own coordinate spaces). It closes on: the caret leaving the span, Enter
// splitting the line, 1.5 s idle, or an external flush('run'/'verify'/…).
// Programmatic document swaps (annotated, see editor.ts) never join a burst —
// they flush whatever is open and are skipped as edit data.
import { EditorView, ViewPlugin, ViewUpdate } from '@codemirror/view'
import { Extension, Facet, Transaction } from '@codemirror/state'
import {
  limitClampedAnnotation,
  programmaticAnnotation,
  type ProgrammaticKind,
} from './editor'
import { EventBus, type EditFlushReason } from './events'

/** Idle span after which an open burst is flushed (the 1.5–2 s window from
 * the design; the low end, so the recorder sees edits promptly on pause). */
const IDLE_FLUSH_MS = 1500

const busFacet = Facet.define<EventBus, EventBus>({ combine: (buses) => buses[0] })

const PROGRAMMATIC_FLUSH: Record<ProgrammaticKind, EditFlushReason> = {
  'file-switch': 'switch',
  'context-switch': 'switch',
  reset: 'reset',
  'corpus-refresh': 'corpus-refresh',
}

/** Short origin tag for a CM6 userEvent ('input.paste' → 'paste', …). */
function originOf(userEvent: string | undefined): string {
  if (!userEvent) return 'other'
  if (userEvent === 'input.type' || userEvent === 'input.replace') return 'type'
  if (userEvent === 'input.paste') return 'paste'
  if (userEvent === 'input.drop') return 'drop'
  if (userEvent === 'delete.cut') return 'cut'
  if (userEvent.startsWith('delete.')) return 'delete'
  if (userEvent === 'undo' || userEvent === 'redo') return userEvent
  return 'other'
}

/** One open burst. `aFrom/aTo` and `bFrom/bTo` are the dirty line span in the
 * current state's coordinates (a-side = pre-transaction, b-side = post —
 * identical between transactions, remapped inside each one). */
interface DirtyRegion {
  aFrom: number
  aTo: number
  bFrom: number
  bTo: number
  /** The span's text as of the region's current pre-transaction state. */
  before: string
  startMono: number
  ops: number
  inserted: number
  deleted: number
  origins: Set<string>
  hadNewline: boolean
}

export const editTrackerPlugin = ViewPlugin.fromClass(
  class EditTracker {
    private readonly bus: EventBus
    private region: DirtyRegion | null = null
    private idleTimer: ReturnType<typeof setTimeout> | undefined

    constructor(private readonly view: EditorView) {
      this.bus = view.state.facet(busFacet)
      // focusin/out (not focus/blur): they bubble from the hidden content
      // element to view.dom.
      view.dom.addEventListener('focusin', this.handleFocus)
      view.dom.addEventListener('focusout', this.handleFocusOut)
    }

    destroy(): void {
      this.view.dom.removeEventListener('focusin', this.handleFocus)
      this.view.dom.removeEventListener('focusout', this.handleFocusOut)
      if (this.idleTimer) clearTimeout(this.idleTimer)
    }

    update(u: ViewUpdate): void {
      if (!u.docChanged) {
        this.checkCursor(u)
        return
      }
      for (const tr of u.transactions) {
        const programmatic = tr.annotation(programmaticAnnotation)
        if (programmatic !== undefined) {
          // Flush against the transaction's OWN start doc: the view's state
          // is already post-swap, but the region's coordinates are not.
          this.flush(PROGRAMMATIC_FLUSH[programmatic], tr.startState.doc)
          continue
        }
        const clamped = tr.annotation(limitClampedAnnotation)
        if (clamped) {
          this.bus.emit('editor.limit_hit', { kind: clamped.kind, userEvent: clamped.userEvent })
        }
        if (tr.changes.empty) continue
        const userEvent = tr.annotation(Transaction.userEvent)
        if (userEvent === 'undo' || userEvent === 'redo') {
          this.bus.emit('hotkey.used', {
            combo: userEvent === 'undo' ? 'Ctrl+Z' : 'Ctrl+Shift+Z',
            scope: 'editor',
            action: userEvent,
            handled: true,
          })
        }
        this.track(tr, userEvent)
        if (userEvent === 'input.type' && this.region?.hadNewline) this.flush('newline')
      }
      this.checkCursor(u)
      if (this.region) this.armIdle()
    }

    /** Extend (or open) the region with this transaction's changed ranges. */
    private track(tr: Transaction, userEvent: string | undefined): void {
      const startDoc = tr.startState.doc
      const newDoc = tr.state.doc
      let aFrom = Infinity
      let aTo = -Infinity
      let bFrom = Infinity
      let bTo = -Infinity
      let insertedChars = 0
      let deletedChars = 0
      let insertedText = ''
      tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
        aFrom = Math.min(aFrom, fromA)
        aTo = Math.max(aTo, toA)
        bFrom = Math.min(bFrom, fromB)
        bTo = Math.max(bTo, toB)
        insertedChars += toB - fromB
        deletedChars += toA - fromA
        if (toB > fromB) insertedText += newDoc.sliceString(fromB, toB)
      })

      const region = this.region
      if (region) {
        // Remap the held span (kept in the previous state's coordinates,
        // which is exactly this transaction's startState) and grow it.
        region.aFrom = tr.changes.mapPos(region.aFrom, -1)
        region.aTo = tr.changes.mapPos(region.aTo, 1)
        region.bFrom = tr.changes.mapPos(region.bFrom, -1)
        region.bTo = tr.changes.mapPos(region.bTo, 1)
        aFrom = Math.min(aFrom, region.aFrom)
        aTo = Math.max(aTo, region.aTo)
        bFrom = Math.min(bFrom, region.bFrom)
        bTo = Math.max(bTo, region.bTo)
        region.ops++
      }

      // The span covers whole lines on both sides. Re-slicing the union every
      // time keeps `before` in sync as the span grows; lines between two
      // touched lines ride along (harmless approximation for multi-range ops).
      aFrom = startDoc.lineAt(aFrom).from
      aTo = startDoc.lineAt(aTo).to
      bFrom = newDoc.lineAt(bFrom).from
      bTo = newDoc.lineAt(bTo).to
      const before = startDoc.sliceString(aFrom, aTo)

      if (region) {
        region.aFrom = aFrom
        region.aTo = aTo
        region.bFrom = bFrom
        region.bTo = bTo
        region.before = before
        region.inserted += insertedChars
        region.deleted += deletedChars
        region.hadNewline = region.hadNewline || insertedText.includes('\n')
      } else {
        this.region = {
          aFrom,
          aTo,
          bFrom,
          bTo,
          before,
          startMono: performance.now(),
          ops: 1,
          inserted: insertedChars,
          deleted: deletedChars,
          origins: new Set(),
          hadNewline: insertedText.includes('\n'),
        }
      }
      const live = this.region!
      live.origins.add(originOf(userEvent))
      if (userEvent === 'input.paste') {
        this.bus.emit('editor.paste', {
          chars: insertedChars,
          lines: insertedText === '' ? 0 : insertedText.split('\n').length,
        })
      }
    }

    private checkCursor(u: ViewUpdate): void {
      const region = this.region
      if (!region) return
      const head = u.state.selection.main.head
      if (head < region.bFrom || head > region.bTo) this.flush('cursor-left')
    }

    private armIdle(): void {
      if (this.idleTimer) clearTimeout(this.idleTimer)
      this.idleTimer = setTimeout(() => {
        this.idleTimer = undefined
        this.flush('idle')
      }, IDLE_FLUSH_MS)
    }

    /** Emit the held burst and close it. `doc` defaults to the current state;
     * callers mid-update pass the transaction's start doc (see update()). */
    flush(reason: EditFlushReason, doc = this.view.state.doc): void {
      const region = this.region
      if (!region) {
        if (this.idleTimer) clearTimeout(this.idleTimer)
        return
      }
      this.region = null
      if (this.idleTimer) {
        clearTimeout(this.idleTimer)
        this.idleTimer = undefined
      }
      this.bus.emit('editor.line_edit', {
        lineStart: doc.lineAt(region.bFrom).number,
        lineEnd: doc.lineAt(region.bTo).number,
        before: region.before,
        after: doc.sliceString(region.bFrom, region.bTo),
        origins: [...region.origins],
        durationMs: Math.round(performance.now() - region.startMono),
        editOpsCount: region.ops,
        charsInserted: region.inserted,
        charsDeleted: region.deleted,
        flushReason: reason,
      })
    }

    private readonly handleFocus = (): void => {
      this.bus.emit('editor.focus', { focused: true })
    }

    private readonly handleFocusOut = (): void => {
      this.bus.emit('editor.focus', { focused: false })
      this.flush('blur')
    }
  },
)

/** Install the tracker with its bus. */
export function editTracker(bus: EventBus): Extension {
  return [busFacet.of(bus), editTrackerPlugin]
}

/** Flush any open burst from outside the plugin (run/verify/switch/hide). */
export function flushEditTracker(view: EditorView, reason: EditFlushReason): void {
  view.plugin(editTrackerPlugin)?.flush(reason)
}
