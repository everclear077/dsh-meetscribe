import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { zipSync, strToU8, strFromU8, unzipSync } from 'fflate'
import { XMLValidator } from 'fast-xml-parser'
import {
  DOWNLOAD_CANCELLED_MESSAGE,
  DOWNLOAD_TIMEOUT_MESSAGE,
  LOCAL_MODEL_CATALOG,
  LocalModelManager,
  MeetingStore,
  SettingsStore,
  completeWithModel,
  ensureUrlFile,
  generateWordMinutes,
  listMinutesModels,
} from '../lib/index.js'
import {
  applyMinutesTemplate,
  parseMinutesJson,
  validateMinutesTemplate,
} from '../lib/word/index.js'

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))

async function tempDirectory(t, prefix) {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('modelController catalog takes precedence over the legacy selector and aborts keep their reason', async () => {
  let legacyCalls = 0
  let modernCalls = 0
  const catalogCtx = {
    get(name) {
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'legacy-default', model: 'legacy-model' }) }
      if (name === 'modelController') {
        return {
          async catalog() {
            modernCalls += 1
            return {
              default: { provider: 'modern', model: 'modern-model', reasoningEffort: 'high' },
              groups: [{ id: 'modern', name: 'Modern Provider', models: [{ id: 'modern-model', name: 'Modern Model' }] }],
              failures: [],
            }
          },
        }
      }
      if (name === 'sessionController') {
        return {
          async modelCatalog() {
            legacyCalls += 1
            return { default: { provider: 'legacy', model: 'legacy-model' }, groups: [], failures: [] }
          },
        }
      }
      return undefined
    },
  }
  const catalog = await listMinutesModels(catalogCtx)
  assert.equal(modernCalls, 1)
  assert.equal(legacyCalls, 0)
  assert.deepEqual(catalog.current, { provider: 'modern', model: 'modern-model', reasoningEffort: 'high' })
  assert.equal(catalog.options.length, 1)
  assert.equal(catalog.options[0].model, 'modern-model')
  assert.deepEqual(catalog.errors, [])

  function abortableContext() {
    const state = { signal: null }
    const ctx = {
      get(name) {
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'synthetic', model: 'test-model' }) }
        if (name === 'llm') {
          return {
            stream(options) {
              state.signal = options.signal
              return (async function* () {
                yield { type: 'text-delta', index: 0, text: '部分输出' }
                await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }))
                throw new Error('synthetic abort')
              })()
            },
          }
        }
        return undefined
      },
    }
    return { ctx, state }
  }

  const first = abortableContext()
  const controller = new AbortController()
  const pending = completeWithModel(first.ctx, 'system', 'user', { signal: controller.signal, idleTimeoutMs: 10000 })
  await sleep(5)
  controller.abort(new Error('用户取消测试'))
  await assert.rejects(pending, /用户取消测试/)
  assert.equal(first.state.signal.aborted, true)

  const second = abortableContext()
  const stringController = new AbortController()
  const secondPending = completeWithModel(second.ctx, 'system', 'user', { signal: stringController.signal, idleTimeoutMs: 10000 })
  await sleep(5)
  stringController.abort('手动取消原因')
  await assert.rejects(secondPending, /手动取消原因/)

  let capturedSignal
  const limitCtx = {
    get(name) {
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'synthetic', model: 'test-model' }) }
      if (name === 'llm') {
        return {
          stream(options) {
            capturedSignal = options.signal
            return (async function* () {
              yield { type: 'text-delta', index: 0, text: '1234567890' }
              yield { type: 'text-delta', index: 0, text: 'EXTRA' }
              yield { type: 'finish', reason: { kind: 'stop' } }
            })()
          },
        }
      }
      return undefined
    },
  }
  await assert.rejects(completeWithModel(limitCtx, 'system', 'user', { maxOutputChars: 12 }), /超过长度上限（12 字符）/)
  assert.equal(capturedSignal.aborted, true)
})

