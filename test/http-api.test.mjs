import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { Document, Packer, Paragraph } from 'docx'
import { strFromU8, unzipSync } from 'fflate'
import { apply, PLUGIN_VERSION, localModelPath } from '../lib/index.js'

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

async function waitFor(check, { timeout = 4000, interval = 20, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    let value
    try { value = await check() } catch { value = false }
    if (value) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await sleep(interval)
  }
}

function request(port, method, path, { json, body, headers = {} } = {}) {
  const payload = json !== undefined ? Buffer.from(JSON.stringify(json)) : body !== undefined ? Buffer.from(body) : undefined
  const finalHeaders = { ...headers }
  if (json !== undefined) finalHeaders['content-type'] ??= 'application/json'
  if (payload) finalHeaders['content-length'] = String(payload.length)
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: finalHeaders, agent: false }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const buffer = Buffer.concat(chunks)
        let data
        try { data = JSON.parse(buffer.toString('utf8')) } catch { data = undefined }
        resolve({ status: res.statusCode, headers: res.headers, body: buffer, json: data })
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

function openSse(port) {
  let responseRef = null
  const chunks = []
  let settle
  const response = new Promise((resolve, reject) => { settle = { resolve, reject } })
  const req = http.request({ host: '127.0.0.1', port, path: '/meetscribe/events', method: 'GET', agent: false }, (res) => {
    responseRef = res
    res.setEncoding('utf8')
    res.on('data', (chunk) => chunks.push(chunk))
    settle.resolve(res)
  })
  req.on('error', (error) => { if (!responseRef) settle.reject(error) })
  req.end()
  return {
    response,
    text: () => chunks.join(''),
    close() {
      try { responseRef?.destroy() } catch { /* closed */ }
      try { req.destroy() } catch { /* closed */ }
    },
  }
}

const pcm = (samples, value = 0.1) => Buffer.from(new Float32Array(samples).fill(value).buffer)

async function createHarness(t, extraOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'meetscribe-http-'))
  const dataRoot = join(root, 'data')
  const outputDir = join(root, 'output')
  const selectedDir = join(root, 'picked')
  await mkdir(dataRoot, { recursive: true })
  await writeFile(join(dataRoot, 'settings.json'), JSON.stringify({
    preloadModels: false,
    speakerEnabled: false,
    outputDir,
    silenceMs: 900,
  }), 'utf8')
  const modelRoot = join(dataRoot, 'models')
  for (const kind of ['asr', 'vad']) {
    const path = localModelPath(modelRoot, kind)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, `synthetic-${kind}-model`, 'utf8')
  }
  const state = {
    asrText: '你好世界',
    transcribeCount: 0,
    transcribeGate: null,
    vadProb: 0.9,
    disposedAsr: 0,
    disposedVad: 0,
    llmText: '',
    llmGate: null,
    llmCalls: 0,
    llmOptions: [],
    previewCalls: 0,
    previewError: null,
    streamTokens: new Map(),
  }
  let nowMs = 1_700_000_000_000
  const routes = []
  const disposers = []
  const ctx = {
    get(name) {
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'synthetic', model: 'minutes-test' }) }
      if (name === 'modelController') {
        return {
          async catalog() {
            return {
              default: { provider: 'synthetic', model: 'minutes-test' },
              groups: [{ id: 'synthetic', name: 'Synthetic Provider', models: [{ id: 'minutes-test', name: 'Minutes Test' }] }],
              failures: [],
            }
          },
        }
      }
      if (name === 'llm') {
        return {
          stream(options) {
            state.llmCalls += 1
            state.llmOptions.push(options)
            return (async function* () {
              if (state.llmGate) await state.llmGate.promise
              yield { type: 'text-delta', index: 0, text: state.llmText }
              yield { type: 'finish', reason: { kind: 'stop' } }
            })()
          },
        }
      }
      if (name === 'officeKit') {
        return {
          async convert(requestBody) {
            state.previewCalls += 1
            if (state.previewError) throw state.previewError
            await requestBody.source.read(new AbortController().signal, 32 * 1024 * 1024)
            return { pdf: new Uint8Array([0x25, 0x50, 0x44, 0x46]), missingFonts: [] }
          },
        }
      }
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => { route.disposed = true }
      },
    },
  }
  const dependencies = {
    loadAsrModel: async () => ({
      roles: ['asr'],
      capabilities: { nativeSampleRate: 16000, maxAudioMs: 30000, supportsStreaming: false },
      arch: 'synthetic',
      variant: 'fake',
      async transcribe() {
        state.transcribeCount += 1
        if (state.transcribeGate) await state.transcribeGate.promise
        return { text: state.asrText }
      },
      dispose() { state.disposedAsr += 1 },
    }),
    loadVadModel: async () => ({
      createVadSession() {
        return {
          async streamFeed() { return { probs: new Float32Array([state.vadProb]) } },
          async streamReset() {},
          dispose() {},
        }
      },
      dispose() { state.disposedVad += 1 },
    }),
  }
  apply(ctx, {
    dataRoot,
    startHotkey: false,
    asrDependencies: dependencies,
    selectDirectory: async () => selectedDir,
    disableRateLimit: true,
    now: () => nowMs,
    maxSseClients: 32,
    ...extraOptions,
  })
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'prefix')
  assert.equal(routes[0].path, '/meetscribe')
  assert.equal(routes[0].auth, 'required')
  const server = http.createServer((req, res) => routes[0].handler(req, res))
  const sockets = new Set()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  let cleaned = false
  t.after(async () => {
    if (cleaned) return
    cleaned = true
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => server.close(() => resolve()))
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch { /* ignore */ }
    }
    await rm(root, { recursive: true, force: true })
  })
  // Track start/resume stream tokens so existing ASR call sites keep working; tests
  // that exercise missing/stale tokens pass autoStream: false.
  const call = async (method, path, options = {}) => {
    const { autoStream = true, ...requestOptions } = options
    let target = path
    if (autoStream && path.startsWith('/meetscribe/asr?')) {
      const query = new URLSearchParams(path.slice('/meetscribe/asr?'.length))
      const sessionId = query.get('sessionId') || ''
      const token = state.streamTokens.get(sessionId)
      if (!query.has('stream') && token) {
        query.set('stream', token)
        target = `/meetscribe/asr?${query.toString()}`
      }
    }
    const response = await request(port, method, target, requestOptions)
    const decoded = decodeURIComponent(path)
    const actionMatch = decoded.match(/^\/meetscribe\/meetings\/([^/]+)\/(start|resume)$/)
    if (actionMatch && response.status === 200 && typeof response.json?.streamToken === 'string') {
      state.streamTokens.set(actionMatch[1], response.json.streamToken)
    }
    const stopMatch = decoded.match(/^\/meetscribe\/meetings\/([^/]+)(?:\/(pause|finish|clear))?$/)
    if (stopMatch && (method === 'DELETE' || (method === 'POST' && stopMatch[2]))) {
      const token = response.json?.streamToken
      if (stopMatch[1] && stopMatch[2] === 'resume' && typeof token === 'string') state.streamTokens.set(stopMatch[1], token)
      else if (stopMatch[1]) state.streamTokens.delete(stopMatch[1])
    }
    if (method === 'DELETE' && decoded === '/meetscribe/meetings') state.streamTokens.clear()
    return response
  }
  return {
    root,
    dataRoot,
    outputDir,
    selectedDir,
    state,
    port,
    call,
    advance(milliseconds) { nowMs += milliseconds },
    now: () => nowMs,
  }
}

