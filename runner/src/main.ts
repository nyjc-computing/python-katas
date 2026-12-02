import './style.css'
import {
  createEditor,
  dispatchProgrammatic,
  setIndentWidth,
  setLanguage,
  type ProgrammaticKind,
} from './editor'
import { editTracker, flushEditTracker } from './edit-tracker'
import { EventBus, type HotkeyScope, type RunSource, type StopSource } from './events'
import { startRecorder } from './recorder'
import { Console } from './console'
import { FileStore, extOf } from './files'
import { makeZip } from './zip'
import {
  activeKataId,
  addKataTime,
  bumpTries,
  dismissCorpusUpdate,
  getKataTime,
  getKatas,
  getParts,
  getSections,
  isVerified,
  kataById,
  kataSlug,
  loadCorpus,
  loadHintState,
  loadWorkspace,
  markVerified,
  refreshCorpus,
  resetKata,
  resetWorkspaces,
  saveHintState,
  saveWorkspace,
  setActiveKata,
  storeContext,
  storedContext,
  storedWorkspace,
  type CorpusUpdate,
  type KataTest,
} from './katas'
import { kataQuestionHtml } from './katatext'
import {
  FromWorker,
  STDIN_HEADER_INTS,
  STDIN_MAX_BYTES,
  STDIN_STATE,
  ToWorker,
} from './protocol'
import {
  INDENT_OPTIONS,
  LOAD_HINT_SLOW_MS,
  LOAD_HINT_STUCK_MS,
  OUTPUT_DROP_CHUNK_CHARS,
  OUTPUT_KEEP_CHUNK_CHARS,
  OUTPUT_TICK_MS,
  STOP_WATCHDOG_MS,
  UPDATE_CHECK_DELAY_MS,
  UPDATE_CHECK_INTERVAL_MS,
} from './limits'

// Each build stamps an id into index.html (see injectBuildId in vite.config.ts);
// declared early because the telemetry context provider reads it on every
// event, including those fired during boot wiring.
declare const __BUILD_ID__: string
const BUILD_ID: string = __BUILD_ID__

// ── DOM ──────────────────────────────────────────────────────────────────────
const app = document.querySelector('#app') as HTMLElement
const editorHost = document.querySelector('#editor') as HTMLElement
const editorStatus = document.querySelector('#editor-status') as HTMLElement
const consoleHost = document.querySelector('#console') as HTMLElement
const runStatus = document.querySelector('#run-status') as HTMLElement
const btnRun = document.querySelector('#btn-run') as HTMLButtonElement
const btnVerify = document.querySelector('#btn-verify') as HTMLButtonElement
const btnClear = document.querySelector('#btn-clear') as HTMLButtonElement
const btnLayout = document.querySelector('#btn-layout') as HTMLButtonElement
const btnReset = document.querySelector('#btn-reset') as HTMLButtonElement
const kataActions = document.querySelector('#kata-actions') as HTMLElement
const indentSelect = document.querySelector('#indent-select') as HTMLSelectElement
const activeFileName = document.querySelector('#active-file-name') as HTMLElement
const saveStateEl = document.querySelector('#save-state') as HTMLElement
const panelLeft = document.querySelector('#panel-left') as HTMLElement
const panelRight = document.querySelector('#panel-right') as HTMLElement
const fileList = document.querySelector('#file-list') as HTMLElement
const newFileName = document.querySelector('#new-file-name') as HTMLInputElement
const btnCreate = document.querySelector('#btn-create') as HTMLButtonElement
const fileHint = document.querySelector('#file-hint') as HTMLElement
const btnUpload = document.querySelector('#btn-upload') as HTMLButtonElement
const uploadInput = document.querySelector('#upload-input') as HTMLInputElement
const btnZip = document.querySelector('#btn-zip') as HTMLButtonElement
const btnMenu = document.querySelector('#btn-menu') as HTMLButtonElement
const tabKatas = document.querySelector('#tab-katas') as HTMLButtonElement
const tabFiles = document.querySelector('#tab-files') as HTMLButtonElement
const fileActions = document.querySelector('#file-actions') as HTMLElement
const fileView = document.querySelector('#file-view') as HTMLElement
const kataView = document.querySelector('#kata-view') as HTMLElement
const kataList = document.querySelector('#kata-list') as HTMLElement
const kataSummary = document.querySelector('#kata-summary') as HTMLElement
const btnKatapane = document.querySelector('#btn-katapane') as HTMLButtonElement
const btnKataReset = document.querySelector('#btn-kata-reset') as HTMLButtonElement
const kataPaneEmpty = document.querySelector('#kata-pane-empty') as HTMLElement
const kataPaneBody = document.querySelector('#kata-pane-body') as HTMLElement
const kataPaneTitle = document.querySelector('#kata-pane-title') as HTMLElement
const kataFeatures = document.querySelector('#kata-features') as HTMLElement
const kataQuestion = document.querySelector('#kata-question') as HTMLElement
const kataHintsWrap = document.querySelector('#kata-hints-wrap') as HTMLElement
const kataHintsList = document.querySelector('#kata-hints-list') as HTMLElement
const kataFeaturesWrap = document.querySelector('#kata-features-wrap') as HTMLElement
const leftRailLabel = document.querySelector('#left-rail-label') as HTMLElement

// ── virtual files ────────────────────────────────────────────────────────────
const fileStore = new FileStore()

// ── console ──────────────────────────────────────────────────────────────────
const decoder = new TextDecoder()

let stdinHeader: Int32Array | null = null
let stdinBytes: Uint8Array | null = null
// console.input telemetry: which run the input row belongs to and how long
// it has been open (the line's CONTENT never enters telemetry — length only).
let inputRunId: number | null = null
let inputOpenedAt: number | null = null

function consoleInputWaitMs(): number {
  return inputOpenedAt === null ? 0 : Math.round(performance.now() - inputOpenedAt)
}

const consolePane = new Console(
  consoleHost,
  (line) => {
    // A blocked readStdinLine() in the worker is waiting on this buffer.
    // The payload carries its own trailing newline and never fills the
    // buffer exactly: the newline survives truncation, and the buffer
    // is never filled to the last byte.
    if (!stdinHeader || !stdinBytes) return
    const bytes = new TextEncoder().encode(line)
    const capped = bytes.slice(0, STDIN_MAX_BYTES - 1)
    const payload = new Uint8Array(capped.length + 1)
    payload.set(capped)
    payload[capped.length] = 10 // '\n'
    stdinBytes.set(payload)
    stdinHeader[1] = payload.length
    Atomics.store(stdinHeader, 0, STDIN_STATE.ready)
    Atomics.notify(stdinHeader, 0)
    bus.emit('console.input', {
      runId: inputRunId,
      waitMs: consoleInputWaitMs(),
      charLength: line.length,
    })
  },
  () => {
    // Ctrl+D on an empty line: end-of-input, sticky for this run (the
    // worker keeps returning EOF until the next run resets it).
    if (!stdinHeader) return
    bus.emit('console.input', {
      runId: inputRunId,
      waitMs: consoleInputWaitMs(),
      charLength: 0,
      eof: true,
    })
    Atomics.store(stdinHeader, 0, STDIN_STATE.eof)
    Atomics.notify(stdinHeader, 0)
  },
)

// Streamed output is coalesced onto a 100ms tick so a print-flood loop can't
// drive one-DOM-append-per-message; backlog beyond ~1MB is dropped (terminal
// scrollback behaviour — a flood's history is not worth freezing the page).
const pendingStdout: string[] = []
const pendingStderr: string[] = []
let pendingChars = 0

