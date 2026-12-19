import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ValidationError } from '../shared/errors.ts'
import {
  DEFAULT_METADATA,
  SPEAKER_COLORS,
  type AudioSource,
  type GeneratedFile,
  type Meeting,
  type MeetingMetadata,
  type MeetingStatus,
  type SegmentStatus,
  type Speaker,
  type TranscriptSegment,
} from '../shared/types.ts'

export type StoreEvent = { type: 'meeting-updated' | 'meeting-deleted'; meetingId: string }

const MAX_TITLE_CHARS = 200
const MAX_TEXT_CHARS = 20000
const MAX_NOTES_CHARS = 5000
const MAX_SPEAKER_NAME_CHARS = 40
const MAX_SPEAKERS = 64
const MAX_SEGMENTS = 200000
const MAX_VOCABULARY = 200
const MAX_GENERATED_FILES = 500
const MAX_ID_CHARS = 80
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/
const STATUSES: ReadonlySet<MeetingStatus> = new Set(['idle', 'recording', 'paused', 'finalizing', 'completed', 'error'])
const SOURCES: ReadonlySet<AudioSource> = new Set(['microphone', 'system', 'manual'])
const SEGMENT_STATUSES: ReadonlySet<SegmentStatus> = new Set(['partial', 'final', 'failed'])
const METADATA_KEYS = new Set<keyof MeetingMetadata>([
  'topic', 'location', 'format', 'host', 'recorder', 'attendees', 'absentees', 'project', 'confidentiality', 'notes',
])
const FORMATS: ReadonlySet<MeetingMetadata['format']> = new Set(['offline', 'online', 'hybrid'])
const CONFIDENTIALITIES: ReadonlySet<MeetingMetadata['confidentiality']> = new Set(['internal', 'confidential', 'public'])

const TEXT_LIMITS: Partial<Record<keyof MeetingMetadata, number>> = {
  topic: 200,
  location: 200,
  host: 100,
  recorder: 100,
  project: 200,
  notes: MAX_NOTES_CHARS,
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isoString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() && Number.isFinite(Date.parse(value)) ? value : fallback
}

function cleanString(value: unknown, max: number, fallback = ''): string {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim().slice(0, max)
  return trimmed || fallback
}

function cleanTags(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const clean = item.trim().slice(0, 80)
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= 100) break
  }
  return out
}

function validateTags(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new ValidationError(`${label}必须是字符串列表`)
  if (value.length > 100) throw new ValidationError(`${label}不能超过 100 项`)
  for (const item of value) {
    if (typeof item !== 'string') throw new ValidationError(`${label}必须是字符串列表`)
    if (item.trim().length > 80) throw new ValidationError(`${label}单项不能超过 80 个字符`)
  }
  return cleanTags(value)
}

function normalizeMetadata(input: unknown): MeetingMetadata {
  const value = isRecord(input) ? input : {}
  const format = typeof value.format === 'string' && FORMATS.has(value.format as MeetingMetadata['format'])
    ? value.format as MeetingMetadata['format']
    : DEFAULT_METADATA.format
  const confidentiality = typeof value.confidentiality === 'string' && CONFIDENTIALITIES.has(value.confidentiality as MeetingMetadata['confidentiality'])
    ? value.confidentiality as MeetingMetadata['confidentiality']
    : DEFAULT_METADATA.confidentiality
  return {
    topic: cleanString(value.topic, 200),
    location: cleanString(value.location, 200),
    format,
    host: cleanString(value.host, 100),
    recorder: cleanString(value.recorder, 100),
    attendees: cleanTags(value.attendees),
    absentees: cleanTags(value.absentees),
    project: cleanString(value.project, 200),
    confidentiality,
    notes: cleanString(value.notes, MAX_NOTES_CHARS),
  }
}