test('HTTP surface rejects non-local hosts, cross-site writes, invalid JSON and unknown paths', async (t) => {
  const h = await createHarness(t)
  let response = await h.call('GET', '/meetscribe/health')
  assert.equal(response.status, 200)
  assert.deepEqual(response.json, { ok: true, name: 'dsh-meetscribe', version: PLUGIN_VERSION, activeMeetingId: null })
  assert.equal(response.headers['cache-control'], 'no-store')

  response = await h.call('GET', '/meetscribe/health', { headers: { host: 'evil.example' } })
  assert.equal(response.status, 403)
  assert.match(response.json.error, /主机/)

  response = await h.call('POST', '/meetscribe/meetings', { json: { title: 'x' }, headers: { origin: 'http://evil.example' } })
  assert.equal(response.status, 403)
  assert.match(response.json.error, /来源/)

  response = await h.call('POST', '/meetscribe/meetings', { json: { title: 'x' }, headers: { 'sec-fetch-site': 'cross-site' } })
  assert.equal(response.status, 403)

  response = await h.call('POST', '/meetscribe/meetings', { json: { title: 'x' }, headers: { origin: `http://127.0.0.1:${h.port}` } })
  assert.equal(response.status, 201)
  const id = response.json.id

  response = await h.call('GET', '/meetscribe/meetings', { headers: { 'sec-fetch-site': 'cross-site' } })
  assert.equal(response.status, 200, 'read-only requests are still protected by loopback and Host checks')

  response = await h.call('GET', '/meetscribe/unknown')
  assert.equal(response.status, 404)
  response = await h.call('GET', '/elsewhere')
  assert.equal(response.status, 404)

  response = await h.call('POST', '/meetscribe/meetings', { body: Buffer.from('{broken'), headers: { 'content-type': 'application/json' } })
  assert.equal(response.status, 400)
  assert.match(response.json.error, /JSON/)

  response = await h.call('POST', '/meetscribe/meetings', { json: ['not', 'an', 'object'] })
  assert.equal(response.status, 400)
  assert.match(response.json.error, /JSON 对象/)

  response = await h.call('GET', `/meetscribe/meetings/${id}/start`)
  assert.equal(response.status, 405)
  assert.match(response.json.error, /不支持的操作/)

  response = await h.call('GET', `/meetscribe/meetings/${randomUUID()}`)
  assert.equal(response.status, 404)
  assert.match(response.json.error, /会议不存在/)

  response = await h.call('POST', '/meetscribe/asr?sessionId=missing', { body: pcm(160) })
  assert.equal(response.status, 403)
})