test('download idle timeout and cancellation clean up partial files without trying mirrors', async (t) => {
  const root = await tempDirectory(t, 'meetscribe-download-')
  const hangingResponse = () => new Response(new ReadableStream({ start() {} }), {
    status: 200,
    headers: { 'content-length': '10' },
  })

  const directPath = join(root, 'direct', 'model.bin')
  await assert.rejects(ensureUrlFile({
    url: 'https://huggingface.co/example/model.gguf',
    path: directPath,
    sha256: '0'.repeat(64),
    expectedSize: 10,
    idleTimeoutMs: 30,
    fetcher: async (url, init) => {
      assert.equal(url, 'https://huggingface.co/example/model.gguf')
      assert.equal(init.redirect, 'manual')
      return hangingResponse()
    },
  }), (error) => error.message === DOWNLOAD_TIMEOUT_MESSAGE)
  assert.deepEqual(await readdir(join(root, 'direct')), [])

  const cancelFetcherCalls = []
  let markFetchEntered
  const fetchEntered = new Promise((resolve) => { markFetchEntered = resolve })
  const cancelManager = new LocalModelManager(join(root, 'cancel-models'), async (url) => {
    cancelFetcherCalls.push(url)
    markFetchEntered()
    return hangingResponse()
  })
  const controller = new AbortController()
  const cancelledDownload = cancelManager.ensure('asr', undefined, controller.signal)
  await fetchEntered
  controller.abort()
  await assert.rejects(cancelledDownload, (error) => error.message === DOWNLOAD_CANCELLED_MESSAGE)
  assert.equal(cancelFetcherCalls.length, 1, 'cancellation must not fall through to the mirror URL')
  assert.equal(cancelFetcherCalls[0], LOCAL_MODEL_CATALOG.asr.url)

  const preAborted = new AbortController()
  preAborted.abort()
  cancelFetcherCalls.length = 0
  await assert.rejects(cancelManager.ensure('asr', undefined, preAborted.signal), (error) => error.message === DOWNLOAD_CANCELLED_MESSAGE)
  assert.equal(cancelFetcherCalls.length, 0)

  const timeoutFetcherCalls = []
  const timedManager = new LocalModelManager(join(root, 'timed-models'), async (url) => {
    timeoutFetcherCalls.push(url)
    return hangingResponse()
  }, LOCAL_MODEL_CATALOG, 30)
  await assert.rejects(timedManager.ensure('asr'), (error) => error.message === DOWNLOAD_TIMEOUT_MESSAGE)
  assert.deepEqual(timeoutFetcherCalls, [LOCAL_MODEL_CATALOG.asr.url], 'idle timeout must fail immediately without trying mirror URLs')
})

const WORD_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'

function packageOf(documentXml, extra = {}) {
  return zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    '_rels/.rels': strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    'word/document.xml': strToU8(documentXml),
    ...extra,
  })
}

function minutesFixture() {
  return parseMinutesJson(JSON.stringify({
    metadata: {
      name: '产品周会',
      topic: '版本验收',
      date: '2026-11-19',
      attendees: ['张三', '李四'],
    },
    agenda: ['核对验收结果'],
    decisions: [{ content: '维持现有灰度范围。' }],
    actionItems: [{ task: '整理异常日志', owner: '张三', due: '下周一' }],
  }))
}