function validateMetadataPatch(input: unknown): Partial<MeetingMetadata> {
  if (!isRecord(input)) throw new ValidationError('会议元数据格式无效')
  const patch: Partial<MeetingMetadata> = {}
  for (const [key, raw] of Object.entries(input)) {
    if (!METADATA_KEYS.has(key as keyof MeetingMetadata)) throw new ValidationError(`未知的元数据字段：${key}`)
    switch (key as keyof MeetingMetadata) {
      case 'format':
        if (typeof raw !== 'string' || !FORMATS.has(raw as MeetingMetadata['format'])) throw new ValidationError('会议形式无效')
        patch.format = raw as MeetingMetadata['format']
        break
      case 'confidentiality':
        if (typeof raw !== 'string' || !CONFIDENTIALITIES.has(raw as MeetingMetadata['confidentiality'])) throw new ValidationError('保密级别无效')
        patch.confidentiality = raw as MeetingMetadata['confidentiality']
        break
      case 'attendees':
        patch.attendees = validateTags(raw, '参会人员')
        break
      case 'absentees':
        patch.absentees = validateTags(raw, '缺席人员')
        break
      default: {
        const limit = TEXT_LIMITS[key as keyof MeetingMetadata] ?? 200
        if (typeof raw !== 'string') throw new ValidationError(`字段 ${key} 必须是文本`)
        if (raw.trim().length > limit) throw new ValidationError(`字段 ${key} 不能超过 ${limit} 个字符`)
        patch[key as 'topic' | 'location' | 'host' | 'recorder' | 'project' | 'notes'] = raw.trim()
      }
    }
  }
  return patch
}

function normalizeSpeaker(input: unknown, index: number): Speaker | null {
  if (!isRecord(input)) return null
  const id = typeof input.id === 'string' && SAFE_ID.test(input.id) ? input.id : `speaker-${index + 1}`
  const color = typeof input.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(input.color)
    ? input.color
    : SPEAKER_COLORS[index % SPEAKER_COLORS.length]
  const speaker: Speaker = {
    id,
    name: cleanString(input.name, MAX_SPEAKER_NAME_CHARS, `发言人 ${index + 1}`),
    color,
    confirmed: input.confirmed === true,
  }
  if (input.manuallyAssigned === true) speaker.manuallyAssigned = true
  return speaker
}

function normalizeSegment(input: unknown, meetingId: string, now: string): TranscriptSegment | null {
  if (!isRecord(input)) return null
  const speakerId = typeof input.speakerId === 'string' && SAFE_ID.test(input.speakerId) ? input.speakerId : ''
  if (!speakerId) return null
  const source = typeof input.source === 'string' && SOURCES.has(input.source as AudioSource)
    ? input.source as AudioSource
    : 'microphone'
  const rawText = typeof input.rawText === 'string' ? input.rawText.slice(0, MAX_TEXT_CHARS) : ''
  const displayText = typeof input.displayText === 'string' ? input.displayText.slice(0, MAX_TEXT_CHARS) : rawText
  const startMs = typeof input.startMs === 'number' && Number.isFinite(input.startMs) && input.startMs >= 0 ? input.startMs : 0
  const endMsRaw = typeof input.endMs === 'number' && Number.isFinite(input.endMs) && input.endMs >= startMs ? input.endMs : startMs
  const status = typeof input.status === 'string' && SEGMENT_STATUSES.has(input.status as SegmentStatus)
    ? input.status as SegmentStatus
    : 'final'
  const segment: TranscriptSegment = {
    id: typeof input.id === 'string' && SAFE_ID.test(input.id) ? input.id : randomUUID(),
    meetingId,
    speakerId,
    source,
    startMs,
    endMs: endMsRaw,
    rawText,
    displayText,
    revision: typeof input.revision === 'number' && Number.isSafeInteger(input.revision) && input.revision >= 1 ? input.revision : 1,
    status,
    createdAt: isoString(input.createdAt, now),
    updatedAt: isoString(input.updatedAt, now),
  }
  if (typeof input.speakerConfidence === 'number' && Number.isFinite(input.speakerConfidence) && input.speakerConfidence >= 0 && input.speakerConfidence <= 1) {
    segment.speakerConfidence = input.speakerConfidence
  }
  if (input.manuallyAssigned === true) segment.manuallyAssigned = true
  return segment
}

function normalizeGeneratedFiles(input: unknown): GeneratedFile[] {
  if (!Array.isArray(input)) return []
  const out: GeneratedFile[] = []
  const versions = new Set<number>()
  for (const item of input) {
    if (!isRecord(item)) continue
    if (typeof item.path !== 'string' || !item.path.trim() || item.path.length > 4096) continue
    const version = typeof item.version === 'number' && Number.isSafeInteger(item.version) && item.version >= 1 ? item.version : out.length + 1
    if (versions.has(version)) continue
    versions.add(version)
    out.push({ path: item.path, version, createdAt: isoString(item.createdAt, new Date(0).toISOString()) })
    if (out.length >= MAX_GENERATED_FILES) break
  }
  return out
}