test('settings, directory picker, model catalog and template endpoints persist state', async (t) => {
  const h = await createHarness(t)
  let response = await h.call('GET', '/meetscribe/settings')
  assert.equal(response.status, 200)
  assert.equal(response.json.silenceMs, 900)
  assert.equal(response.json.speakerEnabled, false)
  assert.equal(response.json.outputDir, h.outputDir)

  response = await h.call('PUT', '/meetscribe/settings', { json: { silenceMs: 1200, maxSpeakers: 6 } })
  assert.equal(response.status, 200)
  assert.equal(response.json.silenceMs, 1200)
  assert.equal(response.json.maxSpeakers, 6)
  response = await h.call('GET', '/meetscribe/settings')
  assert.equal(response.json.silenceMs, 1200)
  assert.equal(response.json.maxSpeakers, 6)
  const persisted = JSON.parse(await readFile(join(h.dataRoot, 'settings.json'), 'utf8'))
  assert.equal(persisted.silenceMs, 1200)
  assert.equal(persisted.maxSpeakers, 6)

  response = await h.call('PUT', '/meetscribe/settings', { json: { silenceMs: 99999, speakerThreshold: 0.99, maxSpeakers: 99, minutesIdleTimeoutMs: 99999999 } })
  assert.equal(response.status, 200)
  assert.equal(response.json.silenceMs, 4000)
  assert.equal(response.json.speakerThreshold, 0.85)
  assert.equal(response.json.maxSpeakers, 16)
  assert.equal(response.json.minutesIdleTimeoutMs, 1800000)
  response = await h.call('PUT', '/meetscribe/settings', { json: { silenceMs: 1, speakerThreshold: 0.01, maxSpeakers: 1, minutesIdleTimeoutMs: 1 } })
  assert.equal(response.status, 200)
  assert.equal(response.json.silenceMs, 500)
  assert.equal(response.json.speakerThreshold, 0.4)
  assert.equal(response.json.maxSpeakers, 2)
  assert.equal(response.json.minutesIdleTimeoutMs, 60000)

  response = await h.call('POST', '/meetscribe/settings/select-directory')
  assert.equal(response.status, 200)
  assert.deepEqual(response.json, { path: h.selectedDir })

  response = await h.call('GET', '/meetscribe/hotkey/status')
  assert.equal(response.status, 200)
  assert.deepEqual(response.json, { registered: false, shortcut: 'Ctrl+E', helperRunning: false, error: null })

  response = await h.call('GET', '/meetscribe/minutes-models')
  assert.equal(response.status, 200)
  assert.deepEqual(response.json.current, { provider: 'synthetic', model: 'minutes-test' })
  assert.equal(response.json.options.length, 1)
  assert.equal(response.json.options[0].providerName, 'Synthetic Provider')
  assert.equal(response.json.options[0].model, 'minutes-test')
  assert.deepEqual(response.json.errors, [])
  assert.equal('apiKey' in response.json, false)

  response = await h.call('GET', '/meetscribe/models/status')
  assert.equal(response.status, 200)
  assert.equal(response.json.preparing, false)
  assert.equal(response.json.speaker.threshold, 0.4)
  assert.equal(response.json.speaker.maxSpeakers, 2)
  assert.equal(response.json.asr.engine, 'transcribe.cpp-0.4.1')
  assert.equal(response.json.hotkey, undefined)

  const template = await Packer.toBuffer(new Document({ sections: [{ children: [
    new Paragraph('模板标题：{{MEETING_NAME}}'),
    new Paragraph('{{MEETSCRIBE_BODY}}'),
  ] }] }))
  response = await h.call('POST', `/meetscribe/minutes-templates?fileName=${encodeURIComponent('团队周会模板.docx')}`, {
    body: template, headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  })
  assert.equal(response.status, 201)
  assert.equal(response.json.name, '团队周会模板')
  assert.equal(response.json.builtIn, false)
  const templateId = response.json.id

  response = await h.call('POST', `/meetscribe/minutes-templates?fileName=${encodeURIComponent('坏模板.docx')}`, { body: Buffer.from('not a docx') })
  assert.equal(response.status, 400)
  response = await h.call('POST', '/meetscribe/minutes-templates?fileName=bad.txt', { body: template })
  assert.equal(response.status, 400)
  assert.match(response.json.error, /docx/)

  response = await h.call('GET', '/meetscribe/minutes-templates')
  assert.equal(response.status, 200)
  assert.equal(response.json.templates.length, 2)
  assert.equal(response.json.templates[0].builtIn, true)
  assert.equal(response.json.selectedId, null)

  response = await h.call('PUT', '/meetscribe/minutes-templates/default', { json: { id: templateId } })
  assert.equal(response.status, 200)
  assert.equal(response.json.selectedId, templateId)
  response = await h.call('GET', '/meetscribe/settings')
  assert.equal(response.json.minutesTemplateId, templateId)

  response = await h.call('PUT', '/meetscribe/minutes-templates/default', { json: { id: randomUUID() } })
  assert.equal(response.status, 400)
  assert.match(response.json.error, /已被删除/)
  response = await h.call('PUT', '/meetscribe/minutes-templates/default', { json: { id: 42 } })
  assert.equal(response.status, 400)

  response = await h.call('DELETE', `/meetscribe/minutes-templates/${templateId}`)
  assert.equal(response.status, 200)
  assert.equal(response.json.selectedId, null)
  assert.equal(response.json.templates.length, 1)
  response = await h.call('GET', '/meetscribe/settings')
  assert.equal(response.json.minutesTemplateId, null)
  response = await h.call('DELETE', `/meetscribe/minutes-templates/${randomUUID()}`)
  assert.equal(response.status, 400)

  response = await h.call('PUT', '/meetscribe/minutes-templates/default', { json: { id: null } })
  assert.equal(response.status, 200)
  assert.equal(response.json.selectedId, null)
})

test('SSE endpoint caps concurrent clients, streams meeting updates and frees slots on close', async (t) => {
  const h = await createHarness(t, { maxSseClients: 2 })
  const first = openSse(h.port)
  const firstResponse = await first.response
  assert.equal(firstResponse.statusCode, 200)
  assert.match(firstResponse.headers['content-type'], /text\/event-stream/)
  await waitFor(() => first.text().includes('retry: 1500'), { label: 'first SSE retry frame' })

  const second = openSse(h.port)
  const secondResponse = await second.response
  assert.equal(secondResponse.statusCode, 200)
  await waitFor(() => second.text().includes('retry: 1500'), { label: 'second SSE retry frame' })

  const third = openSse(h.port)
  const thirdResponse = await third.response
  assert.equal(thirdResponse.statusCode, 503)
  await waitFor(() => third.text().includes('实时连接数量已达上限'), { label: 'SSE limit error body' })

  const created = await h.call('POST', '/meetscribe/meetings', { json: { title: 'SSE 推送会议' } })
  assert.equal(created.status, 201)
  await waitFor(() => first.text().includes('event: meeting') && first.text().includes('SSE 推送会议'), { label: 'meeting SSE event' })

  first.close()
  await waitFor(() => {
    const probe = openSse(h.port)
    return probe.response.then((res) => {
      const status = res.statusCode
      probe.close()
      return status === 200
    }).catch(() => false)
  }, { label: 'SSE slot release', timeout: 4000 })
  second.close()
  third.close()
})