test('templates with custom or default WordprocessingML prefixes keep tokens, headers and numbering', async () => {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w2:document xmlns:w2="${WORD_NS}"><w2:body><w2:p><w2:r><w2:t>封面：{{MEETING_NAME}}</w2:t></w2:r></w2:p><w2:p><w2:r><w2:t>{{MEETSCRIBE_BODY}}</w2:t></w2:r></w2:p><w2:sectPr><w2:pgSz w2:w="11906" w2:h="16838"/><w2:pgMar w2:top="1440"/></w2:sectPr></w2:body></w2:document>`
  const headerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w2:hdr xmlns:w2="${WORD_NS}"><w2:p><w2:r><w2:t>页眉：{{MEETING_NAME}}｜{{MEETING_TOPIC}}｜{{MEETING_ATTENDEES}}</w2:t></w2:r></w2:p></w2:hdr>`
  const template = packageOf(documentXml, { 'word/header1.xml': strToU8(headerXml) })
  await validateMinutesTemplate(template)
  const output = await applyMinutesTemplate(minutesFixture(), template)
  const files = unzipSync(new Uint8Array(output))
  const xml = strFromU8(files['word/document.xml'])
  assert.ok(xml.includes('封面：产品周会'))
  assert.ok(xml.includes('核对验收结果'))
  assert.ok(xml.includes('维持现有灰度范围。'))
  assert.ok(xml.includes('整理异常日志'))
  assert.ok(xml.includes(`xmlns:w="${WORD_NS}"`), 'generated prefix is declared on the template root')
  assert.ok(xml.includes('<w:body') || xml.includes('<w:p'))
  assert.ok(xml.includes('w2:sectPr'), 'template page setup is preserved')
  assert.ok(!xml.includes('MEETSCRIBE_BODY'))
  const header = strFromU8(files['word/header1.xml'])
  assert.ok(header.includes('页眉：产品周会｜版本验收｜张三、李四'))
  assert.ok(header.includes('<w2:hdr'))
  assert.ok(files['word/styles.xml'], 'styles part is merged into the package')
  assert.ok(files['word/numbering.xml'], 'numbering part is merged into the package')
  const rels = strFromU8(files['word/_rels/document.xml.rels'])
  assert.ok(rels.includes('/styles'))
  assert.ok(rels.includes('/numbering'))

  const plainDocument = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><document xmlns="${WORD_NS}"><body><p><r><t>无前缀：{{MEETING_NAME}}</t></r></p><p><r><t>{{MEETSCRIBE_BODY}}</t></r></p><sectPr><pgSz w="11906" h="16838"/></sectPr></body></document>`
  const plainTemplate = packageOf(plainDocument)
  await validateMinutesTemplate(plainTemplate)
  const plainOutput = unzipSync(new Uint8Array(await applyMinutesTemplate(minutesFixture(), plainTemplate)))
  const plainXml = strFromU8(plainOutput['word/document.xml'])
  assert.ok(plainXml.includes('无前缀：产品周会'))
  assert.ok(plainXml.includes('核对验收结果'))
  assert.ok(plainXml.includes(`xmlns:w="${WORD_NS}"`))
  assert.ok(!plainXml.includes('MEETSCRIBE_BODY'))

  // Regression: merging generated styles into an existing template styles.xml must keep valid XML.
  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w2:styles xmlns:w2="${WORD_NS}"><w2:style w2:type="paragraph" w2:styleId="Normal"><w2:name w2:val="Normal"/></w2:style></w2:styles>`
  const stylesTemplate = packageOf(documentXml, {
    'word/styles.xml': strToU8(stylesXml),
    'word/_rels/document.xml.rels': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`),
    '[Content_Types].xml': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`),
  })
  await validateMinutesTemplate(stylesTemplate)
  const stylesOutput = unzipSync(new Uint8Array(await applyMinutesTemplate(minutesFixture(), stylesTemplate)))
  const mergedStyles = strFromU8(stylesOutput['word/styles.xml'])
  assert.equal(XMLValidator.validate(mergedStyles), true, 'merged styles.xml must be well-formed XML')
  assert.equal((mergedStyles.match(/<\/w2:styles>/g) ?? []).length, 1, 'template styles root must be closed exactly once')
  assert.ok(mergedStyles.includes('w2:styleId="Normal"'), 'template styles are preserved')
  assert.ok(mergedStyles.includes('w:styleId="MeetScribeHeading1"'), 'generated meeting styles are merged')
})

