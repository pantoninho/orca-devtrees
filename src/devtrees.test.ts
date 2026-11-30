import { assert, test } from 'orca/testing'
import {
  failureOf,
  matchId,
  readLs,
  repoLabel,
  shellQuote,
  stackOf,
  terminalCommand,
  unlistedName,
  unlistedOf,
  unlistedTag,
  worktreeIdOf
} from './devtrees'
import { idOf, lsRepo, sha256 } from './fake-runner'

test('derives the worktree id the way devtrees does', () => {
  // Printed by `devtrees env --json` (DEVTREES_WORKTREE_ID) for this path, devtrees 0.6.0.
  const path = '/Users/pantoninho/dev/self/devtrees/.claude/worktrees/agent-a7f162ef44aec842d/.claude/worktrees/fixture'
  assert.equal(worktreeIdOf(path, sha256), 'fixture-d35e730d')
  assert.equal(worktreeIdOf(`${path}/`, sha256), 'fixture-d35e730d')
  assert.match(worktreeIdOf('/x/Feature.X', sha256), /^feature-x-[0-9a-f]{8}$/)
  assert.match(worktreeIdOf('/x/__', sha256), /^wt-[0-9a-f]{8}$/)
})

test('reads a stack that is not listed as down', () => {
  const ls = readLs('{"ls":{"instances":[],"shared_ports":{}}}')
  assert.deepEqual(ls, { worktrees: {}, shared: null, places: {} })
  assert.deepEqual(stackOf(ls!, 'a-1'), { status: 'down', id: 'a-1', namespaces: [], services: [] })
  assert.equal(readLs('not json'), null)
})

test('one ls gives every worktree instance of the repo, by worktree id', () => {
  const ls = readLs(JSON.stringify(lsRepo(['/w/app/main', '/w/app/feature-x'])))!
  assert.deepEqual(Object.keys(ls.worktrees).sort(), [idOf('/w/app/feature-x'), idOf('/w/app/main')].sort())
  assert.equal(stackOf(ls, idOf('/w/app/main')).status, 'up')
  assert.equal(stackOf(ls, idOf('/w/app/other')).status, 'down')
  assert.equal(ls.shared?.id, 'shared')
})

test('labels a repo with its Orca project, else its main checkout or bare repo name', () => {
  assert.equal(repoLabel('/w/app/.git', 'App'), 'App')
  assert.equal(repoLabel('/w/app/.git', null), 'app')
  assert.equal(repoLabel('/w/app/.git', ''), 'app')
  assert.equal(repoLabel('/w/bare/app.git', null), 'app')
  assert.equal(repoLabel('/w/loose', null), 'loose')
})

test('quotes words for the shell', () => {
  assert.equal(shellQuote('web'), 'web')
  assert.equal(shellQuote('/opt/bin/devtrees'), '/opt/bin/devtrees')
  assert.equal(shellQuote('a b'), `'a b'`)
  assert.equal(shellQuote(`it's`), `'it'\\''s'`)
  assert.equal(shellQuote(''), `''`)
  assert.equal(shellQuote('$HOME;x'), `'$HOME;x'`)
})

test('reads an unresponsive instance as unknown', () => {
  const doc = { ls: { instances: [{ id: 'a-1', kind: 'worktree', status: 'running', services_read: 'unresponsive', services: [] }] } }
  assert.equal(stackOf(readLs(JSON.stringify(doc))!, 'a-1').status, 'unknown')
})

test('classifies failures', () => {
  assert.deepEqual(failureOf({ code: null, stdout: '', stderr: '', notFound: true }), { kind: 'not-installed' })
  assert.deepEqual(
    failureOf({ code: 1, stdout: 'Unknown Syntax Error: Unsupported option name ("--services").', stderr: '', notFound: false }),
    { kind: 'too-old' }
  )
  assert.deepEqual(failureOf({ code: 1, stdout: '', stderr: 'devtrees: boom\nmore', notFound: false }), {
    kind: 'error',
    code: 'UNKNOWN',
    message: 'boom'
  })
})

