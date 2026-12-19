import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  MeetingStore,
  SettingsStore,
  SpeakerClusterer,
  RateLimiter,
  HttpError,
  ValidationError,
  isAllowedHost,
  isLoopbackRequest,
  sameOriginRequest,
  buildMinutesRequest,
  buildConversationMinutesPrompt,
  filterMinutesCitations,
} from '../lib/index.js'
import { buildMinutesUserMessage, MINUTES_SYSTEM_PROMPT } from '../lib/word/index.js'

const request = (headers = {}, remoteAddress = '127.0.0.1') => ({ headers, socket: { remoteAddress } })

async function tempDirectory(t, prefix) {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('loopback Host and same-origin checks block DNS rebinding and cross-site writes', () => {
  assert.equal(isLoopbackRequest(request({}, '127.0.0.1')), true)
  assert.equal(isLoopbackRequest(request({}, '::1')), true)
  assert.equal(isLoopbackRequest(request({}, '::ffff:127.0.0.1')), true)
  assert.equal(isLoopbackRequest(request({}, '10.0.0.8')), false)
  assert.equal(isAllowedHost(request({ host: 'localhost:3000' })), true)
  assert.equal(isAllowedHost(request({ host: '127.0.0.1:49152' })), true)
  assert.equal(isAllowedHost(request({ host: '[::1]:49152' })), true)
  assert.equal(isAllowedHost(request({ host: 'app' })), true)
  assert.equal(isAllowedHost(request({ host: 'evil.example' })), false)
  assert.equal(isAllowedHost(request({ host: 'localhost.evil.example' })), false)
  assert.equal(isAllowedHost(request({})), false)
  assert.equal(isAllowedHost(request({ host: 'preview.local' }), ['preview.local']), true)

  assert.equal(sameOriginRequest(request({ host: 'localhost:3000', origin: 'http://localhost:3000' })), true)
  assert.equal(sameOriginRequest(request({ host: 'localhost:3000', origin: 'http://localhost:4000' })), false)
  assert.equal(sameOriginRequest(request({ host: 'localhost:3000', origin: 'null' })), false)
  assert.equal(sameOriginRequest(request({ host: 'localhost:3000', 'x-forwarded-host': 'evil.example', origin: 'http://evil.example' })), false)
  assert.equal(sameOriginRequest(request({ host: 'localhost:3000' })), true)
  assert.equal(sameOriginRequest(request({ host: 'localhost:3000', 'sec-fetch-site': 'same-origin' })), true)
  assert.equal(sameOriginRequest(request({ host: 'localhost:3000', 'sec-fetch-site': 'cross-site' })), false)
})

test('rate limiter enforces a sliding window and releases expired buckets', () => {
  const limiter = new RateLimiter(2)
  const now = Date.now()
  assert.equal(limiter.hit('a', 2, 1000), true)
  assert.equal(limiter.hit('a', 2, 1000), true)
  assert.equal(limiter.hit('a', 2, 1000), false)
  assert.equal(limiter.hit('b', 2, 1000), true)
  assert.equal(limiter.hit('c', 2, 1000), false, 'new keys are rejected while the map is full')
  limiter.prune(now + 2000, 1000)
  assert.equal(limiter.size, 0)
  assert.equal(limiter.hit('a', 2, 1000), true)
  limiter.clear()
  assert.equal(limiter.size, 0)
})

test('settings writes are serialized and a corrupt file is backed up before defaults are restored', async (t) => {
  const root = await tempDirectory(t, 'meetscribe-settings-')
  const path = join(root, 'settings.json')
  await writeFile(path, '{ broken json', 'utf8')
  const store = new SettingsStore(path)
  await store.init()
  const files = await readdir(root)
  assert.ok(files.some((name) => name.startsWith('settings.json.corrupt-')))
  assert.ok(files.includes('settings.json'))
  assert.equal(store.get().silenceMs, 800)

  await Promise.all([
    store.save({ senseITN: false }),
    store.save({ speakerThreshold: 0.72 }),
    store.save({ maxSpeakers: 4 }),
    store.save({ minutesIdleTimeoutMs: 600000 }),
    store.save({ silenceMs: 950 }),
  ])
  const saved = store.get()
  assert.equal(saved.senseITN, false)
  assert.equal(saved.speakerThreshold, 0.72)
  assert.equal(saved.maxSpeakers, 4)
  assert.equal(saved.minutesIdleTimeoutMs, 600000)
  assert.equal(saved.silenceMs, 950)
  const disk = JSON.parse(await readFile(path, 'utf8'))
  assert.deepEqual(disk, saved)
  assert.equal((await readdir(root)).filter((name) => name.endsWith('.tmp')).length, 0)
  // Returned snapshots are isolated from later mutations.
  const snapshot = store.get()
  snapshot.asrReplacements.push({ from: ['x'], to: 'y' })
  assert.equal(store.get().asrReplacements.length, 0)
})

test('meeting store rejects invalid input and strips legacy voice embeddings on load', async (t) => {
  const root = await tempDirectory(t, 'meetscribe-meetings-')
  const directory = join(root, 'meetings')
  await writeFile(join(root, 'placeholder'), 'x')
  const store = new MeetingStore(directory)
  await store.init()
  const meeting = await store.create('校验会议')
  await assert.rejects(store.update(meeting.id, { title: 'x'.repeat(201) }), /不能超过 200/)
  await assert.rejects(store.update(meeting.id, { status: 'bogus' }), /无效的会议状态/)
  await assert.rejects(store.update(meeting.id, { startedAt: 'not-a-date' }), /开始时间格式无效/)
  await assert.rejects(store.update(meeting.id, { metadata: { unknown: 'x' } }), /未知的元数据字段/)
  await assert.rejects(store.update(meeting.id, { metadata: { notes: 'x'.repeat(5001) } }), /不能超过/)
  await assert.rejects(store.update(meeting.id, { metadata: { format: 'fax' } }), /会议形式无效/)
  await assert.rejects(store.addSegment(meeting.id, {
    speakerId: '../bad', source: 'manual', startMs: 0, endMs: 1, rawText: 'a', displayText: 'a',
  }), /无效的发言人标识/)
  await assert.rejects(store.addSegment(meeting.id, {
    speakerId: 'speaker-1', source: 'manual', startMs: 10, endMs: 1, rawText: 'a', displayText: 'a',
  }), /片段起止时间无效/)
  await assert.rejects(store.addSegment(meeting.id, {
    speakerId: 'speaker-1', source: 'manual', startMs: 0, endMs: 1, rawText: 'x'.repeat(20001), displayText: 'a',
  }), /转写文本过长/)
  await assert.rejects(store.addSegment(meeting.id, {
    speakerId: 'speaker-1', source: 'manual', startMs: 0, endMs: 1, rawText: 'a', displayText: 'a', speakerConfidence: 2,
  }), /无效的说话人置信度/)
  await assert.rejects(store.update('../escape', { title: 'x' }), /未找到会议/)
  await store.delete('../escape')
  assert.equal(store.get('../escape'), undefined)
  assert.ok((await readdir(root)).includes('placeholder'), 'unsafe ids never escape the store directory')

  await rm(directory, { recursive: true, force: true })
  const legacyDirectory = join(root, 'legacy-meetings')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(legacyDirectory, { recursive: true })
  const legacyId = '11111111-2222-4333-8444-555555555555'
  await writeFile(join(legacyDirectory, `${legacyId}.json`), JSON.stringify({
    id: legacyId,
    title: '旧版会议',
    status: 'recording',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    metadata: { topic: '旧数据', unknownField: true },
    speakers: [{ id: 'speaker-1', name: '发言人 1', color: '#3d7a6b', confirmed: false }],
    segments: [{
      id: 'segment-1', meetingId: legacyId, speakerId: 'speaker-1', source: 'microphone',
      startMs: 0, endMs: 1000, rawText: '旧文本', displayText: '旧文本', revision: 1, status: 'final',
      embedding: [0.1, 0.2, 0.3], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      legacyExtra: 'drop me',
    }],
    unknownTopLevel: 'drop me',
  }))
  await writeFile(join(legacyDirectory, 'broken.json'), '{ not json')
  const legacy = new MeetingStore(legacyDirectory)
  await legacy.init()
  const loaded = legacy.get(legacyId)
  assert.equal(loaded.status, 'idle')
  assert.equal(loaded.segments.length, 1)
  assert.equal('embedding' in loaded.segments[0], false)
  assert.equal('legacyExtra' in loaded.segments[0], false)
  assert.equal('unknownField' in loaded.metadata, false)
  assert.equal(loaded.metadata.notes, '')
  const sanitizedAtRest = JSON.parse(await readFile(join(legacyDirectory, `${legacyId}.json`), 'utf8'))
  assert.equal(sanitizedAtRest.status, 'idle')
  assert.equal('embedding' in sanitizedAtRest.segments[0], false, 'legacy embeddings are removed from disk during init')
  assert.equal('legacyExtra' in sanitizedAtRest.segments[0], false)
  assert.equal('unknownField' in sanitizedAtRest.metadata, false)
  assert.equal('unknownTopLevel' in sanitizedAtRest, false)
  await legacy.update(legacyId, { title: '旧版会议（已迁移）' })
  const disk = JSON.parse(await readFile(join(legacyDirectory, `${legacyId}.json`), 'utf8'))
  assert.equal('embedding' in disk.segments[0], false)
  assert.equal(disk.status, 'idle')
})

test('speaker clusters support merge, rename-on-merge and weighted centroids', () => {
  const cluster = new SpeakerClusterer(0.7, 8)
  let sequence = 0
  const id = () => `speaker-${++sequence}`
  assert.equal(cluster.add(new Float32Array([1, 0]), id).speakerId, 'speaker-1')
  assert.equal(cluster.add(new Float32Array([0, 1]), id).speakerId, 'speaker-2')
  assert.equal(cluster.has('speaker-1'), true)
  assert.equal(cluster.merge('speaker-2', 'speaker-1'), true)
  assert.equal(cluster.has('speaker-2'), false)
  assert.deepEqual(cluster.ids(), ['speaker-1'])
  assert.equal(cluster.merge('missing', 'speaker-1'), false)
  // A third vector close to the merged centroid is assigned to the surviving id.
  const result = cluster.add(new Float32Array([0.6, 0.8]), () => 'unused')
  assert.equal(result.speakerId, 'speaker-1')

  const renamed = new SpeakerClusterer(0.7, 8)
  renamed.add(new Float32Array([1, 0]), () => 'speaker-1')
  assert.equal(renamed.merge('speaker-1', 'custom-speaker'), true)
  assert.equal(renamed.has('speaker-1'), false)
  assert.equal(renamed.has('custom-speaker'), true)
})

test('minutes requests include notes once and filter citations to real segments', async (t) => {
  const root = await tempDirectory(t, 'meetscribe-minutes-')
  const store = new MeetingStore(join(root, 'meetings'))
  await store.init()
  const meeting = await store.create('纪要会议')
  await store.update(meeting.id, { metadata: { notes: '客户希望下周一复核', attendees: ['张三', '李四'] } })
  const { segment } = {
    segment: await store.addSegment(meeting.id, {
      speakerId: 'speaker-1', source: 'manual', startMs: 0, endMs: 1000, rawText: '维持灰度。', displayText: '维持灰度。',
    }),
  }
  const full = store.get(meeting.id)
  const requestBody = buildMinutesRequest(full)
  assert.equal(requestBody.system, MINUTES_SYSTEM_PROMPT)
  assert.equal(requestBody.metadata.notes, '客户希望下周一复核')
  assert.equal(requestBody.user, buildMinutesUserMessage([{ segmentId: segment.id, speaker: '发言人 1', text: '维持灰度。' }], requestBody.metadata))
  assert.equal((requestBody.user.match(/维持灰度/g) ?? []).length, 1)
  assert.ok(requestBody.user.includes('客户希望下周一复核'))
  assert.ok(!requestBody.user.includes(MINUTES_SYSTEM_PROMPT))

  const prompt = buildConversationMinutesPrompt(full)
  assert.ok(prompt.includes('客户希望下周一复核'))
  assert.ok(prompt.includes('维持灰度'))

  const minutes = {
    metadata: { name: '纪要' }, agenda: [], discussion: [], actionItems: [], openIssues: [], nextMeeting: null,
    decisions: [{ content: '维持灰度', sourceSegmentIds: [segment.id, 'invented-segment'] }],
  }
  filterMinutesCitations(minutes, full)
  assert.deepEqual(minutes.decisions[0].sourceSegmentIds, [segment.id])
  minutes.decisions[0].sourceSegmentIds = ['invented-segment']
  filterMinutesCitations(minutes, full)
  assert.equal('sourceSegmentIds' in minutes.decisions[0], false)

  assert.ok(new ValidationError('x') instanceof Error)
  assert.equal(new HttpError(409, 'x').status, 409)
})