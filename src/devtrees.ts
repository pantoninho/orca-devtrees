// Talking to the devtrees CLI: what to run, and how to read what it prints.
// Pure functions over a `Runner`, so tests replace the CLI with a stub.
import type { InstanceView, PortView, RepoView, RowView, ServiceView, StackView, TerminalKind } from './protocol'

/** Oldest devtrees with `ls --services` and `restart`. */
export const MIN_DEVTREES_VERSION = '0.1.0'

export interface RunResult {
  /** Exit code; null when the process could not start or was killed. */
  code: number | null
  stdout: string
  stderr: string
  /** The executable was not found (ENOENT). */
  notFound: boolean
}

export interface RunOptions {
  cwd: string
  /**
   * Run in its own process group, so the command finishes even if the worker restarts
   * meanwhile (every save of the plugin restarts it). Used for commands that change state.
   */
  detached?: boolean
  /** Kill the command after this long; the result then has code null. */
  timeoutMs?: number
}

/** Everything the worker needs from the machine. */
export interface Runner {
  run(executable: string, args: string[], options: RunOptions): Promise<RunResult>
  /** Whether a file exists. */
  exists(path: string): Promise<boolean>
  /** `realpath`, or the path itself when it cannot be resolved. */
  realpath(path: string): Promise<string>
  /** Hex sha256 of a string. */
  sha256(text: string): string
}

/** A devtrees `--json` error envelope's `error`. */
export interface DevtreesError {
  code: string
  message: string
}

export type Failure =
  | { kind: 'not-installed' }
  | { kind: 'too-old' }
  | { kind: 'error'; code: string; message: string }

/**
 * The worktree id devtrees derives from a worktree's path: a slug of the basename plus 8 hex
 * chars of the path's sha256. Mirrors `deriveWorktreeId` in devtrees' src/anchor.ts, so the
 * panel finds this worktree's instance in `ls` without running a command that allocates ports.
 */
export function worktreeIdOf(root: string, sha256: (text: string) => string): string {
  const normalized = root.replace(/[/\\]+$/, '')
  const base = normalized.split(/[/\\]/).pop() ?? ''
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return `${slug === '' ? 'wt' : slug}-${sha256(normalized).slice(0, 8)}`
}

/** Reads a failed run: missing executable, too old, or the JSON error envelope. */
export function failureOf(result: RunResult): Failure {
  if (result.notFound) return { kind: 'not-installed' }
  const text = `${result.stdout}\n${result.stderr}`
  if (/Unsupported option name|Command not found/.test(text)) return { kind: 'too-old' }
  const envelope = parseJson(result.stdout)
  const error = envelope?.error
  if (isRecord(error) && typeof error.code === 'string' && typeof error.message === 'string') {
    return { kind: 'error', code: error.code, message: error.message }
  }
  const message = (result.stderr || result.stdout).trim().split('\n')[0] || 'devtrees failed'
  return { kind: 'error', code: 'UNKNOWN', message: message.replace(/^devtrees: /, '') }
}

