import { useSyncExternalStore } from 'react'
import type { Meeting, MeetingMetadata, MeetingSummary, MinutesTask } from '../shared/types.ts'
import { createAsrEngine, type AsrEngine } from './asr.ts'
import { acquireMeetingAudio, releaseMeetingAudio } from './audio.ts'
import { api } from './api.ts'

export interface MeetingState {
  ready: boolean
  open: boolean
  minimized: boolean
  expanded: boolean
  tab: 'transcript' | 'details' | 'files' | 'history'
  meetings: MeetingSummary[]
  minutesTasks: MinutesTask[]
  current: Meeting | null
  pending: string
  audioLevel: number
  busy: boolean
  generating: boolean
  error: string
  notice: string
  elapsed: number
}

const initial: MeetingState = {
  ready: false, open: false, minimized: false, expanded: false, tab: 'transcript', meetings: [], minutesTasks: [], current: null,
  pending: '', audioLevel: 0, busy: false, generating: false, error: '', notice: '', elapsed: 0,
}

const NOTICE_MESSAGES: Record<string, string> = {
  partialFail: '实时字幕暂时中断，仍在继续记录',
  detectFail: '语音活动检测暂时不可用，已切换为音量分段',
  backchannelDropped: '已忽略附和词',
  flushTimeout: '最后一句话确认较慢，已继续暂停或结束；请在逐字稿中确认',
}

function summarizeMeeting(meeting: Meeting): MeetingSummary {
  return {
    id: meeting.id,
    title: meeting.title,
    status: meeting.status,
    createdAt: meeting.createdAt,
    updatedAt: meeting.updatedAt,
    startedAt: meeting.startedAt,
    endedAt: meeting.endedAt,
    metadata: {
      ...meeting.metadata,
      attendees: [...meeting.metadata.attendees],
      absentees: [...meeting.metadata.absentees],
    },
    speakers: meeting.speakers.map((speaker) => ({ ...speaker })),
    segmentCount: meeting.segments.length,
    vocabulary: [...meeting.vocabulary],
    generatedFiles: meeting.generatedFiles.map((file) => ({ ...file })),
  }
}

