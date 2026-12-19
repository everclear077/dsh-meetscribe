import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** SHA-256 of the committed native/bin/MeetScribeHotkey.exe; rebuilt helpers must update this. */
export const HOTKEY_HELPER_SHA256 = '5f799f8f275ef747a1581649d22c757060ee99b5e650b91f32c28b1ae43d878d'

let child: ChildProcess | null = null

function helperPath(): string {
  return fileURLToPath(new URL('../native/bin/MeetScribeHotkey.exe', import.meta.url))
}

/** Verify the helper bytes before spawning so a swapped binary is never executed. */
export function verifyHotkeyHelper(path = helperPath()): { ok: boolean; error?: string } {
  try {
    const info = statSync(path)
    if (!info.isFile()) return { ok: false, error: '热键助手不是普通文件' }
    const digest = createHash('sha256').update(readFileSync(path)).digest('hex')
    if (digest !== HOTKEY_HELPER_SHA256) return { ok: false, error: '热键助手文件校验失败，已跳过启动' }
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? `热键助手不可用：${error.message}` : '热键助手不可用' }
  }
}

/** Start the optional Windows global-hotkey companion next to the packaged plugin. */
export function startGlobalHotkeyHelper(): { running: boolean; path?: string; error?: string } {
  if (process.platform !== 'win32' || child?.exitCode === null) return { running: !!child }
  const executable = helperPath()
  const disabled = process.env.MEETSCRIBE_DISABLE_HOTKEY
  if (disabled === '1' || disabled?.toLowerCase() === 'true') return { running: false, path: executable }
  const verified = verifyHotkeyHelper(executable)
  if (!verified.ok) return { running: false, path: executable, error: verified.error }
  child = spawn(executable, [], { stdio: 'ignore', windowsHide: true })
  child.once('exit', () => { child = null })
  child.once('error', (error) => {
    console.warn('[dsh-meetscribe] Global hotkey helper failed:', error)
    child = null
  })
  return { running: true, path: executable }
}

export function stopGlobalHotkeyHelper(): void {
  if (child?.exitCode === null) {
    try {
      child.kill()
    } catch {
      // Process already exited.
    }
  }
  child = null
}