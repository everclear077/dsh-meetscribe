import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const bundled = await build({
  absWorkingDir: root,
  entryPoints: ['src/client/asr.ts'],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  define: { __AUDIO_WORKLET__: '""' },
  logLevel: 'silent',
})
const { createAsrEngine } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`)

const FRAME = 1600 // 100 ms at 16 kHz

const tick = async () => {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

async function waitFor(check, { timeout = 4000, interval = 10, label = 'condition' } = {}) {
  const started = performance.now()
  for (;;) {
    let value
    try { value = await check() } catch { value = false }
    if (value) return value
    if (performance.now() - started > timeout) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
}

const json = (value, status = 200) => Response.json(value, { status })
const empty = (status) => new Response(null, { status })
const deferred = () => {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

async function engineFixture(t, options = {}) {
  const { segmentation = 'vad', silenceMs = 800, respond, vad, config = {} } = options
  let now = 0
  let processor
  let vadCalls = 0
  const segments = []
  const errors = []
  const partials = []
  const finals = []
  const resets = []
  const vadRequests = []
  const hostWritten = new Map()
  const track = { getSettings: () => ({ echoCancellation: true }), stop() {} }
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] }

  class FakeAudioContext {
    sampleRate = 16000
    destination = {}
    audioWorklet = undefined
    async resume() {}
    async close() {}
    createMediaStreamSource() { return { connect() {} } }
    createScriptProcessor() {
      processor = { onaudioprocess: null, connect() {}, disconnect() {} }
      return processor
    }
  }

  const defaultRespond = (info) => {
    if (info.kind === 'vad') return json({ isSpeech: true, available: true })
    if (info.kind === 'final') return json({ text: '最后一句' })
    return json({ text: '' })
  }

  t.mock.method(Date, 'now', () => now)
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const url = new URL(String(input))
    const body = init.body instanceof ArrayBuffer ? new Float32Array(init.body) : new Float32Array(0)
    const info = {
      kind: url.searchParams.get('reset') === '1' ? 'reset'
        : url.searchParams.get('vadOnly') === '1' ? 'vad'
          : url.searchParams.get('final') === '1' ? 'final' : 'partial',
      epoch: Number(url.searchParams.get('epoch') || 0),
      offset: Number(url.searchParams.get('offset') || 0),
      final: url.searchParams.get('final') === '1',
      bodyByteLength: init.body?.byteLength ?? 0,
      samples: body,
      sampleCount: body.length,
      manual: url.searchParams.get('manual') === '1',
      method: init.method || 'GET',
      pathname: url.pathname,
      contentType: init.headers?.['content-type'] ?? init.headers?.['Content-Type'] ?? '',
      sessionId: url.searchParams.get('sessionId') ?? '',
      source: url.searchParams.get('source') ?? '',
      stream: url.searchParams.get('stream') ?? '',
      signal: init.signal,
      status: 0,
    }
    if (info.kind === 'reset') {
      resets.push(info)
      hostWritten.clear()
      const response = await (respond ? respond(info, defaultRespond) : defaultRespond(info))
      info.status = response.status
      return response
    }
    if (info.kind === 'partial') partials.push(info)
    else if (info.kind === 'final') finals.push(info)
    else vadRequests.push(info)
    let response
    if (info.kind === 'vad' && vad) {
      vadCalls += 1
      const verdict = await vad(info, vadCalls)
      response = typeof verdict === 'object' && verdict !== null
        ? json(verdict)
        : json({ isSpeech: Boolean(verdict), available: true })
    } else {
      response = await (respond ? respond(info, defaultRespond) : defaultRespond(info))
    }
    info.status = response.status
    // Simulate the Host stream only accepting audio on successful HTTP responses.
    if ((info.kind === 'partial' || info.kind === 'final') && (response.status === 200 || response.status === 202)) {
      let written = hostWritten.get(info.epoch)
      if (!written) {
        written = new Set()
        hostWritten.set(info.epoch, written)
      }
      for (let i = 0; i < body.length; i++) written.add(info.offset + i)
    }
    return response
  })

  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { AudioContext: FakeAudioContext } })
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { origin: 'http://meetscribe.test' } })
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
    else delete globalThis.window
    if (previousLocation) Object.defineProperty(globalThis, 'location', previousLocation)
    else delete globalThis.location
  })

  const engine = createAsrEngine({
    basePath: '/meetscribe',
    silenceMs,
    segmentation,
    mode: 'toggle',
    acquireAudio: async () => stream,
    ...config,
  }, 'synthetic-meeting')
  engine.onSegment((text) => segments.push(text))
  engine.onError((message) => errors.push(message))
  await engine.start()
  t.after(() => engine.stop({ finalize: false }).catch(() => undefined))

  return {
    engine,
    segments,
    errors,
    partials,
    finals,
    resets,
    vadRequests,
    hostWritten,
    get vadCalls() { return vadCalls },
    async frame(amplitude) {
      now += 100
      const pcm = new Float32Array(FRAME)
      pcm.fill(amplitude)
      processor.onaudioprocess({ inputBuffer: { getChannelData: () => pcm } })
      await tick()
    },
  }
}

test('stop() flushes the sentence currently being spoken to the Host; finalize:false does not', async (t) => {
  const fixture = await engineFixture(t, { segmentation: 'vad' })
  // VAD acknowledges one frame behind, so 5 frames produce a 6400-sample partial with a 1600-sample tail.
  for (let i = 0; i < 5; i++) await fixture.frame(0.001)
  await waitFor(() => fixture.partials.length >= 1, { label: 'partial upload before stop' })
  await tick()
  const partialEpoch = fixture.partials[0].epoch
  assert.equal(fixture.partials[0].sampleCount, 4 * FRAME)
  assert.equal(fixture.partials[0].bodyByteLength, 4 * FRAME * 4)
  assert.equal(fixture.hostWritten.get(partialEpoch)?.size, 4 * FRAME)
  assert.equal(fixture.finals.length, 0)

  await fixture.engine.stop()
  assert.equal(fixture.engine.state, 'idle')
  assert.equal(fixture.finals.length, 1)
  const final = fixture.finals[0]
  assert.equal(final.final, true)
  assert.equal(final.epoch, partialEpoch)
  assert.equal(final.offset, 4 * FRAME)
  assert.equal(final.sampleCount, FRAME)
  assert.equal(final.bodyByteLength, FRAME * 4)
  assert.ok(final.signal instanceof AbortSignal)
  assert.deepEqual(fixture.segments, [], 'late client emission after stop is discarded')
  const written = fixture.hostWritten.get(partialEpoch) ?? new Set()
  for (let i = 0; i < 5 * FRAME; i++) assert.ok(written.has(i), `Host should receive sample ${i}`)
  assert.equal(written.size, 5 * FRAME)

  const discardFixture = await engineFixture(t, { segmentation: 'rms' })
  for (let i = 0; i < 4; i++) await discardFixture.frame(0.02)
  await discardFixture.engine.stop({ finalize: false })
  assert.equal(discardFixture.engine.state, 'idle')
  assert.equal(discardFixture.finals.length, 0)
})

test('VAD partial uploads exclude trailing audio that VAD has not acknowledged yet', async (t) => {
  const fourth = deferred()
  const fifth = deferred()
  const fixture = await engineFixture(t, {
    segmentation: 'vad',
    vad: (_info, call) => {
      if (call === 4) return fourth.promise.then(() => true)
      if (call === 5) return fifth.promise.then(() => true)
      return true
    },
  })
  for (let i = 0; i < 4; i++) await fixture.frame(0.001)
  await waitFor(() => fixture.vadCalls >= 4, { label: 'delayed fourth VAD request' })
  assert.equal(fixture.partials.length, 0, 'only 300 ms acknowledged so far, below partial minimum')

  // Two frames arrive while the fourth VAD window is still in flight.
  await fixture.frame(0.001)
  await fixture.frame(0.001)
  fourth.resolve()
  await waitFor(() => fixture.vadCalls >= 4 && fixture.vadCalls < 5, { label: 'fourth VAD completion' })
  await tick()

  // Frame 7 starts a fifth VAD window (still pending) and uploads only the 4 acknowledged frames.
  await fixture.frame(0.001)
  await waitFor(() => fixture.partials.length >= 1, { label: 'bounded partial upload' })
  const partial = fixture.partials[0]
  assert.equal(partial.offset, 0)
  assert.equal(partial.sampleCount, 4 * FRAME)
  assert.equal(partial.bodyByteLength, 4 * FRAME * 4, 'ArrayBuffer must be an exact-sized copy, not a view over unacked frames')
  assert.equal(partial.status, 200)
  await tick()
  const written = fixture.hostWritten.get(partial.epoch) ?? new Set()
  assert.equal(written.size, 4 * FRAME, 'Host must not receive the unacknowledged trailing frames')
  assert.equal(written.has(4 * FRAME), false)

  fifth.resolve()
  await tick()
})

test('partial 403 recovery resends from zero and does not advance the watermark on 202', async (t) => {
  let expiredCalls = 0
  const fixture = await engineFixture(t, {
    segmentation: 'rms',
    config: {
      onSessionExpired: async () => {
        expiredCalls += 1
        return true
      },
    },
    respond: (info) => {
      if (info.kind === 'partial') {
        if (info.offset === 6400 && info.sampleCount === 1600) return empty(403)
        if (info.offset === 0 && info.sampleCount === 8000) return empty(202)
        return json({ text: '' })
      }
      return json({ text: 'unused' })
    },
  })
  for (let i = 0; i < 4; i++) await fixture.frame(0.02)
  await waitFor(() => fixture.partials.length >= 1, { label: 'initial partial upload' })
  assert.equal(fixture.partials[0].offset, 0)
  assert.equal(fixture.partials[0].sampleCount, 6400)
  assert.equal(fixture.partials[0].bodyByteLength, 6400 * 4)

  await fixture.frame(0.02)
  await waitFor(() => fixture.partials.length >= 3, { label: '403 recovery resend' })
  await waitFor(() => fixture.engine.state === 'loading-model', { label: 'loading-model after 202 recovery' })
  assert.equal(expiredCalls, 1)
  assert.deepEqual(fixture.partials.slice(0, 3).map((item) => ({
    offset: item.offset, sampleCount: item.sampleCount, status: item.status, bytes: item.bodyByteLength,
  })), [
    { offset: 0, sampleCount: 6400, status: 200, bytes: 6400 * 4 },
    { offset: 6400, sampleCount: 1600, status: 403, bytes: 1600 * 4 },
    { offset: 0, sampleCount: 8000, status: 202, bytes: 8000 * 4 },
  ])

  await fixture.frame(0.02)
  await waitFor(() => fixture.partials.length >= 4, { label: 'retry after 202 recovery' })
  const retried = fixture.partials[3]
  assert.equal(retried.offset, 0, 'watermark must remain zero after a 202 recovery')
  assert.equal(retried.sampleCount, 9600)
  assert.equal(retried.bodyByteLength, 9600 * 4)
  assert.equal(retried.status, 200)
  await waitFor(() => fixture.engine.state === 'speech', { label: 'speech state after successful partial' })
})

test('final 403 recovery that returns 202 continues retrying with the full segment', async (t) => {
  let expiredCalls = 0
  let finalAttempts = 0
  const fixture = await engineFixture(t, {
    segmentation: 'rms',
    config: {
      onSessionExpired: async () => {
        expiredCalls += 1
        return true
      },
    },
    respond: (info) => {
      if (info.kind !== 'final') return json({ text: '' })
      finalAttempts += 1
      if (finalAttempts === 1) return empty(403)
      if (finalAttempts === 2) return empty(202)
      return json({ text: '恢复后定稿' })
    },
  })
  for (let i = 0; i < 4; i++) await fixture.frame(0.02)
  for (let i = 0; i < 9; i++) await fixture.frame(0)
  await waitFor(() => fixture.segments.length >= 1, { timeout: 4000, label: 'recovered final segment' })
  assert.deepEqual(fixture.segments, ['恢复后定稿'])
  assert.equal(expiredCalls, 1)
  assert.equal(fixture.finals.length, 3)
  const totalSamples = 13 * FRAME
  const [first, recovery, retried] = fixture.finals
  assert.equal(first.status, 403)
  assert.equal(first.offset, 12 * FRAME, 'first final only uploads the un-uploaded tail')
  assert.equal(first.sampleCount, FRAME)
  assert.equal(recovery.status, 202)
  assert.equal(recovery.offset, 0)
  assert.equal(recovery.sampleCount, totalSamples)
  assert.equal(recovery.bodyByteLength, totalSamples * 4)
  // Recovery re-sends the original PCM frames (4 speech frames, then silence), not zeros.
  const speech = Math.fround(0.02)
  assert.equal(recovery.samples[0], speech)
  assert.equal(recovery.samples[3 * FRAME], speech)
  assert.equal(recovery.samples[4 * FRAME], 0)
  assert.equal(recovery.samples[totalSamples - 1], 0)
  assert.equal(retried.status, 200)
  assert.equal(retried.offset, 0)
  assert.equal(retried.sampleCount, totalSamples)
  assert.equal(retried.bodyByteLength, totalSamples * 4)
  assert.equal(retried.samples[0], speech)
  assert.equal(fixture.engine.lastErrorMessage, '')
  for (const call of fixture.finals) {
    assert.equal(call.method, 'POST')
    assert.equal(call.pathname, '/meetscribe/asr')
    assert.equal(call.contentType, 'application/octet-stream')
    assert.equal(call.sessionId, 'synthetic-meeting')
    assert.equal(call.source, 'microphone')
  }
})

test('exhausted final retries emit a user-facing error and a later success clears it', async (t) => {
  let allowSuccess = false
  const fixture = await engineFixture(t, {
    segmentation: 'rms',
    respond: (info) => {
      if (info.kind !== 'final') return json({ text: '' })
      if (!allowSuccess) return empty(500)
      return json({ text: '第二次成功' })
    },
  })
  for (let i = 0; i < 4; i++) await fixture.frame(0.02)
  for (let i = 0; i < 9; i++) await fixture.frame(0)
  await waitFor(() => fixture.errors.length >= 1, { timeout: 5000, label: 'exhausted final error' })
  assert.deepEqual(fixture.errors, ['语音识别失败，请检查本地模型是否就绪后重试'])
  assert.equal(fixture.engine.lastErrorMessage, '语音识别失败，请检查本地模型是否就绪后重试')
  assert.equal(fixture.finals.length, 3)
  assert.ok(fixture.finals.every((item) => item.status === 500))
  assert.deepEqual(fixture.segments, [])
  assert.equal(fixture.engine.state, 'listening')

  allowSuccess = true
  for (let i = 0; i < 4; i++) await fixture.frame(0.02)
  for (let i = 0; i < 9; i++) await fixture.frame(0)
  await waitFor(() => fixture.segments.length >= 1, { timeout: 4000, label: 'successful retry segment' })
  assert.deepEqual(fixture.segments, ['第二次成功'])
  assert.equal(fixture.engine.lastErrorMessage, '')
})
test('ASR request contract carries stream tokens and preserves distinct PCM frames through 403 recovery', async (t) => {
  let finalCalls = 0
  const fixture = await engineFixture(t, {
    segmentation: 'rms',
    config: { streamToken: 'stream-token-1', onSessionExpired: async () => true },
    respond: (info) => {
      if (info.kind !== 'final') return json({ text: '' })
      finalCalls += 1
      return finalCalls === 1 ? empty(403) : json({ text: '恢复完成' })
    },
  })
  const amplitudes = [0.0625, 0.125, 0.25, 0.5]
  for (const amplitude of amplitudes) await fixture.frame(amplitude)
  await waitFor(() => fixture.partials.length >= 1, { label: 'partial upload before stop' })
  await tick()
  const partial = fixture.partials[0]
  assert.equal(partial.method, 'POST')
  assert.equal(partial.pathname, '/meetscribe/asr')
  assert.equal(partial.contentType, 'application/octet-stream')
  assert.equal(partial.sessionId, 'synthetic-meeting')
  assert.equal(partial.source, 'microphone')
  assert.equal(partial.stream, 'stream-token-1')
  assert.equal(partial.sampleCount, 4 * FRAME)
  for (let index = 0; index < amplitudes.length; index++) {
    assert.equal(partial.samples[index * FRAME], amplitudes[index], `frame ${index} head`)
    assert.equal(partial.samples[(index + 1) * FRAME - 1], amplitudes[index], `frame ${index} tail`)
  }

  await fixture.engine.forceSend()
  await waitFor(() => fixture.segments.length >= 1, { label: 'recovered final segment' })
  await fixture.engine.stop({ finalize: false })
  assert.deepEqual(fixture.segments, ['恢复完成'])
  assert.equal(fixture.finals.length, 2)
  const [first, recovery] = fixture.finals
  assert.equal(first.status, 403)
  assert.equal(first.offset, 4 * FRAME)
  assert.equal(first.sampleCount, 0)
  assert.equal(recovery.status, 200)
  assert.equal(recovery.offset, 0)
  assert.equal(recovery.sampleCount, 4 * FRAME)
  for (let index = 0; index < amplitudes.length; index++) {
    assert.equal(recovery.samples[index * FRAME], amplitudes[index], `recovered frame ${index} head`)
    assert.equal(recovery.samples[(index + 1) * FRAME - 1], amplitudes[index], `recovered frame ${index} tail`)
  }
  for (const call of [...fixture.partials, ...fixture.finals]) {
    assert.equal(call.method, 'POST')
    assert.equal(call.pathname, '/meetscribe/asr')
    assert.equal(call.contentType, 'application/octet-stream')
    assert.equal(call.sessionId, 'synthetic-meeting')
    assert.equal(call.stream, 'stream-token-1')
  }
})

test('stop() waits for a finalize that was already in flight before resolving', async (t) => {
  const gate = deferred()
  let finalRequests = 0
  const fixture = await engineFixture(t, {
    segmentation: 'rms',
    respond: (info) => {
      if (info.kind !== 'final') return json({ text: '' })
      finalRequests += 1
      return gate.promise.then(() => json({ text: '尾句' }))
    },
  })
  for (let i = 0; i < 4; i++) await fixture.frame(0.02)
  for (let i = 0; i < 9; i++) await fixture.frame(0)
  await waitFor(() => finalRequests >= 1, { label: 'silence-triggered final start' })

  let stopped = false
  const stopping = fixture.engine.stop().then(() => { stopped = true })
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(stopped, false, 'stop() must not resolve while the final request is still in flight')
  gate.resolve()
  await stopping
  assert.equal(stopped, true)
  assert.equal(finalRequests, 1)
  assert.deepEqual(fixture.segments, [], 'late emission after stop is still discarded')
})
