// The services panel. Every read and action goes through the worker (src/worker.ts), which posts
// `stack.changed` after actions, on workspace changes and on its poll. An action names the line
// pressed; the focused worktree only decides what is drawn first.
//
// Three parts, top to bottom:
// - the focused worktree, always open: `<repo> · <branch>`, its actions, and one line per service
//   (its own, then the repo's shared ones);
// - a flat list of the other stacks that run, `<repo> · <name>` and a dot per service, then the
//   stacks that run in worktrees Orca does not list (a Claude Code subagent's: tagged `agent`,
//   else `other`), plus each running shared instance as `<repo> · shared`. A line opens in place
//   to show the same actions and services;
// - every other stopped worktree, folded into one muted "N stopped" line.
// Stopped stacks are muted everywhere: grey text, hollow dots, no bold.
import {
  atom,
  Box,
  Button,
  Callout,
  EmptyState,
  IconButton,
  Link,
  plugin,
  read,
  RelativeTime,
  Row,
  Separator,
  set,
  Skeleton,
  Stack,
  Text,
  update,
  type OrcaNode,
  type PanelContext
} from 'orca'
import { MIN_DEVTREES_VERSION } from './devtrees'
import type { InstanceView, RepoView, RowView, StackAction, StackView, TerminalKind, UnlistedView } from './protocol'
import {
  instanceDot,
  layoutOf,
  nameOf,
  portLabels,
  rowDot,
  rowNote,
  serviceDot,
  serviceLines,
  type Dot,
  type ListEntry,
  type Placed,
  type ServiceLine
} from './view'

const view = atom<StackView | null>(null)
/** Why the last press did not start, or why the worker failed to answer. */
const notice = atom<string | null>(null)
/**
 * Lines the person opened, by workspace id, `instance:<id>`, `shared:<repo key>` or `stopped`. Keyed, so it
 * survives a hot reload. Every line starts closed; the focused worktree is always open.
 */
const expanded = atom<Record<string, boolean>>('expanded', {})

async function load(refresh = false): Promise<void> {
  try {
    set(view, await plugin.request('stack.get', { refresh }))
    set(notice, null)
  } catch (error) {
    set(notice, (error as Error).message)
  }
}

/** What a button acts on: an Orca workspace, or an unlisted stack by its instance id. */
type Target = { workspaceId: string } | { instanceId: string }

async function start(target: Target, action: StackAction, service?: string): Promise<void> {
  try {
    const input = service ? { ...target, action, service } : { ...target, action }
    const answer = await plugin.request('stack.action', input)
    set(notice, answer.started ? null : answer.reason)
  } catch (error) {
    set(notice, (error as Error).message)
  }
}

async function openTerminal(target: Target, what: TerminalKind, options: { service?: string; shared?: boolean } = {}) {
  try {
    const answer = await plugin.request('terminal.open', { ...target, what, ...options })
    set(notice, answer.started ? null : answer.reason)
  } catch (error) {
    set(notice, (error as Error).message)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('stack.changed', (next) => set(view, next)))
  void load()
}

const BUSY_TEXT = { up: 'Starting', down: 'Stopping', restart: 'Restarting', 'restart-service': 'Restarting' } as const

const isOpen = (key: string) => read(expanded)[key] ?? false
const toggle = (key: string) => update(expanded, (prev) => ({ ...prev, [key]: !(prev[key] ?? false) }))

/** A filled dot in its tone; a stopped one is hollow and grey. */
function dot(tone: Dot, key?: string) {
  return tone === 'neutral' ? (
    <Text size="xs" muted key={key}>
      ○
    </Text>
  ) : (
    <Text size="xs" tone={tone} key={key}>
      ●
    </Text>
  )
}

/** Keeps its width when space runs out: a dot, a tag, buttons. */
function fixed(key: string, child: OrcaNode) {
  return (
    <Box key={key} shrink={false}>
      {child}
    </Box>
  )
}

/** Gives up width first, so the text in it truncates instead of wrapping. */
function squeezable(key: string, child: OrcaNode, grow = false) {
  return (
    <Box key={key} shrink grow={grow} minWidth={0}>
      {child}
    </Box>
  )
}