function normalizeSummary(meeting: MeetingSummary | Meeting): MeetingSummary {
  return 'segments' in meeting ? summarizeMeeting(meeting) : meeting
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function friendlyAsrError(message: string): string {
  if (message === 'recognitionFail') return '语音识别失败，请检查本地模型是否就绪后重试'
  if (message === 'partialFail') return '实时字幕暂时中断，仍在继续记录'
  if (message === 'detectFail') return '语音活动检测暂时不可用，已切换为音量分段'
  return message
}

class MeetingController {
  private state = initial
  private listeners = new Set<() => void>()
  private engine: AsrEngine | null = null
  private events: EventSource | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  private noticeTimer: ReturnType<typeof setTimeout> | null = null
  private initialized = false
  private runSince = 0
  private accumulated = 0
  private lastLevelAt = 0
  private conversationHandoff: ((prompt: string) => void | Promise<void>) | null = null
  private readonly generationRequests = new Set<string>()
  private selectSeq = 0

  private generatingFor(meetingId: string | undefined, tasks = this.state.minutesTasks): boolean {
    return !!meetingId && (this.generationRequests.has(meetingId) || tasks.some((task) => task.meetingId === meetingId && task.status === 'running'))
  }

  private upsertSummary(meeting: Meeting | MeetingSummary): MeetingSummary[] {
    const summary = 'segments' in meeting ? summarizeMeeting(meeting) : meeting
    const exists = this.state.meetings.some((item) => item.id === summary.id)
    return exists
      ? this.state.meetings.map((item) => item.id === summary.id ? summary : item)
      : [summary, ...this.state.meetings]
  }

  private applyMeeting(meeting: Meeting): void {
    this.patch({
      current: meeting,
      meetings: this.upsertSummary(meeting),
      generating: this.generatingFor(meeting.id),
    })
  }

  private applyMinutesTask(task: MinutesTask): void {
    const previous = this.state.minutesTasks.find((item) => item.id === task.id)
    if (previous && (previous.updatedAt > task.updatedAt || (previous.status !== 'running' && task.status === 'running') || (previous.updatedAt === task.updatedAt && previous.progress > task.progress))) return
    const minutesTasks = [task, ...this.state.minutesTasks.filter((item) => item.id !== task.id && !(task.status === 'running' && item.meetingId === task.meetingId && item.status === 'failed'))]
    const isCurrent = this.state.current?.id === task.meetingId
    const patch: Partial<MeetingState> = {
      minutesTasks,
      generating: this.generatingFor(this.state.current?.id, minutesTasks),
    }
    if (isCurrent && task.status === 'failed') {
      patch.error = task.error || '纪要生成失败，请重试'
    }
    if (isCurrent && task.status === 'completed') {
      patch.error = ''
      this.showNotice(`Word 会议纪要第 ${task.version ?? ''} 版已生成`)
      if (this.state.open) {
        patch.tab = 'files'
        patch.expanded = true
        patch.minimized = false
      }
      const current = this.state.current
      if (current && task.version !== undefined && !current.generatedFiles.some((file) => file.version === task.version)) {
        patch.current = {
          ...current,
          generatedFiles: [...current.generatedFiles, { path: '', version: task.version, createdAt: task.updatedAt }],
        }
      }
    }
    this.patch(patch)
  }

  private showNotice(notice: string): void {
    if (this.noticeTimer) clearTimeout(this.noticeTimer)
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = null
      if (this.state.notice === notice) this.patch({ notice: '' })
    }, 5000)
    ;(this.noticeTimer as unknown as { unref?: () => void }).unref?.()
    this.patch({ notice })
  }

  private attachEvents(): void {
    if (this.events) return
    let events: EventSource
    try {
      events = new EventSource('/meetscribe/events')
    } catch {
      return
    }
    this.events = events
    let opened = false
    events.onopen = () => {
      if (!opened) {
        opened = true
        return
      }
      // EventSource reconnects automatically; resync so events missed while offline
      // (deletions, clears, task updates) cannot leave stale history/documents.
      void this.resync()
    }
    const parse = <T,>(event: Event): T | null => {
      try {
        return JSON.parse((event as MessageEvent).data) as T
      } catch {
        return null
      }
    }
    events.addEventListener('meeting', (event) => {
      const meeting = parse<Meeting>(event)
      if (!meeting) return
      const patch: Partial<MeetingState> = {
        meetings: this.upsertSummary(meeting),
      }
      if (this.state.current?.id === meeting.id) {
        patch.current = meeting
        patch.generating = this.generatingFor(meeting.id)
      }
      this.patch(patch)
    })
    events.addEventListener('minutes-task', (event) => {
      const task = parse<MinutesTask>(event)
      if (task) this.applyMinutesTask(task)
    })
    events.addEventListener('minutes-tasks-removed', (event) => {
      const payload = parse<{ meetingId?: string }>(event) ?? {}
      const minutesTasks = this.state.minutesTasks.filter((task) => payload.meetingId ? task.meetingId !== payload.meetingId : false)
      this.patch({ minutesTasks, generating: this.generatingFor(this.state.current?.id, minutesTasks) })
    })
    events.addEventListener('meeting-deleted', (event) => {
      const payload = parse<{ id?: string }>(event)
      const id = payload?.id
      if (!id) return
      const wasCurrent = this.state.current?.id === id
      if (wasCurrent && this.engine) {
        void this.engine.stop({ finalize: false }).catch(() => undefined)
        this.engine = null
      }
      if (wasCurrent) {
        this.accumulated = 0
        this.runSince = 0
        this.clock(false)
      }
      const minutesTasks = this.state.minutesTasks.filter((task) => task.meetingId !== id)
      const current = wasCurrent ? null : this.state.current
      this.patch({
        meetings: this.state.meetings.filter((item) => item.id !== id),
        minutesTasks,
        current,
        generating: this.generatingFor(current?.id, minutesTasks),
        ...(wasCurrent ? { pending: '', audioLevel: 0, elapsed: 0 } : {}),
      })
    })
  }

  setConversationHandoff = (handler: ((prompt: string) => void | Promise<void>) | null): void => {
    this.conversationHandoff = handler
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  getSnapshot = (): MeetingState => this.state
  private patch(patch: Partial<MeetingState>): void {
    this.state = { ...this.state, ...patch }
    this.listeners.forEach((listener) => listener())
  }
  private fail(error: unknown): void {
    this.patch({ busy: false, generating: this.generatingFor(this.state.current?.id), error: errorMessage(error) })
  }
  private elapsed(): number { return this.accumulated + (this.runSince ? Date.now() - this.runSince : 0) }
  private clock(on: boolean): void {
    if (on && !this.timer) this.timer = setInterval(() => this.patch({ elapsed: this.elapsed() }), 500)
    if (!on && this.timer) { clearInterval(this.timer); this.timer = null }
  }

  async init(): Promise<void> {
    if (this.initialized) return
    this.initialized = true
    this.attachEvents()
    try {
      const [meetings, minutesTasks] = await Promise.all([api.meetings(), api.minutesTasks()])
      const list = (meetings as Array<MeetingSummary | Meeting>).map(normalizeSummary)
      const current = list[0] ? await api.meeting(list[0].id) : null
      this.patch({ meetings: list, minutesTasks, current, generating: this.generatingFor(current?.id, minutesTasks), ready: true })
    } catch (error) {
      this.fail(error)
      this.patch({ ready: true })
    }
  }

  refresh = async (): Promise<void> => {
    try {
      const [list, minutesTasks] = await Promise.all([api.meetings(), api.minutesTasks()])
      this.patch({ meetings: (list as Array<MeetingSummary | Meeting>).map(normalizeSummary), minutesTasks, generating: this.generatingFor(this.state.current?.id, minutesTasks), ready: true, error: '' })
    } catch (error) { this.fail(error) }
  }

  private async resync(): Promise<void> {
    const selection = this.state.current?.id ?? null
    try {
      const [list, minutesTasks] = await Promise.all([api.meetings(), api.minutesTasks()])
      const meetings = (list as Array<MeetingSummary | Meeting>).map(normalizeSummary)
      if ((this.state.current?.id ?? null) !== selection) return
      let current = this.state.current
      if (current) {
        current = meetings.some((item) => item.id === current!.id)
          ? await api.meeting(current.id).catch(() => null)
          : meetings[0] ? await api.meeting(meetings[0].id).catch(() => null) : null
      } else if (meetings[0]) {
        current = await api.meeting(meetings[0].id).catch(() => null)
      }
      if ((this.state.current?.id ?? null) !== selection) return
      const patch: Partial<MeetingState> = {
        meetings,
        minutesTasks,
        generating: this.generatingFor(current?.id, minutesTasks),
        ready: true,
      }
      if (current) patch.current = current
      else if (this.state.current) {
        patch.current = null
        if (this.engine) {
          void this.engine.stop({ finalize: false }).catch(() => undefined)
          this.engine = null
          this.accumulated = 0
          this.runSince = 0
          this.clock(false)
          Object.assign(patch, { busy: false, pending: '', audioLevel: 0, elapsed: 0 })
        }
      }
      this.patch(patch)
    } catch {
      // Keep the last known state; the next reconnect or refresh retries.
    }
  }

  toggle = (): void => {
    if (this.state.open && !this.state.minimized) this.patch({ open: false, error: '', notice: '' })
    else this.open()
  }
  open = (autoRecord = true): void => {
    this.patch({ open: true, minimized: false, error: '', notice: '' })
    if (!autoRecord || this.engine || this.state.busy) return
    const status = this.state.current?.status
    if (status === 'paused' || status === 'recording') void this.begin(true)
    else if (status !== 'completed') void this.begin(false)
  }
  close = (): void => { this.patch({ open: false, minimized: false }) }
  minimize = (): void => { this.patch({ minimized: true }) }
  restore = (): void => { this.patch({ open: true, minimized: false }) }
  expand = (): void => { this.patch({ expanded: !this.state.expanded, minimized: false }) }
  setTab = (tab: MeetingState['tab']): void => { this.patch({ tab }) }
  clearMessage = (): void => {
    if (this.noticeTimer) {
      clearTimeout(this.noticeTimer)
      this.noticeTimer = null
    }
    this.patch({ error: '', notice: '' })
  }
  showError = (message: string): void => {
    if (this.noticeTimer) {
      clearTimeout(this.noticeTimer)
      this.noticeTimer = null
    }
    this.patch({ error: message, notice: '' })
  }

  select = async (id: string): Promise<void> => {
    if (this.engine) { this.patch({ error: '请先暂停或结束当前录音，再切换会议' }); return }
    if (this.state.busy) { this.patch({ error: '正在处理当前操作，请稍候再切换会议' }); return }
    const requestSeq = ++this.selectSeq
    try {
      const current = await api.meeting(id)
      if (requestSeq !== this.selectSeq) return
      this.accumulated = 0
      this.runSince = 0
      this.clock(false)
      this.patch({ current, meetings: this.upsertSummary(current), generating: this.generatingFor(id), tab: 'transcript', error: '', notice: '', pending: '', elapsed: 0, audioLevel: 0 })
    } catch (error) {
      if (requestSeq === this.selectSeq) this.fail(error)
    }
  }
  create = async (): Promise<void> => {
    if (this.engine || this.state.busy) return
    const requestSeq = ++this.selectSeq
    try {
      const meeting = await api.create()
      if (requestSeq !== this.selectSeq) return
      this.patch({ current: meeting, meetings: this.upsertSummary(meeting), generating: false, tab: 'transcript', elapsed: 0, error: '', notice: '已新建会议' })
    } catch (error) {
      if (requestSeq === this.selectSeq) this.fail(error)
    }
  }

  private async begin(resume: boolean): Promise<void> {
    if (this.engine || this.state.busy) return
    this.patch({ busy: true, error: '', notice: '', audioLevel: 0 })
    let prepared: Meeting | null = null
    let streamToken = ''
    try {
      const settings = await api.settings()
      const models = await api.models()
      // Only a shared model preparation blocks recording. With preloadModels=false the
      // ASR/VAD models are loaded lazily on the first /asr request (which answers 202
      // while loading); the engine retries and the client falls back to RMS if VAD is
      // still unavailable. Missing files get an actionable message.
      if (models.preparing) throw new Error('正在准备本地模型，请稍候再开始记录')
      if (models.asr?.files?.[0]?.exists === false) {
        throw new Error('本地识别模型尚未安装，请先在设置中点击“检查并准备模型”')
      }
      let meeting = this.state.current
      if (!meeting || meeting.status === 'completed') meeting = await api.create()
      const started = await api.action(meeting.id, resume ? 'resume' : 'start')
      const meetingId = started.id
      streamToken = started.streamToken ?? ''
      meeting = started
      prepared = meeting
      if (!resume) this.accumulated = 0
      this.runSince = Date.now()
      this.patch({ current: meeting, meetings: this.upsertSummary(meeting), pending: '', elapsed: this.elapsed() })
      const engine = createAsrEngine({
        basePath: '/meetscribe', silenceMs: settings.silenceMs, segmentation: 'vad', mode: 'toggle', bargeInMode: 'auto', audioSource: 'microphone',
        acquireAudio: () => acquireMeetingAudio('microphone'),
        releaseAudio: releaseMeetingAudio,
        getStreamToken: () => streamToken,
        onSessionExpired: async () => {
          if (this.engine !== engine) return false
          try {
            const refreshed = await api.action(meetingId, 'resume')
            if (!refreshed.streamToken) return false
            streamToken = refreshed.streamToken
            if (this.state.current?.id === meetingId) this.applyMeeting(refreshed)
            return true
          } catch {
            return false
          }
        },
      }, meetingId)
      this.engine = engine
      engine.onPartial((pending) => this.patch({ pending }))
      engine.onSegment(() => this.patch(this.state.error ? { pending: '', error: '' } : { pending: '' }))
      engine.onError((message) => this.patch({ error: friendlyAsrError(message) }))
      engine.onNotice((key) => {
        const message = NOTICE_MESSAGES[key]
        if (message) this.showNotice(message)
      })
      engine.onLevel((level) => {
        const now = Date.now()
        if (now - this.lastLevelAt < 50) return
        this.lastLevelAt = now
        this.patch({ audioLevel: Math.max(level, this.state.audioLevel * 0.55) })
      })
      await engine.start()
      this.patch({ current: meeting, meetings: this.upsertSummary(meeting), busy: false, pending: '', audioLevel: 0, elapsed: this.elapsed() })
      this.clock(true)
    } catch (error) {
      await this.engine?.stop({ finalize: false }).catch(() => undefined)
      this.engine = null
      this.runSince = 0
      this.clock(false)
      if (prepared?.status === 'recording') {
        const started = prepared
        const paused = await api.action(started.id, 'pause').catch(() => started)
        this.applyMeeting(paused)
      }
      this.patch({ audioLevel: 0, pending: '', elapsed: this.accumulated })
      this.fail(error)
    }
  }
  start = (): Promise<void> => this.begin(false)
  resume = (): Promise<void> => this.begin(true)

  pause = async (): Promise<void> => {
    const meeting = this.state.current
    if (!meeting || !this.engine) return
    this.patch({ busy: true, error: '' })
    try {
      await this.engine.stop()
      this.engine = null
      this.accumulated = this.elapsed()
      this.runSince = 0
      this.clock(false)
      const paused = await api.action(meeting.id, 'pause')
      this.patch({ ...this.meetingPatch(paused), busy: false, pending: '', audioLevel: 0, elapsed: this.accumulated })
    } catch (error) { this.fail(error) }
  }

  finish = async (): Promise<void> => {
    const meeting = this.state.current
    if (!meeting || this.state.busy) return
    this.patch({ busy: true, error: '', notice: '' })
    try {
      await this.engine?.stop()
      this.engine = null
      this.accumulated = this.elapsed()
      this.runSince = 0
      this.clock(false)
      const updated = await api.action(meeting.id, 'finish')
      this.patch({
        ...this.meetingPatch(updated),
        busy: false, pending: '', audioLevel: 0, elapsed: this.accumulated,
        notice: '会议已结束，逐字稿已保存在本机',
      })
    } catch (error) { this.fail(error) }
  }

  private meetingPatch(meeting: Meeting): Partial<MeetingState> {
    return { current: meeting, meetings: this.upsertSummary(meeting), generating: this.generatingFor(meeting.id) }
  }

  toggleRecording = (): void => {
    const status = this.state.current?.status
    if (status === 'completed') return
    if (status === 'recording') void this.pause()
    else if (status === 'paused') void this.resume()
    else void this.start()
  }

  clear = async (): Promise<void> => {
    const meeting = this.state.current
    if (!meeting || this.state.busy) return
    if (this.generatingFor(meeting.id)) {
      this.patch({ error: '该会议的纪要正在生成，请完成后再清空逐字稿' })
      return
    }
    const wasRecording = !!this.engine || meeting.status === 'recording'
    this.patch({ busy: true, error: '', notice: '' })
    try {
      await this.engine?.stop({ finalize: false })
      this.engine = null
      this.accumulated = 0
      this.runSince = 0
      this.clock(false)
      const oldId = meeting.id
      const cleared = await api.clear(oldId)
      // The Host replaces the meeting with a fresh id; drop the old row locally even if
      // the SSE meeting-deleted event is missed (e.g. during a reconnect blip).
      const minutesTasks = this.state.minutesTasks.filter((task) => task.meetingId !== oldId)
      const meetings = [summarizeMeeting(cleared), ...this.state.meetings.filter((item) => item.id !== oldId)]
      this.patch({
        current: cleared,
        meetings,
        minutesTasks,
        generating: this.generatingFor(cleared.id, minutesTasks),
        busy: false,
        pending: '',
        audioLevel: 0,
        elapsed: 0,
        notice: wasRecording ? '' : '逐字稿已清空',
      })
      if (wasRecording) await this.begin(false)
    } catch (error) { this.fail(error) }
  }

  clearHistory = async (): Promise<void> => {
    if (this.state.busy) return
    if (this.state.minutesTasks.some((task) => task.status === 'running')) {
      this.patch({ error: '有会议纪要正在生成，请完成后再清空历史' })
      return
    }
    const wasRecording = !!this.engine || this.state.current?.status === 'recording'
    this.patch({ busy: true, error: '', notice: '' })
    try {
      await this.engine?.stop({ finalize: false })
      this.engine = null
      this.accumulated = 0
      this.runSince = 0
      this.clock(false)
      await api.clearHistory()
      this.patch({
        current: null,
        meetings: [],
        minutesTasks: [],
        generating: false,
        busy: false,
        pending: '',
        audioLevel: 0,
        elapsed: 0,
        tab: wasRecording ? 'transcript' : this.state.tab,
        notice: wasRecording ? '' : '已清空全部历史会议',
      })
      if (wasRecording) await this.begin(false)
    } catch (error) {
      this.fail(error)
    }
  }

  note = async (text: string): Promise<void> => {
    const meeting = this.state.current
    if (!meeting || !text.trim()) return
    try {
      await api.note(meeting.id, text)
      this.patch({ current: await api.meeting(meeting.id), notice: '已添加人工记录' })
    } catch (error) { this.fail(error) }
  }
  rename = async (speakerId: string, name: string): Promise<void> => {
    if (!this.state.current || !name.trim()) return
    try { this.applyMeeting(await api.rename(this.state.current.id, speakerId, name)) } catch (error) { this.fail(error) }
  }
  reassign = async (segmentId: string, speakerId: string): Promise<void> => {
    if (!this.state.current) return
    try { this.applyMeeting(await api.reassign(this.state.current.id, segmentId, speakerId)) } catch (error) { this.fail(error) }
  }
  merge = async (sourceId: string, targetId: string): Promise<void> => {
    if (!this.state.current || sourceId === targetId) return
    try { this.applyMeeting(await api.merge(this.state.current.id, sourceId, targetId)); this.showNotice('发言人已合并') } catch (error) { this.fail(error) }
  }
  saveMetadata = async (title: string, metadata: MeetingMetadata): Promise<void> => {
    if (!this.state.current) return
    try { this.applyMeeting(await api.update(this.state.current.id, { title, metadata })); this.showNotice('会议信息已保存') } catch (error) { this.fail(error) }
  }
  generate = async (meetingId?: string): Promise<void> => {
    const id = meetingId ?? this.state.current?.id
    if (!id || this.generatingFor(id)) return
    if (this.engine && this.state.current?.id === id) { this.patch({ error: '请先暂停录音，再生成会议纪要' }); return }
    this.generationRequests.add(id)
    this.patch({ generating: this.generatingFor(this.state.current?.id), error: '', notice: '' })
    try {
      const task = await api.generate(id)
      this.applyMinutesTask(task)
      if (task.status === 'running') this.showNotice('生成任务已开始，可在左侧 MeetScribe 工作台查看完整进度')
    } catch (error) { this.fail(error) }
    finally {
      this.generationRequests.delete(id)
      this.patch({ generating: this.generatingFor(this.state.current?.id) })
    }
  }
  openInConversation = async (): Promise<void> => {
    const current = this.state.current
    if (!current || this.state.busy) return
    if (this.engine) { this.patch({ error: '请先暂停录音，再在 DSH 对话中整理' }); return }
    if (!this.conversationHandoff) { this.patch({ error: '当前 DSH 版本没有可用的对话输入服务' }); return }
    this.patch({ busy: true, error: '', notice: '' })
    try {
      const { prompt } = await api.conversationPrompt(current.id)
      await this.conversationHandoff(prompt)
      this.patch({ busy: false, open: false, minimized: false, notice: '完整会议内容已放入 DSH 对话输入框，请检查后发送' })
    } catch (error) { this.fail(error) }
  }
  dispose(): void {
    void this.engine?.stop({ finalize: false }).catch(() => undefined)
    this.engine = null
    this.events?.close()
    this.events = null
    this.clock(false)
    if (this.noticeTimer) clearTimeout(this.noticeTimer)
    this.noticeTimer = null
    this.generationRequests.clear()
    this.initialized = false
    this.state = initial
  }
}

export const meetings = new MeetingController()
export function useMeetings(): MeetingState { return useSyncExternalStore(meetings.subscribe, meetings.getSnapshot) }