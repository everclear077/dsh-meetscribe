import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { XMLParser, XMLValidator } from 'fast-xml-parser'
import { buildMinutesDocx } from './document.js'
import type { MeetingMinutes } from './types.js'

const BODY_TOKEN = '{{MEETSCRIBE_BODY}}'
const TOKEN_VALUES: Record<string, (minutes: MeetingMinutes) => string> = {
  '{{MEETING_NAME}}': (minutes) => minutes.metadata.name,
  '{{MEETING_TOPIC}}': (minutes) => minutes.metadata.topic,
  '{{MEETING_DATE}}': (minutes) => minutes.metadata.date,
  '{{MEETING_TIME}}': (minutes) => `${minutes.metadata.startTime}—${minutes.metadata.endTime}`,
  '{{MEETING_LOCATION}}': (minutes) => minutes.metadata.location,
  '{{MEETING_FORMAT}}': (minutes) => minutes.metadata.format,
  '{{MEETING_HOST}}': (minutes) => minutes.metadata.host,
  '{{MEETING_RECORDER}}': (minutes) => minutes.metadata.recorder,
  '{{MEETING_ATTENDEES}}': (minutes) => minutes.metadata.attendees.join('、'),
  '{{MEETING_ABSENTEES}}': (minutes) => minutes.metadata.absentees.join('、'),
  '{{MEETING_PROJECT}}': (minutes) => minutes.metadata.project,
  '{{MEETING_CONFIDENTIALITY}}': (minutes) => minutes.metadata.confidentiality,
}

const MAX_ENTRIES = 512
const MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024
const MAX_XML_BYTES = 32 * 1024 * 1024
const WORD_MAIN_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const MAIN_NAMESPACES = new Set([WORD_MAIN_NS, 'http://purl.oclc.org/ooxml/wordprocessingml/main'])
const FORBIDDEN_ELEMENTS = new Set(['altChunk', 'object', 'control', 'subDoc'])
const FORBIDDEN_FIELD = /\b(?:DDEAUTO|DDE|INCLUDETEXT|LINK)\b/i
const FORBIDDEN_CONTENT_TYPE = /(?:macroenabled|vbaproject|vbadata|activex|oleobject)/i
const FORBIDDEN_PART_NAME = /(?:^|\/)(?:vbaproject|vbadata|activex|embeddings|externallinks|customxml)(?:\/|$|\.)/i
const FORBIDDEN_RELATIONSHIP_TYPES = new Set([
  'vbaproject',
  'vbadata',
  'oleobject',
  'package',
  'externallink',
  'altchunk',
  'subdocument',
  'control',
  'attachedtemplate',
])
const NUMBERING_PREFIX_URIS: Record<string, string> = {
  w14: 'http://schemas.microsoft.com/office/word/2010/wordml',
  w15: 'http://schemas.microsoft.com/office/word/2012/wordml',
  w16: 'http://schemas.microsoft.com/office/word/2016/wordml',
  w16se: 'http://schemas.microsoft.com/office/word/2015/wordml/symex',
  w16cid: 'http://schemas.microsoft.com/office/word/2016/wordml/cid',
  w16cex: 'http://schemas.microsoft.com/office/word/2018/wordml/cex',
  w16sdtdh: 'http://schemas.microsoft.com/office/word/2020/wordml/sdtdatahash',
  wp14: 'http://schemas.microsoft.com/office/word/2010/wordprocessingDrawing',
  wp: 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing',
  mc: 'http://schemas.openxmlformats.org/markup-compatibility/2006',
  r: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  wps: 'http://schemas.microsoft.com/office/word/2010/wordprocessingShape',
  wpg: 'http://schemas.microsoft.com/office/word/2010/wordprocessingGroup',
  wpi: 'http://schemas.microsoft.com/office/word/2010/wordprocessingInk',
}
const decoder = new TextDecoder()
const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  removeNSPrefix: true,
  preserveOrder: true,
  processEntities: true,
  htmlEntities: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
})

