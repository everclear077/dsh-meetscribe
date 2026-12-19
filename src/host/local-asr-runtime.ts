/**
 * Local transcribe.cpp ASR runtime with plugin-managed model files.
 *
 * SenseVoiceSmall-Q8_0.gguf is non-streaming. During a browser-delimited segment
 * we refresh a cached temporary result from immutable PCM snapshots; final=1
 * transcribes the complete segment. Meetings use Silero VAD segmentation through
 * detect(); RMS remains a compatibility fallback for other voice interactions.
 */
import { statSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import {
  TranscribeModel,
  type TranscriptionResult,
  type VadResult,
} from 'transcribe-cpp'
import { fileSha256 } from './download.ts'
import { LOCAL_MODEL_CATALOG, type LocalModelPaths } from './model-manager.ts'

export const LOCAL_ASR_MODEL = LOCAL_MODEL_CATALOG.asr.fileName
export const LOCAL_VAD_MODEL = LOCAL_MODEL_CATALOG.vad.fileName
export const LOCAL_ENGINE = 'transcribe.cpp-0.4.1'

const SAMPLE_RATE = 16000
const MAX_MODEL_SAMPLES = SAMPLE_RATE * 30
const PARTIAL_MIN_SAMPLES = SAMPLE_RATE * 0.4
const PARTIAL_INTERVAL_MS = 900
const PARTIAL_MIN_NEW_SAMPLES = SAMPLE_RATE * 0.3
const SEGMENT_IDLE_MS = 90000

function fileSize(path: string): number {
  if (!path) return 0
  try {
    const stat = statSync(path)
    return stat.isFile() ? stat.size : 0
  } catch {
    return 0
  }
}

const verifiedHashCache = new Map<string, Promise<string>>()

async function cachedFileSha256(path: string, size: number, mtimeMs: number): Promise<string> {
  const key = `${path}|${size}|${Math.trunc(mtimeMs)}`
  let pending = verifiedHashCache.get(key)
  if (!pending) {
    pending = fileSha256(path).catch((error) => {
      verifiedHashCache.delete(key)
      throw error
    })
    if (verifiedHashCache.size >= 16) {
      const oldest = verifiedHashCache.keys().next().value
      if (oldest !== undefined) verifiedHashCache.delete(oldest)
    }
    verifiedHashCache.set(key, pending)
  }
  return pending
}

/** Verify the local model file against the pinned catalog size and SHA-256 before loading. */
export async function verifyLocalModelFile(kind: 'asr' | 'vad', path: string): Promise<string | null> {
  const definition = LOCAL_MODEL_CATALOG[kind]
  const label = kind === 'asr' ? '识别' : 'VAD '
  let info
  try {
    info = await stat(path)
  } catch {
    return kind === 'asr' ? missingModelMessage(path) : missingVadModelMessage(path)
  }
  if (!info.isFile()) return `本地${label}模型路径不是普通文件：${path}`
  if (info.size !== definition.size) {
    return `本地${label}模型文件大小校验失败（期望 ${definition.size}，实际 ${info.size}），请重新下载模型`
  }
  let digest: string
  try {
    digest = await cachedFileSha256(path, info.size, info.mtimeMs)
  } catch (error) {
    return `无法读取本地${label}模型文件：${error instanceof Error ? error.message : String(error)}`
  }
  if (digest !== definition.sha256) return `本地${label}模型文件 SHA-256 校验失败，请重新下载模型`
  return null
}

export interface AsrRuntimeOptions {
  senseITN: () => boolean
  broadcast: (event: string, payload: unknown) => void
  replaceText?: (text: string) => string
  /** Plugin-managed paths; explicit values also keep integration tests isolated. */
  modelPaths: LocalModelPaths
}

export interface LocalAsrModel {
  readonly roles: readonly string[]
  readonly capabilities: { nativeSampleRate: number; maxAudioMs: number; supportsStreaming: boolean }
  readonly arch: string
  readonly variant: string
  transcribe(pcm: Float32Array, options: { timestamps: 'none'; itn: 'on' | 'off' }): Promise<TranscriptionResult>
  dispose(): void
}

export interface LocalVadSession {
  streamFeed(pcm: Float32Array): Promise<VadResult>
  streamReset(): Promise<void>
  dispose(): void
}

export interface LocalVadModel {
  createVadSession(): LocalVadSession
  dispose(): void
}

export interface LocalRuntimeDependencies {
  loadAsrModel?: (path: string) => Promise<LocalAsrModel>
  loadVadModel?: (path: string) => Promise<LocalVadModel>
  /** Optional model integrity verifier; defaults to the pinned catalog when using production loaders. */
  verifyModel?: (kind: 'asr' | 'vad', path: string) => Promise<string | null>
  now?: () => number
}

export interface AsrRuntime {
  feed(
    sessionId: string,
    samples: Float32Array,
    final: boolean,
    offset?: number,
    epoch?: number,
    manualPressed?: boolean,
  ): Promise<{ text: string; rawText?: string; loading?: boolean; endpoint?: boolean; isSpeech?: boolean }>
  detect(sessionId: string, samples: Float32Array): Promise<{ isSpeech: boolean; available: boolean }>
  reset(sessionId: string): void
  dispose(): void
  modelStatus(): ModelsStatus
  retryModel(kind: 'asr' | 'vad', reload?: boolean): Promise<boolean>
  warmup(): void
  markStale(): void
}

export interface ModelFileStatus {
  name: string
  exists: boolean
  size: number
}

export interface ModelsStatus {
  asr: {
    repo: string
    ready: boolean
    loaded: boolean
    loading: boolean
    files: ModelFileStatus[]
    arch?: string
    variant?: string
    streaming: false
    error?: string
  }
  vad: { repo: string; ready: boolean; loaded: boolean; loading: boolean; size: number; error?: string }
  loading: boolean
  error?: string
  progress: null
}

/** PCM f32 LE payload -> Float32Array (length alignment checked). */
export function pcmToSamples(buf: Buffer): Float32Array | null {
  if (buf.length % 4 !== 0) return null
  return new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4)
}