test('meeting CRUD, manual transcript edits, speaker merge and clear follow validation rules', async (t) => {
  const h = await createHarness(t)
  let response = await h.call('POST', '/meetscribe/meetings', { json: { title: '  产品周会  ' } })
  assert.equal(response.status, 201)
  const id = response.json.id
  assert.equal(response.json.title, '产品周会')
  assert.equal(response.json.status, 'idle')
  assert.deepEqual(response.json.segments, [])
  assert.deepEqual(response.json.speakers, [])

  response = await h.call('POST', '/meetscribe/meetings', { json: { title: 12 } })
  assert.equal(response.status, 400)

  response = await h.call('GET', '/meetscribe/meetings')
  assert.equal(response.status, 200)
  assert.equal(response.json.length, 1)
  assert.equal(response.json[0].segmentCount, 0)
  assert.equal('segments' in response.json[0], false)

  response = await h.call('PATCH', `/meetscribe/meetings/${id}`, {
    json: { title: '产品评审', metadata: { notes: '内部备注', attendees: ['张三', '李四'] } },
  })
  assert.equal(response.status, 200)
  assert.equal(response.json.title, '产品评审')
  assert.equal(response.json.metadata.notes, '内部备注')
  assert.deepEqual(response.json.metadata.attendees, ['张三', '李四'])

  response = await h.call('PATCH', `/meetscribe/meetings/${id}`, { json: { status: 'paused' } })
  assert.equal(response.status, 400)
  assert.match(response.json.error, /不允许修改的字段/)
  response = await h.call('PATCH', `/meetscribe/meetings/${id}`, { json: { metadata: { unknown: 'x' } } })
  assert.equal(response.status, 400)
  assert.match(response.json.error, /未知的元数据字段/)

  response = await h.call('PATCH', `/meetscribe/meetings/${id}/speakers/speaker-self`, { json: { name: '王五' } })
  assert.equal(response.status, 400)
  assert.match(response.json.error, /未找到发言人/)

  response = await h.call('POST', `/meetscribe/meetings/${id}/segments`, { json: { text: '  第一段记录  ' } })
  assert.equal(response.status, 201)
  const firstSegment = response.json
  assert.equal(firstSegment.source, 'manual')
  assert.equal(firstSegment.displayText, '第一段记录')
  assert.equal(firstSegment.speakerId, 'speaker-self')
  assert.equal(firstSegment.startMs, 0)
  assert.equal(firstSegment.endMs, 0)

  response = await h.call('POST', `/meetscribe/meetings/${id}/segments`, { json: { text: '   ' } })
  assert.equal(response.status, 400)
  assert.match(response.json.error, /不能为空/)

  response = await h.call('POST', `/meetscribe/meetings/${id}/segments`, { json: { text: '第二段', speakerId: 'speaker-2' } })
  assert.equal(response.status, 201)
  assert.equal(response.json.speakerId, 'speaker-2')
  const secondSegment = response.json

  response = await h.call('GET', `/meetscribe/meetings/${id}`)
  assert.deepEqual(response.json.speakers.map((speaker) => speaker.name), ['我', '发言人 2'])

  response = await h.call('PATCH', `/meetscribe/meetings/${id}/speakers/speaker-self`, { json: { name: '王五' } })
  assert.equal(response.status, 200)
  assert.equal(response.json.speakers.find((speaker) => speaker.id === 'speaker-self').name, '王五')
  assert.ok(response.json.vocabulary.includes('王五'))
  response = await h.call('PATCH', `/meetscribe/meetings/${id}/speakers/speaker-self`, { json: { name: '   ' } })
  assert.equal(response.status, 400)

  response = await h.call('POST', `/meetscribe/meetings/${id}/speakers/merge`, { json: { sourceId: 'speaker-2', targetId: 'speaker-self' } })
  assert.equal(response.status, 200)
  assert.equal(response.json.speakers.length, 1)
  assert.ok(response.json.segments.every((segment) => segment.speakerId === 'speaker-self'))
  response = await h.call('POST', `/meetscribe/meetings/${id}/speakers/merge`, { json: { sourceId: 'missing', targetId: 'speaker-self' } })
  assert.equal(response.status, 400)
  assert.match(response.json.error, /未找到发言人/)

  response = await h.call('POST', `/meetscribe/meetings/${id}/segments/${secondSegment.id}/speaker`, { json: { speakerId: 'speaker-9' } })
  assert.equal(response.status, 200)
  assert.equal(response.json.segments.find((segment) => segment.id === secondSegment.id).speakerId, 'speaker-9')
  assert.ok(response.json.speakers.some((speaker) => speaker.id === 'speaker-9'))
  response = await h.call('POST', `/meetscribe/meetings/${id}/segments/${secondSegment.id}/speaker`, { json: { speakerId: '../x' } })
  assert.equal(response.status, 400)
  assert.match(response.json.error, /无效的发言人标识/)
  response = await h.call('POST', `/meetscribe/meetings/${id}/segments/missing/speaker`, { json: { speakerId: 'speaker-9' } })
  assert.equal(response.status, 400)
  assert.match(response.json.error, /未找到转写片段/)

  response = await h.call('POST', `/meetscribe/meetings/${id}/conversation-prompt`)
  assert.equal(response.status, 200)
  assert.ok(response.json.prompt.includes('第一段记录'))
  assert.ok(response.json.prompt.includes('内部备注'))
  assert.ok(response.json.prompt.includes('张三'))
  assert.ok(response.json.prompt.includes('王五'))

  response = await h.call('GET', `/meetscribe/meetings/${id}/documents/1/preview`)
  assert.equal(response.status, 404)
  assert.match(response.json.error, /文件不存在/)

  response = await h.call('POST', `/meetscribe/meetings/${id}/clear`)
  assert.equal(response.status, 200)
  assert.notEqual(response.json.id, id)
  const clearedId = response.json.id
  assert.equal(response.json.title, '产品评审')
  assert.equal(response.json.metadata.notes, '内部备注')
  assert.deepEqual(response.json.segments, [])
  assert.deepEqual(response.json.speakers, [])
  response = await h.call('GET', `/meetscribe/meetings/${id}`)
  assert.equal(response.status, 404)
  response = await h.call('POST', `/meetscribe/meetings/${clearedId}/conversation-prompt`)
  assert.equal(response.status, 400)
  assert.match(response.json.error, /还没有逐字稿/)
})

