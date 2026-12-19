/** DSH version bridges kept free of React and DOM so the contracts can be unit-tested. */

export interface ShortcutBindingLike {
  readonly code: string
  readonly modifiers: readonly string[]
}

export const MEETSCRIBE_SHORTCUT_DEFAULTS = {
  'desktop:windows': { code: 'KeyE', modifiers: ['primary'] },
  'desktop:macos': { code: 'KeyE', modifiers: ['control'] },
  'desktop:linux': { code: 'KeyE', modifiers: ['primary'] },
  // DSH 0.3 validates Web defaults against the browser-safe allowlist and
  // reserves Mod+/ for the shortcut reference. Mod+Shift+, is admitted on all
  // three Web platforms and does not overlap the built-in defaults.
  'web:windows': { code: 'Comma', modifiers: ['primary', 'shift'] },
  'web:macos': { code: 'Comma', modifiers: ['primary', 'shift'] },
  'web:linux': { code: 'Comma', modifiers: ['primary', 'shift'] },
} as const satisfies Record<string, ShortcutBindingLike>

export function shortcutHint(runtime?: string, platform?: string): string {
  if (runtime === 'web') return platform === 'macos' ? '⌘⇧,' : 'Ctrl+Shift+,'
  return 'Ctrl+E'
}

export const MEETSCRIBE_TAB_ID = 'dsh-meetscribe'
export const MEETSCRIBE_TAB_KIND = 'meetscribe'

export interface SidebarTabDefinitionLike {
  readonly id: string
  readonly kind: string
  readonly title: (address: string) => string
  readonly keepMounted: boolean
  readonly guide: readonly {
    readonly id: string
    readonly order: number
    readonly title: () => string
    readonly description: () => string
  }[]
}

/** Register one page type plus its guide entry so the panel is reachable from DSH's right sidebar. */
export function sidebarTabDefinition(): SidebarTabDefinitionLike {
  return {
    id: MEETSCRIBE_TAB_ID,
    kind: MEETSCRIBE_TAB_KIND,
    title: () => '会议记录',
    keepMounted: true,
    guide: [{
      id: MEETSCRIBE_TAB_KIND,
      order: 10,
      title: () => '会议记录',
      description: () => '在右侧栏查看并控制 MeetScribe 实时记录',
    }],
  }
}

export const SIDEBAR_SESSION_REQUIRED = '请先在 DSH 中打开一个对话，再从右侧栏的“会议记录”入口打开会局面板'
export const SIDEBAR_OPEN_FAILED = '无法在右侧栏打开会议记录，请稍后重试'

export interface SidebarRightLike {
  openTab(kind: string): void
  readonly mounted?: { getSnapshot(): unknown }
}

/** Open this plugin's right-sidebar page or explain why the current view has no session surface. */
export function openMeetingSidebar(sidebar: SidebarRightLike, onOpened: () => void): void {
  if (sidebar.mounted) {
    let session: unknown
    try {
      session = sidebar.mounted.getSnapshot()
    } catch {
      throw new Error(SIDEBAR_OPEN_FAILED)
    }
    // DSH 0.3 only mounts a session surface inside an on-screen conversation;
    // openTab() throws there, and a global main panel (MeetScribe workspace)
    // has no session surface at all.
    if (session === undefined || session === null) throw new Error(SIDEBAR_SESSION_REQUIRED)
  }
  try {
    sidebar.openTab(MEETSCRIBE_TAB_KIND)
  } catch (error) {
    if (error instanceof Error && /no session surface is mounted/iu.test(error.message)) {
      throw new Error(SIDEBAR_SESSION_REQUIRED)
    }
    throw new Error(SIDEBAR_OPEN_FAILED)
  }
  onOpened()
}

export interface WorkspaceViewLike {
  readonly workspaceId: string
}

export interface WorkspaceListSnapshotLike {
  readonly phase?: string
  readonly state?: string
  readonly items?: readonly WorkspaceViewLike[]
}

export interface WorkspaceSourceLike {
  getSnapshot(): WorkspaceListSnapshotLike
}