function fail(message: string): never {
  throw new Error(`模板校验失败：${message}`)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

interface RootTag {
  prefix: string
  local: string
  start: number
  end: number
  text: string
}

/** Find the document element while skipping XML declarations, comments and DOCTYPE-like nodes. */
function findRootTag(value: string): RootTag | null {
  let index = 0
  while (index < value.length) {
    const lt = value.indexOf('<', index)
    if (lt < 0) return null
    if (value.startsWith('<?', lt)) {
      const end = value.indexOf('?>', lt + 2)
      index = end < 0 ? value.length : end + 2
      continue
    }
    if (value.startsWith('<!--', lt)) {
      const end = value.indexOf('-->', lt + 4)
      index = end < 0 ? value.length : end + 3
      continue
    }
    if (value.startsWith('<!', lt)) {
      const end = value.indexOf('>', lt + 2)
      index = end < 0 ? value.length : end + 1
      continue
    }
    const match = /^<([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)\b[^>]*>/.exec(value.slice(lt))
    if (!match) {
      index = lt + 1
      continue
    }
    const qname = match[1]!
    const colon = qname.indexOf(':')
    return {
      prefix: colon >= 0 ? qname.slice(0, colon + 1) : '',
      local: colon >= 0 ? qname.slice(colon + 1) : qname,
      start: lt,
      end: lt + match[0].length,
      text: match[0],
    }
  }
  return null
}

/** Detect the namespace prefix this part actually uses for WordprocessingML elements. */
function detectWordPrefix(value: string): string {
  const root = findRootTag(value)
  if (!root) return 'w:'
  const declarations = new Map<string, string>()
  for (const match of root.text.matchAll(/xmlns(?::([A-Za-z_][\w.-]*))?\s*=\s*["']([^"']*)["']/g)) {
    declarations.set(match[1] ?? '', match[2]!)
  }
  const rootPrefix = root.prefix.slice(0, -1)
  const bound = declarations.get(rootPrefix)
  if (bound && MAIN_NAMESPACES.has(bound)) return root.prefix
  for (const [prefix, uri] of declarations) {
    if (MAIN_NAMESPACES.has(uri)) return prefix ? `${prefix}:` : ''
  }
  return root.prefix || 'w:'
}

/** Ensure `xmlns:<prefix>` is declared on the root element; reject conflicting bindings. */
function ensurePrefixDeclared(value: string, prefix: string, uri = WORD_MAIN_NS): string {
  if (!prefix) return value
  const root = findRootTag(value)
  if (!root) return value
  const declaration = new RegExp(`xmlns:${escapeRegExp(prefix)}\\s*=\\s*["']([^"']*)["']`).exec(root.text)
  if (declaration) {
    const existing = declaration[1]!
    if (existing === uri || (MAIN_NAMESPACES.has(uri) && MAIN_NAMESPACES.has(existing))) return value
    fail('模板命名空间声明冲突')
  }
  const updatedRoot = root.text.replace(/\/?>$/, (closing) => ` xmlns:${prefix}="${uri}"${closing}`)
  return value.slice(0, root.start) + updatedRoot + value.slice(root.end)
}

/** Collect namespace prefixes used by elements and attributes inside an XML fragment. */
function fragmentPrefixes(value: string): Set<string> {
  const prefixes = new Set<string>()
  for (const match of value.matchAll(/<\/?([A-Za-z_][\w.-]*):/g)) prefixes.add(match[1]!)
  for (const match of value.matchAll(/\s([A-Za-z_][\w.-]*):[A-Za-z_][\w.-]*\s*=/g)) prefixes.add(match[1]!)
  prefixes.delete('xml')
  prefixes.delete('xmlns')
  return prefixes
}

/** Declare every namespace prefix used by generated blocks on the template root. */
function ensureFragmentPrefixes(value: string, fragment: string, mainPrefix: string): string {
  let result = value
  const mainName = mainPrefix.endsWith(':') ? mainPrefix.slice(0, -1) : mainPrefix
  for (const prefix of fragmentPrefixes(fragment)) {
    if (prefix === mainName) {
      result = ensurePrefixDeclared(result, prefix, WORD_MAIN_NS)
      continue
    }
    const uri = NUMBERING_PREFIX_URIS[prefix]
    if (!uri) fail(`模板包含不支持的命名空间前缀 ${prefix}`)
    result = ensurePrefixDeclared(result, prefix, uri)
  }
  return result
}

function collectText(nodes: unknown): string {
  if (!Array.isArray(nodes)) return ''
  let text = ''
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue
    const record = node as Record<string, unknown>
    if (typeof record['#text'] === 'string') text += record['#text']
    else {
      for (const [key, value] of Object.entries(record)) {
        if (key === ':@' || key === '#text') continue
        text += collectText(value)
      }
    }
  }
  return text
}

interface XmlSafetyState {
  forbiddenElement: boolean
  externalRelationship: boolean
  forbiddenField: boolean
}

/**
 * Walk the parsed XML tree in document order. Returns field-instruction text
 * accumulated in the subtree; paragraph nodes check their combined instruction
 * so a dangerous keyword split across several `instrText` runs is still caught.
 */
function inspectTree(nodes: unknown, state: XmlSafetyState): string {
  if (!Array.isArray(nodes)) return ''
  let instructions = ''
  for (const raw of nodes) {
    if (!raw || typeof raw !== 'object') continue
    const record = raw as Record<string, unknown>
    if ('#text' in record) continue
    const tag = Object.keys(record).find((key) => key !== ':@' && key !== '#text')
    if (!tag) continue
    const attributes = record[':@'] && typeof record[':@'] === 'object'
      ? record[':@'] as Record<string, unknown>
      : undefined
    const children = record[tag]
    if (FORBIDDEN_ELEMENTS.has(tag)) state.forbiddenElement = true
    if ((tag === 'Default' || tag === 'Override') && attributes) {
      for (const [key, value] of Object.entries(attributes)) {
        const lowerKey = key.toLowerCase()
        const text = String(value).trim()
        if (lowerKey === 'contenttype' && FORBIDDEN_CONTENT_TYPE.test(text)) state.forbiddenElement = true
        if (lowerKey === 'partname' && FORBIDDEN_PART_NAME.test(text)) state.forbiddenElement = true
      }
    }
    if (tag === 'Relationship' && attributes) {
      for (const [key, value] of Object.entries(attributes)) {
        const lowerKey = key.toLowerCase()
        const text = String(value).trim()
        if (lowerKey === 'targetmode' && text.toLowerCase() === 'external') {
          state.externalRelationship = true
        }
        if (lowerKey === 'type') {
          const finalSegment = text.replace(/[?#].*$/, '').replace(/\/+$/, '').split('/').pop()?.toLowerCase() ?? ''
          if (FORBIDDEN_RELATIONSHIP_TYPES.has(finalSegment)) state.forbiddenElement = true
        }
        if (lowerKey === 'target' && /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(text)) {
          state.externalRelationship = true
        }
      }
    }
    if (tag === 'fldSimple') {
      if (attributes) {
        for (const [key, value] of Object.entries(attributes)) {
          if (key.toLowerCase() === 'instr' && typeof value === 'string' && FORBIDDEN_FIELD.test(value)) {
            state.forbiddenField = true
          }
        }
      }
      instructions += inspectTree(children, state)
      continue
    }
    if (tag === 'instrText') {
      instructions += collectText(children)
      continue
    }
    if (Array.isArray(children)) {
      const nested = inspectTree(children, state)
      if (tag === 'p') {
        if (nested && FORBIDDEN_FIELD.test(nested)) state.forbiddenField = true
      } else {
        instructions += nested
      }
    }
  }
  return instructions
}

/** Linear pre-scan so malformed XML still reports an external relationship clearly. */
function hasExternalTargetMode(value: string): boolean {
  let index = 0
  while (index < value.length) {
    const lt = value.indexOf('<', index)
    if (lt < 0) return false
    const gt = value.indexOf('>', lt + 1)
    if (gt < 0) return false
    const tag = value.slice(lt, gt + 1)
    if (/^<\s*(?:[A-Za-z_][\w.-]*:)?Relationship\b/i.test(tag)) {
      const match = /\bTargetMode\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag)
      if (match && (match[1] ?? match[2] ?? '').trim().toLowerCase() === 'external') return true
    }
    index = gt + 1
  }
  return false
}

function assertSafeXml(name: string, value: string): void {
  if (value.length > MAX_XML_BYTES) fail(`${name} 过大`)
  if (/<!DOCTYPE|<!ENTITY|xml-stylesheet/i.test(value)) {
    fail(`${name} 包含不允许的外部或嵌入内容`)
  }
  if (hasExternalTargetMode(value)) fail(`${name} 包含外部链接关系`)
  const validation = XMLValidator.validate(value)
  if (validation !== true) fail(`${name} 不是有效 XML`)
  let tree: unknown
  try {
    tree = xmlParser.parse(value)
  } catch {
    fail(`${name} 不是有效 XML`)
  }
  const state: XmlSafetyState = { forbiddenElement: false, externalRelationship: false, forbiddenField: false }
  inspectTree(tree, state)
  if (state.forbiddenElement) fail(`${name} 包含不允许的宏、外部或嵌入内容`)
  if (state.externalRelationship) fail(`${name} 包含外部链接关系`)
  if (state.forbiddenField) fail(`${name} 包含外部链接、DDE 或动态外部字段`)
}

function entriesOf(data: Uint8Array): Record<string, Uint8Array> {
  if (data.length < 22 || data.length > 10 * 1024 * 1024) fail('文件大小不符合要求')
  let eocd = -1
  for (let offset = data.length - 22; offset >= Math.max(0, data.length - 65557); offset -= 1) {
    if (read32(data, offset) === 0x06054b50) {
      const commentLength = read16(data, offset + 20)
      if (offset + 22 + commentLength <= data.length) { eocd = offset; break }
    }
  }
  if (eocd < 0) fail('不是有效的 DOCX ZIP 文件')
  const count = read16(data, eocd + 10)
  if (count !== read16(data, eocd + 8) || count > MAX_ENTRIES) fail('ZIP 条目数量不符合要求')
  let central = read32(data, eocd + 16)
  const centralStart = central
  const centralSize = read32(data, eocd + 12)
  const centralEnd = central + centralSize
  if (central > eocd || centralEnd > eocd || centralEnd < central) fail('ZIP 中央目录越界')
  let total = 0
  const seenNames = new Set<string>()
  const ranges: Array<{ start: number; end: number }> = []
  for (let index = 0; index < count; index += 1) {
    if (central + 46 > centralEnd || read32(data, central) !== 0x02014b50) fail('ZIP 中央目录损坏')
    const flags = read16(data, central + 8)
    const method = read16(data, central + 10)
    const compressed = read32(data, central + 20)
    const uncompressed = read32(data, central + 24)
    const nameLength = read16(data, central + 28)
    const extraLength = read16(data, central + 30)
    const commentLength = read16(data, central + 32)
    const localOffset = read32(data, central + 42)
    if (central + 46 + nameLength + extraLength + commentLength > centralEnd) fail('ZIP 中央目录越界')
    if ((flags & 0x41) !== 0 || (method !== 0 && method !== 8) || compressed === 0xffffffff || uncompressed === 0xffffffff) {
      fail('不支持加密、ZIP64 或非常规压缩条目')
    }
    if (compressed === 0 && uncompressed > 0) fail('ZIP 条目压缩大小不一致')
    if (method === 0 && compressed !== uncompressed) fail('ZIP 存储条目大小不一致')
    const name = decoder.decode(data.subarray(central + 46, central + 46 + nameLength))
    if (!name || name.includes('\0') || name.includes('\\') || name.startsWith('/') || /^[a-z]:/i.test(name)
      || name.split('/').some((part) => part === '..' || part === '.')) fail('ZIP 包含不安全路径')
    if (seenNames.has(name)) fail('ZIP 包含重复条目')
    seenNames.add(name)
    total += uncompressed
    if (total > MAX_UNCOMPRESSED_BYTES) fail('解压后的内容超过 64 MB')

    // Validate the local header and the compressed byte range before fflate allocates anything.
    if (localOffset + 30 > centralStart) fail('ZIP 本地文件头越界')
    if (read32(data, localOffset) !== 0x04034b50) fail('ZIP 本地文件头损坏')
    const localFlags = read16(data, localOffset + 6)
    const localMethod = read16(data, localOffset + 8)
    const localCompressed = read32(data, localOffset + 18)
    const localUncompressed = read32(data, localOffset + 22)
    const localNameLength = read16(data, localOffset + 26)
    const localExtraLength = read16(data, localOffset + 28)
    if ((localFlags & 0x41) !== 0 || localMethod !== method || (localFlags & 8) !== (flags & 8)) {
      fail('ZIP 本地文件头与中央目录不一致')
    }
    if (localNameLength !== nameLength) fail('ZIP 本地文件头与中央目录不一致')
    const localNameStart = localOffset + 30
    if (localNameStart + localNameLength + localExtraLength > centralStart) fail('ZIP 本地文件头越界')
    for (let i = 0; i < nameLength; i += 1) {
      if (data[localNameStart + i] !== data[central + 46 + i]) fail('ZIP 本地文件头与中央目录不一致')
    }
    if ((flags & 8) === 0) {
      if (localCompressed !== compressed || localUncompressed !== uncompressed) {
        fail('ZIP 本地文件头与中央目录不一致')
      }
    } else {
      if ((localCompressed !== 0 && localCompressed !== compressed) || (localUncompressed !== 0 && localUncompressed !== uncompressed)) {
        fail('ZIP 本地文件头与中央目录不一致')
      }
    }
    const dataStart = localNameStart + localNameLength + localExtraLength
    const dataEnd = dataStart + compressed
    if (dataStart > centralStart || dataEnd > centralStart || dataEnd < dataStart) fail('ZIP 条目数据越界')
    ranges.push({ start: localOffset, end: dataEnd })
    central += 46 + nameLength + extraLength + commentLength
  }
  if (central !== centralEnd) fail('ZIP 中央目录大小不一致')
  ranges.sort((left, right) => left.start - right.start)
  for (let index = 1; index < ranges.length; index += 1) {
    if (ranges[index]!.start < ranges[index - 1]!.end) fail('ZIP 条目数据区间重叠')
  }
  let entries: Record<string, Uint8Array>
  try {
    entries = unzipSync(data)
  } catch {
    fail('DOCX 解包失败')
  }
  const names = Object.keys(entries)
  if (names.length > MAX_ENTRIES) fail('ZIP 条目数量不符合要求')
  let actualTotal = 0
  for (const name of names) {
    const size = entries[name]!.byteLength
    if (size > MAX_UNCOMPRESSED_BYTES) fail('解压后的内容超过 64 MB')
    actualTotal += size
    if (actualTotal > MAX_UNCOMPRESSED_BYTES) fail('解压后的内容超过 64 MB')
  }
  return entries
}

function read16(data: Uint8Array, offset: number): number {
  if (offset < 0 || offset + 2 > data.length) fail('ZIP 目录越界')
  return data[offset]! | (data[offset + 1]! << 8)
}

function read32(data: Uint8Array, offset: number): number {
  if (offset < 0 || offset + 4 > data.length) fail('ZIP 目录越界')
  return (data[offset]! | (data[offset + 1]! << 8) | (data[offset + 2]! << 16) | (data[offset + 3]! << 24)) >>> 0
}

function xml(entries: Record<string, Uint8Array>, name: string, required = true): string {
  const bytes = entries[name]
  if (!bytes) {
    if (required) fail(`缺少 ${name}`)
    return ''
  }
  const value = strFromU8(bytes)
  assertSafeXml(name, value)
  return value
}

function validatePackage(data: Uint8Array): Record<string, Uint8Array> {
  const entries = entriesOf(data)
  for (const name of Object.keys(entries)) {
    if (/(?:^|\/)(?:vbaProject\.bin|activeX|embeddings|externalLinks|customXml)(?:\/|$)/i.test(name)
      || /\.(?:exe|dll|js|vbs|ps1|bat|cmd|com|msi)$/i.test(name)) fail('模板包含宏、嵌入对象或可执行内容')
  }
  xml(entries, '[Content_Types].xml')
  xml(entries, '_rels/.rels')
  const document = xml(entries, 'word/document.xml')
  for (const name of Object.keys(entries)) {
    if (name === '[Content_Types].xml' || name === '_rels/.rels' || name === 'word/document.xml') continue
    if (/(?:\.xml|\.rels)$/i.test(name)) xml(entries, name)
  }
  const prefix = detectWordPrefix(document)
  const markers = paragraphTexts(document, prefix).filter((text) => text.trim() === BODY_TOKEN).length
  if (markers !== 1) fail(`必须在正文单独一段放置且只放置一个 ${BODY_TOKEN} 内容标记`)
  return entries
}

/** Validate without executing the document, resolving relationships or extracting files to disk. */
export async function validateMinutesTemplate(data: Uint8Array): Promise<void> {
  validatePackage(data)
}

function decodeXml(value: string): string {
  return value.replace(/&(?:#(\d+)|#x([0-9a-f]+)|amp|lt|gt|quot|apos);/gi, (entity, decimal: string, hex: string) => {
    if (decimal) return String.fromCodePoint(Number(decimal))
    if (hex) return String.fromCodePoint(Number.parseInt(hex, 16))
    return ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" })[entity.toLowerCase()] ?? entity
  })
}

function encodeXml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[character]!)
}

