// Message protocol between the main thread and the Pyodide worker.
// The analyze/complete/hover round-trips are the seam for the future
// code-introspection LSP (pyflakes/jedi in the same worker); they are stubbed
// on the worker side for now.

export const STDIN_MAX_BYTES = 8192
export const STDIN_HEADER_INTS = 2 // [0] = state, [1] = payload byte length

export const STDIN_STATE = {
  idle: 0,
  ready: 1, // main thread wrote a line into the payload
  cancel: 2, // main thread wants the blocked read to abort (Stop pressed)
  eof: 3, // main thread signalled end-of-input (Ctrl+D on an empty line)
} as const

export interface Diagnostic {
  from: number
  to: number
  severity: 'error' | 'warning'
  message: string
}

/** A failed run's error as structured data (before it was flattened into
 * traceback text): exception type, message, and the 1-based line/column of
 * the user's own frame when Python reports one. */
export interface StructuredError {
  type: string
  message: string
  line?: number
  col?: number
}

export type ToWorker =
  | { type: 'run'; runId: number; code: string; files: Record<string, string>; prefeed?: string }
  | { type: 'analyze'; code: string; version: number }
  | { type: 'complete'; code: string; line: number; col: number; version: number }
  | { type: 'hover'; code: string; line: number; col: number; version: number }

export type FromWorker =
  | {
      type: 'ready'
      crossIsolated: boolean
      buffers?: { interrupt: ArrayBufferLike; stdin: ArrayBufferLike }
    }
  | { type: 'pyodide-ready' }
  | { type: 'pyodide-error'; message: string }
  | { type: 'run-started' } // user code is about to execute; Stop is safe from here
  | { type: 'stdout'; bytes: ArrayBufferLike }
  | { type: 'stderr'; bytes: ArrayBufferLike }
  | { type: 'input-request' }
  | {
      type: 'run-finished'
      /** Echo of the run request's id — main keys telemetry and state on it. */
      runId: number
      exitCode: number
      interrupted: boolean
      restart?: boolean
      /** Wall time of the whole run inside the worker, including any
       * interpreter load the run had to wait for. */
      durationMs: number
      stdoutBytes: number
      stderrBytes: number
      /** Lines of stdin consumed (prefed + interactive). */
      stdinLineCount: number
      /** Present only when the run failed with an error and was not stopped. */
      error?: StructuredError
    }
  | { type: 'analysis'; version: number; diagnostics: Diagnostic[] }
  | { type: 'completions'; version: number; items: string[] }
  | { type: 'hover-info'; version: number; text: string | null }
