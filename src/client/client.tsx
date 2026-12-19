import type { ReactNode } from 'react'
import { MeetingApp } from './meeting.tsx'
import { MeetScribeWorkspace } from './workspace.tsx'
import { Mark } from './components.tsx'
import { meetings, useMeetings } from './meeting-controller.ts'
import {
  MEETSCRIBE_SHORTCUT_DEFAULTS,
  SIDEBAR_OPEN_FAILED,
  handoffToConversation,
  openMeetingSidebar,
  shortcutHint,
  sidebarTabDefinition,
  type SessionsServiceLike,
  type SidebarTabDefinitionLike,
  type WorkspacesServiceLike,
} from './dsh-integration.ts'
import { styles } from './styles.ts'

interface SlotRegistry {
  inject(name: string, callback: () => unknown): unknown
  register(meta: Record<string, unknown>, component: (...args: never[]) => ReactNode): unknown
}
interface ClientContext {
  get?(name: string): unknown
  slots: SlotRegistry
  shortcuts: {
    register(command: Record<string, unknown>): () => void
    runtime?: string
    platform?: string
  }
  sidebarRight: { openTab(kind: string): void; mounted?: { getSnapshot(): unknown } }
  sidebarRightTabs: { register(definition: SidebarTabDefinitionLike): () => void }
  uiWorkspace: {
    startSession(workspaceId?: string, options?: { prompt?: string; whenDraftExists?: 'replace' | 'append' | 'keep' }): void
  }
  effect(callback: () => void | (() => void)): void
}

function OpenButton({ shortcutHint = 'Ctrl+E' }: { shortcutHint?: string }): ReactNode {
  const state = useMeetings()
  const recording = state.current?.status === 'recording'
  return <button className={`ms-root ms-icon ms-open-button ${recording ? 'is-recording' : ''}`} style={{ width: 32, height: 32 }} title={recording ? `MeetScribe 会议记录 · 正在记录 (${shortcutHint})` : `MeetScribe 会议记录 (${shortcutHint})`} aria-label={recording ? '打开 MeetScribe 会议记录（正在记录）' : '打开 MeetScribe 会议记录'} onClick={meetings.toggle}><Mark /></button>
}

function PanelIcon(props: { size?: number }): ReactNode {
  const size = props.size && props.size > 0 ? props.size : 20
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 10v4M8 6v12M12 3v18M16 7v10M20 10v4" /></svg>
}

function MeetingTabTitle(): ReactNode {
  return '会议记录'
}

function MeetingPanelApp(): ReactNode {
  return <MeetingApp panel />
}

function harnessColorScheme(prefersDark: boolean): 'dark' | 'light' {
  const root = document.documentElement
  const body = document.body
  if (body?.hasAttribute('data-ds-dark-theme')) return 'dark'
  const source = root.getAttribute('data-ds-theme-source')
  if (source === 'dark' || source === 'light') return source
  const scheme = root.style.colorScheme
  if (scheme === 'dark' || scheme === 'light') return scheme
  const legacy = [root, body].filter((element): element is HTMLElement => element instanceof HTMLElement)
    .map((element) => `${element.className} ${element.getAttribute('data-theme') ?? ''} ${element.getAttribute('data-color-scheme') ?? ''}`)
    .join(' ').toLowerCase()
  if (legacy.includes('dark')) return 'dark'
  if (legacy.includes('light')) return 'light'
  return prefersDark ? 'dark' : 'light'
}

export const name = 'dsh-meetscribe'
export const inject = ['slots', 'shortcuts', 'sidebarRight', 'sidebarRightTabs', 'uiWorkspace']