/** Return the index just past the tag starting at `start`, ignoring `>` inside quoted attributes. */
function findTagEnd(value: string, start: number): number {
  let quote = ''
  for (let index = start + 1; index < value.length; index += 1) {
    const character = value[index]!
    if (quote) {
      if (character === quote) quote = ''
    } else if (character === '"' || character === "'") {
      quote = character
    } else if (character === '>') {
      return index + 1
    }
  }
  return -1
}

/** Decode text inside real <w:t> elements, skipping self-closing <w:t/> tags. */
function paragraphText(paragraph: string, prefix: string): string {
  const p = escapeRegExp(prefix)
  const opening = new RegExp(`<${p}t(?=[\\s/>])`, 'g')
  const closing = `</${prefix}t>`
  let text = ''
  let cursor = 0
  for (;;) {
    opening.lastIndex = cursor
    const match = opening.exec(paragraph)
    if (!match) break
    const tagEnd = findTagEnd(paragraph, match.index)
    if (tagEnd < 0) break
    cursor = tagEnd
    if (paragraph.slice(match.index, tagEnd).endsWith('/>')) continue
    const closeIndex = paragraph.indexOf(closing, tagEnd)
    if (closeIndex < 0) break
    text += decodeXml(paragraph.slice(tagEnd, closeIndex))
    cursor = closeIndex + closing.length
  }
  return text
}