test('recording lifecycle and ASR pipeline persist final segments and discard stale results', async (t) => {
  const h = await createHarness(t)
  const empty = await h.call('POST', '/meetscribe/meetings', { json: { title: '空会议' } })
  let response = await h.call('POST', `/meetscribe/meetings/${empty.json.id}/generate`)
  assert.equal(response.status, 400)
  assert.match(response.json.error, /还没有逐字稿/)
  response = await h.call('POST', `/meetscribe/meetings/${empty.json.id}/conversation-prompt`)
  assert.equal(response.status, 400)

  const created = await h.call('POST', '/meetscribe/meetings', { json: { title: '录音测试' } })
  const id = created.json.id
  const startedAt = new Date(h.now()).toISOString()
  response = await h.call('POST', `/meetscribe/meetings/${id}/start`)
  assert.equal(response.status, 200)
  assert.equal(response.json.status, 'recording')
  assert.equal(response.json.startedAt, startedAt)
  assert.equal('endedAt' in response.json, false)
  response = await h.call('GET', '/meetscribe/health')
  assert.equal(response.json.activeMeetingId, id)

  const asr = (query, body) => h.call('POST', `/meetscribe/asr?${query}`, body === undefined ? {} : { body })

  response = await asr(`sessionId=other&epoch=0&offset=0`, pcm(16000))
  assert.equal(response.status, 403)
  assert.match(response.json.error, /当前会议已停止或不存在/)

  // First partial starts the lazy model load and returns 202 until the model is ready.
  response = await asr(`sessionId=${id}&epoch=0&offset=0`, pcm(16000))
  assert.equal(response.status, 202)
  assert.equal(response.json.loading, true)
  await waitFor(async () => {
    const status = await h.call('GET', '/meetscribe/models/status')
    return status.json.asr.ready && status.json.asr.loaded
  }, { label: 'ASR model ready' })

  response = await asr(`sessionId=${id}&epoch=0&offset=17000`, pcm(1600))
  assert.equal(response.status, 400)
  assert.match(response.json.error, /音频偏移不连续/)

  response = await asr(`sessionId=${id}&epoch=0&offset=0&vadOnly=1`, pcm(1600))
  assert.equal(response.status, 200)
  assert.deepEqual(response.json, { isSpeech: true, available: true })
  h.state.vadProb = 0.1
  response = await asr(`sessionId=${id}&epoch=0&offset=0&vadOnly=1`, pcm(1600))
  assert.equal(response.json.isSpeech, false)
  h.state.vadProb = 0.9

  response = await asr(`sessionId=${id}&reset=1`)
  assert.equal(response.status, 200)
  assert.deepEqual(response.json, { ok: true })

  response = await asr(`sessionId=${id}&epoch=0&offset=0`, pcm(16000))
  assert.equal(response.status, 200)
  assert.equal(response.json.text, '')

  h.advance(1000)
  response = await asr(`sessionId=${id}&epoch=0&offset=16000&final=1`)
  assert.equal(response.status, 200)
  assert.equal(response.json.text, '你好世界')
  assert.equal(response.json.rawText, '你好世界')
  assert.equal(response.json.speakerId, 'speaker-self')
  const firstSegmentId = response.json.segmentId
  assert.equal(typeof firstSegmentId, 'string')

  response = await h.call('GET', `/meetscribe/meetings/${id}`)
  assert.equal(response.json.segments.length, 1)
  let [segment] = response.json.segments
  assert.equal(segment.id, firstSegmentId)
  assert.equal(segment.source, 'microphone')
  assert.equal(segment.displayText, '你好世界')
  assert.equal(segment.startMs, 0)
  assert.equal(segment.endMs, 1000)
  assert.deepEqual(response.json.speakers.map((speaker) => speaker.name), ['我'])

  // Replaying the same final request returns the cached segment without duplicating it.
  response = await asr(`sessionId=${id}&epoch=0&offset=16000&final=1`)
  assert.equal(response.status, 200)
  assert.equal(response.json.segmentId, firstSegmentId)
  response = await h.call('GET', `/meetscribe/meetings/${id}`)
  assert.equal(response.json.segments.length, 1)

  // Concurrent final requests share one inference and one segment.
  h.state.asrText = '并发识别'
  h.state.transcribeGate = deferred()
  const baseline = h.state.transcribeCount
  const firstFinal = asr(`sessionId=${id}&epoch=1&offset=0&final=1`, pcm(16000))
  await waitFor(() => h.state.transcribeCount > baseline, { label: 'first concurrent transcribe' })
  const secondFinal = asr(`sessionId=${id}&epoch=1&offset=0&final=1`, pcm(16000))
  await sleep(30)
  h.state.transcribeGate.resolve()
  const [firstResult, secondResult] = await Promise.all([firstFinal, secondFinal])
  assert.equal(firstResult.status, 200)
  assert.equal(secondResult.status, 200)
  assert.equal(firstResult.json.segmentId, secondResult.json.segmentId)
  assert.notEqual(firstResult.json.segmentId, firstSegmentId)
  assert.equal(h.state.transcribeCount, baseline + 1)
  const concurrentSegmentId = firstResult.json.segmentId

  // Pausing while a final request is in flight discards its result with 409.
  h.state.asrText = '过期结果'
  h.state.transcribeGate = deferred()
  const staleBaseline = h.state.transcribeCount
  const staleFinal = asr(`sessionId=${id}&epoch=2&offset=0&final=1`, pcm(16000))
  await waitFor(() => h.state.transcribeCount > staleBaseline, { label: 'stale transcribe start' })
  response = await h.call('POST', `/meetscribe/meetings/${id}/pause`)
  assert.equal(response.status, 200)
  assert.equal(response.json.status, 'paused')
  response = await h.call('GET', '/meetscribe/health')
  assert.equal(response.json.activeMeetingId, null)
  h.state.transcribeGate.resolve()
  response = await staleFinal
  assert.equal(response.status, 409)
  assert.equal(response.json.error, '会议已清空或删除，已丢弃旧识别结果')
  response = await h.call('GET', `/meetscribe/meetings/${id}`)
  assert.equal(response.json.segments.length, 2)
  response = await asr(`sessionId=${id}&epoch=0&offset=0`, pcm(1600))
  assert.equal(response.status, 403)

  response = await h.call('POST', `/meetscribe/meetings/${id}/conversation-prompt`)
  assert.equal(response.status, 200)
  assert.ok(response.json.prompt.includes('你好世界'))
  assert.ok(response.json.prompt.includes('并发识别'))

  response = await h.call('POST', `/meetscribe/meetings/${id}/resume`)
  assert.equal(response.status, 200)
  assert.equal(response.json.status, 'recording')
  assert.equal(response.json.startedAt, startedAt)
  response = await h.call('GET', '/meetscribe/health')
  assert.equal(response.json.activeMeetingId, id)

  h.state.transcribeGate = null
  h.state.asrText = '恢复后内容'
  h.advance(500)
  const resumedFinal = await asr(`sessionId=${id}&epoch=3&offset=0&final=1`, pcm(16000))
  assert.equal(resumedFinal.status, 200)
  assert.equal(resumedFinal.json.text, '恢复后内容')
  response = await h.call('GET', `/meetscribe/meetings/${id}`)
  assert.equal(response.json.segments.length, 3)
  const recovered = response.json.segments[2]
  assert.equal(recovered.id, resumedFinal.json.segmentId)
  assert.notEqual(recovered.id, concurrentSegmentId)
  assert.equal(recovered.displayText, '恢复后内容')
  assert.equal(recovered.startMs, 500)
  assert.equal(recovered.endMs, 1500)
  assert.ok(response.json.segments.some((item) => item.id === concurrentSegmentId))

  response = await h.call('POST', `/meetscribe/meetings/${id}/conversation-prompt`)
  assert.equal(response.status, 409)
  assert.match(response.json.error, /请先暂停录音/)
  response = await h.call('POST', `/meetscribe/meetings/${id}/generate`)
  assert.equal(response.status, 409)
  assert.match(response.json.error, /请先暂停录音/)

  response = await h.call('POST', `/meetscribe/meetings/${id}/finish`)
  assert.equal(response.status, 200)
  assert.equal(response.json.status, 'completed')
  assert.equal(response.json.endedAt, new Date(h.now()).toISOString())
  response = await h.call('GET', '/meetscribe/health')
  assert.equal(response.json.activeMeetingId, null)
  response = await asr(`sessionId=${id}&epoch=4&offset=0&final=1`, pcm(1600))
  assert.equal(response.status, 403)
  response = await h.call('POST', `/meetscribe/meetings/${id}/resume`)
  assert.equal(response.status, 409)
  assert.match(response.json.error, /已结束的会议不能继续记录/)
  response = await h.call('POST', `/meetscribe/meetings/${id}/start`)
  assert.equal(response.status, 409)
  assert.match(response.json.error, /已结束的会议不能重新开始记录/)
  response = await h.call('POST', `/meetscribe/meetings/${id}/pause`)
  assert.equal(response.status, 409)
  assert.match(response.json.error, /已结束的会议不能暂停/)
  response = await h.call('POST', `/meetscribe/meetings/${id}/finish`)
  assert.equal(response.status, 409)
  response = await h.call('GET', `/meetscribe/meetings/${id}`)
  assert.equal(response.json.status, 'completed')
})