test('builds the Attach and Logs commands as plain words, one space apart', () => {
  // Orca types `command` into the login shell. Plain words need no quoting, so attach and logs
  // reach the shell in the same shape.
  const at = (what: 'attach' | 'logs', service: string | null, shared: boolean) =>
    terminalCommand('devtrees', what, { service, shared, where: 'feature-x' })
  assert.deepEqual(at('attach', null, false), { command: 'devtrees attach', title: 'devtrees attach (feature-x)' })
  assert.deepEqual(at('attach', null, true), { command: 'devtrees attach --shared', title: 'devtrees attach --shared (feature-x)' })
  assert.deepEqual(at('logs', null, false), { command: 'devtrees logs -f --all', title: 'devtrees logs (feature-x)' })
  assert.deepEqual(at('logs', 'web', false), { command: 'devtrees logs -f web', title: 'devtrees logs web (feature-x)' })
  assert.deepEqual(at('logs', 'cache', true), { command: 'devtrees logs -f --shared cache', title: 'devtrees logs --shared cache (feature-x)' })
  for (const what of ['attach', 'logs'] as const) {
    const { command } = at(what, null, false)
    assert.equal(/['"\\$`;]|\s{2}|^\s|\s$/.test(command), false, command)
  }
  // A path with spaces, or an odd service name, is quoted as one word.
  assert.equal(terminalCommand('/opt/my tools/devtrees', 'logs', { service: "it's", shared: false, where: 'x' }).command, `'/opt/my tools/devtrees' logs -f 'it'\\''s'`)
})

test('reads worktreePath and branch when devtrees reports them, and nothing without', () => {
  const doc = (place: Record<string, unknown>) =>
    JSON.stringify({ ls: { instances: [{ id: 'a-1', kind: 'worktree', status: 'running', services_read: 'ok', services: [], ...place }] } })
  assert.deepEqual(readLs(doc({ worktreePath: '/w/app/.claude/worktrees/agent-1/', branch: 'wt-agent-1' }))!.places, {
    'a-1': { path: '/w/app/.claude/worktrees/agent-1', branch: 'wt-agent-1' }
  })
  assert.deepEqual(readLs(doc({ worktreePath: '/w/x', branch: null }))!.places, { 'a-1': { path: '/w/x', branch: null } })
  // Old devtrees, or a path that is not absolute: no place.
  assert.deepEqual(readLs(doc({}))!.places, {})
  assert.deepEqual(readLs(doc({ worktreePath: 'relative/x' }))!.places, {})
})

test('matches a worktree by its trimmed path, else by its derived id', () => {
  const ls = readLs(JSON.stringify(lsRepo(['/w/app/main', '/w/app/feat'], { branches: new Map() })))!
  assert.equal(matchId(ls, 'whatever-1', '/w/app/feat/'), idOf('/w/app/feat'))
  assert.equal(matchId(ls, 'whatever-1', ' /w/app/feat '), idOf('/w/app/feat'))
  assert.equal(matchId(ls, 'whatever-1', '/w/app/nope'), 'whatever-1')
  // Without places, only the id.
  const old = readLs(JSON.stringify(lsRepo(['/w/app/main'])))!
  assert.equal(matchId(old, idOf('/w/app/main'), '/w/app/main'), idOf('/w/app/main'))
  assert.equal(matchId(old, 'whatever-1', '/w/app/main'), 'whatever-1')
})

test('unlisted: running instances no row matched, with a path, named and tagged', () => {
  const agent = '/w/app/.claude/worktrees/agent-1'
  const paths = ['/w/app', agent, '/w/elsewhere/spike']
  const ls = readLs(JSON.stringify(lsRepo(paths, { branches: new Map([[agent, 'wt-agent-1']]) })))!
  ls.worktrees[idOf('/w/elsewhere/spike')] = { ...ls.worktrees[idOf('/w/elsewhere/spike')], status: 'down' }
  // The matched row and the down instance are left out.
  assert.deepEqual(
    unlistedOf(ls, new Set([idOf('/w/app')])).map((u) => [u.id, u.path, u.branch, unlistedName(u), unlistedTag(u.path)]),
    [[idOf(agent), agent, 'wt-agent-1', 'wt-agent-1', 'agent']]
  )
  assert.equal(unlistedName({ path: '/w/elsewhere/spike', branch: null }), 'spike')
  assert.equal(unlistedTag('/w/elsewhere/spike'), 'other')
  // Old devtrees: no paths, so nothing is unlisted.
  assert.deepEqual(unlistedOf(readLs(JSON.stringify(lsRepo(paths)))!, new Set()), [])
})

test('a terminal command can cd to a stack path first', () => {
  const at = (cd: string) => terminalCommand('devtrees', 'logs', { service: 'web', shared: false, where: 'x', cd }).command
  assert.equal(at('/w/app/.claude/worktrees/agent-1'), 'cd /w/app/.claude/worktrees/agent-1 && devtrees logs -f web')
  assert.equal(at("/w/it's here"), `cd '/w/it'\\''s here' && devtrees logs -f web`)
})