function paragraphTexts(document: string, prefix: string): string[] {
  const texts: string[] = []
  transformParagraphs(document, prefix, (_paragraph, text) => {
    texts.push(text)
    return null
  }, false)
  return texts
}

function transformParagraphs(
  document: string,
  prefix: string,
  replace: (paragraph: string, text: string) => string | null,
  recurseIntoNested: boolean,
): string {
  const p = escapeRegExp(prefix)
  const tokenPattern = new RegExp(`<${p}p(?=[\\s/>])|<\\/${p}p>`, 'g')
  const nestedPattern = new RegExp(`<${p}p(?=[\\s/>])`)
  const closeTag = `</${prefix}p>`
  let depth = 0
  let start = -1
  let cursor = 0
  let output = ''
  let match: RegExpExecArray | null
  while ((match = tokenPattern.exec(document))) {
    const token = match[0]
    if (token.startsWith('</')) {
      if (depth === 0) continue
      depth -= 1
      if (depth === 0) {
        const end = match.index + token.length
        let paragraph = document.slice(start, end)
        if (recurseIntoNested) {
          // Rewrite paragraphs nested inside textboxes/other paragraphs first; if the
          // outer paragraph carries its own token it is handled after those rewrites.
          const openEnd = findTagEnd(paragraph, 0)
          const closeStart = paragraph.length - closeTag.length
          if (openEnd > 0 && closeStart > openEnd) {
            const inner = paragraph.slice(openEnd, closeStart)
            if (nestedPattern.test(inner)) {
              const rewritten = transformParagraphs(inner, prefix, replace, true)
              if (rewritten !== inner) paragraph = paragraph.slice(0, openEnd) + rewritten + paragraph.slice(closeStart)
            }
          }
        }
        const replacement = replace(paragraph, paragraphText(paragraph, prefix))
        output += document.slice(cursor, start) + (replacement ?? paragraph)
        cursor = end
      }
      continue
    }
    const tagEnd = findTagEnd(document, match.index)
    if (tagEnd < 0) break
    const opening = document.slice(match.index, tagEnd)
    tokenPattern.lastIndex = tagEnd
    if (opening.endsWith('/>')) continue
    if (depth === 0) start = match.index
    depth += 1
  }
  output += document.slice(cursor)
  return output
}

