import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import {
  createAsrRuntime,
  LOCAL_ASR_MODEL,
  LOCAL_ENGINE,
  LOCAL_VAD_MODEL,
  pcmToSamples,
  type AsrRuntime,
  type LocalRuntimeDependencies,
} from './host/local-asr-runtime.ts'
import { LOCAL_MODEL_CATALOG, LocalModelManager, type LocalModelKind } from './host/model-manager.ts'
import { MeetingStore } from './host/meeting-store.ts'
import { SettingsStore } from './host/settings.ts'
import { SpeakerIdentifier, type SpeakerResult } from './host/speaker-identifier.ts'
import { isAllowedHost, isLoopbackRequest, RateLimiter, sameOriginRequest } from './host/security.ts'
import { removeFillerWords } from './shared/speaker.ts'
import { HttpError, ValidationError } from './shared/errors.ts'
import { PLUGIN_VERSION } from './shared/version.ts'
import type {
  HotkeyStatus,
  Meeting,
  MeetingSummary,
  ModelsStatus,
  ModelProgress,
} from './shared/types.ts'
import { startGlobalHotkeyHelper, stopGlobalHotkeyHelper } from './host/native-helper.ts'
import { buildConversationMinutesPrompt, generateWordMinutes } from './host/minutes-service.ts'
import { listMinutesModels } from './host/llm.ts'
import { MinutesTaskManager } from './host/minutes-tasks.ts'
import { selectWindowsDirectory } from './host/folder-picker.ts'
import { createAsrReplacer } from './host/text-replacements.ts'
import { MinutesTemplateStore, MAX_TEMPLATE_BYTES } from './host/minutes-templates.ts'
import { mapOfficeKitError, renderMinutesPdf } from './host/document-preview.ts'

export const name = 'meetscribe'
export { MeetingStore } from './host/meeting-store.ts'
export { SettingsStore } from './host/settings.ts'
export { SpeakerIdentifier } from './host/speaker-identifier.ts'
export { SpeakerClusterer, cosineSimilarity, removeFillerWords } from './shared/speaker.ts'
export { createAsrReplacer } from './host/text-replacements.ts'
export { normalizeAsrReplacements, parseAsrReplacements, formatAsrReplacements } from './shared/vocabulary.ts'
export { collectMinutesDocuments, queryMinutesDocuments } from './shared/documents.ts'
export { completeWithDefaultModel, completeWithModel, listMinutesModels } from './host/llm.ts'
export { buildTranscriptForMinutes, buildMinutesRequest, buildConversationMinutesPrompt, filterMinutesCitations, generateWordMinutes } from './host/minutes-service.ts'
export { MinutesTaskManager } from './host/minutes-tasks.ts'
export { MinutesTemplateStore } from './host/minutes-templates.ts'
export { renderMinutesPdf } from './host/document-preview.ts'
export { createAsrRuntime, pcmToSamples, verifyLocalModelFile, LOCAL_ASR_MODEL, LOCAL_VAD_MODEL, LOCAL_ENGINE } from './host/local-asr-runtime.ts'
export { LOCAL_MODEL_CATALOG, LocalModelManager, localModelPath, resolveLocalModelPaths } from './host/model-manager.ts'
export { ensureUrlFile, fileSha256, DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS, DOWNLOAD_CANCELLED_MESSAGE, DOWNLOAD_TIMEOUT_MESSAGE } from './host/download.ts'
export { isLoopbackRequest, isAllowedHost, sameOriginRequest, RateLimiter } from './host/security.ts'
export { ValidationError, HttpError } from './shared/errors.ts'
export { PLUGIN_VERSION } from './shared/version.ts'
export { verifyHotkeyHelper, HOTKEY_HELPER_SHA256 } from './host/native-helper.ts'
export const inject = ['webServer']

const BASE_PATH = '/meetscribe'
const MAX_JSON_BYTES = 1024 * 1024
const MAX_ASR_BYTES = 4 * 1024 * 1024
const MAX_AUDIO_SAMPLES = 40 * 16000
const MAX_AUDIO_EPOCHS = 16
const MAX_SSE_CLIENTS = 32
const SELF_SPEAKER_ID = 'speaker-self'
const MEETING_FLUSH_MS = 80
const PREVIEW_TIMEOUT_MS = 300000
const ASR_RATE_LIMIT = { max: 6000, windowMs: 60000 }
const DEFAULT_RATE_LIMIT = { max: 1200, windowMs: 60000 }

export interface MeetScribeApplyOptions {
  /** Override the plugin data directory (tests and isolated instances). */
  dataRoot?: string
  /** Set false to avoid spawning the Windows hotkey companion. */
  startHotkey?: boolean
  asrDependencies?: LocalRuntimeDependencies
  selectDirectory?: () => Promise<string>
  downloadIdleTimeoutMs?: number
  now?: () => number
  extraAllowedHosts?: string[]
  disableRateLimit?: boolean
  /** Override the per-minute request budgets (tests and constrained deployments). */
  rateLimits?: { asrMax?: number; httpMax?: number; windowMs?: number }
  maxSseClients?: number
}

export function defaultDataRoot(): string {
  return process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'dsh-meetscribe')
    : join(homedir(), '.local', 'share', 'dsh-meetscribe')
}

function respondJson(res: ServerResponse, status: number, value: unknown): void {
  if (res.writableEnded || res.destroyed) return
  if (!res.headersSent) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  }
  res.end(JSON.stringify(value))
}