test('template validation rejects split DDE fields, duplicate ZIP entries, forged sizes and unsafe flags', async () => {
  const body = '<w:p><w:r><w:t>{{MEETSCRIBE_BODY}}</w:t></w:r></w:p>'
  const wrap = (content) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${WORD_NS}"><w:body>${content}${body}</w:body></w:document>`

  const simpleField = packageOf(wrap('<w:p><w:fldSimple w:instr=" DDEAUTO c:\\\\tmp\\\\evil.exe &quot;payload&quot; "><w:r><w:t>click</w:t></w:r></w:fldSimple></w:p>'))
  await assert.rejects(validateMinutesTemplate(simpleField), /DDE|外部/)

  const splitField = packageOf(wrap('<w:p><w:r><w:instrText>DD</w:instrText></w:r><w:r><w:instrText>EAUTO cmd</w:instrText></w:r></w:p>'))
  await assert.rejects(validateMinutesTemplate(splitField), /DDE|外部/)

  const forbiddenElement = packageOf(wrap('<w:altChunk w:id="chunk1"/>'))
  await assert.rejects(validateMinutesTemplate(forbiddenElement), /嵌入|宏/)

  // Two distinct entries with equal-length names are patched to collide in both headers and central directory.
  const valid = packageOf(wrap(''), {
    'word/a1.xml': strToU8('<a/>'),
    'word/a2.xml': strToU8('<b/>'),
  })
  const duplicated = Buffer.from(valid)
  let search = 0
  for (;;) {
    const index = duplicated.indexOf(Buffer.from('a2.xml'), search)
    if (index < 0) break
    duplicated.write('a1.xml', index, 'ascii')
    search = index + 6
  }
  await assert.rejects(validateMinutesTemplate(new Uint8Array(duplicated)), /重复条目/)

  const badCentral = Buffer.from(packageOf(wrap('')))
  const centralIndex = badCentral.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  assert.ok(centralIndex > 0)
  badCentral[centralIndex] = 0
  await assert.rejects(validateMinutesTemplate(new Uint8Array(badCentral)), /ZIP 中央目录损坏/)

  const encrypted = Buffer.from(packageOf(wrap('')))
  const encryptedCentral = encrypted.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  encrypted.writeUInt16LE(encrypted.readUInt16LE(encryptedCentral + 8) | 1, encryptedCentral + 8)
  await assert.rejects(validateMinutesTemplate(new Uint8Array(encrypted)), /加密|非常规/)

  const oversized = Buffer.from(packageOf(wrap('')))
  const oversizedCentral = oversized.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  oversized.writeUInt32LE(0x04000001, oversizedCentral + 24)
  await assert.rejects(validateMinutesTemplate(new Uint8Array(oversized)), /超过 64 MB/)

  const zip64 = Buffer.from(packageOf(wrap('')))
  const zip64Central = zip64.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  zip64.writeUInt32LE(0xffffffff, zip64Central + 20)
  await assert.rejects(validateMinutesTemplate(new Uint8Array(zip64)), /ZIP64|非常规/)
})

test('template validation rejects entity-encoded DDE fields and external relationships', async () => {
  const body = '<w:p><w:r><w:t>{{MEETSCRIBE_BODY}}</w:t></w:r></w:p>'
  const wrap = (content) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${WORD_NS}"><w:body>${content}${body}</w:body></w:document>`

  const decimalField = packageOf(wrap('<w:p><w:r><w:instrText>D&#68;EAUTO cmd</w:instrText></w:r></w:p>'))
  await assert.rejects(validateMinutesTemplate(decimalField), /DDE|外部/)
  const hexSimpleField = packageOf(wrap('<w:p><w:fldSimple w:instr=" D&#x44;EAUTO cmd "/></w:p>'))
  await assert.rejects(validateMinutesTemplate(hexSimpleField), /DDE|外部/)
  const encodedExternal = packageOf(wrap(''), {
    'word/_rels/document.xml.rels': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.invalid/" TargetMode="Externa&#108;"/></Relationships>`),
  })
  await assert.rejects(validateMinutesTemplate(encodedExternal), /外部链接关系/)
})