/**
 * Walk real paragraph containers (never self-closing <w:p/>) while tracking nesting, so
 * fields such as textboxes cannot mis-pair an outer paragraph with an inner </w:p>.
 */
function replaceParagraphs(
  document: string,
  prefix: string,
  replace: (paragraph: string, text: string) => string | null,
): string {
  return transformParagraphs(document, prefix, replace, true)
}

function replaceTokens(document: string, minutes: MeetingMinutes, prefix = 'w:'): string {
  const p = escapeRegExp(prefix)
  return replaceParagraphs(document, prefix, (paragraph, text) => {
    let changed = false
    let result = text
    for (const [token, read] of Object.entries(TOKEN_VALUES)) {
      if (!result.includes(token)) continue
      changed = true
      result = result.split(token).join(read(minutes) || '待补充')
    }
    if (!changed) return null
    const opening = new RegExp(`^<${p}p\\b[^>]*>`).exec(paragraph)![0]
    const properties = new RegExp(`<${p}pPr\\b[^>]*>[\\s\\S]*?<\\/${p}pPr>|<${p}pPr\\b[^>]*\\/>`).exec(paragraph)?.[0] ?? ''
    return `${opening}${properties}<${p}r><${p}t xml:space="preserve">${encodeXml(result)}</${p}t></${p}r></${p}p>`
  })
}