/**
 * `<repo> · <name>`, the repo part muted; all muted, and never bold, when stopped. Both parts
 * truncate when space runs out, the repo part at 120px at most, so the name stays readable.
 */
function title(repo: string, name: string, options: { stopped: boolean; strong?: boolean }, key = 'title') {
  const weight = options.strong && !options.stopped ? 'semibold' : 'regular'
  return (
    <Box direction="row" align="center" gap="xs" shrink minWidth={0} key={key}>
      <Box key="repo" shrink minWidth={0} maxWidth={120}>
        <Text size="sm" muted truncate>
          {repo}
        </Text>
      </Box>
      {fixed(
        'dot',
        <Text size="sm" muted>
          ·
        </Text>
      )}
      {squeezable(
        'name',
        <Text size="sm" weight={weight} muted={options.stopped} truncate>
          {name}
        </Text>
      )}
    </Box>
  )
}

/** Where a service's buttons run, and whether it belongs to the shared instance. */
interface Owner {
  /** Where the commands run: the row's workspace, an unlisted stack, or for the shared instance one row of its repo. */
  target: Target
  /** Prefix of the buttons' keys: the line's key; `shared:<repo key>` for shared services. */
  key: string
  repoKey: string
}

/**
 * One service on two lines. First: a dot, the name (truncated, never broken), a `shared` tag and
 * the buttons at the right. Then, indented under the name, its ports, wrapping only between
 * `label :port` entries. No second line without ports.
 */
function serviceLine({ service, shared, placeholder }: ServiceLine, owner: Owner, showTag: boolean, disabled: boolean) {
  const key = shared ? `shared:${owner.repoKey}` : owner.key
  const stopped = placeholder || service.state !== 'active'
  const labels = portLabels(service.ports)
  const target = owner.target
  return (
    <Stack gap="none" key={`service:${key}:${service.name}`}>
      <Box direction="row" align="center" gap="xs" key="head">
        <Box direction="row" align="center" gap="xs" grow shrink minWidth={0} key="what">
          {fixed('dot', dot(serviceDot(service)))}
          {squeezable(
            'name',
            <Text size="sm" muted={stopped} truncate>
              {service.name}
            </Text>
          )}
          {showTag && shared
            ? fixed(
                'tag',
                <Text size="xs" muted>
                  shared
                </Text>
              )
            : null}
        </Box>
        <Box direction="row" align="center" shrink={false} key="buttons">
          {!shared && service.tier === 'isolated' ? (
            <IconButton
              key={`restart:${key}:${service.name}`}
              icon="refresh"
              label={`Restart ${service.name}`}
              tooltip={`Restart ${service.name}`}
              variant="ghost"
              size="xs"
              disabled={disabled || placeholder}
              onPress={() => start(target, 'restart-service', service.name)}
            />
          ) : null}
          <IconButton
            key={`logs:${key}:${service.name}`}
            icon="file-text"
            label={`Logs ${service.name}`}
            tooltip={`Follow the logs of ${service.name}`}
            variant="ghost"
            size="xs"
            disabled={placeholder}
            onPress={() => openTerminal(target, 'logs', { service: service.name, shared })}
          />
          <IconButton
            key={`attach:${key}:${service.name}`}
            icon="terminal"
            label={`Attach ${service.name}`}
            tooltip={shared ? 'Open the shared instance in process-compose' : 'Open this stack in process-compose'}
            variant="ghost"
            size="xs"
            disabled={placeholder}
            onPress={() => openTerminal(target, 'attach', { shared })}
          />
        </Box>
      </Box>
      {labels.length === 0 ? null : (
        <Box direction="row" wrap gap="xs" paddingX="md" key="ports">
          {labels.map((p) =>
            fixed(
              p.name,
              <Text size="xs" muted>
                {labels.length === 1 ? '' : `${p.label} `}
                <Link href={`http://localhost:${p.port}`}>{`:${p.port}`}</Link>
              </Text>
            )
          )}
        </Box>
      )}
    </Stack>
  )
}