test('template rendering keeps self-closing, table and nested textbox paragraphs valid', async () => {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${WORD_NS}"><w:body>`
    + '<w:p/>'
    + '<w:p><w:r><w:t/><w:t>日期：{{MEETING_DATE}}</w:t></w:r></w:p>'
    + '<w:tbl><w:tr><w:tc><w:p/><w:p><w:r><w:t>{{MEETSCRIBE_BODY}}</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
    + '<w:p><w:r><w:t>外层</w:t></w:r><w:r><w:txbxContent><w:p><w:r><w:t>文本框：{{MEETING_TOPIC}}</w:t></w:r></w:p></w:txbxContent></w:r></w:p>'
    + '<w:p><w:r><w:t>尾段：{{MEETING_NAME}}</w:t></w:r></w:p>'
    + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>'
  const template = packageOf(documentXml)
  await validateMinutesTemplate(template)
  const output = unzipSync(new Uint8Array(await applyMinutesTemplate(minutesFixture(), template)))
  const xml = strFromU8(output['word/document.xml'])
  assert.equal(XMLValidator.validate(xml), true, 'rendered document.xml must be well-formed')
  assert.ok(xml.includes('<w:p/>'), 'self-closing paragraph is preserved')
  assert.ok(xml.includes('日期：2026-11-19'))
  assert.ok(xml.includes('文本框：版本验收'), 'nested textbox paragraph keeps its content')
  assert.ok(xml.includes('尾段：产品周会'))
  assert.ok(xml.includes('<w:tbl><w:tr><w:tc>'), 'table structure survives block replacement')
  assert.ok(!xml.includes('MEETSCRIBE_BODY'))
})

