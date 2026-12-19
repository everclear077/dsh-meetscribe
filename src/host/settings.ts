import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DEFAULT_SETTINGS, type MeetScribeSettings, type MinutesModelSelection } from '../shared/types.ts'
import { normalizeAsrReplacements } from '../shared/vocabulary.ts'

export function defaultOutputDirectory(): string {
  return join(process.env.USERPROFILE || process.env.HOME || '.', 'Documents', 'MeetScribe')
}

function normalizeMinutesModel(input: unknown): MinutesModelSelection | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const value = input as Record<string, unknown>
  const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  if (!provider || !model || provider.length > 128 || model.length > 256) return null
  const reasoningEffort = typeof value.reasoningEffort === 'string' ? value.reasoningEffort.trim() : ''
  return {
    provider,
    model,
    ...reasoningEffort && reasoningEffort.length <= 128 ? { reasoningEffort } : {},
  }
}

export function normalizeSettings(input: unknown): MeetScribeSettings {
  const value = input && typeof input === 'object' ? input as Partial<MeetScribeSettings> : {}
  return {
    shortcut: typeof value.shortcut === 'string' && value.shortcut.length <= 40 ? value.shortcut : DEFAULT_SETTINGS.shortcut,
    silenceMs: clampNumber(value.silenceMs, 500, 4000, DEFAULT_SETTINGS.silenceMs),
    senseITN: typeof value.senseITN === 'boolean' ? value.senseITN : DEFAULT_SETTINGS.senseITN,
    speakerEnabled: typeof value.speakerEnabled === 'boolean' ? value.speakerEnabled : DEFAULT_SETTINGS.speakerEnabled,
    speakerThreshold: clampNumber(value.speakerThreshold, 0.4, 0.85, DEFAULT_SETTINGS.speakerThreshold),
    maxSpeakers: Math.round(clampNumber(value.maxSpeakers, 2, 16, DEFAULT_SETTINGS.maxSpeakers)),
    fillerRemoval: typeof value.fillerRemoval === 'boolean' ? value.fillerRemoval : DEFAULT_SETTINGS.fillerRemoval,
    retainAudio: typeof value.retainAudio === 'boolean' ? value.retainAudio : DEFAULT_SETTINGS.retainAudio,
    preloadModels: typeof value.preloadModels === 'boolean' ? value.preloadModels : DEFAULT_SETTINGS.preloadModels,
    outputDir: typeof value.outputDir === 'string' && value.outputDir.trim() ? value.outputDir.trim() : defaultOutputDirectory(),
    asrReplacements: normalizeAsrReplacements(value.asrReplacements),
    minutesModel: normalizeMinutesModel(value.minutesModel),
    minutesIdleTimeoutMs: Math.round(clampNumber(value.minutesIdleTimeoutMs, 60000, 1800000, DEFAULT_SETTINGS.minutesIdleTimeoutMs)),
    minutesTemplateId: typeof value.minutesTemplateId === 'string' && /^[a-f0-9-]{36}$/.test(value.minutesTemplateId) ? value.minutesTemplateId : null,
  }
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback
}

function cloneSettings(settings: MeetScribeSettings): MeetScribeSettings {
  return {
    ...settings,
    asrReplacements: settings.asrReplacements.map((entry) => ({ from: [...entry.from], to: entry.to })),
    minutesModel: settings.minutesModel ? { ...settings.minutesModel } : null,
  }
}

export class SettingsStore {
  private current: MeetScribeSettings = normalizeSettings({})
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly path: string) {}

  async init(): Promise<void> {
    let raw: string | null = null
    try {
      raw = await readFile(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') await this.backupCorrupt()
    }
    if (raw !== null) {
      try {
        this.current = normalizeSettings(JSON.parse(raw))
        return
      } catch {
        // Keep the unreadable file for inspection instead of silently overwriting it.
        await this.backupCorrupt()
      }
    }
    this.current = normalizeSettings({})
    await this.save(this.current)
  }

  get(): MeetScribeSettings {
    return cloneSettings(this.current)
  }

  private async backupCorrupt(): Promise<void> {
    try {
      await rename(this.path, `${this.path}.corrupt-${Date.now()}`)
    } catch {
      // Best effort: nothing to back up or the file is locked.
    }
  }

  async save(patch: Partial<MeetScribeSettings>): Promise<MeetScribeSettings> {
    const run = this.queue.then(async () => {
      const next = normalizeSettings({ ...this.current, ...patch })
      await mkdir(dirname(this.path), { recursive: true })
      const temporary = `${this.path}.${process.pid}-${randomUUID()}.tmp`
      try {
        await writeFile(temporary, JSON.stringify(next, null, 2), 'utf8')
        await rename(temporary, this.path)
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined)
        throw error
      }
      this.current = next
      return cloneSettings(next)
    })
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }
}