export interface WorkspacesServiceLike {
  readonly list?: WorkspaceSourceLike
  initializeDefault?(signal?: AbortSignal): Promise<WorkspaceViewLike | undefined>
}

export interface SessionsServiceLike {
  readonly list?: { getSnapshot(): { readonly phase?: string } }
}

export interface DraftOptionsLike {
  readonly prompt: string
  readonly whenDraftExists: 'append'
}

export interface ConversationHandoffDeps {
  workspaces?: WorkspacesServiceLike
  sessions?: SessionsServiceLike
  startSession(workspaceId?: string, options?: DraftOptionsLike): void
  timeoutMs?: number
  signal?: AbortSignal
}

export const WORKSPACE_REQUIRED = '还没有可用的 DSH 工作区，请先在 DSH 中打开或创建一个工作区，再在对话中整理会议'

const sleep = (milliseconds: number): Promise<void> => new Promise((resolve) => {
  setTimeout(resolve, milliseconds)
})

async function waitUntil(check: () => boolean, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs)
  for (;;) {
    let ready = false
    try {
      ready = check()
    } catch {
      ready = false
    }
    if (ready) return true
    if (signal?.aborted) return false
    const remaining = deadline - Date.now()
    if (remaining <= 0) return false
    await sleep(Math.min(25, remaining))
  }
}

/**
 * Hand the prepared prompt to DSH's composer without losing it.
 *
 * DSH 0.2 has no `workspaces` service, so `startSession` owns workspace
 * selection. DSH 0.3 silently drops a draft when no Workspace target exists;
 * wait for the workspace/session lists, prepare DSH's default workspace for a
 * first-run install, or fail with a user-facing error while keeping the
 * floating window open.
 */
export async function handoffToConversation(deps: ConversationHandoffDeps, prompt: string): Promise<void> {
  const options: DraftOptionsLike = { prompt, whenDraftExists: 'append' }
  const workspaces = deps.workspaces
  if (!workspaces) {
    deps.startSession(undefined, options)
    return
  }
  const list = workspaces.list
  if (!list || typeof list.getSnapshot !== 'function') {
    throw new Error('当前 DSH 工作区服务不可用，请稍后重试')
  }
  const timeoutMs = deps.timeoutMs ?? 3000
  const workspaceReady = await waitUntil(() => list.getSnapshot().phase === 'ready', timeoutMs, deps.signal)
  if (deps.signal?.aborted) throw new Error('已取消在 DSH 对话中整理会议')
  if (!workspaceReady) throw new Error('DSH 工作区列表尚未准备完成，请稍后重试')

  const snapshot = list.getSnapshot()
  const items = Array.isArray(snapshot.items)
    ? snapshot.items.filter((item): item is WorkspaceViewLike => !!item && typeof item.workspaceId === 'string' && item.workspaceId.length > 0)
    : []
  if (items.length === 0) {
    if (typeof workspaces.initializeDefault !== 'function') throw new Error(WORKSPACE_REQUIRED)
    let prepared: WorkspaceViewLike | undefined
    try {
      prepared = await workspaces.initializeDefault(deps.signal)
    } catch {
      if (deps.signal?.aborted) throw new Error('已取消在 DSH 对话中整理会议')
      throw new Error('无法初始化 DSH 默认工作区，请先在 DSH 中打开或创建一个工作区后重试')
    }
    if (deps.signal?.aborted) throw new Error('已取消在 DSH 对话中整理会议')
    const workspaceId = prepared?.workspaceId
    if (!workspaceId) throw new Error(WORKSPACE_REQUIRED)
    deps.startSession(workspaceId, options)
    return
  }

  const sessionList = deps.sessions?.list
  if (sessionList && typeof sessionList.getSnapshot === 'function') {
    const sessionsReady = await waitUntil(() => sessionList.getSnapshot().phase === 'ready', timeoutMs, deps.signal)
    if (deps.signal?.aborted) throw new Error('已取消在 DSH 对话中整理会议')
    if (!sessionsReady) throw new Error('DSH 会话列表尚未准备完成，请稍后重试')
  }
  // With Workspaces and Sessions ready, DSH resolves the on-screen session's
  // workspace or the most recent workspace itself.
  deps.startSession(undefined, options)
}