function drainPendingOutput(): void {
  if (pendingStdout.length > 0) {
    let text = pendingStdout.join('')
    pendingStdout.length = 0
    if (text.length > OUTPUT_DROP_CHUNK_CHARS) text = text.slice(-OUTPUT_KEEP_CHUNK_CHARS)
    consolePane.write(text)
  }
  if (pendingStderr.length > 0) {
    let text = pendingStderr.join('')
    pendingStderr.length = 0
    if (text.length > OUTPUT_DROP_CHUNK_CHARS) text = text.slice(-OUTPUT_KEEP_CHUNK_CHARS)
    consolePane.write(text, 'stderr')
  }
  pendingChars = 0
}

setInterval(drainPendingOutput, OUTPUT_TICK_MS)

// ── kata corpus ──────────────────────────────────────────────────────────────
// The app runs against a localStorage snapshot of the corpus; a deployment
// that ships new katas only offers the refresh (banner), never auto-updates.
const loadedCorpus = loadCorpus()
const storedKataId = activeKataId()

// ── per-kata codebases ───────────────────────────────────────────────────────
// Every context — the plain Files workspace ('global') and each kata — owns
// the WHOLE virtual file set. Switching contexts swaps FileStore's contents,
// so `main.py` and any helper files travel with their kata. The live copy
// is captured back on every switch and again on tab hide/unload.
type ContextId = 'global' | string

const sameFiles = (a: Record<string, string>, b: Record<string, string>): boolean => {
  const names = Object.keys(a).sort()
  if (names.join('\u0000') !== Object.keys(b).sort().join('\u0000')) return false
  return names.every((name) => a[name] === b[name])
}

/** Which codebase to restore at startup, and whether the file set FileStore
 * booted with (kata.files — whatever was live when the page closed) is the
 * learner's own. rebindContext() records the live codebase, so this is
 * normally a lookup. It used to be inferred from the side tab, which is wrong
 * whenever the Files tab was showing inside a kata: the tab says "My files"
 * but the booted file set is the kata's, so the kata's files were presented
 * as the learner's own — and saved over them at the next capture. Sessions
 * that predate the record fall back to that inference, corrected where the
 * booted file set can be shown to be the active kata's rather than My files. */
function contextAtBoot(): { id: ContextId; bootedSetIsMine: boolean } {
  const recorded = storedContext()
  if (recorded !== null) {
    if (recorded === 'global') return { id: 'global', bootedSetIsMine: true }
    if (kataById(recorded)) return { id: recorded, bootedSetIsMine: false }
    // the recorded kata has left the stored set: its files are nobody's now
    return { id: 'global', bootedSetIsMine: false }
  }
  const kataId = storedKataId && kataById(storedKataId) ? storedKataId : null
  if (!kataId) return { id: 'global', bootedSetIsMine: true }
  if (localStorage.getItem('kata.sideMode') === 'katas') return { id: kataId, bootedSetIsMine: false }
  const live = fileStore.all()
  const savedAs = (id: string) => {
    const saved = storedWorkspace(id)
    return saved !== null && sameFiles(saved.files, live)
  }
  const isKataNotMine = savedAs(kataId) && !savedAs('global')
  return isKataNotMine ? { id: kataId, bootedSetIsMine: false } : { id: 'global', bootedSetIsMine: true }
}

const booted = contextAtBoot()
let currentContext: ContextId = booted.id
storeContext(currentContext)

function captureCurrentContext(): void {
  flushKataTime()
  fileStore.flush()
  saveWorkspace(currentContext, fileStore.all(), fileStore.activeName())
}

// ── time spent per kata ──────────────────────────────────────────────────────
// Accrues wall time to the live kata while it can be considered "spent on
// the kata": tab visible and the learner active within the last minute
// (typing, clicking). Checked on a coarse tick so an idle gap or a tab hidden
// mid-span simply ends the counted span; pending time is committed to
// AttemptState.timeMs every ~30s and whenever the context is captured
// (switches, tab hide, unload) — pending always belongs to currentContext,
// because every context change captures (and thus flushes) first.
const KATA_TIME_TICK_MS = 5000
const KATA_TIME_FLUSH_TICKS = 6 // ~30 s between commits
const KATA_TIME_IDLE_MS = 60_000

let lastUserActivityAt = Date.now()
let kataTimeSince = Date.now()
let kataTimePending = 0
let kataTimeTicks = 0

function accrueKataTime(): void {
  const now = Date.now()
  if (
    currentContext !== 'global' &&
    document.visibilityState === 'visible' &&
    now - lastUserActivityAt < KATA_TIME_IDLE_MS
  ) {
    kataTimePending += now - kataTimeSince
  }
  kataTimeSince = now
  if (++kataTimeTicks % KATA_TIME_FLUSH_TICKS === 0) flushKataTime()
}

function flushKataTime(): void {
  if (currentContext !== 'global' && kataTimePending > 0) {
    addKataTime(currentContext, kataTimePending)
  }
  kataTimePending = 0
  kataTimeSince = Date.now()
}

setInterval(accrueKataTime, KATA_TIME_TICK_MS)