function generatedParts(entries: Record<string, Uint8Array>, name: string): string {
  return xml(entries, name)
}

function fragmentFrom(document: string): string {
  const prefix = detectWordPrefix(document)
  const p = escapeRegExp(prefix)
  const body = new RegExp(`<${p}body\\b[^>]*>([\\s\\S]*?)<\\/${p}body>`).exec(document)?.[1]
  if (body === undefined) fail('生成的正文缺少 w:body')
  return body
    .replace(new RegExp(`<${p}sectPr\\b[^>]*>[\\s\\S]*?<\\/${p}sectPr>|<${p}sectPr\\b[^>]*\\/>`, 'g'), '')
    .replace(new RegExp(`(<${p}pStyle\\b[^>]*\\b${p}val=")(Title|Heading1|Heading2)(")`, 'g'), (_match, before: string, id: string, after: string) => `${before}MeetScribe${id}${after}`)
}

function normalizeRootPair(value: string, prefix: string, local: string): string {
  const p = escapeRegExp(prefix)
  if (new RegExp(`<\\/${p}${local}>`).test(value)) return value
  const selfClosing = new RegExp(`<(${p}${local})\\b([^>]*?)\\/>`)
  if (selfClosing.test(value)) return value.replace(selfClosing, (_match, opening: string, attributes: string) => `<${opening}${attributes}></${opening}>`)
  return value
}

function insertAfterLast(value: string, closingPattern: string, content: string): string | null {
  const matches = [...value.matchAll(new RegExp(closingPattern, 'g'))]
  if (matches.length === 0) return null
  const last = matches[matches.length - 1]!
  const index = last.index + last[0].length
  return value.slice(0, index) + content + value.slice(index)
}

function insertBeforeFirst(value: string, pattern: string, content: string): string | null {
  const match = new RegExp(pattern).exec(value)
  if (!match || match.index === undefined) return null
  return value.slice(0, match.index) + content + value.slice(match.index)
}

function insertBeforeClosing(value: string, closingPattern: string, content: string): string {
  const inserted = insertBeforeFirst(value, closingPattern, content)
  if (inserted === null) fail('模板 XML 根节点不完整')
  return inserted
}

function mergeStyles(template: string, templatePrefix: string, generated: string, generatedPrefix: string): string {
  const gp = escapeRegExp(generatedPrefix)
  const tp = escapeRegExp(templatePrefix)
  const ids = ['Title', 'Heading1', 'Heading2']
  if (!template.trim()) {
    let styles = generated
    for (const id of ids) {
      styles = styles.replaceAll(`styleId="${id}"`, `styleId="MeetScribe${id}"`)
      styles = styles.replace(new RegExp(`(${gp}(?:basedOn|next|link)\\b[^>]*?\\b${gp}val=")${id}(")`, 'g'), `$1MeetScribe${id}$2`)
    }
    return styles
  }
  const additions: string[] = []
  for (const id of ids) {
    const expression = new RegExp(`<${gp}style\\b[^>]*\\b${gp}styleId="${id}"[^>]*>[\\s\\S]*?<\\/${gp}style>`)
    const block = generated.match(expression)?.[0]
    if (!block) continue
    additions.push(block.replaceAll(`"${id}"`, `"MeetScribe${id}"`))
  }
  const generatedPrefixName = generatedPrefix.endsWith(':') ? generatedPrefix.slice(0, -1) : generatedPrefix
  let result = ensurePrefixDeclared(template, generatedPrefixName, WORD_MAIN_NS)
  result = ensureFragmentPrefixes(result, additions.join(''), generatedPrefix)
  result = normalizeRootPair(result, templatePrefix, 'styles')
  for (const id of ids) {
    result = result.replace(new RegExp(`<${tp}style\\b[^>]*\\b${tp}styleId="MeetScribe${id}"[^>]*>[\\s\\S]*?<\\/${tp}style>`, 'g'), '')
  }
  result = insertBeforeClosing(result, `<\\/${tp}styles>`, additions.join(''))
  if (XMLValidator.validate(result) !== true) fail('合并样式后 XML 无效')
  return result
}

