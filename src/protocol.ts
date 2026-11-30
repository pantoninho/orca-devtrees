// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
// Every field is plain JSON (null, never undefined): panel replies must be plain JSON.
export {}

/** One port a service declares, as `devtrees ls --json` reports it. */
export interface PortView {
  name: string
  port: number
}

/** One service row of a stack. */
export interface ServiceView {
  name: string
  /** process-compose's own status, such as `Running` or `Completed`. */
  status: string
  /** devtrees' reading of it: `active`, `dead` or `done`. */
  state: 'active' | 'dead' | 'done'
  health: 'ready' | 'not_ready' | 'unknown'
  tier: 'isolated' | 'shared'
  ports: PortView[]
}

/** One process-compose instance: a worktree's, or the shared one. */
export interface InstanceView {
  /** `up`: every service runs; `partial`: some are dead; `unknown`: the instance did not answer. */
  status: 'up' | 'partial' | 'down' | 'unknown'
  id: string
  namespaces: string[]
  services: ServiceView[]
}

export interface WorkspaceRef {
  id: string
  name: string
  path: string
  /** Without `refs/heads/`; null for a folder or a detached head. */
  branch: string | null
  /** The repository's display name, when Orca sends it (1.4.256 and newer). */
  project: string | null
}

export type StackAction = 'up' | 'down' | 'restart' | 'restart-service'

/** What a terminal opened from the panel runs. */
export type TerminalKind = 'attach' | 'logs'

export interface Busy {
  action: StackAction
  service: string | null
  since: number
}

export interface ActionError {
  action: StackAction
  code: string
  message: string
  at: number
}

/** One worktree with a devtrees.yaml: a row of the panel. */
export interface RowView {
  workspace: WorkspaceRef
  /** Its instance; null when its repo could not be read (see `RepoView.message`). */
  stack: InstanceView | null
  busy: Busy | null
  lastError: ActionError | null
}

/**
 * A running stack whose worktree is not an Orca workspace, such as a Claude Code subagent's
 * worktree under `<repo>/.claude/worktrees/`. Listed only while it runs; it has no Up.
 */
export interface UnlistedView {
  /** The devtrees instance id: what the panel sends back to act on it. */
  instanceId: string
  /** Its branch, else its worktree's folder name. */
  name: string
  /** `agent`: under `/.claude/worktrees/`; `other`: anywhere else. */
  tag: 'agent' | 'other'
  stack: InstanceView
  busy: Busy | null
  lastError: ActionError | null
}

/** The rows of one repository, keyed by its git common dir. */
export interface RepoView {
  /** The git common dir; a worktree's own path when git could not name one. */
  key: string
  /** Orca's project name, else the main checkout's folder name. */
  label: string
  /** `error`: `devtrees ls` failed in this repo; `message` says why. */
  kind: 'ok' | 'error'
  message: string | null
  rows: RowView[]
  /**
   * Running stacks of this repo whose worktree is not an Orca workspace. Empty with a devtrees
   * that does not report `worktreePath`.
   */
  unlisted: UnlistedView[]
  /** The repo's shared instance; null when it is not running or could not be read. */
  shared: InstanceView | null
}

export interface StackView {
  /**
   * `ok`: `repos` holds every local worktree with a devtrees.yaml; empty when there is none.
   * `not-installed`: the devtrees executable was not found. `too-old`: it lacks `ls --services`.
   */
  kind: 'ok' | 'not-installed' | 'too-old'
  repos: RepoView[]
  /**
   * The workspace id of the focused row, only when Orca's context names one worktree for
   * certain. Used to highlight it, never to choose where an action runs.
   */
  focusedId: string | null
  /** The orca CLI could not be run, and focus did not resolve without it. */
  focusUnknown: boolean
  /** The executable the worker runs, from the plugin settings. */
  executable: string
}

declare module 'orca' {
  interface PluginRequests {
    /** Every row and its stack, read fresh. */
    'stack.get': { input: { refresh?: boolean }; output: StackView }
    /**
     * Starts an action in the background; `stack.changed` reports its progress and result.
     * Its target is exactly one of: `workspaceId`, an Orca workspace, run in its path; or
     * `instanceId`, an unlisted stack (`UnlistedView`), run in the path the worker's last
     * `devtrees ls` gave for it. An unlisted stack takes no `up`.
     */
    'stack.action': {
      input: { workspaceId?: string; instanceId?: string; action: StackAction; service?: string }
      output: { started: boolean; reason: string | null }
    }
    /**
     * Opens an Orca terminal running `devtrees attach` or `devtrees logs`, for the target's
     * instance, or with `shared` (workspaces only), for its repo's shared one. The target is
     * `workspaceId` or `instanceId`, as for `stack.action`; an unlisted stack's terminal opens in
     * its repo's main Orca workspace and `cd`s to its path first. `service` picks one service's
     * logs; without it, logs are for every service.
     */
    'terminal.open': {
      input: { workspaceId?: string; instanceId?: string; what: TerminalKind; service?: string; shared?: boolean }
      output: { started: boolean; reason: string | null }
    }
  }
  interface PluginPanelEvents {
    'stack.changed': StackView
  }
}