function publicMeeting(meeting: Meeting): Meeting {
  return {
    ...meeting,
    metadata: {
      ...meeting.metadata,
      attendees: [...meeting.metadata.attendees],
      absentees: [...meeting.metadata.absentees],
    },
    speakers: meeting.speakers.map((speaker) => ({ ...speaker })),
    segments: meeting.segments.map((segment) => ({ ...segment })),
    vocabulary: [...meeting.vocabulary],
    generatedFiles: meeting.generatedFiles.map((file) => ({ ...file })),
  }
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

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const value of req) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
    size += chunk.length
    if (size > maxBytes) throw new HttpError(413, '请求内容过大')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const body = await readBody(req, MAX_JSON_BYTES)
  if (body.length === 0) return {}
  let value: unknown
  try {
    value = JSON.parse(body.toString('utf8'))
  } catch {
    throw new HttpError(400, '请求体不是有效的 JSON')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, '请求体必须是 JSON 对象')
  return value as Record<string, unknown>
}

function decodePathSegment(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    throw new HttpError(400, '路径参数编码无效')
  }
}

function parseIndex(raw: string | null, label: string): number {
  if (raw === null || raw === '') return 0
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 0 || value > 100_000_000) throw new HttpError(400, `${label}无效`)
  return value
}

function redactLocalPaths(message: string): string {
  return message.replace(/(?:[A-Za-z]:\\|\/(?:Users|home|private|var|tmp|opt|root)\/)[^\s，。；;'"]+/g, '[本地路径]')
}

function errorDetails(error: unknown): { status: number; message: string } {
  if (error instanceof HttpError) return { status: error.status, message: error.message }
  if (error instanceof ValidationError) return { status: 400, message: error.message }
  const officeKit = mapOfficeKitError(error)
  if (officeKit) return { status: officeKit.status, message: officeKit.message }
  const message = redactLocalPaths(error instanceof Error ? error.message : '')
  if (message === '未找到会议') return { status: 404, message }
  if (message === 'AUDIO_OFFSET_GAP') return { status: 400, message: '音频偏移不连续' }
  if (message.includes('单段音频不能超过 30 秒')) return { status: 400, message }
  if (message === '模型下载已取消') return { status: 409, message }
  if (message.startsWith('模型下载') || message.startsWith('说话人模型') || message.startsWith('声纹模型')) {
    return { status: 503, message }
  }
  if (message.startsWith('未找到本地') || message.includes('本地识别模型加载失败') || message.includes('未找到或无法加载本地 VAD')) {
    return { status: 503, message }
  }
  if (message.includes('模型') && /校验失败|不是普通文件|无法读取本地|不包含 ASR|采样率不是|不支持当前|模型加载失败|模型不可用/.test(message)) {
    return { status: 503, message }
  }
  // Unexpected failures may contain local paths or internal details; keep them in host logs only.
  return { status: 500, message: '操作失败，请稍后重试' }
}

interface FinalOutcome {
  status: number
  body: unknown
}

export function apply(
  ctx: Context & {
    webServer: {
      register(route: {
        kind: 'prefix'
        path: string
        auth?: 'anonymous' | 'required' | 'deny'
        handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => void
      }): () => void
    }
  },
  options: MeetScribeApplyOptions = {},
): void {
  const dataRoot = options.dataRoot ?? defaultDataRoot()
  const settings = new SettingsStore(join(dataRoot, 'settings.json'))
  const store = new MeetingStore(join(dataRoot, 'meetings'))
  const templates = new MinutesTemplateStore(join(dataRoot, 'templates'))
  const modelRoot = join(dataRoot, 'models')
  const modelManager = new LocalModelManager(modelRoot, undefined, undefined, options.downloadIdleTimeoutMs)
  const clients = new Set<ServerResponse>()
  const minutesTasks = new MinutesTaskManager()
  const now = options.now ?? Date.now
  const maxSseClients = options.maxSseClients ?? MAX_SSE_CLIENTS
  const asrRateLimit = { max: options.rateLimits?.asrMax ?? ASR_RATE_LIMIT.max, windowMs: options.rateLimits?.windowMs ?? ASR_RATE_LIMIT.windowMs }
  const httpRateLimit = { max: options.rateLimits?.httpMax ?? DEFAULT_RATE_LIMIT.max, windowMs: options.rateLimits?.windowMs ?? DEFAULT_RATE_LIMIT.windowMs }
  const rateLimiter = new RateLimiter(4096)
  let activeMeetingId: string | null = null
  let transitioning = false
  let preparing: { controller: AbortController; promise: Promise<void> } | null = null
  let lastProgress: ModelProgress | null = null
  let lastModelError = ''
  const audio = new Map<string, Map<number, Float32Array[]>>()
  const finalResults = new Map<string, Record<string, unknown>>()
  const finalTasks = new Map<string, Promise<FinalOutcome>>()
  const generations = new Map<string, number>()
  /** Per-session stream token issued by /start and /resume; every ASR request must echo it. */
  const streamTokens = new Map<string, string>()
  let templateQueue: Promise<void> = Promise.resolve()
  const pendingMeetings = new Set<string>()
  let meetingFlushTimer: NodeJS.Timeout | null = null
  const hotkeyEnabled = options.startHotkey !== false
  if (hotkeyEnabled) startGlobalHotkeyHelper()

  const send = (event: string, payload: unknown): void => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
    for (const client of [...clients]) {
      if (client.writableEnded || client.destroyed) {
        clients.delete(client)
        continue
      }
      try {
        client.write(frame)
      } catch {
        clients.delete(client)
        try { client.end() } catch { /* already closed */ }
      }
    }
  }

  let replacementRules = settings.get().asrReplacements
  let replacementRulesKey = JSON.stringify(replacementRules)
  let replaceAsrText = createAsrReplacer(replacementRules)
  const asr: AsrRuntime = createAsrRuntime({
    modelPaths: modelManager.speechPaths,
    senseITN: () => settings.get().senseITN,
    replaceText: (text) => {
      const rules = settings.get().asrReplacements
      const key = JSON.stringify(rules)
      if (key !== replacementRulesKey) {
        replacementRules = rules
        replacementRulesKey = key
        replaceAsrText = createAsrReplacer(rules)
      }
      return replaceAsrText(text)
    },
    broadcast: (event, payload) => {
      if (event === 'asr-progress') lastProgress = payload as ModelProgress
      if (event === 'asr-ready') {
        lastProgress = null
        lastModelError = ''
      }
      if (event === 'asr-error') {
        const detail = payload as { message?: unknown }
        lastModelError = typeof detail?.message === 'string' ? detail.message : '本地模型加载失败，请检查模型文件后重试'
      }
      send(event, payload)
    },
  }, options.asrDependencies)
  const speakerIdentifier = new SpeakerIdentifier(modelManager, (percent) => {
    lastProgress = { file: LOCAL_MODEL_CATALOG.speaker.fileName, percent }
    send('asr-progress', lastProgress)
  })

  const ready = (async () => {
    await settings.init()
    await store.init()
    await templates.init()
    if (!settings.get().minutesTemplateId || !templates.catalog(settings.get().minutesTemplateId).selectedId) {
      if (settings.get().minutesTemplateId) await settings.save({ minutesTemplateId: null })
    }
    if (settings.get().preloadModels) asr.warmup()
  })().catch((error) => {
    lastModelError = error instanceof Error ? error.message : String(error)
    console.error('[dsh-meetscribe] Initialization failed:', error)
  })

  const flushMeetings = (): void => {
    meetingFlushTimer = null
    const ids = [...pendingMeetings]
    pendingMeetings.clear()
    for (const id of ids) {
      const meeting = store.get(id)
      if (meeting) send('meeting', publicMeeting(meeting))
    }
  }
  store.subscribe((event) => {
    if (event.type === 'meeting-deleted') {
      pendingMeetings.delete(event.meetingId)
      send('meeting-deleted', { id: event.meetingId })
      return
    }
    pendingMeetings.add(event.meetingId)
    if (!meetingFlushTimer) {
      meetingFlushTimer = setTimeout(flushMeetings, MEETING_FLUSH_MS)
      meetingFlushTimer.unref?.()
    }
  })
  minutesTasks.subscribe((task) => send('minutes-task', task))

  const generationOf = (meetingId: string): number => generations.get(meetingId) ?? 0
  const bumpGeneration = (meetingId: string): number => {
    const next = generationOf(meetingId) + 1
    generations.set(meetingId, next)
    return next
  }

  function clearFinals(meetingId: string): void {
    const prefix = `${meetingId}:`
    for (const key of [...finalResults.keys()]) if (key.startsWith(prefix)) finalResults.delete(key)
    for (const key of [...finalTasks.keys()]) if (key.startsWith(prefix)) finalTasks.delete(key)
  }

  function clearAudio(meetingId: string, epoch?: number): void {
    if (epoch === undefined) {
      audio.delete(meetingId)
      clearFinals(meetingId)
    } else {
      audio.get(meetingId)?.delete(epoch)
      if (audio.get(meetingId)?.size === 0) audio.delete(meetingId)
      const key = `${meetingId}:${epoch}`
      finalResults.delete(key)
      finalTasks.delete(key)
    }
  }

  function collectAudio(meetingId: string, epoch: number, offset: number, samples: Float32Array): void {
    if (samples.length === 0) return
    let epochs = audio.get(meetingId)
    if (!epochs) {
      epochs = new Map()
      audio.set(meetingId, epochs)
    }
    let chunks = epochs.get(epoch)
    if (!chunks) {
      if (epochs.size >= MAX_AUDIO_EPOCHS) throw new HttpError(400, '音频段数量过多，请重置识别流后重试')
      chunks = []
      epochs.set(epoch, chunks)
    }
    const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
    if (offset > total) throw new HttpError(400, '音频偏移不连续')
    const skip = Math.max(0, total - offset)
    if (skip < samples.length) {
      const append = samples.slice(skip)
      if (total + append.length > MAX_AUDIO_SAMPLES) throw new HttpError(413, '单段音频超出长度限制')
      chunks.push(append)
    }
  }

  function takeAudio(meetingId: string, epoch: number): Float32Array {
    const chunks = audio.get(meetingId)?.get(epoch) ?? []
    audio.get(meetingId)?.delete(epoch)
    if (audio.get(meetingId)?.size === 0) audio.delete(meetingId)
    const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
    const result = new Float32Array(total)
    let offset = 0
    for (const chunk of chunks) {
      result.set(chunk, offset)
      offset += chunk.length
    }
    return result
  }

  function resetMeetingRuntime(meetingId: string, opts: { resetSpeaker?: boolean } = {}): void {
    bumpGeneration(meetingId)
    streamTokens.delete(meetingId)
    asr.reset(meetingId)
    clearAudio(meetingId)
    if (opts.resetSpeaker !== false) speakerIdentifier.reset(meetingId)
    if (activeMeetingId === meetingId) activeMeetingId = null
  }

  async function pauseOtherActiveMeeting(exceptId: string): Promise<void> {
    if (!activeMeetingId || activeMeetingId === exceptId) return
    const previousId = activeMeetingId
    resetMeetingRuntime(previousId, { resetSpeaker: false })
    const previous = store.get(previousId)
    if (previous && previous.status === 'recording') {
      try {
        await store.update(previousId, { status: 'paused' })
      } catch (error) {
        console.warn('[dsh-meetscribe] Failed to pause previous active meeting:', error)
      }
    }
  }

  function hotkeyStatus(): HotkeyStatus {
    const shortcut = settings.get().shortcut
    if (!hotkeyEnabled) return { registered: false, shortcut, helperRunning: false, error: null }
    const state = startGlobalHotkeyHelper()
    return {
      registered: state.running,
      shortcut,
      helperRunning: state.running,
      error: state.error ?? null,
    }
  }

  function modelStatus(): ModelsStatus {
    const status = asr.modelStatus()
    const speaker = speakerIdentifier.status()
    const current = settings.get()
    const progressFor = (fileName: string): ModelProgress | null => lastProgress?.file === fileName ? lastProgress : null
    const loading = status.loading || speaker.loading || preparing !== null
    return {
      asr: {
        ...status.asr,
        loading: status.asr.loading,
        progress: progressFor(LOCAL_ASR_MODEL),
        engine: LOCAL_ENGINE,
      },
      vad: {
        ...status.vad,
        loading: status.vad.loading,
        progress: progressFor(LOCAL_VAD_MODEL),
        files: [{ name: LOCAL_VAD_MODEL, exists: status.vad.size > 0, size: status.vad.size }],
      },
      speaker: {
        ready: speaker.ready,
        loaded: speaker.ready,
        loading: speaker.loading,
        progress: progressFor(LOCAL_MODEL_CATALOG.speaker.fileName),
        error: speaker.error ?? null,
        threshold: current.speakerThreshold,
        maxSpeakers: current.maxSpeakers,
        files: [{ name: LOCAL_MODEL_CATALOG.speaker.fileName, exists: speaker.ready, size: 0 }],
      },
      loading,
      preparing: preparing !== null,
      progress: lastProgress,
      error: lastModelError || status.error || speaker.error || null,
      updatedAt: new Date(now()).toISOString(),
    }
  }

  function cancelModelDownload(): boolean {
    if (!preparing) return false
    const current = preparing
    current.controller.abort(new Error('模型下载已取消'))
    lastProgress = null
    lastModelError = ''
    send('models', modelStatus())
    return true
  }

  function enqueueTemplateMutation<T>(task: () => Promise<T>): Promise<T> {
    const run = templateQueue.then(task, task)
    templateQueue = run.then(() => undefined, () => undefined)
    return run
  }

  async function downloadModels(): Promise<void> {
    if (activeMeetingId) throw new HttpError(409, '请先暂停记录，再检查并准备模型')
    if (transitioning) throw new HttpError(409, '会议状态正在切换，请稍后重试')
    if (preparing) return preparing.promise
    const controller = new AbortController()
    let entry: { controller: AbortController; promise: Promise<void> } | undefined
    const run = (async (): Promise<void> => {
      lastModelError = ''
      const reportProgress = (kind: LocalModelKind) => (percent: number): void => {
        if (controller.signal.aborted) return
        lastProgress = { file: LOCAL_MODEL_CATALOG[kind].fileName, percent }
        send('asr-progress', lastProgress)
      }
      const checkAborted = (): void => {
        if (controller.signal.aborted) throw new Error('模型下载已取消')
      }
      try {
        const asrPrepared = await modelManager.ensure('asr', reportProgress('asr'), controller.signal)
        checkAborted()
        const asrReady = await asr.retryModel('asr', asrPrepared.downloaded)
        checkAborted()
        if (!asrReady) throw new Error(asr.modelStatus().error || '本地识别模型不可用')
        const vadPrepared = await modelManager.ensure('vad', reportProgress('vad'), controller.signal)
        checkAborted()
        const vadReady = await asr.retryModel('vad', vadPrepared.downloaded)
        checkAborted()
        if (!vadReady) throw new Error(asr.modelStatus().error || '本地 VAD 模型不可用')
        if (settings.get().speakerEnabled) {
          const ok = await speakerIdentifier.prepare(controller.signal)
          checkAborted()
          if (!ok) {
            const detail = speakerIdentifier.status().error
            if (controller.signal.aborted || detail === '模型下载已取消') throw new Error('模型下载已取消')
            throw new Error(detail || '说话人模型下载、校验或加载失败')
          }
        }
        lastModelError = ''
      } catch (error) {
        if (controller.signal.aborted) {
          lastModelError = ''
          throw new Error('模型下载已取消')
        }
        lastModelError = error instanceof Error ? error.message : String(error)
        throw error
      } finally {
        lastProgress = null
        if (entry && preparing === entry) preparing = null
        send('models', modelStatus())
      }
    })()
    entry = { controller, promise: run }
    preparing = entry
    send('models', modelStatus())
    return run
  }

  async function handleAsr(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const meetingId = url.searchParams.get('sessionId') || ''
    if (!activeMeetingId || meetingId !== activeMeetingId || !store.get(meetingId)) {
      respondJson(res, 403, { error: '当前会议已停止或不存在' })
      return
    }
    const token = url.searchParams.get('stream') || ''
    if (!token || streamTokens.get(meetingId) !== token) {
      respondJson(res, 403, { error: '识别会话已失效，请重新开始记录' })
      return
    }
    const generation = generationOf(meetingId)
    const staleStream = (): boolean =>
      activeMeetingId !== meetingId ||
      !store.get(meetingId) ||
      streamTokens.get(meetingId) !== token ||
      generation !== generationOf(meetingId)
    const rejectStale = (): void => {
      if (!activeMeetingId || meetingId !== activeMeetingId || !store.get(meetingId)) {
        respondJson(res, 403, { error: '当前会议已停止或不存在' })
      } else {
        respondJson(res, 403, { error: '识别会话已失效，请重新开始记录' })
      }
    }
    const epoch = parseIndex(url.searchParams.get('epoch'), '音频段编号')
    const offset = parseIndex(url.searchParams.get('offset'), '音频偏移')
    const final = url.searchParams.get('final') === '1'
    if (url.searchParams.get('reset') === '1') {
      if (staleStream()) {
        rejectStale()
        return
      }
      bumpGeneration(meetingId)
      asr.reset(meetingId)
      clearAudio(meetingId)
      respondJson(res, 200, { ok: true })
      return
    }
    const body = await readBody(req, MAX_ASR_BYTES)
    if (staleStream()) {
      rejectStale()
      return
    }
    const samples = body.length === 0 && final ? new Float32Array(0) : pcmToSamples(body)
    if (!samples) {
      respondJson(res, 400, { error: '无效音频数据' })
      return
    }
    if (url.searchParams.get('vadOnly') === '1') {
      respondJson(res, 200, await asr.detect(meetingId, samples))
      return
    }
    if (staleStream()) {
      rejectStale()
      return
    }
    const key = `${meetingId}:${epoch}`

    if (!final) {
      collectAudio(meetingId, epoch, offset, samples)
      const result = await asr.feed(meetingId, samples, false, offset, epoch)
      if (result.loading) respondJson(res, 202, result)
      else respondJson(res, 200, result)
      return
    }

    const cached = finalResults.get(key)
    if (cached) {
      respondJson(res, 200, cached)
      return
    }
    const inflight = finalTasks.get(key)
    if (inflight) {
      const outcome = await inflight
      respondJson(res, outcome.status, outcome.body)
      return
    }

    const source = url.searchParams.get('source') === 'system' || url.searchParams.get('source') === 'mixed' ? 'system' : 'microphone'
    collectAudio(meetingId, epoch, offset, samples)
    const staleOutcome = (): FinalOutcome => ({
      status: 409,
      body: { error: '会议已清空或删除，已丢弃旧识别结果' },
    })
    const runFinal = async (): Promise<FinalOutcome> => {
      const result = await asr.feed(meetingId, samples, true, offset, epoch)
      if (result.loading) return { status: 202, body: result }
      if (activeMeetingId !== meetingId || generation !== generationOf(meetingId)) return staleOutcome()
      const meeting = store.get(meetingId)
      if (!meeting) return staleOutcome()
      if (!result.text.trim()) {
        takeAudio(meetingId, epoch)
        const body = { ...result }
        if (activeMeetingId === meetingId && generation === generationOf(meetingId)) finalResults.set(key, body)
        return { status: 200, body }
      }
      const segmentAudio = takeAudio(meetingId, epoch)
      const currentSettings = settings.get()
      let speaker: SpeakerResult | null = null
      if (currentSettings.speakerEnabled) {
        speaker = await speakerIdentifier.identify(
          meetingId,
          segmentAudio,
          currentSettings.speakerThreshold,
          currentSettings.maxSpeakers,
          meeting.speakers.map((item) => item.id),
        ).catch((error) => {
          console.warn('[dsh-meetscribe] Speaker identification failed:', error)
          speakerIdentifier.lastError = error instanceof Error ? error.message : String(error)
          return null
        })
      }
      if (activeMeetingId !== meetingId || generation !== generationOf(meetingId)) return staleOutcome()
      const stillMeeting = store.get(meetingId)
      if (!stillMeeting) return staleOutcome()
      const fallbackSpeakerId = stillMeeting.speakers.at(-1)?.id ?? SELF_SPEAKER_ID
      const speakerId = speaker?.speakerId ?? fallbackSpeakerId
      if (!speaker && stillMeeting.speakers.length === 0) store.ensureSpeaker(stillMeeting, speakerId, '我')
      const endMs = stillMeeting.startedAt && Number.isFinite(Date.parse(stillMeeting.startedAt))
        ? Math.max(0, now() - Date.parse(stillMeeting.startedAt))
        : 0
      const segment = await store.addSegment(meetingId, {
        speakerId,
        source,
        startMs: Math.max(0, endMs - Math.round(segmentAudio.length / 16)),
        endMs,
        rawText: result.rawText ?? result.text,
        displayText: currentSettings.fillerRemoval ? removeFillerWords(result.text) : result.text,
        speakerConfidence: speaker?.confidence,
      })
      const responseBody = { ...result, segmentId: segment.id, speakerId }
      if (activeMeetingId === meetingId && generation === generationOf(meetingId) && store.get(meetingId) === stillMeeting) {
        finalResults.set(key, responseBody)
      }
      return { status: 200, body: responseBody }
    }
    const task = runFinal()
    finalTasks.set(key, task)
    try {
      const outcome = await task
      respondJson(res, outcome.status, outcome.body)
    } finally {
      if (finalTasks.get(key) === task) finalTasks.delete(key)
    }
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isLoopbackRequest(req)) {
      respondJson(res, 403, { error: '仅允许本机访问' })
      return
    }
    if (!isAllowedHost(req, options.extraAllowedHosts)) {
      respondJson(res, 403, { error: '请求主机无效' })
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD' && !sameOriginRequest(req)) {
      respondJson(res, 403, { error: '请求来源无效' })
      return
    }
    const url = new URL(req.url ?? BASE_PATH, 'http://localhost')
    const path = url.pathname.startsWith(BASE_PATH) ? url.pathname.slice(BASE_PATH.length) || '/' : ''
    if (!path.startsWith('/')) {
      respondJson(res, 404, { error: '未找到请求的功能' })
      return
    }
    if (!options.disableRateLimit) {
      const address = req.socket.remoteAddress ?? 'local'
      const limit = path === '/asr' ? asrRateLimit : httpRateLimit
      if (!rateLimiter.hit(`${path === '/asr' ? 'asr' : 'http'}:${address}`, limit.max, limit.windowMs)) {
        respondJson(res, 429, { error: '请求过于频繁，请稍后重试' })
        return
      }
    }
    await ready

    if (path === '/' || path === '/health') {
      respondJson(res, 200, { ok: true, name: 'dsh-meetscribe', version: PLUGIN_VERSION, activeMeetingId })
      return
    }
    if (path === '/events') {
      if (clients.size >= maxSseClients) {
        respondJson(res, 503, { error: '实时连接数量已达上限' })
        return
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      res.write('retry: 1500\n\n')
      clients.add(res)
      const heartbeat = setInterval(() => {
        try {
          if (!res.writableEnded && !res.destroyed) res.write(': heartbeat\n\n')
        } catch {
          // Connection closed; cleanup runs on close.
        }
      }, 15000)
      heartbeat.unref?.()
      const cleanup = (): void => {
        clearInterval(heartbeat)
        clients.delete(res)
      }
      req.on('close', cleanup)
      res.on('close', cleanup)
      return
    }
    if (path === '/asr' && req.method === 'POST') {
      await handleAsr(req, res, url)
      return
    }
    if (path === '/settings/select-directory' && req.method === 'POST') {
      const selectDirectory = options.selectDirectory ?? selectWindowsDirectory
      respondJson(res, 200, { path: await selectDirectory() })
      return
    }
    if (path === '/settings') {
      if (req.method === 'GET') {
        respondJson(res, 200, settings.get())
        return
      }
      if (req.method === 'PUT') {
        const body = await readJson(req)
        const next = await settings.save(body)
        asr.markStale()
        send('settings', next)
        respondJson(res, 200, next)
        return
      }
    }
    if (path === '/models/status' && req.method === 'GET') {
      respondJson(res, 200, modelStatus())
      return
    }
    if (path === '/models/download' && req.method === 'POST') {
      await downloadModels()
      respondJson(res, 200, modelStatus())
      return
    }
    if (path === '/models/download/cancel' && req.method === 'POST') {
      const cancelled = cancelModelDownload()
      respondJson(res, 200, { ok: true, cancelled, status: modelStatus() })
      return
    }
    if (path === '/hotkey/status' && req.method === 'GET') {
      respondJson(res, 200, hotkeyStatus())
      return
    }
    if (path === '/minutes-tasks' && req.method === 'GET') {
      respondJson(res, 200, minutesTasks.list())
      return
    }
    if (path === '/minutes-models' && req.method === 'GET') {
      try {
        respondJson(res, 200, await listMinutesModels(ctx))
      } catch (error) {
        const detail = error instanceof Error ? error.message.trim() : ''
        throw new HttpError(502, detail ? detail.slice(0, 300) : '模型列表读取失败，请稍后重试')
      }
      return
    }
    if (path === '/minutes-templates' && req.method === 'GET') {
      respondJson(res, 200, templates.catalog(settings.get().minutesTemplateId))
      return
    }
    if (path === '/minutes-templates' && req.method === 'POST') {
      const fileName = url.searchParams.get('fileName') ?? ''
      const uploaded = await templates.upload(fileName, await readBody(req, MAX_TEMPLATE_BYTES))
      respondJson(res, 201, uploaded)
      return
    }
    if (path === '/minutes-templates/default' && req.method === 'PUT') {
      const body = await readJson(req)
      if (body.id !== null && typeof body.id !== 'string') throw new HttpError(400, '模板标识格式无效')
      const id = body.id === null ? null : body.id as string
      const catalog = await enqueueTemplateMutation(async () => {
        if (id !== null) await templates.snapshot(id)
        const next = await settings.save({ minutesTemplateId: id })
        send('settings', next)
        return templates.catalog(next.minutesTemplateId)
      })
      respondJson(res, 200, catalog)
      return
    }
    const templateMatch = path.match(/^\/minutes-templates\/([a-f0-9-]{36})$/)
    if (templateMatch && req.method === 'DELETE') {
      const id = templateMatch[1]!
      const catalog = await enqueueTemplateMutation(async () => {
        await templates.remove(id)
        if (settings.get().minutesTemplateId === id) {
          const next = await settings.save({ minutesTemplateId: null })
          send('settings', next)
        }
        return templates.catalog(settings.get().minutesTemplateId)
      })
      respondJson(res, 200, catalog)
      return
    }
    if (path === '/meetings' && req.method === 'GET') {
      respondJson(res, 200, store.list().map(summarizeMeeting))
      return
    }
    if (path === '/meetings' && req.method === 'DELETE') {
      if (minutesTasks.hasRunning()) {
        respondJson(res, 409, { error: '有会议纪要正在生成，请完成后再清空历史' })
        return
      }
      const all = store.list()
      for (const meeting of all) resetMeetingRuntime(meeting.id)
      if (activeMeetingId) {
        bumpGeneration(activeMeetingId)
        asr.reset(activeMeetingId)
        clearAudio(activeMeetingId)
        speakerIdentifier.reset(activeMeetingId)
        activeMeetingId = null
      }
      await store.deleteAll()
      minutesTasks.remove()
      send('minutes-tasks-removed', {})
      respondJson(res, 200, { ok: true })
      return
    }
    if (path === '/meetings' && req.method === 'POST') {
      const body = await readJson(req)
      if (body.title !== undefined && typeof body.title !== 'string') throw new HttpError(400, '会议标题格式无效')
      const meeting = await store.create(typeof body.title === 'string' ? body.title : undefined)
      respondJson(res, 201, publicMeeting(meeting))
      return
    }

    const match = path.match(/^\/meetings\/([^/]+)(?:\/(.*))?$/)
    if (!match) {
      respondJson(res, 404, { error: '未找到请求的功能' })
      return
    }
    const meetingId = decodePathSegment(match[1]!)
    const action = match[2] || ''
    const meeting = store.get(meetingId)
    if (!meeting) {
      respondJson(res, 404, { error: '会议不存在' })
      return
    }
    if (!action && req.method === 'GET') {
      respondJson(res, 200, publicMeeting(meeting))
      return
    }
    if (!action && req.method === 'PATCH') {
      const body = await readJson(req)
      const allowed = new Set(['title', 'metadata', 'vocabulary'])
      for (const key of Object.keys(body)) {
        if (!allowed.has(key)) throw new HttpError(400, `不允许修改的字段：${key}`)
      }
      const patch: Parameters<MeetingStore['update']>[1] = {}
      if (body.title !== undefined) patch.title = body.title as string
      if (body.metadata !== undefined) patch.metadata = body.metadata as Meeting['metadata']
      if (body.vocabulary !== undefined) patch.vocabulary = body.vocabulary as string[]
      const updated = await store.update(meetingId, patch)
      respondJson(res, 200, publicMeeting(updated))
      return
    }
    if (!action && req.method === 'DELETE') {
      if (minutesTasks.active(meetingId)) {
        respondJson(res, 409, { error: '该会议的纪要正在生成，请完成后再删除' })
        return
      }
      resetMeetingRuntime(meetingId)
      await store.delete(meetingId)
      minutesTasks.remove(meetingId)
      send('minutes-tasks-removed', { meetingId })
      respondJson(res, 200, { ok: true })
      return
    }
    if (action === 'clear' && req.method === 'POST') {
      if (minutesTasks.active(meetingId)) {
        respondJson(res, 409, { error: '该会议的纪要正在生成，请完成后再清空逐字稿' })
        return
      }
      resetMeetingRuntime(meetingId)
      const cleared = await store.clearTranscript(meetingId)
      minutesTasks.remove(meetingId)
      send('minutes-tasks-removed', { meetingId })
      respondJson(res, 200, publicMeeting(cleared))
      return
    }
    if (action === 'start' && req.method === 'POST') {
      if (meeting.status === 'completed') {
        respondJson(res, 409, { error: '已结束的会议不能重新开始记录，请新建会议' })
        return
      }
      if (preparing || transitioning) {
        respondJson(res, 409, { error: preparing ? '正在准备模型，请完成后再开始记录' : '会议状态正在切换，请稍后重试' })
        return
      }
      transitioning = true
      try {
        await pauseOtherActiveMeeting(meetingId)
        resetMeetingRuntime(meetingId)
        const startedAt = meeting.startedAt ?? new Date(now()).toISOString()
        const updated = await store.update(meetingId, { status: 'recording', startedAt, endedAt: '' })
        const streamToken = randomUUID()
        streamTokens.set(meetingId, streamToken)
        activeMeetingId = meetingId
        respondJson(res, 200, { ...publicMeeting(updated), streamToken })
      } finally {
        transitioning = false
      }
      return
    }
    if (action === 'pause' && req.method === 'POST') {
      if (meeting.status === 'completed') {
        respondJson(res, 409, { error: '已结束的会议不能暂停' })
        return
      }
      resetMeetingRuntime(meetingId, { resetSpeaker: false })
      const updated = await store.update(meetingId, { status: 'paused' })
      respondJson(res, 200, publicMeeting(updated))
      return
    }
    if (action === 'resume' && req.method === 'POST') {
      if (meeting.status === 'completed') {
        respondJson(res, 409, { error: '已结束的会议不能继续记录，请重新开始或新建会议' })
        return
      }
      if (preparing || transitioning) {
        respondJson(res, 409, { error: preparing ? '正在准备模型，请完成后再继续记录' : '会议状态正在切换，请稍后重试' })
        return
      }
      transitioning = true
      try {
        await pauseOtherActiveMeeting(meetingId)
        bumpGeneration(meetingId)
        asr.reset(meetingId)
        clearAudio(meetingId)
        const patch: Parameters<MeetingStore['update']>[1] = { status: 'recording' }
        if (!meeting.startedAt) patch.startedAt = new Date(now()).toISOString()
        const updated = await store.update(meetingId, patch)
        const streamToken = randomUUID()
        streamTokens.set(meetingId, streamToken)
        activeMeetingId = meetingId
        respondJson(res, 200, { ...publicMeeting(updated), streamToken })
      } finally {
        transitioning = false
      }
      return
    }
    if (action === 'finish' && req.method === 'POST') {
      if (meeting.status === 'completed') {
        respondJson(res, 409, { error: '会议已结束，无需重复结束' })
        return
      }
      resetMeetingRuntime(meetingId)
      const updated = await store.update(meetingId, { status: 'completed', endedAt: new Date(now()).toISOString() })
      respondJson(res, 200, publicMeeting(updated))
      return
    }
    if (action === 'segments' && req.method === 'POST') {
      const body = await readJson(req)
      const text = typeof body.text === 'string' ? body.text.trim() : ''
      if (!text) {
        respondJson(res, 400, { error: '记录内容不能为空' })
        return
      }
      const speakerId = typeof body.speakerId === 'string' && body.speakerId ? body.speakerId : meeting.speakers[0]?.id ?? SELF_SPEAKER_ID
      if (meeting.speakers.length === 0) store.ensureSpeaker(meeting, speakerId, '我')
      const endMs = meeting.startedAt && Number.isFinite(Date.parse(meeting.startedAt))
        ? Math.max(0, now() - Date.parse(meeting.startedAt))
        : 0
      const segment = await store.addSegment(meetingId, {
        speakerId,
        source: 'manual',
        startMs: endMs,
        endMs,
        rawText: text,
        displayText: text,
      })
      respondJson(res, 201, segment)
      return
    }
    const speakerMatch = action.match(/^speakers\/([^/]+)$/)
    if (speakerMatch && req.method === 'PATCH') {
      const body = await readJson(req)
      const updated = await store.renameSpeaker(meetingId, decodePathSegment(speakerMatch[1]!), typeof body.name === 'string' ? body.name : '')
      respondJson(res, 200, publicMeeting(updated))
      return
    }
    if (action === 'speakers/merge' && req.method === 'POST') {
      const body = await readJson(req)
      const sourceId = typeof body.sourceId === 'string' ? body.sourceId : ''
      const targetId = typeof body.targetId === 'string' ? body.targetId : ''
      const updated = await store.mergeSpeakers(meetingId, sourceId, targetId)
      if (sourceId !== targetId) speakerIdentifier.merge(meetingId, sourceId, targetId)
      respondJson(res, 200, publicMeeting(updated))
      return
    }
    const reassignMatch = action.match(/^segments\/([^/]+)\/speaker$/)
    if (reassignMatch && req.method === 'POST') {
      const body = await readJson(req)
      const updated = await store.reassignSegment(meetingId, decodePathSegment(reassignMatch[1]!), typeof body.speakerId === 'string' ? body.speakerId : '')
      respondJson(res, 200, publicMeeting(updated))
      return
    }
    if (action === 'conversation-prompt' && req.method === 'POST') {
      if (activeMeetingId === meetingId) {
        respondJson(res, 409, { error: '请先暂停录音，再在 DSH 对话中整理' })
        return
      }
      if (meeting.segments.length === 0) {
        respondJson(res, 400, { error: '当前会议还没有逐字稿，无法在 DSH 对话中整理' })
        return
      }
      respondJson(res, 200, { prompt: buildConversationMinutesPrompt(meeting) })
      return
    }
    if (action === 'generate' && req.method === 'POST') {
      if (activeMeetingId === meetingId) {
        respondJson(res, 409, { error: '请先暂停录音，再生成会议纪要' })
        return
      }
      if (meeting.segments.length === 0) {
        respondJson(res, 400, { error: '当前会议还没有逐字稿，无法生成纪要' })
        return
      }
      const task = minutesTasks.start(meeting, (progress, signal) =>
        generateWordMinutes(ctx, store, settings.get(), meetingId, progress, templates, signal))
      respondJson(res, 202, task)
      return
    }
    const previewMatch = action.match(/^documents\/(\d+)\/preview$/)
    if (previewMatch && req.method === 'GET') {
      const version = Number(previewMatch[1])
      const file = meeting.generatedFiles.find((item) => item.version === version)
      if (!file) {
        respondJson(res, 404, { error: '文件不存在' })
        return
      }
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(new HttpError(504, '预览生成超时，请稍后重试')), PREVIEW_TIMEOUT_MS)
      timeout.unref?.()
      const onClose = (): void => {
        if (!res.writableEnded) controller.abort(new HttpError(409, '预览请求已取消'))
      }
      res.on('close', onClose)
      let preview
      try {
        preview = await renderMinutesPdf(ctx, file, controller.signal)
      } catch (error) {
        if (controller.signal.aborted) {
          throw controller.signal.reason instanceof Error ? controller.signal.reason : new HttpError(504, '预览生成超时，请稍后重试')
        }
        throw error
      } finally {
        clearTimeout(timeout)
        res.off('close', onClose)
      }
      if (res.destroyed || res.writableEnded) return
      res.writeHead(200, {
        'content-type': 'application/pdf',
        'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(basename(file.path).replace(/\.docx$/i, '.pdf'))}`,
        'content-length': preview.pdf.byteLength,
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
      })
      res.end(Buffer.from(preview.pdf))
      return
    }
    respondJson(res, 405, { error: '不支持的操作' })
  }

  const pruneTimer = setInterval(() => rateLimiter.prune(Date.now(), Math.max(ASR_RATE_LIMIT.windowMs, DEFAULT_RATE_LIMIT.windowMs)), 60000)
  pruneTimer.unref?.()

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: BASE_PATH,
    // Harness 0.3 defaults unmatched routes to authenticated. Desktop injects
    // the owner cookie while forwarding dsh-app:// requests; Web sends its session cookie.
    auth: 'required',
    handler: (req: IncomingMessage, res: ServerResponse) => {
      void route(req, res).catch((error) => {
        const details = errorDetails(error)
        if (details.status >= 500) console.error('[dsh-meetscribe] Request failed:', error)
        if (res.writableEnded || res.destroyed) return
        if (res.headersSent) {
          res.end()
          return
        }
        respondJson(res, details.status, { error: details.message })
      })
    },
  }))

  ctx.effect(() => () => {
    if (meetingFlushTimer) clearTimeout(meetingFlushTimer)
    meetingFlushTimer = null
    clearInterval(pruneTimer)
    if (preparing) preparing.controller.abort(new Error('插件已停止'))
    minutesTasks.dispose()
    asr.dispose()
    if (hotkeyEnabled) stopGlobalHotkeyHelper()
    activeMeetingId = null
    rateLimiter.clear()
    for (const client of clients) {
      try { client.end() } catch { /* already closed */ }
    }
    clients.clear()
  })
}