function mergeNumbering(
  template: string,
  templatePrefix: string,
  generated: string,
  generatedPrefix: string,
): { xml: string; idMap: Map<number, number> } {
  const gp = escapeRegExp(generatedPrefix)
  const tp = escapeRegExp(templatePrefix)
  const generatedIds = [...generated.matchAll(new RegExp(`<${gp}num\\b[^>]*\\b${gp}numId="(\\d+)"`, 'g'))].map((match) => Number(match[1]))
  const existingIds = [...template.matchAll(new RegExp(`<${tp}num\\b[^>]*\\b${tp}numId="(\\d+)"`, 'g'))].map((match) => Number(match[1]))
  const offset = existingIds.length ? Math.max(...existingIds) + 1 : 1
  const idMap = new Map(generatedIds.map((id) => [id, id + offset]))
  const abstractGenerated = [...generated.matchAll(new RegExp(`<${gp}abstractNum\\b[^>]*\\b${gp}abstractNumId="(\\d+)"`, 'g'))].map((match) => Number(match[1]))
  const abstractExisting = [...template.matchAll(new RegExp(`<${tp}abstractNum\\b[^>]*\\b${tp}abstractNumId="(\\d+)"`, 'g'))].map((match) => Number(match[1]))
  const abstractOffset = abstractExisting.length ? Math.max(...abstractExisting) + 1 : 1
  const abstractMap = new Map(abstractGenerated.map((id) => [id, id + abstractOffset]))

  const abstractBlocks = [...generated.matchAll(new RegExp(`<${gp}abstractNum\\b[^>]*>[\\s\\S]*?<\\/${gp}abstractNum>`, 'g'))].map(([block]) =>
    block.replace(new RegExp(`^(<${gp}abstractNum\\b[^>]*?\\b${gp}abstractNumId=")(\\d+)(")`), (_m, before: string, id: string, after: string) => `${before}${abstractMap.get(Number(id)) ?? id}${after}`))
  const numberBlocks = [...generated.matchAll(new RegExp(`<${gp}num\\b[^>]*>[\\s\\S]*?<\\/${gp}num>`, 'g'))].map(([block]) => block
    .replace(new RegExp(`^(<${gp}num\\b[^>]*?\\b${gp}numId=")(\\d+)(")`), (_m, before: string, id: string, after: string) => `${before}${idMap.get(Number(id)) ?? id}${after}`)
    .replace(new RegExp(`(<${gp}abstractNumId\\b[^>]*?\\b${gp}val=")(\\d+)(")`, 'g'), (_m, before: string, id: string, after: string) => `${before}${abstractMap.get(Number(id)) ?? id}${after}`))

  const generatedPrefixName = generatedPrefix.endsWith(':') ? generatedPrefix.slice(0, -1) : generatedPrefix
  let result = template
  if (templatePrefix !== generatedPrefix) result = ensurePrefixDeclared(result, generatedPrefixName, WORD_MAIN_NS)
  result = ensureFragmentPrefixes(result, abstractBlocks.join('') + numberBlocks.join(''), generatedPrefix)
  result = normalizeRootPair(result, templatePrefix, 'numbering')
  if (abstractBlocks.length > 0) {
    result = insertAfterLast(result, `<\\/${tp}abstractNum>`, abstractBlocks.join(''))
      ?? insertBeforeFirst(result, `<${tp}num\\b`, abstractBlocks.join(''))
      ?? insertBeforeFirst(result, `<${tp}numIdMacAtCleanup\\b`, abstractBlocks.join(''))
      ?? insertBeforeClosing(result, `<\\/${tp}numbering>`, abstractBlocks.join(''))
  }
  if (numberBlocks.length > 0) {
    result = insertAfterLast(result, `<\\/${tp}num>`, numberBlocks.join(''))
      ?? insertBeforeFirst(result, `<${tp}numIdMacAtCleanup\\b`, numberBlocks.join(''))
      ?? insertBeforeClosing(result, `<\\/${tp}numbering>`, numberBlocks.join(''))
  }
  if (XMLValidator.validate(result) !== true) fail('合并编号后 XML 无效')
  return { xml: result, idMap }
}

function attributeMatches(value: string, attribute: string, check: (text: string) => boolean): boolean {
  const pattern = new RegExp(`(?:^|\\s)(?:[A-Za-z_][\\w.-]*:)?${escapeRegExp(attribute)}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'g')
  for (const match of value.matchAll(pattern)) {
    if (check(match[1] ?? match[2] ?? '')) return true
  }
  return false
}

function attributeValues(value: string, attribute: string): string[] {
  const values: string[] = []
  const pattern = new RegExp(`(?:^|\\s)(?:[A-Za-z_][\\w.-]*:)?${escapeRegExp(attribute)}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'g')
  for (const match of value.matchAll(pattern)) values.push(match[1] ?? match[2] ?? '')
  return values
}

function addRelationship(entries: Record<string, Uint8Array>, part: 'styles' | 'numbering', type: string): void {
  const name = 'word/_rels/document.xml.rels'
  let relationships = entries[name]
    ? xml(entries, name)
    : '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>'
  const relRoot = findRootTag(relationships)
  if (!relRoot || relRoot.local !== 'Relationships') fail('模板 relationships 文件不完整')
  relationships = normalizeRootPair(relationships, relRoot.prefix, 'Relationships')
  if (!attributeMatches(relationships, 'Type', (value) => value.endsWith(`/${type}`))) {
    let id = 0
    for (const value of attributeValues(relationships, 'Id')) {
      const match = /^rId(\d+)$/.exec(value.trim())
      if (match) id = Math.max(id, Number(match[1]))
    }
    let candidate = ''
    do {
      id += 1
      candidate = `rId${id}`
    } while (attributeMatches(relationships, 'Id', (value) => value === candidate))
    const entry = `<${relRoot.prefix}Relationship Id="${candidate}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${part}.xml"/>`
    relationships = insertBeforeClosing(relationships, `</${escapeRegExp(relRoot.prefix)}Relationships\\s*>`, entry)
    entries[name] = strToU8(relationships)
  }
  let contentTypes = xml(entries, '[Content_Types].xml')
  const partName = `/word/${part}.xml`
  const typesRoot = findRootTag(contentTypes)
  if (!typesRoot || typesRoot.local !== 'Types') fail('模板 [Content_Types].xml 不完整')
  contentTypes = normalizeRootPair(contentTypes, typesRoot.prefix, 'Types')
  if (!attributeMatches(contentTypes, 'PartName', (value) => value === partName)) {
    const mime = part === 'styles'
      ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml'
      : 'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml'
    const entry = `<${typesRoot.prefix}Override PartName="${partName}" ContentType="${mime}"/>`
    contentTypes = insertBeforeClosing(contentTypes, `</${escapeRegExp(typesRoot.prefix)}Types\\s*>`, entry)
    entries['[Content_Types].xml'] = strToU8(contentTypes)
  }
}

