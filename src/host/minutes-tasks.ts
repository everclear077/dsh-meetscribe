import { randomUUID } from 'node:crypto'
import type { Meeting, MinutesProgressUpdate, MinutesTask } from '../shared/types.ts'

type MinutesOperation = (report: (update: MinutesProgressUpdate) => void, signal: AbortSignal) => Promise<Meeting>

/** Host-owned generation tasks survive floating-window close and browser view switches. */
export class MinutesTaskManager {
  private readonly tasks = new Map<string, MinutesTask>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly activeByMeeting = new Map<string, string>()
  private readonly listeners = new Set<(task: MinutesTask) => void>()

  subscribe(listener: (task: MinutesTask) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  list(): MinutesTask[] {
    return [...this.tasks.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((task) => ({ ...task }))
  }

  active(meetingId: string): MinutesTask | undefined {
    const id = this.activeByMeeting.get(meetingId)
    const task = id ? this.tasks.get(id) : undefined
    return task ? { ...task } : undefined
  }

  hasRunning(): boolean {
    return this.activeByMeeting.size > 0
  }

  /** Remove terminal history after its meeting or transcript has been deleted. */
  remove(meetingId?: string): void {
    for (const task of this.tasks.values()) {
      if ((!meetingId || task.meetingId === meetingId) && task.status !== 'running') this.tasks.delete(task.id)
    }
  }

  /** Abort one running task and mark it failed. Returns whether a task was active. */
  cancel(meetingId: string, reason = '已取消生成'): boolean {
    const id = this.activeByMeeting.get(meetingId)
    const task = id ? this.tasks.get(id) : undefined
    if (!task || task.status !== 'running') return false
    const controller = this.controllers.get(task.id)
    this.update(task, { status: 'failed', error: reason })
    controller?.abort(new Error(reason))
    return true
  }

  /** Abort every running task when the plugin is disposed. */
  dispose(): void {
    for (const controller of this.controllers.values()) {
      controller.abort(new Error('插件已停止'))
    }
    this.controllers.clear()
  }

  start(meeting: Pick<Meeting, 'id' | 'title'>, operation: MinutesOperation): MinutesTask {
    const active = this.active(meeting.id)
    if (active) return active
    for (const task of this.tasks.values()) {
      if (task.meetingId === meeting.id && task.status === 'failed') this.tasks.delete(task.id)
    }
    const now = new Date().toISOString()
    const task: MinutesTask = {
      id: randomUUID(),
      meetingId: meeting.id,
      meetingTitle: meeting.title,
      status: 'running',
      stage: 'preparing',
      progress: 0,
      receivedChars: 0,
      reasoningChars: 0,
      createdAt: now,
      updatedAt: now,
    }
    this.tasks.set(task.id, task)
    this.activeByMeeting.set(meeting.id, task.id)
    const controller = new AbortController()
    this.controllers.set(task.id, controller)
    this.emit(task)
    void this.run(task.id, operation, controller)
    return { ...task }
  }

  private async run(taskId: string, operation: MinutesOperation, controller: AbortController): Promise<void> {
    try {
      const generated = await operation((update) => {
        const task = this.tasks.get(taskId)
        if (!task || task.status !== 'running') return
        this.update(task, {
          stage: update.stage,
          progress: Math.max(task.progress, Math.min(95, update.progress)),
          receivedChars: update.receivedChars ?? task.receivedChars,
          reasoningChars: update.reasoningChars ?? task.reasoningChars,
        })
      }, controller.signal)
      const task = this.tasks.get(taskId)
      if (!task || task.status !== 'running') return
      this.update(task, {
        status: 'completed',
        stage: 'completed',
        progress: 100,
        version: Math.max(0, ...generated.generatedFiles.map((file) => file.version)),
        error: undefined,
      })
    } catch (error) {
      const task = this.tasks.get(taskId)
      if (!task || task.status !== 'running') return
      this.update(task, {
        status: 'failed',
        error: error instanceof Error ? error.message || error.name : String(error),
      })
    } finally {
      this.controllers.delete(taskId)
      const task = this.tasks.get(taskId)
      if (task && this.activeByMeeting.get(task.meetingId) === task.id) this.activeByMeeting.delete(task.meetingId)
      this.prune()
    }
  }

  private update(task: MinutesTask, patch: Partial<MinutesTask>): void {
    Object.assign(task, patch, { updatedAt: new Date().toISOString() })
    this.emit(task)
  }

  private emit(task: MinutesTask): void {
    const snapshot = { ...task }
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch (error) {
        console.error('[dsh-meetscribe] Minutes task listener failed:', error)
      }
    }
  }

  private prune(): void {
    const terminal = this.list().filter((task) => task.status !== 'running')
    for (const task of terminal.slice(20)) this.tasks.delete(task.id)
  }
}