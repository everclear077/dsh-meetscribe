import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const bundled = await build({
  absWorkingDir: root,
  entryPoints: ['src/client/dsh-integration.ts'],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  logLevel: 'silent',
})
const {
  MEETSCRIBE_SHORTCUT_DEFAULTS,
  SIDEBAR_OPEN_FAILED,
  SIDEBAR_SESSION_REQUIRED,
  WORKSPACE_REQUIRED,
  handoffToConversation,
  openMeetingSidebar,
  shortcutHint,
  sidebarTabDefinition,
} = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`)

const normalize = (binding, platform) => {
  const modifiers = [...new Set(binding.modifiers.map((modifier) => modifier === 'primary'
    ? platform === 'macos' ? 'meta' : 'control'
    : modifier))].sort()
  return { code: binding.code, modifiers }
}
const key = (binding, platform) => `${normalize(binding, platform).modifiers.join('+')}+${binding.code}`

// Mirror of DSH 0.3 client-shortcuts isWebBindingAllowed().
const WEB_UNIVERSAL = [
  { code: 'Slash', modifiers: ['primary'] },
  { code: 'Comma', modifiers: ['primary', 'shift'] },
  { code: 'Period', modifiers: ['primary', 'shift'] },
]
function isWebBindingAllowed(binding, platform) {
  const normalized = normalize(binding, platform)
  if (platform === 'windows' || platform === 'macos') {
    if (normalized.modifiers.length >= 3) return true
    const primary = platform === 'macos' ? 'meta' : 'control'
    if (normalized.modifiers.length === 1
      && ((['Comma', 'Backslash'].includes(normalized.code) && normalized.modifiers[0] === primary)
        || (normalized.code === 'Backquote' && normalized.modifiers[0] === 'control'))) return true
    if (normalized.modifiers.length === 2 && normalized.modifiers.includes(primary)
      && (normalized.modifiers.includes('alt') || normalized.modifiers.includes('shift'))) return true
  }
  return WEB_UNIVERSAL.some((candidate) => key(candidate, platform) === key(normalized, platform))
}
// Built-in web defaults present in DSH 0.3 (shortcut reference, settings,
// layout, sidebars, workspace, and conversation panels).
const BUILT_IN_WEB = [
  { code: 'Slash', modifiers: ['primary'] },
  { code: 'Comma', modifiers: ['primary', 'alt'] },
  { code: 'Backquote', modifiers: ['control'] },
  { code: 'KeyB', modifiers: ['primary', 'alt'] },
  { code: 'KeyB', modifiers: ['primary', 'shift'] },
  { code: 'KeyT', modifiers: ['primary', 'alt'] },
  { code: 'KeyP', modifiers: ['primary', 'alt'] },
  { code: 'KeyN', modifiers: ['primary', 'alt'] },
  { code: 'KeyK', modifiers: ['primary', 'alt'] },
  { code: 'KeyO', modifiers: ['primary', 'alt'] },
  { code: 'KeyG', modifiers: ['primary', 'alt'] },
  { code: 'KeyU', modifiers: ['primary', 'shift'] },
]

test('shortcut defaults are valid and conflict-free on DSH 0.3 desktop and web profiles', () => {
  assert.deepEqual(MEETSCRIBE_SHORTCUT_DEFAULTS['desktop:windows'], { code: 'KeyE', modifiers: ['primary'] })
  assert.deepEqual(MEETSCRIBE_SHORTCUT_DEFAULTS['desktop:macos'], { code: 'KeyE', modifiers: ['control'] })
  assert.deepEqual(MEETSCRIBE_SHORTCUT_DEFAULTS['desktop:linux'], { code: 'KeyE', modifiers: ['primary'] })
  for (const platform of ['windows', 'macos', 'linux']) {
    const binding = MEETSCRIBE_SHORTCUT_DEFAULTS[`web:${platform}`]
    assert.deepEqual(binding, { code: 'Comma', modifiers: ['primary', 'shift'] }, `web:${platform} default`)
    assert.equal(isWebBindingAllowed(binding, platform), true, `DSH 0.3 web allowlist must admit web:${platform}`)
    for (const builtIn of BUILT_IN_WEB) {
      assert.notEqual(key(binding, platform), key(builtIn, platform), `web:${platform} must not collide with built-in ${builtIn.code}`)
    }
  }
  assert.equal(shortcutHint('desktop', 'windows'), 'Ctrl+E')
  assert.equal(shortcutHint('desktop', 'macos'), 'Ctrl+E')
  assert.equal(shortcutHint('web', 'windows'), 'Ctrl+Shift+,')
  assert.equal(shortcutHint('web', 'macos'), '⌘⇧,')
  assert.equal(shortcutHint(undefined, undefined), 'Ctrl+E')
})

test('sidebar tab definition exposes a guide entry that opens the MeetScribe panel', () => {
  const definition = sidebarTabDefinition()
  assert.equal(definition.id, 'dsh-meetscribe')
  assert.equal(definition.kind, 'meetscribe')
  assert.equal(definition.keepMounted, true)
  assert.equal(definition.title(''), '会议记录')
  assert.equal(definition.guide.length, 1)
  const [entry] = definition.guide
  assert.equal(entry.id, 'meetscribe')
  assert.equal(typeof entry.order, 'number')
  assert.equal(entry.title(), '会议记录')
  assert.match(entry.description(), /右侧栏/)
})

test('opening the sidebar panel requires an on-screen conversation session', () => {
  let opened = false
  let tabKind = ''
  const sidebar = {
    mounted: { getSnapshot: () => undefined },
    openTab(kind) { tabKind = kind; opened = true },
  }
  assert.throws(() => openMeetingSidebar(sidebar, () => { throw new Error('must not run') }), (error) => {
    assert.equal(error.message, SIDEBAR_SESSION_REQUIRED)
    return true
  })
  assert.equal(tabKind, '')
  assert.equal(opened, false)

  // Session mounted: openTab receives our registered kind and the caller can
  // close the floating overlay afterwards.
  let closed = false
  const live = {
    mounted: { getSnapshot: () => 'session-1' },
    openTab(kind) { tabKind = kind },
  }
  openMeetingSidebar(live, () => { closed = true })
  assert.equal(tabKind, 'meetscribe')
  assert.equal(closed, true)

  // Older hosts without `mounted`: openTab's own error is translated.
  const legacy = { openTab() { throw new Error('sidebarRight: no session surface is mounted') } }
  assert.throws(() => openMeetingSidebar(legacy, () => {}), (error) => error.message === SIDEBAR_SESSION_REQUIRED)

  assert.throws(() => openMeetingSidebar({ openTab() { throw new Error('internal private detail') } }, () => {}), (error) => {
    assert.equal(error.message, SIDEBAR_OPEN_FAILED)
    return true
  })
  assert.throws(() => openMeetingSidebar({
    mounted: { getSnapshot() { throw new Error('state unavailable') } },
    openTab() {},
  }, () => {}), (error) => error.message === SIDEBAR_OPEN_FAILED)
})

function handoffFixture({ workspaces, sessions } = {}) {
  const calls = []
  return {
    calls,
    deps: {
      workspaces,
      sessions,
      timeoutMs: 120,
      startSession(workspaceId, options) { calls.push({ workspaceId, options }) },
    },
  }
}

test('conversation handoff keeps the DSH 0.2 behavior when no workspaces service exists', async () => {
  const fixture = handoffFixture()
  await handoffToConversation(fixture.deps, '合成会议提示词')
  assert.deepEqual(fixture.calls, [{ workspaceId: undefined, options: { prompt: '合成会议提示词', whenDraftExists: 'append' } }])
})

test('conversation handoff waits for ready workspaces and lets DSH choose the current/recent workspace', async () => {
  let phase = 'pending'
  let initialized = 0
  const workspaces = {
    list: { getSnapshot: () => ({ phase, items: [{ workspaceId: 'w1' }] }) },
    async initializeDefault() { initialized += 1; return { workspaceId: 'unexpected' } },
  }
  const sessions = { list: { getSnapshot: () => ({ phase: 'ready' }) } }
  const fixture = handoffFixture({ workspaces, sessions })
  setTimeout(() => { phase = 'ready' }, 15)
  await handoffToConversation(fixture.deps, '提示词')
  assert.equal(initialized, 0)
  assert.deepEqual(fixture.calls, [{ workspaceId: undefined, options: { prompt: '提示词', whenDraftExists: 'append' } }])
})

test('conversation handoff initializes the default workspace on a first-run DSH 0.3 install', async () => {
  let items = []
  let initialized = 0
  const workspaces = {
    list: { getSnapshot: () => ({ phase: 'ready', items }) },
    async initializeDefault() {
      initialized += 1
      items = [{ workspaceId: 'default-workspace' }]
      return { workspaceId: 'default-workspace' }
    },
  }
  const fixture = handoffFixture({ workspaces, sessions: { list: { getSnapshot: () => ({ phase: 'ready' }) } } })
  await handoffToConversation(fixture.deps, '首次使用提示词')
  assert.equal(initialized, 1)
  assert.deepEqual(fixture.calls, [{ workspaceId: 'default-workspace', options: { prompt: '首次使用提示词', whenDraftExists: 'append' } }])
})

test('conversation handoff never drops the prompt when no Workspace can be prepared', async () => {
  const empty = handoffFixture({
    workspaces: {
      list: { getSnapshot: () => ({ phase: 'ready', items: [] }) },
      async initializeDefault() { return undefined },
    },
  })
  await assert.rejects(handoffToConversation(empty.deps, '提示词'), (error) => {
    assert.equal(error.message, WORKSPACE_REQUIRED)
    return true
  })
  assert.deepEqual(empty.calls, [])

  const failed = handoffFixture({
    workspaces: {
      list: { getSnapshot: () => ({ phase: 'ready', items: [] }) },
      async initializeDefault() { throw new Error('host RPC secret /private/path') },
    },
  })
  await assert.rejects(handoffToConversation(failed.deps, '提示词'), (error) => {
    assert.match(error.message, /无法初始化 DSH 默认工作区/)
    assert.doesNotMatch(error.message, /secret|private/)
    return true
  })
  assert.deepEqual(failed.calls, [])

  const missingInit = handoffFixture({
    workspaces: { list: { getSnapshot: () => ({ phase: 'ready', items: [] }) } },
  })
  await assert.rejects(handoffToConversation(missingInit.deps, '提示词'), /还没有可用的 DSH 工作区/)
  assert.deepEqual(missingInit.calls, [])
})

test('conversation handoff fails clearly when DSH workspace or session lists never become ready', async () => {
  const pendingWorkspaces = handoffFixture({
    workspaces: { list: { getSnapshot: () => ({ phase: 'pending', items: [] }) } },
  })
  await assert.rejects(handoffToConversation(pendingWorkspaces.deps, '提示词'), /工作区列表尚未准备完成/)
  assert.deepEqual(pendingWorkspaces.calls, [])

  const pendingSessions = handoffFixture({
    workspaces: { list: { getSnapshot: () => ({ phase: 'ready', items: [{ workspaceId: 'w1' }] }) } },
    sessions: { list: { getSnapshot: () => ({ phase: 'pending' }) } },
  })
  await assert.rejects(handoffToConversation(pendingSessions.deps, '提示词'), /会话列表尚未准备完成/)
  assert.deepEqual(pendingSessions.calls, [])

  const malformed = handoffFixture({ workspaces: {} })
  await assert.rejects(handoffToConversation(malformed.deps, '提示词'), /工作区服务不可用/)
  assert.deepEqual(malformed.calls, [])

  const controller = new AbortController()
  const aborted = {
    workspaces: { list: { getSnapshot: () => ({ phase: 'pending', items: [] }) } },
    timeoutMs: 5000,
    signal: controller.signal,
    startSession() { throw new Error('must not start') },
  }
  setTimeout(() => controller.abort(), 10)
  await assert.rejects(handoffToConversation(aborted, '提示词'), /已取消/)
})

test('conversation handoff waits for sessions before DSH resolves the recent workspace', async () => {
  let phase = 'pending'
  const fixture = handoffFixture({
    workspaces: { list: { getSnapshot: () => ({ phase: 'ready', items: [{ workspaceId: 'w1' }] }) } },
    sessions: { list: { getSnapshot: () => ({ phase }) } },
  })
  setTimeout(() => { phase = 'ready' }, 15)
  await handoffToConversation(fixture.deps, '提示词')
  assert.deepEqual(fixture.calls, [{ workspaceId: undefined, options: { prompt: '提示词', whenDraftExists: 'append' } }])
})