function services(lines: ServiceLine[], owner: Owner, showTag: boolean, disabled: boolean, emptyText: string) {
  if (lines.length === 0) {
    return (
      <Text muted size="xs" key={`services:${owner.key}`}>
        {emptyText}
      </Text>
    )
  }
  return (
    <Stack gap="none" key={`services:${owner.key}`}>
      {lines.map((l) => serviceLine(l, owner, showTag, disabled))}
    </Stack>
  )
}

/**
 * Up, Down and Restart, then the logs of every service and Attach. Up is the one left when
 * stopped. An unlisted stack has no Up: it runs, or it is not listed.
 */
function actions(key: string, target: Target, line: Pick<RowView, 'stack' | 'busy'>, withUp: boolean) {
  const busy = line.busy !== null
  const down = line.stack?.status === 'down'
  const unreadable = line.stack === null
  return (
    <Row gap="none" align="center" key={`actions:${key}`}>
      {withUp ? (
        <Button key={`up:${key}`} icon="play" size="xs" variant="ghost" tone={down ? 'accent' : undefined} disabled={busy} onPress={() => start(target, 'up')}>
          Up
        </Button>
      ) : null}
      <Button key={`down:${key}`} icon="stop" size="xs" variant="ghost" disabled={busy || down} onPress={() => start(target, 'down')}>
        Down
      </Button>
      <IconButton
        key={`restart:${key}`}
        icon="refresh"
        label="Restart"
        tooltip="Restart the stack"
        size="xs"
        variant="ghost"
        disabled={busy || down}
        onPress={() => start(target, 'restart')}
      />
      <IconButton
        key={`logs:${key}`}
        icon="file-text"
        label="Logs all"
        tooltip="Follow the logs of every service"
        size="xs"
        variant="ghost"
        disabled={unreadable || down}
        onPress={() => openTerminal(target, 'logs')}
      />
      <IconButton
        key={`attach:${key}`}
        icon="terminal"
        label="Attach"
        tooltip="Open the process-compose TUI"
        size="xs"
        variant="ghost"
        disabled={unreadable || down}
        onPress={() => openTerminal(target, 'attach')}
      />
    </Row>
  )
}

/** The running action and the last failure of a line. */
function progress(key: string, line: Pick<RowView, 'busy' | 'lastError'>) {
  return [
    line.busy === null ? null : (
      <Text size="xs" tone="accent" key={`busy:${key}`}>
        {BUSY_TEXT[line.busy.action]}
        {line.busy.service === null ? '' : ` ${line.busy.service}`}, since <RelativeTime at={line.busy.since} />
      </Text>
    ),
    line.lastError === null ? null : (
      <Callout tone="danger" title={`${line.lastError.action} failed: ${line.lastError.code}`} key={`error:${key}`}>
        <Text size="xs">{line.lastError.message}</Text>
      </Callout>
    )
  ]
}

/** What is going on in a worktree: the action running, the last failure, and its services. */
function details({ repo, row }: Placed, withShared: boolean) {
  const id = row.workspace.id
  const lines = serviceLines(repo, row, withShared)
  return [
    ...progress(id, row),
    row.stack === null ? (
      <Text muted size="xs" key={`services:${id}`}>
        Could not read this stack.
      </Text>
    ) : (
      services(lines, { target: { workspaceId: id }, key: id, repoKey: repo.key }, withShared, row.busy !== null, row.stack.status === 'down' ? 'Not running.' : 'No services reported.')
    )
  ]
}

const stoppedRow = (row: RowView) => rowDot(row) === 'neutral'

/** A short note after a line's name, such as `starting` or `up failed`. */
function note(row: Pick<RowView, 'stack' | 'busy' | 'lastError'>) {
  const text = rowNote(row)
  if (text === null) return null
  const failed = row.lastError !== null || row.stack === null
  return failed ? (
    <Text size="xs" tone="danger" truncate key="note">
      {text}
    </Text>
  ) : (
    <Text size="xs" muted truncate key="note">
      {text}
    </Text>
  )
}

/** The focused worktree: its title (truncated when long), its actions, then its services. Always open. */
function focusedSection(placed: Placed) {
  const { repo, row } = placed
  const id = row.workspace.id
  return (
    <Stack gap="xs" key={`focused:${id}`}>
      <Box direction="row" align="center" gap="xs" key={`line:${id}`}>
        {title(repo.label, nameOf(row), { stopped: stoppedRow(row), strong: true })}
        {note(row) === null ? null : fixed('note', note(row))}
      </Box>
      {actions(id, { workspaceId: id }, row, true)}
      {details(placed, true)}
    </Stack>
  )
}