test('Word generation writes unique versioned paths, filters citations and honors cancellation', async (t) => {
  const root = await tempDirectory(t, 'meetscribe-generate-')
  const settingsStore = new SettingsStore(join(root, 'settings.json'))
  await settingsStore.init()
  const outputDir = join(root, 'output')
  const settings = await settingsStore.save({ outputDir })
  const meetings = new MeetingStore(join(root, 'meetings'))
  await meetings.init()
  const meeting = await meetings.create('产品/评审: 周会')
  await meetings.update(meeting.id, { metadata: { notes: '客户要求下周一前复核', attendees: ['张三', '李四'] } })
  const segment = await meetings.addSegment(meeting.id, {
    speakerId: 'speaker-1', source: 'manual', startMs: 0, endMs: 1000, rawText: '维持灰度。', displayText: '维持灰度。',
  })
  await meetings.renameSpeaker(meeting.id, 'speaker-1', '张三')

  const calls = []
  const ctx = {
    get(name) {
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'synthetic', model: 'minutes-test' }) }
      if (name === 'llm') {
        return {
          stream(options) {
            calls.push(options)
            const response = JSON.stringify({
              metadata: { name: '模型标题', format: '线上' },
              agenda: ['核对验收结果'],
              discussion: [{ topic: '验收进度', content: '常规回归已经完成。', sourceSegmentIds: [segment.id, 'invented-segment'] }],
              decisions: [{ content: '维持现有灰度范围。', sourceSegmentIds: [segment.id] }],
              actionItems: [{ task: '整理异常日志', owner: null, due: null }],
              openIssues: [],
              nextMeeting: null,
            })
            return (async function* () {
              yield { type: 'text-delta', index: 0, text: response }
              yield { type: 'finish', reason: { kind: 'stop' } }
            })()
          },
        }
      }
      return undefined
    },
  }

  const first = await generateWordMinutes(ctx, meetings, settings, meeting.id)
  assert.equal(calls.length, 1)
  const userMessage = calls[0].messages[0].content[0].text
  assert.equal((userMessage.match(/维持灰度。/g) ?? []).length, 1)
  assert.equal((userMessage.match(/客户要求下周一前复核/g) ?? []).length, 1)
  assert.ok(userMessage.includes('张三'))
  assert.ok(!calls[0].system.includes('维持灰度。'))
  assert.equal(first.generatedFiles.length, 1)
  const shortId = meeting.id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8)
  const expectedStem = '产品_评审_ 周会'
  const firstPath = first.generatedFiles[0].path
  assert.equal(basename(firstPath), `${expectedStem}-${shortId}-纪要-v1.docx`)
  const firstXml = strFromU8(unzipSync(new Uint8Array(await readFile(firstPath)))['word/document.xml'])
  assert.ok(firstXml.includes('产品/评审: 周会'))
  assert.ok(firstXml.includes('维持现有灰度范围。'))
  assert.ok(firstXml.includes('整理异常日志'))
  assert.ok(!firstXml.includes('invented-segment'))

  const second = await generateWordMinutes(ctx, meetings, settings, meeting.id)
  assert.equal(second.generatedFiles.length, 2)
  assert.equal(basename(second.generatedFiles[1].path), `${expectedStem}-${shortId}-纪要-v2.docx`)
  assert.ok((await stat(second.generatedFiles[0].path)).isFile())

  const sentinel = join(outputDir, `${expectedStem}-${shortId}-纪要-v3.docx`)
  await writeFile(sentinel, 'sentinel', 'utf8')
  const third = await generateWordMinutes(ctx, meetings, settings, meeting.id)
  assert.equal(third.generatedFiles.length, 3)
  const thirdFile = third.generatedFiles[2]
  assert.equal(thirdFile.version, 3)
  assert.notEqual(thirdFile.path, sentinel)
  assert.equal(basename(thirdFile.path), `${expectedStem}-${meeting.id}-纪要-v3.docx`)
  assert.equal(await readFile(sentinel, 'utf8'), 'sentinel', 'existing files are never overwritten')

  const callsBeforeCancel = calls.length
  const controller = new AbortController()
  controller.abort(new Error('任务已取消'))
  await assert.rejects(
    generateWordMinutes(ctx, meetings, settings, meeting.id, undefined, undefined, controller.signal),
    /任务已取消/,
  )
  assert.equal(calls.length, callsBeforeCancel)
  assert.equal((await meetings.get(meeting.id)).generatedFiles.length, 3)
})
test('template validation rejects macro content types, renamed VBA targets and overlapping ZIP data', async () => {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${WORD_NS}"><w:body><w:p><w:r><w:t>{{MEETSCRIBE_BODY}}</w:t></w:r></w:p></w:body></w:document>`
  const macroContentType = packageOf(documentXml, {
    '[Content_Types].xml': strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.ms-word.document.macroEnabled.main+xml"/></Types>'),
  })
  await assert.rejects(validateMinutesTemplate(macroContentType), /宏|嵌入/)

  const renamedVba = packageOf(documentXml, {
    'word/vbaProject2.bin': strToU8('synthetic-macro'),
    'word/_rels/document.xml.rels': strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/vbaProject" Target="vbaProject2.bin"/></Relationships>'),
  })
  await assert.rejects(validateMinutesTemplate(renamedVba), /宏|嵌入/)

  const valid = packageOf(documentXml, { 'word/note.xml': strToU8('<note>stored</note>') })
  // Stored entry whose central compressed size disagrees with its uncompressed size.
  const stored = Buffer.from(zipSync(unzipSync(new Uint8Array(valid)), { level: 0 }))
  const central = stored.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  assert.ok(central > 0)
  stored.writeUInt32LE(stored.readUInt32LE(central + 20) - 1, central + 20)
  await assert.rejects(validateMinutesTemplate(new Uint8Array(stored)), /存储条目大小不一致|大小不一致/)

  // Corrupt local header signature.
  const badLocal = Buffer.from(zipSync(unzipSync(new Uint8Array(valid))))
  const localCentral = badLocal.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  const localOffset = badLocal.readUInt32LE(localCentral + 42)
  badLocal[localOffset] = 0
  await assert.rejects(validateMinutesTemplate(new Uint8Array(badLocal)), /本地文件头损坏/)

  // Two entries whose local records overlap (entry B is embedded inside entry A's stored data).
  const header = (kind, name, size, offset = 0) => {
    const nameBytes = Buffer.from(name, 'utf8')
    const buffer = Buffer.alloc((kind === 0x04034b50 ? 30 : 46) + nameBytes.length)
    buffer.writeUInt32LE(kind, 0)
    buffer.writeUInt16LE(20, 4)
    if (kind === 0x02014b50) buffer.writeUInt16LE(20, 6)
    buffer.writeUInt16LE(0, kind === 0x04034b50 ? 6 : 8)
    buffer.writeUInt16LE(0, kind === 0x04034b50 ? 8 : 10)
    buffer.writeUInt32LE(0, kind === 0x04034b50 ? 14 : 16)
    buffer.writeUInt32LE(size, kind === 0x04034b50 ? 18 : 20)
    buffer.writeUInt32LE(size, kind === 0x04034b50 ? 22 : 24)
    buffer.writeUInt16LE(nameBytes.length, kind === 0x04034b50 ? 26 : 28)
    if (kind === 0x02014b50) buffer.writeUInt32LE(offset, 42)
    nameBytes.copy(buffer, kind === 0x04034b50 ? 30 : 46)
    return buffer
  }
  const nameA = 'word/a.xml'
  const nameB = 'word/b.xml'
  const localB = header(0x04034b50, nameB, 10)
  const archive = Buffer.alloc(140 + 56 + 56 + 22)
  header(0x04034b50, nameA, 100).copy(archive, 0)
  localB.copy(archive, 50)
  header(0x02014b50, nameA, 100, 0).copy(archive, 140)
  header(0x02014b50, nameB, 10, 50).copy(archive, 196)
  archive.writeUInt32LE(0x06054b50, 252)
  archive.writeUInt16LE(2, 252 + 8)
  archive.writeUInt16LE(2, 252 + 10)
  archive.writeUInt32LE(112, 252 + 12)
  archive.writeUInt32LE(140, 252 + 16)
  await assert.rejects(validateMinutesTemplate(new Uint8Array(archive)), /重叠/)
})

