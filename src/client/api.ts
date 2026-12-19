import type {
  HotkeyStatus,
  Meeting,
  MeetingSummary,
  MeetScribeSettings,
  MinutesModelCatalog,
  MinutesTask,
  MinutesTemplateCatalog,
  MinutesTemplateSummary,
  ModelsStatus,
  TranscriptSegment,
} from '../shared/types.ts'

export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

export async function request<T>(path: string, init?: RequestInit, timeoutMs = 30000): Promise<T> {
  const controller = new AbortController()
  const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null
  const signal = init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal
  let response: Response
  try {
    response = await fetch(`/meetscribe${path}`, {
      ...init,
      signal,
      headers: init?.body ? { 'content-type': 'application/json', ...init.headers } : init?.headers,
    })
  } catch (error) {
    if (controller.signal.aborted && !init?.signal?.aborted) {
      throw new ApiError('请求超时，请稍后重试', 0)
    }
    throw error
  } finally {
    if (timer) clearTimeout(timer)
  }
  const value = await response.json().catch(() => ({})) as T & { error?: string }
  if (!response.ok) throw new ApiError(value.error || `请求失败 (${response.status})`, response.status)
  return value
}

export const api = {
  health: () => request<{ ok: boolean; name: string; version: string; activeMeetingId: string | null }>('/health'),
  meetings: () => request<MeetingSummary[]>('/meetings'),
  meeting: (id: string) => request<Meeting>(`/meetings/${encodeURIComponent(id)}`),
  documentPreviewUrl: (meetingId: string, version: number) => `/meetscribe/meetings/${encodeURIComponent(meetingId)}/documents/${version}/preview`,
  create: (title?: string) => request<Meeting>('/meetings', { method: 'POST', body: JSON.stringify({ title }) }),
  clearHistory: () => request<{ ok: boolean }>('/meetings', { method: 'DELETE' }),
  update: (id: string, patch: Record<string, unknown>) => request<Meeting>(`/meetings/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  action: (id: string, action: 'start' | 'pause' | 'resume' | 'finish') => request<Meeting & { streamToken?: string }>(`/meetings/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: '{}' }),
  clear: (id: string) => request<Meeting>(`/meetings/${encodeURIComponent(id)}/clear`, { method: 'POST', body: '{}' }),
  note: (id: string, text: string, speakerId?: string) => request<TranscriptSegment>(`/meetings/${encodeURIComponent(id)}/segments`, { method: 'POST', body: JSON.stringify({ text, speakerId }) }),
  rename: (id: string, speakerId: string, name: string) => request<Meeting>(`/meetings/${encodeURIComponent(id)}/speakers/${encodeURIComponent(speakerId)}`, { method: 'PATCH', body: JSON.stringify({ name }) }),
  merge: (id: string, sourceId: string, targetId: string) => request<Meeting>(`/meetings/${encodeURIComponent(id)}/speakers/merge`, { method: 'POST', body: JSON.stringify({ sourceId, targetId }) }),
  reassign: (id: string, segmentId: string, speakerId: string) => request<Meeting>(`/meetings/${encodeURIComponent(id)}/segments/${encodeURIComponent(segmentId)}/speaker`, { method: 'POST', body: JSON.stringify({ speakerId }) }),
  generate: (id: string) => request<MinutesTask>(`/meetings/${encodeURIComponent(id)}/generate`, { method: 'POST', body: '{}' }),
  conversationPrompt: (id: string) => request<{ prompt: string }>(`/meetings/${encodeURIComponent(id)}/conversation-prompt`, { method: 'POST', body: '{}' }),
  minutesTasks: () => request<MinutesTask[]>('/minutes-tasks'),
  minutesModels: () => request<MinutesModelCatalog>('/minutes-models'),
  minutesTemplates: () => request<MinutesTemplateCatalog>('/minutes-templates'),
  uploadMinutesTemplate: async (file: File): Promise<MinutesTemplateSummary> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 60000)
    let response: Response
    try {
      response = await fetch(`/meetscribe/minutes-templates?fileName=${encodeURIComponent(file.name)}`, {
        method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: file, signal: controller.signal,
      })
    } catch (error) {
      if (controller.signal.aborted) throw new ApiError('模板上传超时，请重试', 0)
      throw error
    } finally {
      clearTimeout(timer)
    }
    const value = await response.json().catch(() => ({})) as MinutesTemplateSummary & { error?: string }
    if (!response.ok) throw new ApiError(value.error || `模板上传失败 (${response.status})`, response.status)
    return value
  },
  selectMinutesTemplate: (id: string | null) => request<MinutesTemplateCatalog>('/minutes-templates/default', { method: 'PUT', body: JSON.stringify({ id }) }),
  deleteMinutesTemplate: (id: string) => request<MinutesTemplateCatalog>(`/minutes-templates/${id}`, { method: 'DELETE' }),
  settings: () => request<MeetScribeSettings>('/settings'),
  saveSettings: (settings: Partial<MeetScribeSettings>) => request<MeetScribeSettings>('/settings', { method: 'PUT', body: JSON.stringify(settings) }),
  selectOutputDirectory: () => request<{ path: string | null }>('/settings/select-directory', { method: 'POST', body: '{}' }, 0),
  models: () => request<ModelsStatus>('/models/status'),
  downloadModels: () => request<ModelsStatus>('/models/download', { method: 'POST', body: '{}' }, 0),
  cancelDownloadModels: () => request<{ ok: boolean; cancelled: boolean; status: ModelsStatus }>('/models/download/cancel', { method: 'POST', body: '{}' }),
  hotkeyStatus: () => request<HotkeyStatus>('/hotkey/status'),
}