test('ASR stream tokens bind requests to the current start/resume session', async (t) => {
  const h = await createHarness(t)
  const created = await h.call('POST', '/meetscribe/meetings', { json: { title: '令牌测试' } })
  const id = created.json.id
  let response = await h.call('POST', `/meetscribe/meetings/${id}/start`)
  assert.equal(response.status, 200)
  const firstToken = response.json.streamToken
  assert.equal(typeof firstToken, 'string')
  assert.ok(firstToken.length >= 16)

  response = await h.call('POST', `/meetscribe/meetings/${id}/start`)
  assert.equal(response.status, 200)
  const secondToken = response.json.streamToken
  assert.notEqual(secondToken, firstToken)

  // Missing or stale tokens are rejected before any audio is accepted.
  response = await h.call('POST', `/meetscribe/asr?sessionId=${id}&epoch=0&offset=0`, { body: pcm(1600), autoStream: false })
  assert.equal(response.status, 403)
  assert.match(response.json.error, /识别会话已失效/)
  response = await h.call('POST', `/meetscribe/asr?sessionId=${id}&epoch=0&offset=0&stream=${encodeURIComponent(firstToken)}`, { body: pcm(1600), autoStream: false })
  assert.equal(response.status, 403)
  assert.match(response.json.error, /识别会话已失效/)
  response = await h.call('POST', `/meetscribe/asr?sessionId=${id}&epoch=0&offset=0&stream=${encodeURIComponent(secondToken)}`, { body: pcm(1600), autoStream: false })
  assert.equal(response.status, 202)

  response = await h.call('POST', `/meetscribe/meetings/${id}/pause`)
  assert.equal(response.status, 200)
  response = await h.call('POST', `/meetscribe/meetings/${id}/resume`)
  assert.equal(response.status, 200)
  const thirdToken = response.json.streamToken
  assert.notEqual(thirdToken, secondToken)
  response = await h.call('POST', `/meetscribe/asr?sessionId=${id}&epoch=0&offset=0&stream=${encodeURIComponent(secondToken)}`, { body: pcm(1600), autoStream: false })
  assert.equal(response.status, 403)
  assert.match(response.json.error, /识别会话已失效/)
  response = await h.call('POST', `/meetscribe/asr?sessionId=${id}&epoch=0&offset=0&stream=${encodeURIComponent(thirdToken)}`, { body: pcm(1600), autoStream: false })
  assert.equal(response.status, 200)
})

