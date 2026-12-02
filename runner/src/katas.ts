// The kata corpus and the learner's per-kata state.
//
// Corpus snapshots: build/katas.json is bundled at build time (the sync
// script digests it), but the app runs against a localStorage SNAPSHOT taken
// on the first visit. Deployments that change the corpus never move it under
// the learner mid-practice; loadCorpus() reports the pending update and a
// banner offers the refresh. Accepting re-snapshots to the bundled corpus
// and migrates attempt state to the new ids (matched by title slug, since
// kata numbers renumber as the corpus evolves).

import raw from '../../build/katas.json'

export interface KataTest {
  /** Console input fed to the program before checking. */
  stdin: string
  /** Exact expected stdout for a passing attempt. */
  stdout: string
}

export interface Kata {
  /** Stable slug (`001-square-of-a-number`) — the key for progress, display
   * numbers (`n`) may shift when katas are inserted. */
  id: string
  /** Display order, from the `### N.` heading. */
  n: number
  title: string
  /** Section id (`s07`), see {@link Section}. */
  section: string
  /** The skills this kata trains, from the fixed vocabulary (see
   * MARKDOWN-FORMAT.md). Shown in the pane only after the kata is verified. */
  skills: string[]
  /** Question markdown; sample I/O is fenced inline. */
  question: string
  /** Progressive-reveal hints; empty when the source has none. */
  hints: string[]
  /** Optional editor prefill; null until authored per kata. */
  starter: string | null
  /** Data files shipped with the kata (name → content), seeded into the
   * learner's workspace by {@link loadWorkspace}. Empty for most katas. */
  files: Record<string, string>
  /** stdin/stdout pairs for auto-checking; null when not derivable
   * (input()-reading, random/timeit, no-output katas). Reference solutions
   * are NOT shipped — they live only in the markdown. */
  tests: KataTest[] | null
}

export interface Section {
  id: string
  n: number
  title: string
  part: string
}

export interface Part {
  id: string
  title: string
  sections: string[]
}

export interface KataCorpus {
  version: number
  /** Content digest over the shipped corpus — the snapshot-update signal. */
  digest: string
  source: string
  parts: Part[]
  sections: Section[]
  katas: Kata[]
}

/** Learner state for one kata (telemetry seeds live here too). The code
 * itself lives in the kata's workspace (see {@link loadWorkspace}). */
export interface AttemptState {
  verified: boolean
  /** Every Run counts one; Verify counts one per click. Not reported yet. */
  tries: number
  /** Accumulated active time on this kata in ms — wall time while the kata
   * is the live context, the tab is visible, and the learner was active
   * within the last minute. Optional: stored state predating it. */
  timeMs?: number
}

export interface Workspace {
  files: Record<string, string>
  activeFile: string
}

const CORPUS_KEY = 'kata.corpus'
const SEEN_KEY = 'kata.corpusSeen'
const ATTEMPTS_KEY = 'kata.attempts'
const ACTIVE_KEY = 'kata.activeKata'
const WORKSPACES_KEY = 'kata.workspaces'
const HINTS_KEY = 'kata.hints'
const CONTEXT_KEY = 'kata.context'

const BUNDLED = raw as KataCorpus

/** Title-slug identity (`square-of-a-number`): ids renumber as the corpus
 * evolves, slugs don't — the key for cross-refresh migration and telemetry. */
export const kataSlug = (id: string): string => id.replace(/^\d+-/, '')

/** localStorage.setItem that survives QuotaExceededError: a full quota must
 * not break the interaction mid-flight — the write is dropped and a later
 * successful persist supersedes it. Returns whether it landed. */
function writeLocal(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value)
    return true
  } catch {
    return false
  }
}

function writeJSON(key: string, value: unknown): boolean {
  return writeLocal(key, JSON.stringify(value))
}

function readStoredCorpus(): KataCorpus | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(CORPUS_KEY) ?? 'null') as KataCorpus & { katas?: Array<Kata & { features?: string[]; files?: Record<string, string> }> } | null
    if (!parsed || parsed.version !== BUNDLED.version || !Array.isArray(parsed.katas)) return null
    // Normalise snapshots taken by older builds: renamed fields get mapped
    // here so an old snapshot loads cleanly until the user accepts a refresh.
    const katas = parsed.katas.map((kata) => {
      const { features, ...rest } = kata as Kata & { features?: string[] }
      const skills = Array.isArray(kata.skills)
        ? kata.skills
        : Array.isArray(features)
          ? features
          : []
      // snapshots from before katas could ship files carry no `files` at all
      const files = kata.files && typeof kata.files === 'object' ? kata.files : {}
      return { ...rest, skills, files } as Kata
    })
    return { ...parsed, katas }
  } catch {
    return null
  }
}