/** Compact human duration for the verify-pass feedback line. */
function formatDuration(ms: number): string {
  const totalSeconds = Math.round(ms / 1000)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`
  return `${seconds}s`
}

function switchContext(next: ContextId): void {
  if (next === currentContext) return
  captureCurrentContext()
  rebindContext(next)
}

/** Swap in another context's codebase WITHOUT saving the live one first.
 * Only for rebinding right after a corpus refresh: by then the live files have
 * been captured under their old id and migrated, so a capture would file them
 * under the wrong id — under 'global' that overwrote the learner's own files. */
function rebindContext(next: ContextId): void {
  const workspace = loadWorkspace(next)
  fileStore.replaceAll(workspace.files, workspace.activeFile)
  currentContext = next
  storeContext(next)
}

// Seed the context store on first run after this feature ships: the booted
// FileStore state is the user's pre-existing global workspace. Kata
// workspaces start fresh (legacy attempt code migrates inside loadWorkspace).
if (!('global' in (JSON.parse(localStorage.getItem('kata.workspaces') ?? '{}') as object))) {
  saveWorkspace('global', fileStore.all(), fileStore.activeName())
}
// Starting inside a kata, swap in its codebase before the editor is created
// (safe — the FileStore change listeners attach after editor creation). Also
// when the booted file set is not the learner's own: it must not pass for
// My files, so show the saved one instead.
if (currentContext !== 'global' || !booted.bootedSetIsMine) {
  const bootWorkspace = loadWorkspace(currentContext)
  fileStore.replaceAll(bootWorkspace.files, bootWorkspace.activeFile)
}

// ── telemetry bus ────────────────────────────────────────────────────────────
// Local-only telemetry (operator decision 2026-12-02): typed events in a
// uniform envelope; the IndexedDB recorder (src/recorder.ts) subscribes via
// bus.onAny and persists them in the browser. Nothing leaves the browser.
const bus = new EventBus(() => {
  const kata = currentContext === 'global' ? undefined : kataById(currentContext)
  return {
    mode: currentContext === 'global' ? 'global' : 'kata',
    kataId: kata?.id ?? null,
    kataSlug: kata ? kataSlug(kata.id) : null,
    file: fileStore.activeName(),
    corpusDigest: loadedCorpus.corpus.digest,
    buildId: BUILD_ID,
  }
})
// subscribed first, so boot wiring (kata restore, snapshots) is recorded too
startRecorder(bus)

for (const evt of ['beforeunload', 'visibilitychange']) {
  window.addEventListener(evt, () => {
    if (document.visibilityState === 'hidden' || evt === 'beforeunload') captureCurrentContext()
    if (evt === 'visibilitychange') {
      const hidden = document.visibilityState === 'hidden'
      bus.emit('session.visibility', { hidden })
      if (hidden) flushEditTracker(editor, 'hidden')
    }
  })
}

window.addEventListener('pagehide', () => {
  bus.emit('session.end', { ageMs: Math.round(performance.now()) })
})

// ── editor ───────────────────────────────────────────────────────────────────
let analyzeTimer: ReturnType<typeof setTimeout> | undefined
let analyzeVersion = 0

// whatever context is live, the editor edits its workspace through FileStore
const editor = createEditor(
  editorHost,
  fileStore.get(fileStore.activeName()),
  {
    onCodeChanged: (code) => {
      fileStore.write(fileStore.activeName(), code)
      clearTimeout(analyzeTimer)
      analyzeTimer = setTimeout(() => {
        analyzeVersion++
        worker.postMessage({
          type: 'analyze',
          code,
          version: analyzeVersion,
        } satisfies ToWorker)
      }, 800)
    },
    onRun: () => run('hotkey'),
    onCursor: ({ line, col }) => {
      editorStatus.textContent = `Ln ${line}, Col ${col}`
    },
    onLimitHit: (hit) => bus.emit('editor.limit_hit', hit),
  },
  [editTracker(bus)], // per-line edit telemetry; bus handed over via a facet
)

void setLanguage(editor, extOf(fileStore.activeName()))
setIndentWidth(editor, savedIndent())

fileStore.onSaveState((state) => {
  saveStateEl.dataset.state = state
  saveStateEl.textContent = state === 'dirty' ? '● unsaved' : '✓ saved'
})

// ── worker ───────────────────────────────────────────────────────────────────
// Buttons are gated by a phase machine: Run only when the interpreter is
// loaded and idle, Stop only while user code is actually executing (it is
// the only recovery from a wedged run — never disabled mid-run).
type Phase = 'loading' | 'idle' | 'running'
let phase: Phase = 'loading'
// False until this worker's Pyodide has loaded; a Run/Verify pressed before
// that spans the load, so the watch must stay (or re-arm) for that gap.
let interpreterWarm = false
let interrupt: Int32Array | null = null
let worker: Worker

function setPhase(next: Phase): void {
  phase = next
  setButtons()
}

// ── load watch ───────────────────────────────────────────────────────────────
// Measures the interpreter load itself (worker spawn → pyodide-ready), not
// the run/verify gap that also passes through phase 'loading'. On a stalled
// download the status line counts up and the console explains at 30s / 90s
// instead of leaving a frozen pane and an empty console.
interface LoadWatch {
  since: number
  interval: ReturnType<typeof setInterval>
  hintedSlow: boolean
  hintedStuck: boolean
}
let loadWatch: LoadWatch | null = null

function beginLoadWatch(): void {
  endLoadWatch()
  loadWatch = {
    since: Date.now(),
    interval: setInterval(loadWatchTick, 1000),
    hintedSlow: false,
    hintedStuck: false,
  }
  bus.emit('runtime.load', { stage: 'started' })
  setButtons() // pick up the "(0s)" suffix immediately
}

function loadWatchElapsedMs(): number {
  return loadWatch ? Math.round(Date.now() - loadWatch.since) : 0
}

function endLoadWatch(): void {
  if (loadWatch) {
    clearInterval(loadWatch.interval)
    loadWatch = null
  }
}

function loadWatchTick(): void {
  if (!loadWatch) return
  const elapsed = Date.now() - loadWatch.since
  if (elapsed >= LOAD_HINT_STUCK_MS && !loadWatch.hintedStuck) {
    loadWatch.hintedStuck = true
    bus.emit('runtime.load', { stage: 'stuck', elapsedMs: loadWatchElapsedMs() })
    consolePane.write(
      'Python still has not loaded (90s) — the download looks stuck.\n' +
        'Reload the page (Ctrl+Shift+R) to retry; some school web filters stall large downloads.\n',
      'stderr',
    )
  } else if (elapsed >= LOAD_HINT_SLOW_MS && !loadWatch.hintedSlow) {
    loadWatch.hintedSlow = true
    bus.emit('runtime.load', { stage: 'slow', elapsedMs: loadWatchElapsedMs() })
    consolePane.write(
      'Python is taking a while to load (30s) — the first load downloads ~13 MB, ' +
        'so slow networks can take a minute or two.\n',
      'stderr',
    )
  }
  if (phase === 'loading') setButtons() // refresh the elapsed count
}

function spawnWorker(): void {
  // The worker prewarms Pyodide immediately; pyodide-ready flips us to idle.
  setPhase('loading')
  beginLoadWatch()
  worker = new Worker(new URL('./pyworker/worker.ts', import.meta.url), { type: 'module' })
  // Without this, a worker that never comes up (stale cached page pointing at
  // an old hashed chunk, network hiccup) hangs in 'loading' with an empty
  // console — exactly the "console isn't responding" report.
  worker.onerror = (e) => {
    bus.emit('runtime.load', { stage: 'worker-error' })
    consolePane.write(
      `Python failed to start: ${e.message || 'worker error'}\n` +
        'Reload the page (Ctrl+Shift+R) to pick up the current version.\n',
      'stderr',
    )
  }
  worker.onmessageerror = () => {
    consolePane.write(
      'Python failed to start: the worker returned an unreadable message.\n' +
        'Reload the page (Ctrl+Shift+R) to pick up the current version.\n',
      'stderr',
    )
  }
  worker.onmessage = (event: MessageEvent<FromWorker>) => {
    const msg = event.data
    switch (msg.type) {
      case 'ready': {
        if (msg.buffers) {
          interrupt = new Int32Array(msg.buffers.interrupt)
          stdinHeader = new Int32Array(msg.buffers.stdin, 0, STDIN_HEADER_INTS)
          stdinBytes = new Uint8Array(msg.buffers.stdin, STDIN_HEADER_INTS * 4, STDIN_MAX_BYTES)
        } else {
          consolePane.write(
            'warning: page is not cross-origin isolated — interactive input() and Stop are degraded.\n',
            'stderr',
          )
        }
        break
      }
      case 'pyodide-ready':
        interpreterWarm = true
        bus.emit('runtime.load', { stage: 'ready', elapsedMs: loadWatchElapsedMs() })
        endLoadWatch()
        if (phase === 'loading') setPhase('idle')
        break
      case 'pyodide-error':
        // Load failed (bad deploy, blocked fetch). The worker cleared its
        // cached load, so the next Run retries it.
        interpreterWarm = false
        bus.emit('runtime.load', { stage: 'error', elapsedMs: loadWatchElapsedMs() })
        endLoadWatch()
        setPhase('idle')
        consolePane.write(`Python failed to load: ${msg.message}\nPress Run to retry.\n`, 'stderr')
        break
      case 'run-started':
        // User code is about to execute: from here a Stop interrupt is safe.
        setPhase('running')
        break
      case 'stdout': {
        const text = decoder.decode(new Uint8Array(msg.bytes), { stream: true })
        pendingStdout.push(text)
        if (verifying) verifying.got += text
        pendingChars += 1
        break
      }
      case 'stderr':
        pendingStderr.push(decoder.decode(new Uint8Array(msg.bytes), { stream: true }))
        pendingChars += 1
        break
      case 'input-request':
        drainPendingOutput() // flush the prompt before opening the input row
        inputRunId = currentRunId
        inputOpenedAt = performance.now()
        consolePane.beginInput()
        break
      case 'run-finished': {
        clearTimeout(stopWatchdog)
        drainPendingOutput()
        consolePane.endInput()
        bus.emit('run.finish', {
          runId: msg.runId,
          exitCode: msg.exitCode,
          interrupted: msg.interrupted,
          restart: !!msg.restart,
          durationMs: msg.durationMs,
          stdoutBytes: msg.stdoutBytes,
          stderrBytes: msg.stderrBytes,
          stdinLineCount: msg.stdinLineCount,
          ...(msg.error ? { error: msg.error } : {}),
        })
        if (verifying) {
          handleVerifyFinished(msg)
        } else {
          consolePane.write('\n', '')
          if (msg.interrupted) {
            consolePane.write('── stopped (KeyboardInterrupt) ──\n', 'status')
          } else if (msg.exitCode === 0) {
            consolePane.write('── program finished ──\n', 'status')
          } else {
            consolePane.write(`── exited with code ${msg.exitCode} ──\n`, 'status')
          }
        }
        setPhase(msg.restart ? 'loading' : 'idle')
        if (!msg.restart) void checkForUpdate() // prompt promptly after activity settles
        if (msg.restart) {
          // Self-heal: the worker hit an interrupt it could not contain and
          // asked to be replaced; the fresh worker prewarms immediately.
          worker.terminate()
          spawnWorker()
        }
        break
      }
      case 'analysis':
        // LSP scaffold: diagnostics arrive here once the worker runs pyflakes.
        break
      case 'completions':
      case 'hover-info':
        break
    }
  }
}

spawnWorker()

// ── run / stop ───────────────────────────────────────────────────────────────

let stopWatchdog: ReturnType<typeof setTimeout> | undefined

// Session-scoped run ids: handed to the worker on 'run' and echoed back on
// 'run-finished' so telemetry (and any future bookkeeping) can key results.
let nextRunId = 0
let currentRunId = 0

function run(source: RunSource): void {
  if (phase !== 'idle') return
  if (currentContext !== 'global') bumpTries(currentContext)
  // 'loading' until the worker reports run-started. When the interpreter is
  // already warm that gap is a millisecond; on a retry-after-load-failure it
  // spans the reload, and pyodide-ready → run-started drive the phases.
  setPhase('loading')
  if (!interpreterWarm && !loadWatch) beginLoadWatch() // retry after a failed load
  flushEditTracker(editor, 'run')
  currentRunId = ++nextRunId
  bus.emit('run.start', { runId: currentRunId, source })
  consolePane.clear()
  worker.postMessage({
    type: 'run',
    runId: currentRunId,
    code: editor.state.doc.toString(),
    files: fileStore.all(),
  } satisfies ToWorker)
}

function stop(source: StopSource): void {
  if (phase !== 'running') return
  bus.emit('run.stop', { runId: currentRunId, source })
  if (stdinHeader) {
    // Wake a blocked input() read so the interrupt can take effect.
    Atomics.store(stdinHeader, 0, STDIN_STATE.cancel)
    Atomics.notify(stdinHeader, 0)
  }
  if (interrupt) {
    Atomics.store(interrupt, 0, 2) // pyodide raises KeyboardInterrupt
    // Belt and braces: if the interrupt never lands (browser quirk, or code
    // stuck in a C-level call that can't check signals), terminate the
    // worker so Stop always works.
    clearTimeout(stopWatchdog)
    stopWatchdog = setTimeout(() => {
      if (phase !== 'running') return
      bus.emit('run.stop', { runId: currentRunId, source: 'watchdog' })
      consolePane.endInput()
      consolePane.write('\n── stopped (worker restarted) ──\n', 'status')
      worker.terminate()
      spawnWorker()
    }, STOP_WATCHDOG_MS)
  } else {
    // Degraded mode (no SharedArrayBuffer): the only way to stop is to drop
    // the worker and start a fresh one.
    consolePane.endInput()
    consolePane.write('── stopped (worker restarted) ──\n', 'status')
    worker.terminate()
    spawnWorker()
  }
}

function verifyAvailable(): boolean {
  if (phase !== 'idle' || currentContext === 'global') return false
  const kata = kataById(currentContext)
  return !!kata?.tests?.length
}

function setButtons(): void {
  // Run and Stop share one button: the phase machine keeps them mutually
  // exclusive (loading = both off, idle = Run, running = Stop).
  const running = phase === 'running'
  btnRun.innerHTML = running ? '&#9632; Stop' : '&#9654; Run'
  btnRun.title = running ? 'Stop (Esc, or Ctrl+C in the console)' : 'Run (Ctrl+Enter)'
  btnRun.disabled = running ? false : phase !== 'idle'
  btnVerify.disabled = !verifyAvailable()
  const activeKata = currentContext === 'global' ? undefined : kataById(currentContext)
  btnVerify.title = activeKata
    ? activeKata.tests?.length
      ? `Verify “${activeKata.n}. ${activeKata.title}” against its tests`
      : 'This kata has no auto-check tests — compare by eye'
    : 'Select a kata first (hamburger menu)'
  runStatus.textContent =
    phase === 'running'
      ? 'running…'
      : phase === 'loading'
        ? loadWatch
          ? `loading Python… (${Math.round((Date.now() - loadWatch.since) / 1000)}s)`
          : 'loading Python…'
        : ''
}

// ── verify ───────────────────────────────────────────────────────────────────
// Runs the active kata's tests: each test's stdin is pre-fed to the program
// (the interactive input row never opens), stdout is captured, and compared
// to the expected output after trailing-whitespace normalisation.

let verifying: { tests: KataTest[]; index: number; got: string } | null = null

const normalizeOutput = (s: string): string => s.replace(/[ \t]+$/gm, '').replace(/\n+$/, '')

function startVerify(): void {
  if (!verifyAvailable() || currentContext === 'global') return
  const kata = kataById(currentContext)!
  bumpTries(kata.id)
  verifying = { tests: kata.tests!, index: 0, got: '' }
  // the id sendVerifyRun() is about to hand the first test run (telemetry
  // ties verify.start to the first run.start that follows it)
  bus.emit('verify.start', { runId: nextRunId + 1, kataId: kata.id, testCount: verifying.tests.length })
  consolePane.clear()
  sendVerifyRun()
}

function sendVerifyRun(): void {
  const state = verifying!
  state.got = ''
  setPhase('loading')
  if (!interpreterWarm && !loadWatch) beginLoadWatch() // retry after a failed load
  flushEditTracker(editor, 'verify')
  currentRunId = ++nextRunId
  bus.emit('run.start', { runId: currentRunId, source: 'verify' })
  worker.postMessage({
    type: 'run',
    runId: currentRunId,
    code: editor.state.doc.toString(),
    files: fileStore.all(),
    prefeed: state.tests[state.index].stdin,
  } satisfies ToWorker)
}

function handleVerifyFinished(msg: Extract<FromWorker, { type: 'run-finished' }>): void {
  const state = verifying!
  const expected = state.tests[state.index].stdout
  const pass = msg.exitCode === 0 && !msg.interrupted && normalizeOutput(state.got) === normalizeOutput(expected)
  bus.emit('verify.test_finish', { runId: msg.runId, index: state.index, pass, durationMs: msg.durationMs })
  if (pass && state.index + 1 < state.tests.length) {
    state.index++
    sendVerifyRun()
    return
  }
  verifying = null
  // commit the time accrued so far, so the counter reflects this attempt
  if (pass && currentContext !== 'global') flushKataTime()
  const spentMs = pass && currentContext !== 'global' ? getKataTime(currentContext) : 0
  bus.emit('verify.finish', {
    runId: msg.runId,
    pass,
    testCount: state.tests.length,
    ...(spentMs > 0 ? { timeSpentMs: spentMs } : {}),
  })
  if (pass) {
    if (currentContext !== 'global') markVerified(currentContext, true)
    // baseline snapshot of the verified attempt (telemetry: per-kata state)
    bus.emit('editor.snapshot', {
      trigger: 'verify-pass',
      kataId: currentContext === 'global' ? null : currentContext,
      chars: editor.state.doc.length,
      lines: editor.state.doc.lines,
    })
    consolePane.write('✓ Verified — output matches.\n', 'success')
    if (spentMs > 0) {
      consolePane.write(`⏱ Time spent on this kata: ${formatDuration(spentMs)}\n`, 'status')
    }
    renderKataList()
    renderKataPane()
  } else if (msg.interrupted) {
    consolePane.write('✗ Verify stopped before the program finished.\n', 'stderr')
  } else {
    consolePane.write('✗ Not yet — the output didn\'t match.\n', 'stderr')
    consolePane.write('Expected:\n', 'status')
    consolePane.write((normalizeOutput(expected) || '(no output)') + '\n')
    consolePane.write('Your output:\n', 'status')
    consolePane.write((normalizeOutput(state.got) || '(no output)') + '\n')
  }
  setButtons()
}

btnRun.addEventListener('click', () => (phase === 'running' ? stop('button') : run('button')))
btnVerify.addEventListener('click', startVerify)
btnClear.addEventListener('click', () => {
  bus.emit('console.clear', { source: 'button' })
  consolePane.clear()
})

// ── virtual files UI ─────────────────────────────────────────────────────────

const FILE_COLORS: Record<string, string> = {
  py: '#3572a5',
  csv: '#237a57',
  json: '#cb8b31',
  md: '#6f42c1',
  html: '#e34c26',
  css: '#2965f1',
  txt: '#6b7280',
}

const ICONS = {
  bin: '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M6.4 1.5h3.2l.6 1H12.5v1.6h-9V2.5h2.5l.4-1ZM3.2 5.1h9.6l-.6 9a1.2 1.2 0 0 1-1.2 1.1H5a1.2 1.2 0 0 1-1.2-1.1l-.6-9Z" fill="currentColor"/></svg>',
  pencil:
    '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M2 14h3l9-9-3-3-9 9v3Zm10.7-10.7 1-1a.7.7 0 0 0 0-1l-1-1a.7.7 0 0 0-1 0l-1 1 2 2Z" fill="currentColor"/></svg>',
  download:
    '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M8 11 3.5 6.5 5 5l2 2V1.5h2V7l2-2 1.5 1.5L8 11ZM3 12.5h10V14H3v-1.5Z" fill="currentColor"/></svg>',
}

let renameTarget: string | null = null

function downloadBlob(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function triggerDownload(name: string, content: string): void {
  downloadBlob(name, new Blob([content], { type: 'text/plain' }))
}

function renderFileList(): void {
  const active = fileStore.activeName()
  fileList.innerHTML = ''
  for (const name of fileStore.names()) {
    const row = document.createElement('li')
    row.className = 'file-row' + (name === active ? ' active' : '')

    const badge = document.createElement('span')
    badge.className = 'file-type'
    badge.textContent = extOf(name)
    badge.style.setProperty('--badge-color', FILE_COLORS[extOf(name)] ?? '#6b7280')
    badge.title = `${extOf(name)} file`

    if (renameTarget === name) {
      const input = document.createElement('input')
      input.className = 'rename-input'
      input.value = name
      input.spellcheck = false
      const commit = () => {
        const next = input.value.trim()
        renameTarget = null
        if (next && next !== name) {
          const error = fileStore.rename(name, next)
          if (error) showFileHint(error)
        } else {
          renderFileList()
        }
      }
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') input.blur()
        if (e.key === 'Escape') {
          renameTarget = null
          renderFileList()
        }
      })
      input.addEventListener('blur', commit)
      row.append(input)
      fileList.appendChild(row)
      // focus after the node is in the document
      queueMicrotask(() => input.focus())
      continue
    }

    const open = document.createElement('button')
    open.type = 'button'
    open.className = 'file-name'
    open.textContent = name
    open.title = `Open ${name}`
    open.addEventListener('click', () => fileStore.setActive(name))

    const mk = (cls: string, title: string, icon: string, onClick: () => void) => {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = cls
      b.title = title
      b.innerHTML = icon
      b.addEventListener('click', onClick)
      return b
    }

    const dl = mk('file-act', `Download ${name}`, ICONS.download, () => triggerDownload(name, fileStore.get(name)))
    const ren = mk('file-act', `Rename ${name}`, ICONS.pencil, () => {
      renameTarget = name
      renderFileList()
    })
    const del = mk('file-del', `Delete ${name}`, ICONS.bin, () => {
      if (!confirm(`Delete ${name}? This cannot be undone.`)) return
      fileStore.remove(name)
    })

    row.append(badge, open, dl, ren, del)
    fileList.appendChild(row)
  }
  activeFileName.textContent = active
}

/** Swap the editor's content and language to the active file. Fires on
 * every context switch too — replaceAll() emits a change. Annotated as
 * programmatic so telemetry never reads the swap as a user edit; the kind
 * records WHY (file pick, context switch, reset, corpus refresh). */
function syncEditorToActive(kind: ProgrammaticKind = 'file-switch'): void {
  dispatchProgrammatic(editor, fileStore.get(fileStore.activeName()), kind)
  void setLanguage(editor, extOf(fileStore.activeName()))
  activeFileName.textContent = fileStore.activeName()
  setButtons()
}

// Provenance of a FileStore replace-all for the editor-sync annotation —
// 'context-switch' by default; the reset and corpus-refresh call sites
// override it just before the swap.
let replaceAllReason: ProgrammaticKind = 'context-switch'

fileStore.onChange((change) => {
  if (change.kind === 'select') bus.emit('file.select', { name: change.name })
  else if (change.kind === 'create') bus.emit('file.create', { name: change.name })
  else if (change.kind === 'rename') bus.emit('file.rename', { from: change.from, to: change.to })
  else if (change.kind === 'remove') bus.emit('file.delete', { name: change.name })
  // imports emit their own file.import at the import site (they know the
  // source and the byte count); replace-all is covered by kata.select/leave
  renderFileList()
  syncEditorToActive(change.kind === 'replace-all' ? replaceAllReason : 'file-switch')
  replaceAllReason = 'context-switch'
})
renderFileList()
activeFileName.textContent = fileStore.activeName()

// ── kata info pane ───────────────────────────────────────────────────────────

function applyKataPane(open: boolean): void {
  app.classList.toggle('katapane-open', open)
  btnKatapane.classList.toggle('open', open)
  btnKatapane.setAttribute('aria-expanded', String(open))
  btnKatapane.title = open ? 'Hide kata info' : 'Show kata info'
  localStorage.setItem('kata.katapane', open ? 'open' : 'closed')
}

function hintItem(kataId: string, index: number, text: string, expanded: boolean): HTMLElement {
  const item = document.createElement('div')
  item.className = 'hint-item' + (expanded ? ' open' : '')
  const toggle = document.createElement('button')
  toggle.type = 'button'
  toggle.className = 'hint-toggle'
  toggle.innerHTML = '<span class="hint-chevron" aria-hidden="true">&#9656;</span>'
  const label = document.createElement('span')
  label.textContent = `Hint ${index + 1}`
  toggle.appendChild(label)
  const body = document.createElement('div')
  body.className = 'hint-body'
  // hint text: backticked code only — reuse the question inline renderer
  body.innerHTML = kataQuestionHtml(text).replace(/<p>|<\/p>/g, '')
  const apply = () => {
    item.classList.toggle('open', expanded)
    toggle.setAttribute('aria-expanded', String(expanded))
  }
  toggle.addEventListener('click', () => {
    expanded = !expanded
    const state = loadHintState(kataId)
    state[index] = expanded
    saveHintState(kataId, state)
    bus.emit('kata.hint_toggle', { kataId, index, open: expanded })
    apply()
  })
  apply()
  item.append(toggle, body)
  return item
}

function renderKataPane(): void {
  const kata = currentContext === 'global' ? undefined : kataById(currentContext)
  if (!kata) {
    kataPaneEmpty.hidden = false
    kataPaneBody.hidden = true
    return
  }
  kataPaneEmpty.hidden = true
  kataPaneBody.hidden = false
  kataPaneTitle.textContent = `${kata.n}. ${kata.title}`
  // feature chips are the solution's recipe — a spoiler before solving, a
  // recap after: they appear only once the kata is verified
  const solved = isVerified(kata.id)
  kataFeaturesWrap.hidden = !solved
  kataFeatures.innerHTML = ''
  for (const skill of kata.skills) {
    const chip = document.createElement('span')
    chip.className = 'chip'
    chip.textContent = skill
    kataFeatures.appendChild(chip)
  }
  kataQuestion.innerHTML = kataQuestionHtml(kata.question)
  kataHintsList.innerHTML = ''
  const expanded = loadHintState(kata.id)
  kata.hints.forEach((hint, index) => {
    kataHintsList.appendChild(hintItem(kata.id, index, hint, expanded[index] ?? false))
  })
  kataHintsWrap.hidden = kata.hints.length === 0
}

btnKatapane.addEventListener('click', () => {
  const open = !app.classList.contains('katapane-open')
  applyKataPane(open)
  bus.emit('ui.panel_toggle', { panel: 'katapane', open })
})

panelLeft.addEventListener('click', () => {
  // when collapsed, every child except the rail label is hidden — any click expands
  if (!app.classList.contains('sidebar-open')) {
    applySidebar(true)
    bus.emit('ui.panel_toggle', { panel: 'sidebar', open: true })
  }
})

panelRight.addEventListener('click', () => {
  if (!app.classList.contains('katapane-open')) {
    applyKataPane(true)
    bus.emit('ui.panel_toggle', { panel: 'katapane', open: true })
  }
})

applyKataPane(localStorage.getItem('kata.katapane') !== 'closed')
renderKataPane()

// ── kata browser ─────────────────────────────────────────────────────────────

/** Swap the editor's content to a kata attempt. */
function selectKata(id: string, source: 'browser' | 'restore' | 'boot' = 'browser'): void {
  if (currentContext === id) return
  switchContext(id)
  bus.emit('kata.select', { kataId: id, source })
  setActiveKata(id)
  // loading a kata surfaces its text
  applyKataPane(true)
  renderKataPane()
  renderKataList()
  // baseline snapshot of the attempt as it opens (telemetry: per-kata state)
  bus.emit('editor.snapshot', {
    trigger: 'kata-select',
    kataId: id,
    chars: editor.state.doc.length,
    lines: editor.state.doc.lines,
  })
  setButtons()
}

function renderKataList(): void {
  kataList.innerHTML = ''
  let verified = 0

  const filesRow = document.createElement('li')
  const filesBtn = document.createElement('button')
  filesBtn.type = 'button'
  filesBtn.className = 'kata-row my-files' + (currentContext === 'global' ? ' active' : '')
  filesBtn.title = 'Leave kata mode and work on your own files'
  const filesTitle = document.createElement('span')
  filesTitle.className = 'kata-title'
  filesTitle.textContent = 'My files'
  filesBtn.appendChild(filesTitle)
  filesBtn.addEventListener('click', () => {
    if (currentContext === 'global') return
    const from = currentContext
    switchContext('global')
    bus.emit('kata.leave', { kataId: from })
    setActiveKata(null)
    syncEditorToActive()
    renderKataList()
    renderKataPane()
    setButtons()
  })
  filesRow.appendChild(filesBtn)
  kataList.appendChild(filesRow)

  for (const part of getParts()) {
    const partHeader = document.createElement('li')
    partHeader.className = 'kata-part'
    partHeader.textContent = `Part ${part.id} — ${part.title}`
    kataList.appendChild(partHeader)
    for (const sectionId of part.sections) {
      const section = getSections().find((sec) => sec.id === sectionId)
      if (!section) continue
      const sectionHeader = document.createElement('li')
      sectionHeader.className = 'kata-section'
      sectionHeader.textContent = section.title
      kataList.appendChild(sectionHeader)
      for (const kata of getKatas().filter((k) => k.section === sectionId)) {
        const verifiedKata = isVerified(kata.id)
        if (verifiedKata) verified++
        const row = document.createElement('li')
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'kata-row' + (currentContext === kata.id ? ' active' : '')
        btn.title = kata.tests
          ? `Open kata ${kata.n}`
          : `Kata ${kata.n} — no auto-check tests (compare by eye)`
        const num = document.createElement('span')
        num.className = 'kata-num'
        num.textContent = String(kata.n)
        const title = document.createElement('span')
        title.className = 'kata-title'
        title.textContent = kata.title
        const check = document.createElement('span')
        check.className = 'kata-check' + (verifiedKata ? ' ok' : '')
        check.textContent = '✓'
        btn.append(num, title, check)
        btn.addEventListener('click', () => selectKata(kata.id))
        row.appendChild(btn)
        kataList.appendChild(row)
      }
    }
  }
  kataSummary.textContent = `${getKatas().length} katas · ${verified} verified`
}

renderKataList()

// ── corpus update banner ─────────────────────────────────────────────────────

function showCorpusBanner(update: CorpusUpdate): void {
  const banner = document.createElement('div')
  banner.id = 'corpus-banner'
  const bits = [
    update.added > 0 ? `${update.added} added` : '',
    update.removed > 0 ? `${update.removed} removed` : '',
    update.updated > 0 ? `${update.updated} changed` : '',
  ].filter(Boolean)
  const text = document.createElement('span')
  text.textContent = `The kata set has been updated (${bits.join(', ')}). Your progress is kept — refresh to see the new set.`
  const actions = document.createElement('span')
  actions.className = 'banner-actions'
  const refresh = document.createElement('button')
  refresh.className = 'primary'
  refresh.textContent = 'Refresh'
  refresh.addEventListener('click', () => {
    // Save the active codebase under its current id BEFORE the migration, so
    // edits made since the last capture travel with it. Capturing afterwards,
    // as a switch would, filed the kata's files under 'global'.
    if (currentContext !== 'global') captureCurrentContext()
    const migrated = refreshCorpus()
    bus.emit('corpus.update', { action: 'refreshed', ...update })
    banner.remove()
    if (currentContext !== 'global') {
      const migratedId = migrated && kataById(migrated) ? migrated : null
      if (migratedId) {
        // workspace + attempt were migrated by slug: rebind to the new id
        replaceAllReason = 'corpus-refresh'
        rebindContext(migratedId)
        setActiveKata(migratedId)
        renderKataPane()
      } else {
        // the active kata vanished in the new set: fall back to the learner's
        // own files
        replaceAllReason = 'corpus-refresh'
        rebindContext('global')
        setActiveKata(null)
        syncEditorToActive()
      }
    }
    renderKataList()
    setButtons()
  })
  const dismiss = document.createElement('button')
  dismiss.textContent = 'Keep current'
  dismiss.addEventListener('click', () => {
    dismissCorpusUpdate()
    bus.emit('corpus.update', { action: 'kept', ...update })
    banner.remove()
  })
  actions.append(refresh, dismiss)
  banner.append(text, actions)
  document.body.appendChild(banner)
  bus.emit('corpus.update', { action: 'shown', ...update })
}

if (loadedCorpus.update) showCorpusBanner(loadedCorpus.update)

// ── sidebar tabs + hamburger ─────────────────────────────────────────────────

type SideMode = 'files' | 'katas'
let sideMode: SideMode = localStorage.getItem('kata.sideMode') === 'files' ? 'files' : 'katas'
// distinguish the boot-time auto-restore from tab clicks (telemetry provenance)
let sessionBooted = false

function applySideMode(mode: SideMode): void {
  localStorage.setItem('kata.sideMode', mode)
  kataView.hidden = mode !== 'katas'
  fileView.hidden = mode !== 'files'
  fileActions.hidden = mode !== 'files'
  tabKatas.classList.toggle('active', mode === 'katas')
  tabFiles.classList.toggle('active', mode === 'files')
  leftRailLabel.textContent = mode === 'katas' ? 'Kata browser' : 'My files'
  kataActions.hidden = mode !== 'katas'
  if (mode === 'katas') {
    const id = activeKataId()
    if (id && kataById(id)) selectKata(id, sessionBooted ? 'restore' : 'boot')
  }
}

btnMenu.addEventListener('click', () => {
  const open = !app.classList.contains('sidebar-open')
  applySidebar(open)
  bus.emit('ui.panel_toggle', { panel: 'sidebar', open })
})

// ── reset progress ───────────────────────────────────────────────────────────
// Red button on the Katas tab: wipes attempt state (verified ticks, saved
// kata code, try counters). Gated behind a confirmation; the corpus snapshot
// and the learner's own files are untouched.

btnReset.addEventListener('click', () => {
  const confirmed = confirm(
    'Reset all kata progress?\n\nVerified ticks, saved kata code and attempt counters are deleted. Your own files are kept. This cannot be undone.',
  )
  if (!confirmed) return
  bus.emit('kata.reset_all', {})
  localStorage.removeItem('kata.attempts')
  resetWorkspaces()
  if (currentContext !== 'global') {
    // the active kata's workspace is gone: drop in a fresh one (loadWorkspace
    // re-seeds the kata's shipped files)
    const fresh = loadWorkspace(currentContext)
    replaceAllReason = 'reset'
    fileStore.replaceAll(fresh.files, fresh.activeFile)
    saveWorkspace(currentContext, fileStore.all(), fileStore.activeName())
  }
  renderKataList()
  renderKataPane()
  setButtons()
})

tabKatas.addEventListener('click', () => {
  bus.emit('ui.side_tab', { tab: 'katas' })
  applySideMode('katas')
})
tabFiles.addEventListener('click', () => {
  bus.emit('ui.side_tab', { tab: 'files' })
  applySideMode('files')
})

// ── reset this kata ──────────────────────────────────────────────────────────
// Quiet danger button at the bottom of the kata info pane: wipes ONE kata's
// progress (verified tick, saved code, time spent) and swaps the editor to a
// fresh workspace (shipped files re-seeded). The live context stays this
// kata, so the learner can immediately start over.
btnKataReset.addEventListener('click', () => {
  if (currentContext === 'global') return
  const kata = kataById(currentContext)
  if (!kata) return
  const confirmed = confirm(
    `Reset progress on “${kata.n}. ${kata.title}”?\n\n` +
      'The verified tick, saved code and time spent on this kata are deleted. ' +
      'Your other katas and your own files are kept. This cannot be undone.',
  )
  if (!confirmed) return
  // pending time belongs to this kata and dies with it — don't commit it
  kataTimePending = 0
  kataTimeSince = Date.now()
  bus.emit('kata.reset', { kataId: kata.id })
  resetKata(kata.id)
  const fresh = loadWorkspace(kata.id)
  replaceAllReason = 'reset'
  fileStore.replaceAll(fresh.files, fresh.activeFile)
  saveWorkspace(kata.id, fileStore.all(), fileStore.activeName())
  renderKataList()
  renderKataPane()
  setButtons()
})

function showFileHint(message: string): void {
  fileHint.textContent = message
  fileHint.hidden = false
}

function createFromFileInput(): void {
  const name = newFileName.value.trim()
  if (!name) return
  const error = fileStore.create(name)
  if (error) {
    showFileHint(error)
    return
  }
  newFileName.value = ''
  fileHint.hidden = true
  // setActive() (inside create) emits change → list rerendered, editor synced
}

btnCreate.addEventListener('click', createFromFileInput)
newFileName.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault()
    createFromFileInput()
  }
})

// ── import: upload button, picker and drag-and-drop ──────────────────────────

function looksBinary(text: string): boolean {
  const sample = text.slice(0, 8192)
  return sample.includes('\u0000')
}

async function importFiles(list: FileList | File[], source: 'upload' | 'drop'): Promise<void> {
  const files = [...list]
  if (files.length === 0) return
  let imported = 0
  const skipped: string[] = []
  for (const file of files) {
    let text: string
    try {
      text = await file.text()
    } catch {
      skipped.push(`${file.name} (unreadable)`)
      continue
    }
    if (looksBinary(text)) {
      skipped.push(`${file.name} (binary)`)
      continue
    }
    const error = fileStore.importFile(file.name, text)
    if (error) {
      skipped.push(`${file.name} (${error})`)
      continue
    }
    imported++
    bus.emit('file.import', { name: file.name, chars: text.length, source })
  }
  if (skipped.length > 0) showFileHint(`skipped ${skipped.length}: ${skipped.join('; ')}`)
  else fileHint.hidden = true
  if (imported > 0) panelLeft.classList.remove('drag-over')
}

btnUpload.addEventListener('click', () => uploadInput.click())
uploadInput.addEventListener('change', () => {
  void importFiles(uploadInput.files ?? [], 'upload')
  uploadInput.value = '' // allow re-uploading the same file
})

// Drop targets: the sidebar imports; anywhere else is neutralised so the
// browser never navigates away from a missed drop.
for (const type of ['dragover', 'drop']) {
  window.addEventListener(type, (e) => e.preventDefault())
}
panelLeft.addEventListener('dragover', (e) => {
  e.preventDefault()
  panelLeft.classList.add('drag-over')
})
panelLeft.addEventListener('dragleave', () => panelLeft.classList.remove('drag-over'))
panelLeft.addEventListener('drop', (e) => {
  e.preventDefault()
  panelLeft.classList.remove('drag-over')
  void importFiles(e.dataTransfer?.files ?? [], 'drop')
})

// ── workspace export ─────────────────────────────────────────────────────────

btnZip.addEventListener('click', () => {
  const entries = fileStore.names().map((name) => ({ name, content: fileStore.get(name) }))
  bus.emit('file.export', { name: 'kata-workspace.zip', workspace: true })
  downloadBlob('kata-workspace.zip', makeZip(entries))
})

// ── indentation ──────────────────────────────────────────────────────────────

function savedIndent(): number {
  const stored = localStorage.getItem('kata.indent')
  return (INDENT_OPTIONS as readonly number[]).includes(Number(stored)) ? Number(stored) : INDENT_OPTIONS[1]
}

indentSelect.value = String(savedIndent())
indentSelect.addEventListener('change', () => {
  const width = Number(indentSelect.value)
  setIndentWidth(editor, width)
  localStorage.setItem('kata.indent', String(width))
  bus.emit('ui.indent_change', { width })
})

// ── layout ───────────────────────────────────────────────────────────────────

function applyLayout(layout: 'stack' | 'side'): void {
  app.classList.toggle('layout-stack', layout === 'stack')
  app.classList.toggle('layout-side', layout === 'side')
  btnLayout.textContent = layout === 'stack' ? 'Layout: stacked' : 'Layout: side-by-side'
  localStorage.setItem('kata.layout', layout)
}

applyLayout(localStorage.getItem('kata.layout') === 'side' ? 'side' : 'stack')

btnLayout.addEventListener('click', () => {
  const layout = app.classList.contains('layout-stack') ? 'side' : 'stack'
  applyLayout(layout)
  bus.emit('ui.layout_change', { layout })
})

function applySidebar(open: boolean): void {
  app.classList.toggle('sidebar-open', open)
  btnMenu.classList.toggle('open', open)
  btnMenu.setAttribute('aria-expanded', String(open))
  btnMenu.title = open ? 'Hide the kata browser' : 'Open the kata browser'
  localStorage.setItem('kata.sidebar', open ? 'open' : 'closed')
}

applySideMode(sideMode)
applySidebar(localStorage.getItem('kata.sidebar') !== 'closed')
sessionBooted = true // auto-restores from here on are tab-driven, not boot

// ── keyboard ─────────────────────────────────────────────────────────────────

// Where the keystroke landed — the editor's own keymap handles some of these
// first (Ctrl+Enter, undo/redo); the window listener still sees the event.
function hotkeyScope(target: EventTarget | null): HotkeyScope {
  const el = target instanceof Element ? target : null
  if (!el) return 'global'
  if (el.closest('#console-input-row')) return 'console'
  if (el.closest('#new-file-name')) return 'file-input'
  if (el.closest('.cm-editor')) return 'editor'
  return 'global'
}

function reportHotkey(combo: string, action: string, event: KeyboardEvent): void {
  bus.emit('hotkey.used', { combo, scope: hotkeyScope(event.target), action, handled: true })
}

window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault()
    reportHotkey('Ctrl+Enter', 'run', e)
    run('hotkey')
    return
  }
  // Ctrl+S flushes the debounced workspace save immediately.
  if ((e.ctrlKey || e.metaKey) && e.key === 's') {
    e.preventDefault()
    reportHotkey('Ctrl+S', 'save', e)
    fileStore.flush()
    bus.emit('editor.save', { file: fileStore.activeName() })
    return
  }
  // Esc stops a running program; while renaming it cancels the rename first
  // (handled in the input's own keydown listener).
  if (e.key === 'Escape' && phase === 'running') {
    e.preventDefault()
    reportHotkey('Esc', 'stop', e)
    stop('hotkey')
    return
  }
  // Ctrl+C interrupts a running program, unless the user is copying text.
  if (e.ctrlKey && e.key === 'c' && phase === 'running') {
    const selection = window.getSelection()?.toString() ?? ''
    if (!selection) {
      e.preventDefault()
      reportHotkey('Ctrl+C', 'stop', e)
      stop('hotkey')
    }
  }
})

// ── app update badge ─────────────────────────────────────────────────────────
// GitHub Pages serves every deploy at the same URL, so a stale open tab (or a
// browser-cached index.html pointing at old hashed chunks) can run an old
// build indefinitely — with no signal that anything is missing. This fetches
// the deployed copy, compares, and when they diverge shows a badge whose
// button reloads the page onto the new build.

let updateBadge: HTMLElement | null = null
let dismissedBuildId: string | null = null // this session only: a reload settles it either way
let checkingUpdate = false

async function checkForUpdate(): Promise<void> {
  if (checkingUpdate || phase === 'running') return // never distract mid-run
  checkingUpdate = true
  try {
    // no-store: the point is to see the *deployed* index.html, not a cached one
    const res = await fetch(`${import.meta.env.BASE_URL}index.html?update=${Date.now()}`, {
      cache: 'no-store',
    })
    if (!res.ok) return
    const html = await res.text()
    // extract content= independently of attribute order in the emitted tag
    const metaTag = /<meta[^>]*name=["']build-id["'][^>]*>/.exec(html)?.[0] ?? ''
    const deployedId = /content=["']([^"']+)["']/.exec(metaTag)?.[1]
    if (deployedId && deployedId !== BUILD_ID && deployedId !== dismissedBuildId) {
      showUpdateBadge(deployedId)
    }
  } catch {
    // offline or the fetch was blocked: the badge is best-effort by design
  } finally {
    checkingUpdate = false
  }
}

function showUpdateBadge(newId: string): void {
  if (updateBadge) return
  const badge = document.createElement('div')
  badge.id = 'update-badge'
  const text = document.createElement('span')
  text.textContent = 'A new version of Python Katas is available.'
  const actions = document.createElement('span')
  actions.className = 'banner-actions'
  const update = document.createElement('button')
  update.className = 'primary'
  update.textContent = 'Update'
  update.addEventListener('click', () => {
    // The editor autosaves, so code is safe across the reload — but a live
    // run dies with the page, so ask before cutting one short.
    if (phase === 'running' && !confirm('A program is running — updating now stops it. Update anyway?')) {
      return
    }
    bus.emit('ui.update_badge', { action: 'update' })
    location.reload()
  })
  const dismiss = document.createElement('button')
  dismiss.textContent = '×'
  dismiss.title = 'Hide until the next check'
  dismiss.addEventListener('click', () => {
    dismissedBuildId = newId
    updateBadge = null
    bus.emit('ui.update_badge', { action: 'dismiss' })
    badge.remove()
  })
  actions.append(update, dismiss)
  badge.append(text, actions)
  document.body.appendChild(badge)
  updateBadge = badge
  bus.emit('ui.update_badge', { action: 'shown' })
}

void checkForUpdate()
setTimeout(() => void checkForUpdate(), UPDATE_CHECK_DELAY_MS)
setInterval(() => void checkForUpdate(), UPDATE_CHECK_INTERVAL_MS)
window.addEventListener('focus', () => {
  bus.emit('session.focus', { focused: true })
  void checkForUpdate()
})
window.addEventListener('blur', () => {
  bus.emit('session.focus', { focused: false })
})

// Raw activity feed: keeps the idle heartbeat honest for input that produces
// no telemetry event of its own (typing not yet flushed, scrolling, clicks),
// and drives the per-kata time accrual's active/idle gate.
window.addEventListener('keydown', () => {
  lastUserActivityAt = Date.now()
  bus.touch()
}, { passive: true })
window.addEventListener('pointerdown', () => {
  lastUserActivityAt = Date.now()
  bus.touch()
}, { passive: true })

// wiring complete — the session is live
bus.emit('session.start', {})