test('template merge declares generated namespaces and preserves prefixed, single-quoted relationships', async () => {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w2:document xmlns:w2="${WORD_NS}"><w2:body><w2:p><w2:r><w2:t>{{MEETSCRIBE_BODY}}</w2:t></w2:r></w2:p></w2:body></w2:document>`
  const numberingXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w2:numbering xmlns:w2="${WORD_NS}"><w2:abstractNum w2:abstractNumId="0"><w2:lvl w2:ilvl="0"><w2:numFmt w2:val="decimal"/></w2:lvl></w2:abstractNum><w2:num w2:numId="1"><w2:abstractNumId w2:val="0"/></w2:num></w2:numbering>`
  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><pr:Relationships xmlns:pr="http://schemas.openxmlformats.org/package/2006/relationships"><pr:Relationship Id='rId1' Type='http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering' Target='numbering.xml'/></pr:Relationships>`
  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><ct:Types xmlns:ct="http://schemas.openxmlformats.org/package/2006/content-types"><ct:Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><ct:Default Extension="xml" ContentType="application/xml"/><ct:Override PartName='/word/document.xml' ContentType='application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'/><ct:Override PartName='/word/numbering.xml' ContentType='application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml'/></ct:Types>`
  const template = zipSync({
    '[Content_Types].xml': strToU8(contentTypesXml),
    '_rels/.rels': strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    'word/document.xml': strToU8(documentXml),
    'word/numbering.xml': strToU8(numberingXml),
    'word/_rels/document.xml.rels': strToU8(relsXml),
  })
  await validateMinutesTemplate(template)
  const output = unzipSync(new Uint8Array(await applyMinutesTemplate(minutesFixture(), template)))
  const mergedNumbering = strFromU8(output['word/numbering.xml'])
  assert.equal(XMLValidator.validate(mergedNumbering), true)
  assert.ok(mergedNumbering.includes('xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml"'), 'w15 namespace must be declared for generated numbering')
  assert.ok(mergedNumbering.includes('<w2:abstractNum'), 'template numbering keeps its prefix')
  assert.ok(mergedNumbering.includes('<w:abstractNum'), 'generated numbering is merged')

  const mergedRels = strFromU8(output['word/_rels/document.xml.rels'])
  assert.equal(XMLValidator.validate(mergedRels), true)
  assert.ok(mergedRels.includes('<pr:Relationship'), 'inserted relationship keeps the root prefix')
  assert.deepEqual([...mergedRels.matchAll(/\bId\s*=\s*["']([^"']+)["']/g)].map((match) => match[1]), ['rId1', 'rId2'])
  assert.ok(mergedRels.includes('http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles'))

  const mergedTypes = strFromU8(output['[Content_Types].xml'])
  assert.equal(XMLValidator.validate(mergedTypes), true)
  assert.ok(mergedTypes.includes('<ct:Override'), 'inserted content-type override keeps the root prefix')
  assert.ok(mergedTypes.includes('PartName="/word/styles.xml"'))
  const mergedDocument = strFromU8(output['word/document.xml'])
  assert.equal(XMLValidator.validate(mergedDocument), true)
  assert.ok(mergedDocument.includes(`xmlns:w="${WORD_NS}"`))
})