function readAttemptsRaw(): Record<string, AttemptState & { code?: string }> {
  try {
    const parsed = JSON.parse(localStorage.getItem(ATTEMPTS_KEY) ?? '{}') as Record<string, AttemptState & { code?: string }>
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function readAttempts(): Record<string, AttemptState> {
  const out: Record<string, AttemptState> = {}
  for (const [id, entry] of Object.entries(readAttemptsRaw())) {
    const state: AttemptState = { verified: !!entry.verified, tries: entry.tries ?? 0 }
    // preserve (rather than default) so time survives migration round-trips
    if (typeof entry.timeMs === 'number' && entry.timeMs > 0) state.timeMs = entry.timeMs
    out[id] = state
  }
  return out
}

function writeAttempts(attempts: Record<string, AttemptState>): void {
  writeJSON(ATTEMPTS_KEY, attempts)
}

/** Accumulate active time on a kata (see {@link AttemptState.timeMs}). */
export function addKataTime(id: string, ms: number): void {
  if (!(ms > 0)) return
  const attempts = readAttempts()
  const prev = attempts[id] ?? { verified: false, tries: 0 }
  attempts[id] = { ...prev, timeMs: (prev.timeMs ?? 0) + ms }
  writeAttempts(attempts)
}

export function getKataTime(id: string): number {
  return readAttempts()[id]?.timeMs ?? 0
}

/** Forget ONE kata's progress — attempt state (verified tick, tries, time)
 * and its saved codebase. The learner's other katas and own files stay; the
 * kata's shipped files are re-seeded on the next loadWorkspace. */
export function resetKata(id: string): void {
  const attempts = readAttempts()
  if (id in attempts) {
    delete attempts[id]
    writeAttempts(attempts)
  }
  const workspaces = readWorkspaces()
  if (id in workspaces) {
    delete workspaces[id]
    writeJSON(WORKSPACES_KEY, workspaces)
  }
}

function readWorkspaces(): Record<string, Workspace> {
  try {
    const parsed = JSON.parse(localStorage.getItem(WORKSPACES_KEY) ?? '{}') as Record<string, Workspace>
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/** A context's codebase exactly as it was last saved — none of loadWorkspace's
 * seeding or migration — or null when it has none. */
export function storedWorkspace(id: string): Workspace | null {
  return readWorkspaces()[id] ?? null
}

/** The kata's saved codebase. A fresh one starts from an empty main.py plus
 * the data files the kata ships (Kata.files). Shipped files that have since
 * gone missing from a saved codebase are put back — a learner who deletes
 * one would otherwise have to retype it from the question — while copies
 * that are still there stay the learner's own. One-time migration: legacy
 * attempts stored a single code string — it becomes main.py of a fresh
 * workspace. */
export function loadWorkspace(id: string): Workspace {
  const shipped = kataById(id)?.files ?? {}
  const stored = readWorkspaces()[id]
  if (stored) {
    if (Object.keys(shipped).every((name) => name in stored.files)) return stored
    return { ...stored, files: { ...shipped, ...stored.files } }
  }
  const legacy = (readAttemptsRaw()[id] as Partial<AttemptState & { code: string }> | undefined)?.code
  return {
    files: { ...shipped, 'main.py': typeof legacy === 'string' ? legacy : '' },
    activeFile: 'main.py',
  }
}

export function saveWorkspace(id: string, files: Record<string, string>, activeFile: string): void {
  const workspaces = readWorkspaces()
  workspaces[id] = { files, activeFile }
  writeJSON(WORKSPACES_KEY, workspaces)
}

/** Forget every kata's saved codebase. The learner's own files ('global') are
 * not kata progress, so they stay. */
export function resetWorkspaces(): void {
  const mine = readWorkspaces().global
  if (!mine) {
    localStorage.removeItem(WORKSPACES_KEY)
    return
  }
  writeJSON(WORKSPACES_KEY, { global: mine })
}

export function loadHintState(id: string): boolean[] {
  try {
    const all = JSON.parse(localStorage.getItem(HINTS_KEY) ?? '{}') as Record<string, boolean[]>
    return Array.isArray(all[id]) ? (all[id] as boolean[]) : []
  } catch {
    return []
  }
}

export function saveHintState(id: string, expanded: boolean[]): void {
  const all = JSON.parse(localStorage.getItem(HINTS_KEY) ?? '{}') as Record<string, boolean[]>
  all[id] = expanded
  writeJSON(HINTS_KEY, all)
}

export interface CorpusUpdate {
  added: number
  removed: number
  updated: number
}

/** Added/removed/changed counts between two corpora, matched by title slug
 * (ids renumber; titles are the stable identity across a refresh). */
function diffCorpora(stored: KataCorpus, bundled: KataCorpus): CorpusUpdate {
  const index = (corpus: KataCorpus): Map<string, Kata> => {
    const map = new Map<string, Kata>()
    for (const kata of corpus.katas) map.set(kataSlug(kata.id), kata)
    return map
  }
  const storedBySlug = index(stored)
  const bundledBySlug = index(bundled)
  let added = 0
  let removed = 0
  let updated = 0
  for (const [slug, kata] of bundledBySlug) {
    const was = storedBySlug.get(slug)
    if (!was) added++
    else if (JSON.stringify(was) !== JSON.stringify(kata)) updated++
  }
  for (const slug of storedBySlug.keys()) if (!bundledBySlug.has(slug)) removed++
  return { added, removed, updated }
}

export interface LoadedCorpus {
  corpus: KataCorpus
  /** Non-null when the bundled corpus differs from the snapshot and the
   * user hasn't dismissed this digest yet. */
  update: CorpusUpdate | null
}

let current: KataCorpus = BUNDLED

/** Snapshot the bundled corpus on first visit; afterwards serve the snapshot
 * and report how the bundled corpus has moved ahead of it. */
export function loadCorpus(): LoadedCorpus {
  const stored = readStoredCorpus()
  if (!stored) {
    writeJSON(CORPUS_KEY, BUNDLED)
    writeLocal(SEEN_KEY, BUNDLED.digest)
    current = BUNDLED
    return { corpus: BUNDLED, update: null }
  }
  current = stored
  const stale = stored.digest !== BUNDLED.digest
  const dismissed = localStorage.getItem(SEEN_KEY) === BUNDLED.digest
  return { corpus: stored, update: stale && !dismissed ? diffCorpora(stored, BUNDLED) : null }
}

/** Accept the update: re-snapshot to the bundled corpus and migrate attempt
 * state (verified flags, code, tries), hint open/close state, and the active
 * kata across renumbered ids by title slug. Returns the migrated active kata
 * id, if any. */
export function refreshCorpus(): string | null {
  const bySlug = new Map(BUNDLED.katas.map((k) => [kataSlug(k.id), k.id]))
  const migrated: Record<string, AttemptState> = {}
  for (const [id, state] of Object.entries(readAttempts())) {
    const target = bySlug.get(kataSlug(id))
    if (target) migrated[target] = state
  }
  writeAttempts(migrated)
  const workspaces = readWorkspaces()
  const migratedWorkspaces: Record<string, Workspace> = {}
  for (const [id, workspace] of Object.entries(workspaces)) {
    const target = id === 'global' ? 'global' : bySlug.get(kataSlug(id))
    if (target) migratedWorkspaces[target] = workspace
  }
  writeJSON(WORKSPACES_KEY, migratedWorkspaces)
  // hint open/close state is keyed by kata id too — it used to be dropped on
  // refresh, reopening every hint the learner had expanded
  let hints: Record<string, boolean[]> = {}
  try {
    const parsed = JSON.parse(localStorage.getItem(HINTS_KEY) ?? '{}') as Record<string, boolean[]>
    if (parsed && typeof parsed === 'object') hints = parsed
  } catch {
    /* unreadable: nothing to migrate */
  }
  const migratedHints: Record<string, boolean[]> = {}
  for (const [id, state] of Object.entries(hints)) {
    const target = bySlug.get(kataSlug(id))
    if (target) migratedHints[target] = state
  }
  writeJSON(HINTS_KEY, migratedHints)
  writeJSON(CORPUS_KEY, BUNDLED)
  writeLocal(SEEN_KEY, BUNDLED.digest)
  current = BUNDLED
  const active = localStorage.getItem(ACTIVE_KEY)
  if (!active) return null
  const migratedActive = bySlug.get(kataSlug(active)) ?? null
  setActiveKata(migratedActive)
  return migratedActive
}

/** Keep the current snapshot; stop nagging about this digest. */
export function dismissCorpusUpdate(): void {
  writeLocal(SEEN_KEY, BUNDLED.digest)
}

export function activeKataId(): string | null {
  return localStorage.getItem(ACTIVE_KEY) || null
}

export function setActiveKata(id: string | null): void {
  if (id === null) localStorage.removeItem(ACTIVE_KEY)
  else writeLocal(ACTIVE_KEY, id)
}

/** The codebase that was live when the page last closed: 'global' (the
 * learner's own files) or a kata id. Startup restores it, instead of guessing
 * from the side tab — see contextAtBoot(). Null for a session that predates
 * the record. */
export function storedContext(): string | null {
  return localStorage.getItem(CONTEXT_KEY)
}

export function storeContext(id: 'global' | string): void {
  writeLocal(CONTEXT_KEY, id)
}

export function getKatas(): Kata[] {
  return current.katas
}

export function getParts(): Part[] {
  return current.parts
}

export function getSections(): Section[] {
  return current.sections
}

export function kataById(id: string): Kata | undefined {
  return current.katas.find((k) => k.id === id)
}

export function getAttempt(id: string): AttemptState {
  return readAttempts()[id] ?? { verified: false, tries: 0 }
}

export function isVerified(id: string): boolean {
  return readAttempts()[id]?.verified ?? false
}

export function verifiedCount(): number {
  return Object.values(readAttempts()).filter((a) => a.verified).length
}

export function markVerified(id: string, verified: boolean): void {
  const attempts = readAttempts()
  const prev = attempts[id] ?? { code: '', verified: false, tries: 0 }
  attempts[id] = { ...prev, verified }
  writeAttempts(attempts)
}

export function bumpTries(id: string): void {
  const attempts = readAttempts()
  const prev = attempts[id] ?? { code: '', verified: false, tries: 0 }
  attempts[id] = { ...prev, tries: prev.tries + 1 }
  writeAttempts(attempts)
}