test('rejected meeting PATCH leaves the in-memory and persisted meeting unchanged', async (t) => {
  const h = await createHarness(t)
  const created = await h.call('POST', '/meetscribe/meetings', { json: { title: '原始标题' } })
  const id = created.json.id
  let response = await h.call('PATCH', `/meetscribe/meetings/${id}`, {
    json: { title: '不应生效', vocabulary: 42 },
  })
  assert.equal(response.status, 400)
  response = await h.call('GET', `/meetscribe/meetings/${id}`)
  assert.equal(response.status, 200)
  assert.equal(response.json.title, '原始标题')
  assert.deepEqual(response.json.vocabulary, [])
  const onDisk = JSON.parse(await readFile(join(h.dataRoot, 'meetings', `${id}.json`), 'utf8'))
  assert.equal(onDisk.title, '原始标题')
})

test('ASR and general HTTP rate limits use independent budgets', async (t) => {
  const h = await createHarness(t, {
    disableRateLimit: false,
    rateLimits: { httpMax: 4, asrMax: 1, windowMs: 60000 },
  })
  const created = await h.call('POST', '/meetscribe/meetings', { json: { title: '限流测试' } })
  assert.equal(created.status, 201)
  const id = created.json.id
  let response = await h.call('POST', `/meetscribe/meetings/${id}/start`)
  assert.equal(response.status, 200)

  response = await h.call('POST', `/meetscribe/asr?sessionId=${id}&epoch=0&offset=0`, { body: pcm(1600) })
  assert.equal(response.status, 202)
  response = await h.call('POST', `/meetscribe/asr?sessionId=${id}&epoch=0&offset=0`, { body: pcm(1600) })
  assert.equal(response.status, 429)
  assert.match(response.json.error, /请求过于频繁/)
  // The ASR bucket did not consume the general HTTP budget (3 requests so far).
  for (let i = 0; i < 2; i++) {
    response = await h.call('GET', '/meetscribe/health')
    assert.equal(response.status, 200)
  }
  response = await h.call('GET', '/meetscribe/health')
  assert.equal(response.status, 429)
  assert.match(response.json.error, /请求过于频繁/)
})