/** Rebuild a clean Meeting from persisted JSON, dropping legacy embedding fields and unknown keys. */
function normalizeMeeting(input: unknown): Meeting | null {
  if (!isRecord(input)) return null
  if (typeof input.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.id)) return null
  const now = new Date().toISOString()
  const createdAt = isoString(input.createdAt, now)
  const status = typeof input.status === 'string' && STATUSES.has(input.status as MeetingStatus)
    ? input.status as MeetingStatus
    : 'idle'
  const meeting: Meeting = {
    id: input.id,
    title: cleanString(input.title, MAX_TITLE_CHARS, '未命名会议'),
    status: status === 'recording' || status === 'paused' || status === 'finalizing' ? 'idle' : status,
    createdAt,
    updatedAt: isoString(input.updatedAt, createdAt),
    metadata: normalizeMetadata(input.metadata),
    speakers: [],
    segments: [],
    vocabulary: [],
    generatedFiles: normalizeGeneratedFiles(input.generatedFiles),
  }
  if (typeof input.startedAt === 'string' && input.startedAt.trim()) meeting.startedAt = isoString(input.startedAt, createdAt)
  if (typeof input.endedAt === 'string' && input.endedAt.trim()) meeting.endedAt = isoString(input.endedAt, createdAt)

  const seenSpeakers = new Set<string>()
  if (Array.isArray(input.speakers)) {
    for (const item of input.speakers) {
      if (meeting.speakers.length >= MAX_SPEAKERS) break
      const speaker = normalizeSpeaker(item, meeting.speakers.length)
      if (!speaker || seenSpeakers.has(speaker.id)) continue
      seenSpeakers.add(speaker.id)
      meeting.speakers.push(speaker)
    }
  }

  const seenSegments = new Set<string>()
  if (Array.isArray(input.segments)) {
    for (const item of input.segments) {
      if (meeting.segments.length >= MAX_SEGMENTS) break
      const segment = normalizeSegment(item, meeting.id, now)
      if (!segment || seenSegments.has(segment.id)) continue
      seenSegments.add(segment.id)
      if (!meeting.speakers.some((speaker) => speaker.id === segment.speakerId)) {
        if (meeting.speakers.length < MAX_SPEAKERS) {
          const added = normalizeSpeaker({ id: segment.speakerId }, meeting.speakers.length)
          if (added) meeting.speakers.push(added)
        } else {
          segment.speakerId = meeting.speakers[0].id
        }
      }
      meeting.segments.push(segment)
    }
  }

  meeting.vocabulary = cleanTags(input.vocabulary).slice(0, MAX_VOCABULARY)
  return meeting
}

function cleanVocabulary(input: unknown): string[] {
  if (!Array.isArray(input)) throw new ValidationError('词汇表格式无效')
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of input) {
    if (typeof item !== 'string') throw new ValidationError('词汇表必须是字符串列表')
    const clean = item.trim()
    if (!clean) continue
    if (clean.length > 80) throw new ValidationError('词汇表单项不能超过 80 个字符')
    if (seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= MAX_VOCABULARY) break
  }
  return out
}

export class MeetingStore {
  private readonly meetings = new Map<string, Meeting>()
  private readonly listeners = new Set<(event: StoreEvent) => void>()
  private readonly writes = new Map<string, Promise<void>>()

  constructor(private readonly directory: string) {}

  async init(): Promise<void> {
    await mkdir(this.directory, { recursive: true })
    const files = await readdir(this.directory).catch(() => [])
    await Promise.all(files.filter((file) => file.endsWith('.json')).map(async (file) => {
      const target = join(this.directory, file)
      try {
        const parsed: unknown = JSON.parse(await readFile(target, 'utf8'))
        const meeting = normalizeMeeting(parsed)
        if (meeting) {
          this.meetings.set(meeting.id, meeting)
          // Legacy files may still contain dropped fields such as speaker embeddings.
          // Rewrite sanitized records atomically so private data does not remain at rest.
          if (JSON.stringify(parsed) !== JSON.stringify(meeting)) {
            await this.writeMeeting(target, meeting).catch((error) => {
              console.warn(`[dsh-meetscribe] Failed to rewrite sanitized meeting file ${file}:`, error)
            })
          }
        } else {
          console.warn(`[dsh-meetscribe] Ignoring invalid meeting file ${file}`)
        }
      } catch (error) {
        console.warn(`[dsh-meetscribe] Ignoring unreadable meeting file ${file}:`, error)
      }
    }))
  }