export function apply(ctx: ClientContext): void {
  let shortcutRegistered = false
  const handoffLifetime = new AbortController()
  const openSidebar = (): void => {
    meetings.showError('')
    try {
      openMeetingSidebar(ctx.sidebarRight, () => meetings.close())
    } catch (error) {
      meetings.showError(error instanceof Error ? error.message : SIDEBAR_OPEN_FAILED)
    }
  }
  const OverlayApp = (): ReactNode => <MeetingApp onOpenSidebar={openSidebar} />
  const OpenButtonSlot = (): ReactNode => <OpenButton shortcutHint={shortcutHint(ctx.shortcuts.runtime, ctx.shortcuts.platform)} />
  ctx.effect(() => {
    const style = document.createElement('style')
    style.id = 'dsh-meetscribe-styles'
    style.textContent = styles
    document.head.appendChild(style)
    const themeMedia = window.matchMedia('(prefers-color-scheme: dark)')
    const syncTheme = (): void => {
      document.documentElement.dataset.msTheme = harnessColorScheme(themeMedia.matches)
    }
    const themeAttributes = ['class', 'style', 'data-theme', 'data-color-scheme', 'data-ds-theme-source', 'data-ds-dark-theme']
    const themeObserver = new MutationObserver(syncTheme)
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: themeAttributes })
    if (document.body) themeObserver.observe(document.body, { attributes: true, attributeFilter: themeAttributes })
    themeMedia.addEventListener('change', syncTheme)
    syncTheme()
    meetings.setConversationHandoff((prompt) => {
      // Harness owns session selection, model routing and the composer. The
      // complete prompt remains a draft so the user can inspect it before send.
      // DSH 0.3 drops the draft when no Workspace target exists, so resolve or
      // prepare a Workspace first; DSH 0.2 falls back to its own selection.
      const workspaces = ctx.get ? ctx.get('workspaces') as WorkspacesServiceLike | undefined : undefined
      const sessions = ctx.get ? ctx.get('sessions') as SessionsServiceLike | undefined : undefined
      return handoffToConversation({
        workspaces,
        sessions,
        signal: handoffLifetime.signal,
        startSession: (workspaceId, options) => ctx.uiWorkspace.startSession(workspaceId, options),
      }, prompt)
    })
    void meetings.init()
    const keydown = (event: KeyboardEvent): void => {
      if (shortcutRegistered) return
      if (event.key.toLowerCase() === 'e' && event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey && !event.repeat) {
        event.preventDefault()
        meetings.toggle()
      }
    }
    window.addEventListener('keydown', keydown)
    window.addEventListener('dsh-meetscribe:toggle', meetings.toggle)
    return () => {
      handoffLifetime.abort()
      style.remove()
      themeObserver.disconnect()
      themeMedia.removeEventListener('change', syncTheme)
      delete document.documentElement.dataset.msTheme
      window.removeEventListener('keydown', keydown)
      window.removeEventListener('dsh-meetscribe:toggle', meetings.toggle)
      meetings.setConversationHandoff(null)
      meetings.dispose()
    }
  })
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'meetscribe.overlay', order: 80 }, OverlayApp))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({ name: 'conversation.input.right', id: 'meetscribe.open', order: 80 }, OpenButtonSlot))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: 'dsh-meetscribe', order: 70, label: () => 'MeetScribe' }, PanelIcon))
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'dsh-meetscribe' }, MeetScribeWorkspace))
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: 'dsh-meetscribe' }, MeetingPanelApp))
  ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: 'dsh-meetscribe' }, MeetingTabTitle))
  // Register on the plugin fiber, not inside an effect. Harness 0.3 adds the
  // tab effect on the sidebar service; doing that from a nested effect stalls boot.
  // The guide entry makes the page reachable from the right sidebar's start page.
  const disposeRightTab = ctx.sidebarRightTabs.register(sidebarTabDefinition())
  ctx.effect(() => disposeRightTab)
  try {
    ctx.effect(() => {
      const unregister = ctx.shortcuts.register({
      id: 'meetscribe.toggle', label: () => '唤出 MeetScribe 会议记录', aliases: ['meeting', 'transcription', '会议'],
      defaults: MEETSCRIBE_SHORTCUT_DEFAULTS,
      regions: ['page', 'editable'], modals: [],
      resolve: () => ({ status: 'handled', run() { meetings.toggle() } }),
      })
      shortcutRegistered = true
      return () => {
        shortcutRegistered = false
        unregister()
      }
    })
  } catch {
    // The DOM listener above remains as a compatibility fallback.
  }
}