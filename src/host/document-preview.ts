import { lstat, open } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import { HttpError } from '../shared/errors.ts'
import type { GeneratedFile } from '../shared/types.ts'

interface OfficeKitResult {
  pdf: Uint8Array
  missingFonts: string[]
}

interface OfficeKitService {
  convert(request: {
    extension: 'docx'
    priority: 'foreground'
    source: {
      key: string
      version: string
      bytes: number
      read(signal: AbortSignal, maxBytes: number): Promise<{ bytes: Uint8Array; version: string }>
    }
  }, signal?: AbortSignal): Promise<OfficeKitResult>
}

const MAX_PREVIEW_BYTES = 50 * 1024 * 1024

function missingFile(): HttpError {
  return new HttpError(404, '纪要文件不存在或无法读取，请重新生成')
}

function changedFile(): HttpError {
  return new HttpError(409, '预览期间文件发生变化，请关闭后重新打开')
}

function unreadableOrChanged(): HttpError {
  return new HttpError(409, '预览期间文件无法读取或发生变化，请关闭后重新打开')
}

const OFFICE_KIT_ERRORS: Record<string, { status: number; message: string }> = {
  unavailable: { status: 503, message: '当前 DSH 没有可用的 Office 预览组件，无法在内置查看器中打开 Word' },
  busy: { status: 503, message: 'Office 预览服务正忙，请稍后重试' },
  timeout: { status: 504, message: '生成 Word 预览超时，请稍后重试' },
  'source-changed': { status: 409, message: '预览期间文件发生变化，请关闭后重新打开' },
  'input-too-large': { status: 413, message: '纪要文件超过 Office 预览允许的大小' },
  'output-too-large': { status: 502, message: 'Office 预览结果超过大小限制，无法打开' },
  'unsupported-format': { status: 415, message: '当前 DSH Office 预览组件不支持此 Word 文档格式' },
  'invalid-document': { status: 422, message: '纪要文件不是有效的 Word 文档，无法预览' },
  'invalid-request': { status: 400, message: 'Office 预览请求无效' },
  'invalid-output': { status: 502, message: 'Office 预览服务返回了无效的预览结果' },
  failed: { status: 500, message: 'Office 预览转换失败，请稍后重试' },
}

/** Map DSH's classified OfficeKitError to a user-facing HTTP failure without exposing engine details. */
export function mapOfficeKitError(error: unknown): HttpError | null {
  if (typeof error !== 'object' || error === null) return null
  const candidate = error as { name?: unknown; code?: unknown }
  if (candidate.name !== 'OfficeKitError') return null
  const code = typeof candidate.code === 'string' ? candidate.code : 'failed'
  const entry = Object.hasOwn(OFFICE_KIT_ERRORS, code) ? OFFICE_KIT_ERRORS[code]! : OFFICE_KIT_ERRORS.failed
  return new HttpError(entry.status, entry.message)
}

/** Use DSH's own Host Office renderer; never opens an external application. */
export async function renderMinutesPdf(ctx: Context, file: GeneratedFile, signal?: AbortSignal): Promise<OfficeKitResult> {
  const officeKit = ctx.get('officeKit') as OfficeKitService | undefined
  if (!officeKit || typeof officeKit.convert !== 'function') {
    throw new HttpError(503, '当前 DSH 没有可用的 Office 预览组件，无法在内置查看器中打开 Word')
  }
  signal?.throwIfAborted()
  const link = await lstat(file.path).catch(() => {
    throw missingFile()
  })
  if (!link.isFile() || link.isSymbolicLink()) throw new HttpError(422, '纪要文件不是可预览的普通文件')
  const handle = await open(file.path, 'r').catch((error: unknown) => {
    if (signal?.aborted) throw error
    throw missingFile()
  })
  try {
    const metadata = await handle.stat().catch((error: unknown) => {
      if (signal?.aborted) throw error
      throw missingFile()
    })
    if (!metadata.isFile() || metadata.dev !== link.dev || metadata.ino !== link.ino
      || metadata.size !== link.size || metadata.mtimeMs !== link.mtimeMs) {
      throw changedFile()
    }
    if (metadata.size <= 0 || metadata.size > MAX_PREVIEW_BYTES) {
      throw new HttpError(422, '纪要文件为空或超过 DSH 的 50 MB 预览上限')
    }
    const version = `${metadata.mtimeMs.toString(36)}-${metadata.size.toString(36)}`
    try {
      return await officeKit.convert({
      extension: 'docx',
      priority: 'foreground',
      source: {
        key: `meetscribe:${file.version}:${file.path}`,
        version,
        bytes: metadata.size,
        read: async (innerSignal, maxBytes) => {
          const readSignal = signal ? AbortSignal.any([innerSignal, signal]) : innerSignal
          readSignal.throwIfAborted()
          if (metadata.size > maxBytes) throw new HttpError(422, '纪要文件超过本次预览允许的大小')
          const buffer = Buffer.allocUnsafe(metadata.size)
          let offset = 0
          try {
            // Read through the bound handle, never grow beyond the validated size.
            while (offset < metadata.size) {
              const { bytesRead } = await handle.read(buffer, offset, metadata.size - offset, offset)
              if (bytesRead === 0) break
              offset += bytesRead
            }
            const probe = Buffer.allocUnsafe(1)
            const extra = offset === metadata.size
              ? await handle.read(probe, 0, 1, metadata.size)
              : { bytesRead: 0 }
            if (offset !== metadata.size || extra.bytesRead > 0) throw changedFile()
            const after = await handle.stat()
            const current = await lstat(file.path)
            const currentVersion = `${after.mtimeMs.toString(36)}-${after.size.toString(36)}`
            if (!after.isFile() || after.dev !== metadata.dev || after.ino !== metadata.ino
              || after.size !== metadata.size || currentVersion !== version
              || !current.isFile() || current.isSymbolicLink()
              || current.dev !== metadata.dev || current.ino !== metadata.ino) {
              throw changedFile()
            }
          } catch (error) {
            if (error instanceof HttpError) throw error
            if (readSignal.aborted) throw error
            throw unreadableOrChanged()
          }
          readSignal.throwIfAborted()
          return { bytes: buffer, version }
        },
      },
    }, signal)
    } catch (error) {
      if (signal?.aborted || error instanceof HttpError) throw error
      const mapped = mapOfficeKitError(error)
      if (mapped) throw mapped
      const message = error instanceof Error ? error.message : ''
      if (message.includes('没有可用的 Office 预览组件') || /document converter is unavailable|office kit has been disposed/iu.test(message)) {
        throw new HttpError(503, '当前 DSH 没有可用的 Office 预览组件，无法在内置查看器中打开 Word')
      }
      throw error
    }
  } finally {
    await handle.close().catch(() => undefined)
  }
}