/** One closed-or-open line: a dot, `<repo> · <name>`, what follows, and a chevron at the right. */
function line(key: string, label: string, head: OrcaNode, open: boolean) {
  return (
    <Box direction="row" align="center" gap="xs" key={`line:${key}`}>
      <Box direction="row" align="center" gap="xs" grow shrink minWidth={0} key="head">
        {head}
      </Box>
      {fixed(
        'chevron',
        <IconButton
          key={`row:${key}`}
          icon={open ? 'expand' : 'next'}
          label={`${open ? 'Close' : 'Open'} ${label}`}
          variant="ghost"
          size="xs"
          onPress={() => toggle(key)}
        />
      )}
    </Box>
  )
}

function rowEntry(placed: Placed) {
  const { repo, row } = placed
  const id = row.workspace.id
  const open = isOpen(id)
  const stopped = stoppedRow(row)
  const dots = serviceLines(repo, row, false).map((l) => serviceDot(l.service))
  return (
    <Stack gap="xs" key={`entry:${id}`}>
      {line(
        id,
        `${repo.label} · ${nameOf(row)}`,
        [
          fixed('dot', dot(rowDot(row))),
          title(repo.label, nameOf(row), { stopped }),
          stopped || dots.length === 0 ? null : fixed('dots', <Text size="xs">{dots.map((d, i) => dot(d, String(i)))}</Text>),
          note(row) === null ? null : fixed('note', note(row))
        ],
        open
      )}
      {open ? (
        <Stack gap="xs" key={`open:${id}`}>
          <Row key={`bar:${id}`}>
            {actions(id, { workspaceId: id }, row, true)}
          </Row>
          {details(placed, false)}
        </Stack>
      ) : null}
    </Stack>
  )
}

/** A muted tag after a line's name, such as `agent`. */
function tag(text: string) {
  return fixed(
    'tag',
    <Text size="xs" muted>
      {text}
    </Text>
  )
}

/**
 * A running stack whose worktree is not an Orca workspace: `<repo> · <name>`, an `agent` or
 * `other` tag, a dot per service. It opens to Down, Restart, Logs and Attach (no Up), and its
 * isolated services. Its commands name it by instance id; the worker finds its path.
 */
function unlistedEntry(repo: RepoView, item: UnlistedView) {
  const key = `instance:${item.instanceId}`
  const target: Target = { instanceId: item.instanceId }
  const open = isOpen(key)
  const lines = item.stack.services.filter((s) => s.tier === 'isolated').map((s): ServiceLine => ({ service: s, shared: false, placeholder: false }))
  return (
    <Stack gap="xs" key={`entry:${key}`}>
      {line(
        key,
        `${repo.label} · ${item.name}`,
        [
          fixed('dot', dot(rowDot(item))),
          title(repo.label, item.name, { stopped: false }),
          tag(item.tag),
          lines.length === 0 ? null : fixed('dots', <Text size="xs">{lines.map((l, i) => dot(serviceDot(l.service), String(i)))}</Text>),
          note(item) === null ? null : fixed('note', note(item))
        ],
        open
      )}
      {open ? (
        <Stack gap="xs" key={`open:${key}`}>
          <Row key={`bar:${key}`}>{actions(key, target, item, false)}</Row>
          {progress(key, item)}
          {services(lines, { target, key, repoKey: repo.key }, false, item.busy !== null, 'No services reported.')}
        </Stack>
      ) : null}
    </Stack>
  )
}