  subscribe(listener: (event: StoreEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  list(): Meeting[] {
    return [...this.meetings.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  get(id: string): Meeting | undefined {
    return this.meetings.get(id)
  }

  async create(title?: string): Promise<Meeting> {
    const now = new Date().toISOString()
    const cleanTitle = typeof title === 'string' ? title.trim() : ''
    if (cleanTitle.length > MAX_TITLE_CHARS) throw new ValidationError(`会议标题不能超过 ${MAX_TITLE_CHARS} 个字符`)
    const meeting: Meeting = {
      id: randomUUID(),
      title: cleanTitle || `会议 ${new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date())}`,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      metadata: { ...DEFAULT_METADATA, attendees: [], absentees: [] },
      speakers: [],
      segments: [],
      vocabulary: [],
      generatedFiles: [],
    }
    this.meetings.set(meeting.id, meeting)
    await this.persist(meeting)
    this.emit({ type: 'meeting-updated', meetingId: meeting.id })
    return meeting
  }

  async update(id: string, patch: Partial<Pick<Meeting, 'title' | 'status' | 'startedAt' | 'endedAt' | 'vocabulary'>> & { metadata?: Partial<MeetingMetadata> }): Promise<Meeting> {
    const meeting = this.require(id)
    // Validate every field before touching the live object so a rejected PATCH is atomic.
    let nextTitle: string | undefined
    if (patch.title !== undefined) {
      if (typeof patch.title !== 'string') throw new ValidationError('会议标题格式无效')
      const title = patch.title.trim()
      if (title.length > MAX_TITLE_CHARS) throw new ValidationError(`会议标题不能超过 ${MAX_TITLE_CHARS} 个字符`)
      if (title) nextTitle = title
    }
    let nextStatus: Meeting['status'] | undefined
    if (patch.status !== undefined) {
      if (typeof patch.status !== 'string' || !STATUSES.has(patch.status)) throw new ValidationError('无效的会议状态')
      nextStatus = patch.status
    }
    let startedAtSet = false
    let nextStartedAt: string | undefined
    if (patch.startedAt !== undefined) {
      if (typeof patch.startedAt !== 'string') throw new ValidationError('开始时间格式无效')
      if (!patch.startedAt) {
        startedAtSet = true
        nextStartedAt = undefined
      } else if (!Number.isFinite(Date.parse(patch.startedAt))) {
        throw new ValidationError('开始时间格式无效')
      } else {
        startedAtSet = true
        nextStartedAt = patch.startedAt
      }
    }
    let endedAtSet = false
    let nextEndedAt: string | undefined
    if (patch.endedAt !== undefined) {
      if (typeof patch.endedAt !== 'string') throw new ValidationError('结束时间格式无效')
      if (!patch.endedAt) {
        endedAtSet = true
        nextEndedAt = undefined
      } else if (!Number.isFinite(Date.parse(patch.endedAt))) {
        throw new ValidationError('结束时间格式无效')
      } else {
        endedAtSet = true
        nextEndedAt = patch.endedAt
      }
    }
    let nextVocabulary: string[] | undefined
    if (patch.vocabulary !== undefined) nextVocabulary = cleanVocabulary(patch.vocabulary)
    let nextMetadata: MeetingMetadata | undefined
    if (patch.metadata !== undefined) {
      const cleanPatch = validateMetadataPatch(patch.metadata)
      nextMetadata = {
        ...meeting.metadata,
        ...cleanPatch,
        attendees: cleanPatch.attendees ? [...cleanPatch.attendees] : meeting.metadata.attendees,
        absentees: cleanPatch.absentees ? [...cleanPatch.absentees] : meeting.metadata.absentees,
      }
    }
    if (nextTitle !== undefined) meeting.title = nextTitle
    if (nextStatus !== undefined) meeting.status = nextStatus
    if (startedAtSet) {
      if (nextStartedAt === undefined) delete meeting.startedAt
      else meeting.startedAt = nextStartedAt
    }
    if (endedAtSet) {
      if (nextEndedAt === undefined) delete meeting.endedAt
      else meeting.endedAt = nextEndedAt
    }
    if (nextVocabulary !== undefined) meeting.vocabulary = nextVocabulary
    if (nextMetadata !== undefined) meeting.metadata = nextMetadata
    await this.touch(meeting)
    return meeting
  }

  ensureSpeaker(meeting: Meeting, speakerId?: string, name?: string): Speaker {
    if (speakerId !== undefined) {
      if (typeof speakerId !== 'string' || !SAFE_ID.test(speakerId)) throw new ValidationError('无效的发言人标识')
      const existing = meeting.speakers.find((speaker) => speaker.id === speakerId)
      if (existing) return existing
    }
    if (meeting.speakers.length >= MAX_SPEAKERS) throw new ValidationError(`发言人数不能超过 ${MAX_SPEAKERS} 位`)
    const id = speakerId || randomUUID()
    const cleanName = typeof name === 'string' ? name.trim().slice(0, MAX_SPEAKER_NAME_CHARS) : ''
    const speaker: Speaker = {
      id,
      name: cleanName || `发言人 ${meeting.speakers.length + 1}`,
      color: SPEAKER_COLORS[meeting.speakers.length % SPEAKER_COLORS.length],
      confirmed: false,
    }
    meeting.speakers.push(speaker)
    return speaker
  }

  async addSegment(
    meetingId: string,
    input: Pick<TranscriptSegment, 'speakerId' | 'source' | 'startMs' | 'endMs' | 'rawText' | 'displayText'>
      & Partial<Pick<TranscriptSegment, 'speakerConfidence' | 'manuallyAssigned'>>,
  ): Promise<TranscriptSegment> {
    const meeting = this.require(meetingId)
    if (meeting.segments.length >= MAX_SEGMENTS) throw new ValidationError('转写片段数量已达上限')
    if (typeof input.speakerId !== 'string' || !SAFE_ID.test(input.speakerId)) throw new ValidationError('无效的发言人标识')
    if (!SOURCES.has(input.source)) throw new ValidationError('无效的音频来源')
    if (typeof input.startMs !== 'number' || typeof input.endMs !== 'number'
      || !Number.isFinite(input.startMs) || !Number.isFinite(input.endMs) || input.startMs < 0 || input.endMs < input.startMs) {
      throw new ValidationError('片段起止时间无效')
    }
    if (typeof input.rawText !== 'string' || typeof input.displayText !== 'string') throw new ValidationError('转写文本格式无效')
    if (input.rawText.length > MAX_TEXT_CHARS || input.displayText.length > MAX_TEXT_CHARS) throw new ValidationError('转写文本过长')
    if (input.speakerConfidence !== undefined
      && (typeof input.speakerConfidence !== 'number' || !Number.isFinite(input.speakerConfidence)
        || input.speakerConfidence < 0 || input.speakerConfidence > 1)) {
      throw new ValidationError('无效的说话人置信度')
    }
    this.ensureSpeaker(meeting, input.speakerId)
    const now = new Date().toISOString()
    const segment: TranscriptSegment = {
      id: randomUUID(),
      meetingId,
      speakerId: input.speakerId,
      source: input.source,
      startMs: input.startMs,
      endMs: input.endMs,
      rawText: input.rawText,
      displayText: input.displayText,
      revision: 1,
      status: 'final',
      createdAt: now,
      updatedAt: now,
    }
    if (input.speakerConfidence !== undefined) segment.speakerConfidence = input.speakerConfidence
    if (input.manuallyAssigned === true) segment.manuallyAssigned = true
    meeting.segments.push(segment)
    await this.touch(meeting)
    return segment
  }

  async renameSpeaker(meetingId: string, speakerId: string, name: string): Promise<Meeting> {
    const meeting = this.require(meetingId)
    const speaker = meeting.speakers.find((item) => item.id === speakerId)
    if (!speaker) throw new ValidationError('未找到发言人')
    if (typeof name !== 'string') throw new ValidationError('发言人名称格式无效')
    const clean = name.trim()
    if (!clean) throw new ValidationError('发言人名称不能为空')
    if (clean.length > MAX_SPEAKER_NAME_CHARS) throw new ValidationError(`发言人名称不能超过 ${MAX_SPEAKER_NAME_CHARS} 个字符`)
    speaker.name = clean
    speaker.confirmed = true
    speaker.manuallyAssigned = true
    if (!meeting.vocabulary.includes(clean) && meeting.vocabulary.length < MAX_VOCABULARY) meeting.vocabulary.push(clean)
    await this.touch(meeting)
    return meeting
  }

  async mergeSpeakers(meetingId: string, sourceId: string, targetId: string): Promise<Meeting> {
    const meeting = this.require(meetingId)
    if (sourceId === targetId) return meeting
    if (!meeting.speakers.some((s) => s.id === sourceId) || !meeting.speakers.some((s) => s.id === targetId)) {
      throw new ValidationError('未找到发言人')
    }
    const now = new Date().toISOString()
    for (const segment of meeting.segments) {
      if (segment.speakerId === sourceId) {
        segment.speakerId = targetId
        segment.revision += 1
        segment.updatedAt = now
      }
    }
    meeting.speakers = meeting.speakers.filter((speaker) => speaker.id !== sourceId)
    await this.touch(meeting)
    return meeting
  }

  async reassignSegment(meetingId: string, segmentId: string, speakerId: string): Promise<Meeting> {
    const meeting = this.require(meetingId)
    const segment = meeting.segments.find((item) => item.id === segmentId)
    if (!segment) throw new ValidationError('未找到转写片段')
    if (typeof speakerId !== 'string' || !SAFE_ID.test(speakerId)) throw new ValidationError('无效的发言人标识')
    this.ensureSpeaker(meeting, speakerId)
    segment.speakerId = speakerId
    segment.manuallyAssigned = true
    segment.revision += 1
    segment.updatedAt = new Date().toISOString()
    await this.touch(meeting)
    return meeting
  }

  async addGeneratedFile(meetingId: string, path: string): Promise<Meeting> {
    const meeting = this.require(meetingId)
    if (typeof path !== 'string' || !path.trim() || path.length > 4096) throw new ValidationError('生成文档路径无效')
    if (meeting.generatedFiles.length >= MAX_GENERATED_FILES) throw new ValidationError('生成文档数量已达上限')
    const version = Math.max(0, ...meeting.generatedFiles.map((file) => file.version)) + 1
    meeting.generatedFiles.push({ path, version, createdAt: new Date().toISOString() })
    await this.touch(meeting)
    return meeting
  }

  async clearTranscript(id: string): Promise<Meeting> {
    const previous = this.require(id)
    const now = new Date().toISOString()
    const blank: Meeting = {
      id: randomUUID(),
      title: previous.title,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      metadata: normalizeMetadata(previous.metadata),
      speakers: [],
      segments: [],
      vocabulary: [],
      generatedFiles: previous.generatedFiles.map((file) => ({ ...file })),
    }
    // Use a fresh meeting id so an in-flight final ASR request from the old recording
    // cannot repopulate the cleared transcript. Wait for old writes before unlinking.
    await this.delete(id)
    this.meetings.set(blank.id, blank)
    await this.persist(blank)
    this.emit({ type: 'meeting-updated', meetingId: blank.id })
    return blank
  }

  async deleteAll(): Promise<void> {
    for (const id of [...this.meetings.keys()]) await this.delete(id)
  }

  async delete(id: string): Promise<void> {
    this.meetings.delete(id)
    await this.writes.get(id)?.catch(() => undefined)
    if (SAFE_ID.test(id)) await rm(join(this.directory, `${id}.json`), { force: true })
    this.emit({ type: 'meeting-deleted', meetingId: id })
  }

  private require(id: string): Meeting {
    const meeting = this.meetings.get(id)
    if (!meeting) throw new Error('未找到会议')
    return meeting
  }

  private async touch(meeting: Meeting): Promise<void> {
    meeting.updatedAt = new Date().toISOString()
    await this.persist(meeting)
    this.emit({ type: 'meeting-updated', meetingId: meeting.id })
  }

  private persist(meeting: Meeting): Promise<void> {
    const key = meeting.id
    const previous = this.writes.get(key) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(async () => {
      await this.writeMeeting(join(this.directory, `${meeting.id}.json`), meeting)
    }).catch((error) => {
      console.error('[dsh-meetscribe] Failed to persist meeting:', error)
      throw error
    })
    this.writes.set(key, next)
    void next.finally(() => {
      if (this.writes.get(key) === next) this.writes.delete(key)
    }).catch(() => undefined)
    return next
  }

  private async writeMeeting(target: string, meeting: Meeting): Promise<void> {
    const temporary = `${target}.${process.pid}-${randomUUID()}.tmp`
    try {
      await writeFile(temporary, JSON.stringify(meeting), 'utf8')
      await rename(temporary, target)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined)
      throw error
    }
  }

  private emit(event: StoreEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (error) {
        console.error('[dsh-meetscribe] Meeting store listener failed:', error)
      }
    }
  }
}