test('explicit minutes generation uses template and metadata, then preview returns PDF bytes', async (t) => {
  const h = await createHarness(t)
  const template = await Packer.toBuffer(new Document({ sections: [{ children: [
    new Paragraph('模板标题：{{MEETING_NAME}}'),
    new Paragraph('主题：{{MEETING_TOPIC}}｜参会：{{MEETING_ATTENDEES}}'),
    new Paragraph('{{MEETSCRIBE_BODY}}'),
  ] }] }))
  let response = await h.call('POST', `/meetscribe/minutes-templates?fileName=${encodeURIComponent('合成模板.docx')}`, { body: template })
  assert.equal(response.status, 201)
  const templateId = response.json.id
  response = await h.call('PUT', '/meetscribe/minutes-templates/default', { json: { id: templateId } })
  assert.equal(response.status, 200)

  const created = await h.call('POST', '/meetscribe/meetings', { json: { title: '产品/评审: 周会' } })
  const id = created.json.id
  response = await h.call('POST', `/meetscribe/meetings/${id}/segments`, { json: { text: '维持灰度，下周复核。' } })
  assert.equal(response.status, 201)
  const segmentId = response.json.id
  response = await h.call('PATCH', `/meetscribe/meetings/${id}`, {
    json: { metadata: { notes: '客户要求下周一前复核', attendees: ['张三', '李四'], topic: '版本验收' } },
  })
  assert.equal(response.status, 200)

  response = await h.call('POST', `/meetscribe/meetings/${id}/start`)
  assert.equal(response.status, 200)
  response = await h.call('POST', `/meetscribe/meetings/${id}/generate`)
  assert.equal(response.status, 409)
  response = await h.call('POST', `/meetscribe/meetings/${id}/finish`)
  assert.equal(response.status, 200)

  response = await h.call('GET', `/meetscribe/meetings/${id}/documents/1/preview`)
  assert.equal(response.status, 404)

  h.state.llmText = JSON.stringify({
    metadata: { name: '模型标题', format: '线上' },
    agenda: ['核对验收结果'],
    discussion: [{ topic: '验收进度', content: '常规回归已经完成。', sourceSegmentIds: [segmentId, 'invented-segment'] }],
    decisions: [{ content: '维持现有灰度范围。', sourceSegmentIds: [segmentId] }],
    actionItems: [{ task: '整理异常日志', owner: null, due: null, sourceSegmentIds: [segmentId] }],
    openIssues: [],
    nextMeeting: null,
  })
  h.state.llmGate = deferred()
  response = await h.call('POST', `/meetscribe/meetings/${id}/generate`)
  assert.equal(response.status, 202)
  assert.equal(response.json.status, 'running')
  assert.equal(response.json.meetingId, id)
  const taskId = response.json.id
  await waitFor(() => h.state.llmCalls === 1, { label: 'LLM stream start' })

  const llmRequest = h.state.llmOptions[0]
  assert.equal(llmRequest.provider, 'synthetic')
  assert.equal(llmRequest.model, 'minutes-test')
  const userMessage = llmRequest.messages[0].content[0].text
  assert.ok(userMessage.includes('维持灰度，下周复核。'))
  assert.ok(userMessage.includes('客户要求下周一前复核'))
  assert.ok(userMessage.includes('张三'))
  assert.ok(!llmRequest.system.includes('维持灰度，下周复核。'), 'transcript belongs to the user message only')
  assert.equal((userMessage.match(/维持灰度，下周复核。/g) ?? []).length, 1)

  // A second request shares the running task; destructive operations are rejected while it runs.
  response = await h.call('POST', `/meetscribe/meetings/${id}/generate`)
  assert.equal(response.status, 202)
  assert.equal(response.json.id, taskId)
  response = await h.call('DELETE', '/meetscribe/meetings')
  assert.equal(response.status, 409)
  assert.match(response.json.error, /纪要正在生成/)
  response = await h.call('DELETE', `/meetscribe/meetings/${id}`)
  assert.equal(response.status, 409)
  response = await h.call('POST', `/meetscribe/meetings/${id}/clear`)
  assert.equal(response.status, 409)
  response = await h.call('GET', '/meetscribe/minutes-tasks')
  assert.ok(response.json.some((task) => task.id === taskId && task.status === 'running'))

  h.state.llmGate.resolve()
  await waitFor(async () => {
    const tasks = await h.call('GET', '/meetscribe/minutes-tasks')
    return tasks.json.find((task) => task.id === taskId)?.status === 'completed'
  }, { timeout: 5000, label: 'minutes task completion' })

  response = await h.call('GET', `/meetscribe/meetings/${id}`)
  assert.equal(response.json.generatedFiles.length, 1)
  const generated = response.json.generatedFiles[0]
  assert.equal(generated.version, 1)
  assert.equal(dirname(generated.path), h.outputDir)
  const shortId = id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8)
  assert.equal(basename(generated.path), `产品_评审_ 周会-${shortId}-纪要-v1.docx`)

  const files = unzipSync(new Uint8Array(await readFile(generated.path)))
  const xml = strFromU8(files['word/document.xml'])
  assert.ok(xml.includes('模板标题：产品/评审: 周会'))
  assert.ok(xml.includes('主题：版本验收'))
  assert.ok(xml.includes('参会：张三、李四'))
  assert.ok(xml.includes('维持现有灰度范围。'))
  assert.ok(xml.includes('整理异常日志'))
  assert.ok(!xml.includes('MEETSCRIBE_BODY'))
  assert.ok(!xml.includes('invented-segment'))

  response = await h.call('GET', `/meetscribe/meetings/${id}/documents/1/preview`)
  assert.equal(response.status, 200)
  assert.equal(response.headers['content-type'], 'application/pdf')
  assert.equal(response.headers['cache-control'], 'private, no-store')
  assert.equal(response.headers['x-content-type-options'], 'nosniff')
  const disposition = String(response.headers['content-disposition'])
  assert.match(disposition, /^inline; filename\*=UTF-8''/)
  assert.equal(decodeURIComponent(disposition.split("UTF-8''")[1]), basename(generated.path).replace(/\.docx$/, '.pdf'))
  assert.equal(response.body.subarray(0, 4).toString('latin1'), '%PDF')
  assert.equal(h.state.previewCalls, 1)

  response = await h.call('GET', `/meetscribe/meetings/${id}/documents/2/preview`)
  assert.equal(response.status, 404)

  // Unexpected conversion failures expose only a generic message, never paths or internal details.
  h.state.previewError = new Error('synthetic OfficeKit crash while reading C:\\Users\\private\\secret.docx')
  response = await h.call('GET', `/meetscribe/meetings/${id}/documents/1/preview`)
  assert.equal(response.status, 500)
  assert.deepEqual(response.json, { error: '操作失败，请稍后重试' })
  h.state.previewError = new Error('当前 DSH 没有可用的 Office 预览组件，无法在内置查看器中打开 Word')
  response = await h.call('GET', `/meetscribe/meetings/${id}/documents/1/preview`)
  assert.equal(response.status, 503)
  assert.match(response.json.error, /没有可用的 Office 预览组件/)
  const busy = new Error('synthetic OfficeKit busy while reading C:\\Users\\private\\secret.docx')
  busy.name = 'OfficeKitError'
  busy.code = 'busy'
  h.state.previewError = busy
  response = await h.call('GET', `/meetscribe/meetings/${id}/documents/1/preview`)
  assert.equal(response.status, 503)
  assert.deepEqual(response.json, { error: 'Office 预览服务正忙，请稍后重试' })
  const invalidDocument = new Error('synthetic OfficeKit invalid-document at C:\\Users\\private\\secret.docx')
  invalidDocument.name = 'OfficeKitError'
  invalidDocument.code = 'invalid-document'
  h.state.previewError = invalidDocument
  response = await h.call('GET', `/meetscribe/meetings/${id}/documents/1/preview`)
  assert.equal(response.status, 422)
  assert.deepEqual(response.json, { error: '纪要文件不是有效的 Word 文档，无法预览' })
  h.state.previewError = null

  response = await h.call('DELETE', '/meetscribe/meetings')
  assert.equal(response.status, 200)
  response = await h.call('GET', '/meetscribe/meetings')
  assert.deepEqual(response.json, [])
})

test('deleting all meetings clears the active recording and releases the ASR session', async (t) => {
  const h = await createHarness(t)
  const created = await h.call('POST', '/meetscribe/meetings', { json: { title: '待清空会议' } })
  const id = created.json.id
  let response = await h.call('POST', `/meetscribe/meetings/${id}/start`)
  assert.equal(response.status, 200)
  response = await h.call('GET', '/meetscribe/health')
  assert.equal(response.json.activeMeetingId, id)
  response = await h.call('DELETE', '/meetscribe/meetings')
  assert.equal(response.status, 200)
  response = await h.call('GET', '/meetscribe/health')
  assert.equal(response.json.activeMeetingId, null)
  response = await h.call('GET', `/meetscribe/meetings/${id}`)
  assert.equal(response.status, 404)
  response = await h.call('POST', `/meetscribe/asr?sessionId=${id}&epoch=0&offset=0`, { body: pcm(1600) })
  assert.equal(response.status, 403)
  response = await h.call('POST', '/meetscribe/meetings', { json: { title: '新会议' } })
  assert.equal(response.status, 201)
})