/** Merge generated content into a validated template while preserving its page setup and headers/footers. */
export async function applyMinutesTemplate(minutes: MeetingMinutes, templateBytes: Uint8Array): Promise<Buffer> {
  const entries = validatePackage(templateBytes)
  const generated = entriesOf(await buildMinutesDocx(minutes, { bodyOnly: true }))
  const generatedDocument = generatedParts(generated, 'word/document.xml')
  const generatedDocPrefix = detectWordPrefix(generatedDocument)
  const fragment = fragmentFrom(generatedDocument)

  const generatedNumbering = generatedParts(generated, 'word/numbering.xml')
  const generatedNumberingPrefix = detectWordPrefix(generatedNumbering)
  const hasNumbering = !!entries['word/numbering.xml']
  const emptyNumbering = generatedNumbering
    .replace(new RegExp(`<${escapeRegExp(generatedNumberingPrefix)}abstractNum\\b[^>]*>[\\s\\S]*?<\\/${escapeRegExp(generatedNumberingPrefix)}abstractNum>`, 'g'), '')
    .replace(new RegExp(`<${escapeRegExp(generatedNumberingPrefix)}num\\b[^>]*>[\\s\\S]*?<\\/${escapeRegExp(generatedNumberingPrefix)}num>`, 'g'), '')
  const numberingTemplate = hasNumbering ? xml(entries, 'word/numbering.xml') : emptyNumbering
  const numberingPrefix = detectWordPrefix(numberingTemplate)
  const numbering = mergeNumbering(numberingTemplate, numberingPrefix, generatedNumbering, generatedNumberingPrefix)
  entries['word/numbering.xml'] = strToU8(numbering.xml)
  const documentPrefix = detectWordPrefix(entries['word/document.xml'] ? xml(entries, 'word/document.xml') : '')
  const fragmentWithIds = fragment.replace(
    new RegExp(`(<${escapeRegExp(generatedDocPrefix)}numId\\b[^>]*\\b${escapeRegExp(generatedDocPrefix)}val=")(\\d+)(")`, 'g'),
    (_m, before: string, id: string, after: string) => `${before}${numbering.idMap.get(Number(id)) ?? Number(id)}${after}`,
  )
  if (!hasNumbering) addRelationship(entries, 'numbering', 'numbering')

  const generatedStyles = generatedParts(generated, 'word/styles.xml')
  const generatedStylesPrefix = detectWordPrefix(generatedStyles)
  const hasStyles = !!entries['word/styles.xml']
  const stylesTemplate = hasStyles ? xml(entries, 'word/styles.xml') : ''
  const stylesPrefix = hasStyles ? detectWordPrefix(stylesTemplate) : generatedStylesPrefix
  entries['word/styles.xml'] = strToU8(mergeStyles(stylesTemplate, stylesPrefix, generatedStyles, generatedStylesPrefix))
  if (!hasStyles) addRelationship(entries, 'styles', 'styles')

  let replaced = 0
  let document = xml(entries, 'word/document.xml')
  if (generatedDocPrefix !== documentPrefix) {
    const generatedPrefixName = generatedDocPrefix.endsWith(':') ? generatedDocPrefix.slice(0, -1) : generatedDocPrefix
    document = ensurePrefixDeclared(document, generatedPrefixName, WORD_MAIN_NS)
  }
  document = replaceParagraphs(document, documentPrefix, (paragraph, text) => {
    if (text.trim() !== BODY_TOKEN) return null
    replaced += 1
    return fragmentWithIds
  })
  if (replaced !== 1) fail(`无法替换 ${BODY_TOKEN} 内容标记`)
  document = replaceTokens(document, minutes, documentPrefix)
  entries['word/document.xml'] = strToU8(document)
  for (const [name, bytes] of Object.entries(entries)) {
    if (/^word\/(?:header|footer)\d*\.xml$/i.test(name)) {
      const part = strFromU8(bytes)
      const partPrefix = detectWordPrefix(part)
      const updated = replaceTokens(part, minutes, partPrefix)
      if (updated !== part) entries[name] = strToU8(updated)
    }
  }
  const packed: Record<string, Uint8Array> = {}
  for (const [name, bytes] of Object.entries(entries)) if (!name.endsWith('/')) packed[name] = bytes
  return Buffer.from(zipSync(packed, { level: 6 }))
}