export function parseJson(text: string): Record<string, unknown> | null {
  const line = text
    .trim()
    .split('\n')
    .reverse()
    .find((l) => l.startsWith('{'))
  if (line === undefined) return null
  try {
    const value: unknown = JSON.parse(line)
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function portsOf(raw: unknown): PortView[] {
  if (!isRecord(raw)) return []
  return Object.entries(raw)
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number')
    .map(([name, port]) => ({ name, port }))
}

function serviceOf(raw: unknown): ServiceView | null {
  if (!isRecord(raw) || typeof raw.name !== 'string') return null
  const state = raw.state === 'dead' || raw.state === 'done' ? raw.state : 'active'
  const health = raw.health === 'ready' || raw.health === 'not_ready' ? raw.health : 'unknown'
  return {
    name: raw.name,
    status: typeof raw.status === 'string' ? raw.status : 'unknown',
    state,
    health,
    tier: raw.tier === 'shared' ? 'shared' : 'isolated',
    ports: portsOf(raw.ports)
  }
}

function instanceOf(raw: Record<string, unknown>): InstanceView {
  const services = (Array.isArray(raw.services) ? raw.services : [])
    .map(serviceOf)
    .filter((s): s is ServiceView => s !== null)
  const namespaces = Array.isArray(raw.namespaces)
    ? raw.namespaces.filter((n): n is string => typeof n === 'string')
    : []
  let status: InstanceView['status']
  if (raw.status === 'stale') status = 'down'
  else if (raw.status !== 'running' || raw.services_read === 'unresponsive') status = 'unknown'
  else status = services.some((s) => s.state === 'dead') ? 'partial' : 'up'
  return { status, id: typeof raw.id === 'string' ? raw.id : '', namespaces, services }
}

/**
 * What one `ls --services --json` says: every worktree instance of the repo, by worktree id, and
 * the shared one. `ls` lists the whole repo from any of its worktrees (it reads the run dir of
 * the git common dir), so one run covers every row of a repo.
 */
export interface LsRead {
  worktrees: Record<string, InstanceView>
  shared: InstanceView | null
  /**
   * Where each worktree instance runs, by worktree id, for a devtrees that says so (after
   * devtrees#288). Without it, instances are matched by id only and unlisted ones are skipped.
   */
  places: Record<string, Place>
}

/** A worktree instance's checkout: its absolute path and branch (null when detached). */
export interface Place {
  path: string
  branch: string | null
}

export function readLs(stdout: string): LsRead | null {
  const ls = parseJson(stdout)?.ls
  if (!isRecord(ls) || !Array.isArray(ls.instances)) return null
  const worktrees: Record<string, InstanceView> = {}
  const places: Record<string, Place> = {}
  let shared: InstanceView | null = null
  for (const raw of ls.instances.filter(isRecord)) {
    if (raw.kind === 'shared') shared ??= instanceOf(raw)
    else if (raw.kind === 'worktree' && typeof raw.id === 'string') {
      worktrees[raw.id] = instanceOf(raw)
      const path = typeof raw.worktreePath === 'string' ? raw.worktreePath.trim() : ''
      if (path.startsWith('/')) places[raw.id] = { path: trimSlash(path), branch: typeof raw.branch === 'string' && raw.branch !== '' ? raw.branch : null }
    }
  }
  return { worktrees, shared, places }
}

/** A path without trailing slashes (`/` stays `/`). */
export const trimSlash = (path: string): string => (path.length > 1 ? path.replace(/\/+$/, '') || '/' : path)

/**
 * The id of the instance a worktree runs: the one whose `worktreePath` is the worktree's path
 * (both trimmed and resolved by the caller), else the one with the worktree id devtrees derives
 * from it. The id match covers a devtrees without `worktreePath`.
 */
export function matchId(ls: LsRead, worktreeId: string, path: string): string {
  const wanted = trimSlash(path.trim())
  const byPath = Object.keys(ls.places).find((id) => ls.places[id].path === wanted)
  return byPath ?? worktreeId
}

/** A running instance no Orca workspace matched: an agent's worktree, or any other checkout. */
export interface Unlisted {
  id: string
  path: string
  branch: string | null
  instance: InstanceView
}

/**
 * The instances that run (up, partial or unknown) whose id is not in `matched`. Only instances
 * with a `worktreePath`: without it there is no path to act in.
 */
export function unlistedOf(ls: LsRead, matched: Set<string>): Unlisted[] {
  return Object.keys(ls.places)
    .filter((id) => !matched.has(id) && ls.worktrees[id] !== undefined && ls.worktrees[id].status !== 'down')
    .map((id) => ({ id, path: ls.places[id].path, branch: ls.places[id].branch, instance: ls.worktrees[id] }))
}

/** `agent` for a Claude Code subagent worktree (`<repo>/.claude/worktrees/...`), else `other`. */
export const unlistedTag = (path: string): 'agent' | 'other' => (path.includes('/.claude/worktrees/') ? 'agent' : 'other')

/** What an unlisted stack is called: its branch, else its worktree's folder name. */
export const unlistedName = (u: { path: string; branch: string | null }): string =>
  u.branch ?? (u.path.split('/').filter(Boolean).pop() ?? u.path)

/**
 * A repo's label: Orca's project name when it sends one (1.4.256 and newer), else the main
 * checkout's folder (`/x/app/.git` gives `app`), or a bare repo's name (`/x/app.git` gives `app`).
 */
export function repoLabel(repo: string, project: string | null): string {
  if (project !== null && project !== '') return project
  const baseName = (path: string) => path.split('/').filter(Boolean).pop() ?? path
  if (repo.endsWith('/.git')) return baseName(repo.slice(0, -'/.git'.length))
  return baseName(repo).replace(/\.git$/, '') || repo
}

/** One worktree's instance in an `ls` read; down when `ls` does not list it. */
export function stackOf(ls: LsRead, worktreeId: string): InstanceView {
  return ls.worktrees[worktreeId] ?? { status: 'down', id: worktreeId, namespaces: [], services: [] }
}

/** The arguments of each stack action. */
export const args = {
  ls: ['ls', '--services', '--json'],
  up: (namespaces: string[] = []) => [
    'up',
    ...namespaces.flatMap((n) => ['-n', n]),
    '--no-attach',
    '--json'
  ],
  down: ['down', '--json'],
  restart: (service: string) => ['restart', service, '--json'],
  prune: ['prune', '--json']
}

/** Quotes a word for a POSIX shell; plain words are left as they are. */
export function shellQuote(word: string): string {
  if (/^[A-Za-z0-9_\/.:=@%+-]+$/.test(word)) return word
  return `'${word.replace(/'/g, `'\\''`)}'`
}

/**
 * The command and title of a terminal that attaches to an instance or follows its logs, such
 * as `devtrees logs -f web` titled `devtrees logs web (feature-x)`. With `cd`, the command first
 * moves there: for a stack whose worktree is not an Orca workspace, so its terminal opens in
 * another workspace of the repo.
 */
export function terminalCommand(
  executable: string,
  what: TerminalKind,
  options: { service: string | null; shared: boolean; where: string; cd?: string }
): { command: string; title: string } {
  const shared = options.shared ? ['--shared'] : []
  const words =
    what === 'attach'
      ? ['attach', ...shared]
      : ['logs', '-f', ...shared, ...(options.service === null ? ['--all'] : [options.service])]
  const run = [executable, ...words].map(shellQuote).join(' ')
  const command = options.cd === undefined ? run : `cd ${shellQuote(options.cd)} && ${run}`
  const shown = words.filter((w) => w !== '-f' && w !== '--all')
  return { command, title: `devtrees ${shown.join(' ')} (${options.where})` }
}

export interface StatusBarState {
  visible: boolean
  text: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip: string
}

const BUSY_WORDS = {
  up: 'starting',
  down: 'stopping',
  restart: 'restarting',
  'restart-service': 'restarting'
} as const

/** The focused row of a view, when focus named one row for certain. */
export function focusedRow(view: StackView): { row: RowView; repo: RepoView } | null {
  if (view.focusedId === null) return null
  for (const repo of view.repos) {
    const row = repo.rows.find((r) => r.workspace.id === view.focusedId)
    if (row) return { row, repo }
  }
  return null
}

/**
 * The status bar item for the focused row, such as `devtrees: up · web :41230`. Hidden when
 * focus does not name one row for certain.
 */
export function statusBarOf(view: StackView): StatusBarState {
  const hidden = { visible: false, text: 'devtrees', tone: 'neutral', tooltip: 'devtrees' } as const
  const focused = focusedRow(view)
  if (focused === null) return hidden
  const { row, repo } = focused
  if (view.kind === 'not-installed') {
    return { visible: true, text: 'devtrees: not found', tone: 'warning', tooltip: `${view.executable} was not found` }
  }
  if (view.kind === 'too-old') {
    return {
      visible: true,
      text: 'devtrees: upgrade',
      tone: 'warning',
      tooltip: `devtrees ${MIN_DEVTREES_VERSION} or newer is needed`
    }
  }
  if (row.busy !== null) {
    const what = row.busy.service === null ? '' : ` ${row.busy.service}`
    return { visible: true, text: `devtrees: ${BUSY_WORDS[row.busy.action]}${what}`, tone: 'accent', tooltip: 'devtrees is working' }
  }
  const stack = row.stack
  if (stack === null) {
    return { visible: true, text: 'devtrees: error', tone: 'danger', tooltip: repo.message ?? 'devtrees failed' }
  }
  const tooltip = `${row.workspace.name}: stack ${stack.id}. Press to toggle the Ports sidebar.`
  if (stack.status === 'down') return { visible: true, text: 'devtrees: down', tone: 'neutral', tooltip }
  if (stack.status === 'unknown') return { visible: true, text: 'devtrees: not answering', tone: 'warning', tooltip }
  if (stack.status === 'partial') {
    const dead = stack.services.filter((s) => s.state === 'dead').map((s) => s.name)
    return { visible: true, text: `devtrees: ${dead.length} dead · ${dead.join(', ')}`, tone: 'danger', tooltip }
  }
  const first = stack.services.find((s) => s.ports.length > 0)
  const port = first ? ` · ${first.name} :${first.ports[0].port}` : ''
  return { visible: true, text: `devtrees: up${port}`, tone: 'success', tooltip }
}
