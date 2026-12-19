import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ValidationError } from '../shared/errors.ts'
import type { MinutesTemplateCatalog, MinutesTemplateSummary } from '../shared/types.ts'
import { validateMinutesTemplate } from '../word/template.ts'

interface StoredTemplate extends MinutesTemplateSummary {
  builtIn: false
}

export const MAX_TEMPLATE_BYTES = 10 * 1024 * 1024

function parseIndex(value: unknown): StoredTemplate[] {
  if (!Array.isArray(value)) return []
  const out: StoredTemplate[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const row = item as Partial<StoredTemplate>
    if (typeof row.id !== 'string' || !/^[a-f0-9-]{36}$/.test(row.id) || seen.has(row.id)
      || typeof row.name !== 'string' || typeof row.fileName !== 'string'
      || typeof row.createdAt !== 'string' || !Number.isSafeInteger(row.bytes) || (row.bytes ?? 0) < 0) {
      continue
    }
    seen.add(row.id)
    out.push({
      id: row.id,
      name: row.name.slice(0, 160),
      fileName: row.fileName.slice(0, 160),
      createdAt: row.createdAt,
      bytes: row.bytes!,
      builtIn: false,
    })
  }
  return out
}

export class MinutesTemplateStore {
  private templates: StoredTemplate[] = []
  private readonly indexPath: string
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly directory: string) {
    this.indexPath = join(directory, 'index.json')
  }

  async init(): Promise<void> {
    await mkdir(this.directory, { recursive: true })
    let raw: string | null = null
    try {
      raw = await readFile(this.indexPath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[dsh-meetscribe] Failed to read template index:', error)
      }
    }
    if (raw !== null) {
      try {
        const parsed: unknown = JSON.parse(raw)
        if (!Array.isArray(parsed)) throw new Error('模板索引格式无效')
        this.templates = parseIndex(parsed)
      } catch (error) {
        console.warn('[dsh-meetscribe] Template index is unreadable, backing it up:', error)
        await rename(this.indexPath, `${this.indexPath}.corrupt-${Date.now()}`).catch(() => undefined)
        this.templates = []
      }
    }
    // Drop entries whose package no longer exists on disk.
    const available: StoredTemplate[] = []
    for (const template of this.templates) {
      try {
        const info = await stat(join(this.directory, `${template.id}.docx`))
        if (info.isFile() && info.size > 0) {
          available.push(template)
          continue
        }
      } catch {
        // Missing file: drop the entry below.
      }
      console.warn(`[dsh-meetscribe] Template file missing, removing index entry: ${template.id}`)
    }
    if (available.length !== this.templates.length) {
      this.templates = available
      await this.persist().catch((error) => console.warn('[dsh-meetscribe] Failed to rewrite template index:', error))
    } else {
      this.templates = available
    }
  }

  catalog(selectedId: string | null): MinutesTemplateCatalog {
    const templates: MinutesTemplateSummary[] = [{
      id: 'builtin', name: '正式会议纪要', fileName: '内置模板', createdAt: '', bytes: 0, builtIn: true,
    }, ...this.templates.map(({ builtIn: _builtIn, ...summary }) => ({ ...summary, builtIn: false }))]
    return { selectedId: selectedId && this.templates.some((item) => item.id === selectedId) ? selectedId : null, templates }
  }

  upload(fileName: string, data: Buffer): Promise<MinutesTemplateSummary> {
    return this.enqueue(async () => {
      const safeFileName = String(fileName ?? '').normalize('NFC').trim().slice(0, 160)
      if (!safeFileName.toLowerCase().endsWith('.docx')) throw new ValidationError('请上传 .docx 格式的 Word 模板')
      if (data.length === 0 || data.length > MAX_TEMPLATE_BYTES) throw new ValidationError('Word 模板不能为空，且大小不能超过 10 MB')
      try {
        await validateMinutesTemplate(data)
      } catch (error) {
        throw new ValidationError(error instanceof Error ? error.message : String(error))
      }
      const id = randomUUID()
      const path = join(this.directory, `${id}.docx`)
      await writeFile(path, data, { flag: 'wx' })
      const summary: StoredTemplate = {
        id,
        name: safeFileName.slice(0, -5).trim() || '自定义模板',
        fileName: safeFileName,
        createdAt: new Date().toISOString(),
        bytes: data.length,
        builtIn: false,
      }
      const previous = this.templates
      this.templates = [summary, ...this.templates]
      try {
        await this.persist()
      } catch (error) {
        this.templates = previous
        await rm(path, { force: true }).catch(() => undefined)
        throw error
      }
      const { builtIn: _builtIn, ...result } = summary
      return { ...result, builtIn: false }
    })
  }

  /** Immutable task snapshot: deleting or replacing the default cannot affect a running task. */
  async snapshot(id: string | null): Promise<{ id: string; name: string; data: Buffer } | null> {
    if (id === null) return null
    const template = this.templates.find((item) => item.id === id)
    if (!template) throw new ValidationError('所选会议纪要模板已被删除，请重新选择默认模板')
    let data: Buffer
    try {
      data = await readFile(join(this.directory, `${template.id}.docx`))
    } catch {
      throw new ValidationError('所选会议纪要模板文件已丢失，请重新上传模板或改回内置模板')
    }
    try {
      await validateMinutesTemplate(data)
    } catch (error) {
      throw new ValidationError(error instanceof Error ? error.message : String(error))
    }
    return { id: template.id, name: template.name, data }
  }

  remove(id: string): Promise<void> {
    return this.enqueue(async () => {
      const template = this.templates.find((item) => item.id === id)
      if (!template) throw new ValidationError('模板不存在或已删除')
      const previous = this.templates
      this.templates = previous.filter((item) => item.id !== id)
      try {
        await this.persist()
      } catch (error) {
        this.templates = previous
        throw error
      }
      await rm(join(this.directory, `${id}.docx`), { force: true }).catch(() => undefined)
    })
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task)
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }

  private async persist(): Promise<void> {
    const temporary = `${this.indexPath}.${process.pid}-${randomUUID()}.tmp`
    try {
      await writeFile(temporary, JSON.stringify(this.templates, null, 2), 'utf8')
      await rename(temporary, this.indexPath)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined)
      throw error
    }
  }
}