interface SegmentState {
  chunks: Float32Array[]
  fed: number
  text: string
  lastAttemptAt: number
  lastAttemptSamples: number
  lastActivity: number
  generation: number
  pending?: { samples: number; promise: Promise<string> }
}

function missingModelMessage(path: string): string {
  return `未找到本地识别模型：${path}。请打开左侧 MeetScribe 的“识别设置”，点击“检查并准备模型”。`
}

function missingVadModelMessage(path: string): string {
  return `未找到本地 VAD 模型：${path || LOCAL_VAD_MODEL}。请打开左侧 MeetScribe 的“识别设置”，点击“检查并准备模型”。`
}

export function createAsrRuntime(
  options: AsrRuntimeOptions,
  dependencies: LocalRuntimeDependencies = {},
): AsrRuntime {
  const paths = options.modelPaths
  const now = dependencies.now ?? Date.now
  const loadAsr = dependencies.loadAsrModel ?? ((path: string) => TranscribeModel.load(path, { backend: 'cpu' }))
  const loadVad = dependencies.loadVadModel ?? ((path: string) => TranscribeModel.load(path, { backend: 'cpu' }))
  const verifyAsrModel = dependencies.verifyModel
    ? (path: string) => dependencies.verifyModel!('asr', path)
    : dependencies.loadAsrModel ? null : (path: string) => verifyLocalModelFile('asr', path)
  const verifyVadModel = dependencies.verifyModel
    ? (path: string) => dependencies.verifyModel!('vad', path)
    : dependencies.loadVadModel ? null : (path: string) => verifyLocalModelFile('vad', path)
  const segments = new Map<string, Map<number, SegmentState>>()
  const finalized = new Map<string, Map<number, string>>()
  const finalizing = new Map<string, Map<number, Promise<string>>>()
  const resetGenerations = new Map<string, number>()
  const detectSessions = new Map<string, { session: LocalVadSession; lastUse: number }>()
  let asrModel: LocalAsrModel | null = null
  let vadModel: LocalVadModel | null = null
  let asrLoading: Promise<LocalAsrModel | null> | null = null
  let vadLoading: Promise<LocalVadModel | null> | null = null
  let asrError = fileSize(paths.asr) > 0 ? '' : missingModelMessage(paths.asr)
  let vadError = ''
  let asrFailed = fileSize(paths.asr) === 0
  let vadFailed = false
  let disposed = false
  let asrQueue: Promise<unknown> = Promise.resolve()
  let vadQueue: Promise<unknown> = Promise.resolve()
  const lastBroadcastError: { asr?: string; vad?: string } = {}

  const setModelError = (kind: 'asr' | 'vad', message: string, broadcast = true): void => {
    if (kind === 'asr') asrError = message
    else vadError = message
    if (broadcast && lastBroadcastError[kind] !== message) {
      lastBroadcastError[kind] = message
      options.broadcast('asr-error', { kind, message })
    }
  }

  const reportError = (kind: 'asr' | 'vad', error: unknown): void => {
    setModelError(kind, error instanceof Error ? error.message : String(error), true)
  }

  const clearError = (kind: 'asr' | 'vad'): void => {
    if (kind === 'asr') asrError = ''
    else vadError = ''
    lastBroadcastError[kind] = undefined
  }

  const ensureAsrModel = async (): Promise<LocalAsrModel | null> => {
    if (asrModel) return asrModel
    if (disposed) return null
    if (!paths.asr || fileSize(paths.asr) === 0) {
      asrFailed = true
      asrError = missingModelMessage(paths.asr)
      return null
    }
    // A failed verification/load is sticky until retryModel() explicitly clears it.
    if (asrFailed && !asrLoading) return null
    if (!asrLoading) {
      asrLoading = (async (): Promise<LocalAsrModel | null> => {
        if (verifyAsrModel) {
          const problem = await verifyAsrModel(paths.asr)
          if (problem) {
            reportError('asr', new Error(problem))
            asrFailed = true
            return null
          }
        }
        if (disposed) return null
        const loaded = await loadAsr(paths.asr)
        if (!loaded.roles.includes('asr')) throw new Error('本地模型不包含 ASR 能力')
        if (loaded.capabilities.nativeSampleRate !== SAMPLE_RATE) throw new Error('本地模型采样率不是 16 kHz')
        if (loaded.capabilities.maxAudioMs < 12000) throw new Error('本地模型不支持当前 12 秒会议分段')
        if (disposed) {
          loaded.dispose()
          return null
        }
        asrModel = loaded
        asrFailed = false
        clearError('asr')
        options.broadcast('asr-ready', { kind: 'asr', engine: LOCAL_ENGINE, model: LOCAL_ASR_MODEL })
        return loaded
      })()
        .catch((error: unknown) => {
          const detail = error instanceof Error ? error.message : String(error)
          reportError('asr', new Error(/本地.*模型/.test(detail) ? detail : `本地识别模型加载失败：${detail}`))
          asrFailed = true
          return null
        })
        .finally(() => {
          asrLoading = null
        })
    }
    return asrLoading
  }

  const ensureVadModel = async (): Promise<LocalVadModel | null> => {
    if (vadModel) return vadModel
    if (disposed) return null
    if (!paths.vad || fileSize(paths.vad) === 0) {
      vadFailed = true
      if (!vadError) vadError = missingVadModelMessage(paths.vad)
      return null
    }
    if (vadFailed && !vadLoading) return null
    if (!vadLoading) {
      vadLoading = (async (): Promise<LocalVadModel | null> => {
        if (verifyVadModel) {
          const problem = await verifyVadModel(paths.vad)
          if (problem) {
            reportError('vad', new Error(problem))
            vadFailed = true
            return null
          }
        }
        if (disposed) return null
        const loaded = await loadVad(paths.vad)
        if (disposed) {
          loaded.dispose()
          return null
        }
        vadModel = loaded
        vadFailed = false
        clearError('vad')
        options.broadcast('asr-ready', { kind: 'vad', engine: LOCAL_ENGINE, model: LOCAL_VAD_MODEL })
        return loaded
      })()
        .catch((error: unknown) => {
          const detail = error instanceof Error ? error.message : String(error)
          reportError('vad', new Error(/本地.*模型/.test(detail) ? detail : `本地 VAD 模型加载失败：${detail}`))
          vadFailed = true
          return null
        })
        .finally(() => {
          vadLoading = null
        })
    }
    return vadLoading
  }

  const enqueueAsr = <T>(work: () => Promise<T>): Promise<T> => {
    const result = asrQueue.then(work, work)
    asrQueue = result.then(() => undefined, () => undefined)
    return result
  }
  const enqueueVad = <T>(work: () => Promise<T>): Promise<T> => {
    const result = vadQueue.then(work, work)
    vadQueue = result.then(() => undefined, () => undefined)
    return result
  }

  const snapshot = (segment: SegmentState): Float32Array => {
    const pcm = new Float32Array(segment.fed)
    let offset = 0
    for (const chunk of segment.chunks) {
      pcm.set(chunk, offset)
      offset += chunk.length
    }
    return pcm
  }

  const transcribe = async (model: LocalAsrModel, pcm: Float32Array): Promise<string> => {
    if (pcm.length === 0) return ''
    const result = await enqueueAsr(() => model.transcribe(pcm, {
      timestamps: 'none',
      itn: options.senseITN() ? 'on' : 'off',
    }))
    if (asrError) {
      clearError('asr')
      options.broadcast('asr-ready', { kind: 'asr', engine: LOCAL_ENGINE, model: LOCAL_ASR_MODEL, recovered: true })
    }
    return result.text.trim()
  }

  const removeSegment = (sessionId: string, epoch: number): void => {
    const session = segments.get(sessionId)
    session?.delete(epoch)
    if (session?.size === 0) segments.delete(sessionId)
  }

  const maybeStartPartial = (sessionId: string, epoch: number, segment: SegmentState): void => {
    const time = now()
    if (
      segment.pending ||
      segment.fed < PARTIAL_MIN_SAMPLES ||
      segment.fed - segment.lastAttemptSamples < PARTIAL_MIN_NEW_SAMPLES ||
      time - segment.lastAttemptAt < PARTIAL_INTERVAL_MS
    ) return
    const model = asrModel
    if (!model) return
    const pcm = snapshot(segment)
    segment.lastAttemptAt = time
    segment.lastAttemptSamples = segment.fed
    const promise = transcribe(model, pcm)
      .then((text) => {
        const current = segments.get(sessionId)?.get(epoch)
        if (current === segment && current.generation === (resetGenerations.get(sessionId) ?? 0)) {
          current.text = text
        }
        return text
      })
      .catch((error: unknown) => {
        reportError('asr', error)
        throw error
      })
    segment.pending = { samples: pcm.length, promise }
    void promise.catch(() => undefined).finally(() => {
      if (segment.pending?.promise === promise) segment.pending = undefined
    })
  }

  const appendAudio = (segment: SegmentState, samples: Float32Array, offset: number): void => {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > segment.fed) throw new Error('AUDIO_OFFSET_GAP')
    const end = offset + samples.length
    if (end <= segment.fed) return
    const increment = samples.subarray(Math.max(0, segment.fed - offset))
    if (segment.fed + increment.length > MAX_MODEL_SAMPLES) throw new Error('SenseVoice 单段音频不能超过 30 秒')
    segment.chunks.push(increment.slice())
    segment.fed += increment.length
    segment.lastActivity = now()
  }

  const cachedFinal = (sessionId: string, epoch: number): string | undefined =>
    finalized.get(sessionId)?.get(epoch)

  const feedRaw: AsrRuntime['feed'] = async (
    sessionId,
    samples,
    final,
    offset = 0,
    epoch = 0,
  ) => {
    if (disposed) return { text: '' }
    const cached = cachedFinal(sessionId, epoch)
    if (cached !== undefined) return { text: cached }
    const pendingFinal = finalizing.get(sessionId)?.get(epoch)
    if (pendingFinal) return { text: final ? await pendingFinal : '' }

    let session = segments.get(sessionId)
    if (!session) {
      session = new Map()
      segments.set(sessionId, session)
    }
    let segment = session.get(epoch)
    if (!segment) {
      if (samples.length === 0 && final) return { text: '' }
      segment = {
        chunks: [],
        fed: 0,
        text: '',
        lastAttemptAt: -Infinity,
        lastAttemptSamples: 0,
        lastActivity: now(),
        generation: resetGenerations.get(sessionId) ?? 0,
      }
      session.set(epoch, segment)
    }
    appendAudio(segment, samples, offset)

    if (!final) {
      if (!asrModel) {
        if (asrError && !asrLoading) throw new Error(asrError)
        void ensureAsrModel()
        return { text: '', loading: true }
      }
      const model = await ensureAsrModel()
      if (!model) throw new Error(asrError || '本地识别模型加载失败，请检查模型文件后重试')
      if (segments.get(sessionId)?.get(epoch) !== segment) return { text: '' }
      maybeStartPartial(sessionId, epoch, segment)
      return { text: segment.text }
    }

    // Register final work before the first await so a concurrent retry shares it.
    removeSegment(sessionId, epoch)
    const generation = segment.generation
    const promise = (async (): Promise<string> => {
      const model = await ensureAsrModel()
      if (!model) throw new Error(asrError || '本地识别模型加载失败，请检查模型文件后重试')
      if ((resetGenerations.get(sessionId) ?? 0) !== generation) return ''
      if (segment.pending?.samples === segment.fed) return segment.pending.promise
      return transcribe(model, snapshot(segment))
    })()
    let sessionFinalizing = finalizing.get(sessionId)
    if (!sessionFinalizing) {
      sessionFinalizing = new Map()
      finalizing.set(sessionId, sessionFinalizing)
    }
    sessionFinalizing.set(epoch, promise)
    try {
      const text = await promise
      if (!disposed && (resetGenerations.get(sessionId) ?? 0) === generation) {
        let sessionFinalized = finalized.get(sessionId)
        if (!sessionFinalized) {
          sessionFinalized = new Map()
          finalized.set(sessionId, sessionFinalized)
        }
        sessionFinalized.set(epoch, text)
        if (sessionFinalized.size > 32) {
          const first = sessionFinalized.keys().next().value
          if (first !== undefined) sessionFinalized.delete(first)
        }
      }
      return { text }
    } catch (error) {
      reportError('asr', error)
      throw error
    } finally {
      const current = finalizing.get(sessionId)
      if (current?.get(epoch) === promise) {
        current.delete(epoch)
        if (current.size === 0) finalizing.delete(sessionId)
      }
    }
  }

  const feed: AsrRuntime['feed'] = async (...args) => {
    const out = await feedRaw(...args)
    if (!out.text) return out
    return { ...out, rawText: out.text, text: options.replaceText?.(out.text) ?? out.text }
  }

  const resetDetect = (sessionId: string): void => {
    const current = detectSessions.get(sessionId)
    detectSessions.delete(sessionId)
    if (!current) return
    void enqueueVad(async () => {
      try { await current.session.streamReset() } catch { /* best effort */ }
      current.session.dispose()
    })
  }

  const sweep = (): void => {
    const time = now()
    for (const [sessionId, session] of segments) {
      for (const [epoch, segment] of session) {
        if (time - segment.lastActivity > SEGMENT_IDLE_MS) session.delete(epoch)
      }
      if (session.size === 0) segments.delete(sessionId)
    }
    for (const sessionId of finalized.keys()) {
      if (!segments.has(sessionId) && !finalizing.has(sessionId)) finalized.delete(sessionId)
    }
    for (const [sessionId, current] of detectSessions) {
      if (time - current.lastUse > SEGMENT_IDLE_MS) resetDetect(sessionId)
    }
  }
  const sweepTimer = setInterval(sweep, 30000)
  sweepTimer.unref?.()

  return {
    feed,
    detect: async (sessionId, samples) => {
      const model = await ensureVadModel()
      if (!model || disposed) return { isSpeech: false, available: false }
      let current = detectSessions.get(sessionId)
      if (!current) {
        current = { session: model.createVadSession(), lastUse: now() }
        detectSessions.set(sessionId, current)
      }
      current.lastUse = now()
      try {
        const result = await enqueueVad(() => current!.session.streamFeed(samples))
        const probability = result.probs.at(-1) ?? 0
        return { isSpeech: probability >= 0.35, available: true }
      } catch (error) {
        reportError('vad', error)
        resetDetect(sessionId)
        return { isSpeech: false, available: false }
      }
    },
    reset: (sessionId) => {
      segments.delete(sessionId)
      finalized.delete(sessionId)
      finalizing.delete(sessionId)
      resetGenerations.set(sessionId, (resetGenerations.get(sessionId) ?? 0) + 1)
      resetDetect(sessionId)
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      clearInterval(sweepTimer)
      segments.clear()
      finalized.clear()
      finalizing.clear()
      resetGenerations.clear()
      for (const sessionId of [...detectSessions.keys()]) resetDetect(sessionId)
      const model = asrModel
      const vad = vadModel
      asrModel = null
      vadModel = null
      void asrQueue.finally(() => model?.dispose())
      void vadQueue.finally(() => vad?.dispose())
    },
    warmup: () => {
      void ensureAsrModel()
      void ensureVadModel()
    },
    markStale: () => {
      // ITN is read for each inference, so no loaded model needs rebuilding.
    },
    modelStatus: () => {
      const asrSize = fileSize(paths.asr)
      const vadSize = fileSize(paths.vad)
      return {
        asr: {
          repo: LOCAL_ENGINE,
          ready: asrModel !== null,
          loaded: asrModel !== null,
          loading: asrLoading !== null,
          files: [{ name: LOCAL_ASR_MODEL, exists: asrSize > 0, size: asrSize }],
          arch: asrModel?.arch,
          variant: asrModel?.variant,
          streaming: false,
          error: asrError || undefined,
        },
        vad: {
          repo: LOCAL_ENGINE,
          ready: vadModel !== null,
          loaded: vadModel !== null,
          loading: vadLoading !== null,
          size: vadSize,
          error: vadError || undefined,
        },
        loading: asrLoading !== null || vadLoading !== null,
        error: asrError || vadError || undefined,
        progress: null,
      }
    },
    retryModel: async (kind, reload = false) => {
      if (kind === 'asr') {
        if (reload) {
          if (asrLoading) await asrLoading
          const previous = asrModel
          asrModel = null
          await asrQueue
          previous?.dispose()
        }
        clearError('asr')
        asrFailed = false
        const loaded = await ensureAsrModel()
        if (!loaded && asrError) setModelError('asr', asrError, true)
        return loaded !== null
      }
      if (reload) {
        if (vadLoading) await vadLoading
        for (const sessionId of [...detectSessions.keys()]) resetDetect(sessionId)
        const previous = vadModel
        vadModel = null
        await vadQueue
        previous?.dispose()
      }
      clearError('vad')
      vadFailed = false
      const loaded = await ensureVadModel()
      if (!loaded && vadError) setModelError('vad', vadError, true)
      return loaded !== null
    },
  }
}