/** A repo's running shared instance, `<repo> · shared`. Its commands run in one of the repo's worktrees. */
function sharedEntry(repo: RepoView, instance: InstanceView) {
  const key = `shared:${repo.key}`
  const owner: Owner = { target: { workspaceId: repo.rows[0]?.workspace.id ?? '' }, key, repoKey: repo.key }
  const open = isOpen(key)
  const lines = instance.services.map((s): ServiceLine => ({ service: s, shared: true, placeholder: false }))
  return (
    <Stack gap="xs" key={`entry:${key}`}>
      {line(
        key,
        `${repo.label} · shared`,
        [
          fixed('dot', dot(instanceDot(instance))),
          title(repo.label, 'shared', { stopped: false }),
          fixed('dots', <Text size="xs">{lines.map((l, i) => dot(serviceDot(l.service), String(i)))}</Text>)
        ],
        open
      )}
      {open ? (
        <Stack gap="xs" key={`open:${key}`}>
          <Row key={`bar:${key}`}>
            <IconButton
              key={`attach:${key}`}
              icon="terminal"
              label="Attach"
              tooltip="Open the shared instance's process-compose TUI"
              size="xs"
              variant="ghost"
              onPress={() => openTerminal(owner.target, 'attach', { shared: true })}
            />
          </Row>
          {services(lines, owner, false, true, 'No services reported.')}
        </Stack>
      ) : null}
    </Stack>
  )
}

function entry(e: ListEntry) {
  if (e.kind === 'row') return rowEntry(e)
  if (e.kind === 'unlisted') return unlistedEntry(e.repo, e.item)
  return sharedEntry(e.repo, e.repo.shared as InstanceView)
}

/** Every stopped worktree that is not focused, in one dim line that opens to list them. */
function stoppedSection(stopped: Placed[]) {
  const open = isOpen('stopped')
  return (
    <Stack gap="xs" key="stopped">
      {line('stopped', `${stopped.length} stopped`, <Text size="sm" muted>{`${stopped.length} stopped`}</Text>, open)}
      {open ? (
        <Stack gap="xs" key="open:stopped">
          {stopped.map(rowEntry)}
        </Stack>
      ) : null}
    </Stack>
  )
}

function Problem({ v }: { v: StackView }) {
  if (v.kind === 'not-installed') {
    return (
      <EmptyState
        icon="warning"
        title="devtrees not found"
        description={`Could not run "${v.executable}". Install devtrees ${MIN_DEVTREES_VERSION} or newer, or set its path in the plugin settings.`}
      />
    )
  }
  return (
    <EmptyState
      icon="warning"
      title="devtrees is too old"
      description={`"${v.executable}" lacks ls --services. Upgrade to devtrees ${MIN_DEVTREES_VERSION} or newer.`}
    />
  )
}

function Stacks({ v }: { v: StackView }) {
  const { focused, running, stopped } = layoutOf(v)
  const failures = v.repos.filter((r) => r.kind === 'error')
  const below = running.length > 0 || stopped.length > 0
  return (
    <Stack gap="sm">
      {failures.map((r) => (
        <Text size="xs" tone="danger" key={`failed:${r.key}`}>
          {`${r.label}: devtrees failed: ${r.message ?? 'unknown error'}`}
        </Text>
      ))}
      {focused === null ? null : focusedSection(focused)}
      {focused !== null && below ? <Separator key="separator" /> : null}
      {running.length === 0 ? null : (
        <Stack gap="xs" key="running">
          {running.map(entry)}
        </Stack>
      )}
      {stopped.length === 0 ? null : stoppedSection(stopped)}
    </Stack>
  )
}

export default function Panel() {
  const v = read(view)
  const note = read(notice)
  if (v === null) {
    return note === null ? <Skeleton lines={3} label="Loading stacks" /> : <Callout tone="danger" title="No answer from the worker">{note}</Callout>
  }
  return (
    <Stack gap="sm">
      {note === null ? null : <Callout tone="warning">{note}</Callout>}
      {v.kind !== 'ok' ? (
        <Problem v={v} />
      ) : v.repos.length === 0 ? (
        <EmptyState icon="folder" title="No devtrees worktrees" description="No local worktree open in Orca has a devtrees.yaml." />
      ) : (
        <Stacks v={v} />
      )}
      <Row justify="between" align="center">
        <Text muted size="xs">
          {v.focusUnknown ? 'The orca CLI could not be run, so the focused worktree is not shown.' : ''}
        </Text>
        <IconButton icon="refresh" label="Refresh" tooltip="Refresh" variant="ghost" size="xs" onPress={() => load(true)} />
      </Row>
    </Stack>
  )
}
