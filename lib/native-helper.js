import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const NATIVE_HELPER_EXE = path.join(__dirname, 'native-helper', 'win-pilot-helper.exe')

const IDLE_MS = 300000
const ALWAYS_SUPPORTED = new Set([
  'list_apps',
  'list_windows',
  'get_window',
  'list_displays',
  'cursor_position',
  'read_clipboard',
  'activate_window',
  'minimize_window',
  'close_window',
  'wait',
])

let daemon = null
let acquireInFlight = null
let idleTimer = null
let nextId = 1

export function hasNativeHelper() {
  return process.platform === 'win32'
    && process.env.WIN_PILOT_FORCE_PS_HELPER !== '1'
    && fs.existsSync(NATIVE_HELPER_EXE)
}

const LIST_WINDOW_FIELDS = ['foreground', 'id', 'minimized', 'rect', 'process_name', 'title', 'app', 'pid', 'hwnd']
const LIST_WINDOW_FIELD_SET = new Set(LIST_WINDOW_FIELDS)

function projectListWindowsFields(reply, rawFields) {
  if (rawFields === undefined || rawFields === null || rawFields === '') return reply
  const list = Array.isArray(rawFields)
    ? rawFields.map(v => String(v).trim()).filter(Boolean)
    : String(rawFields).split(',').map(v => v.trim()).filter(Boolean)
  if (list.length === 0) return reply
  const bad = list.filter(k => !LIST_WINDOW_FIELD_SET.has(k))
  if (bad.length > 0) {
    return {
      ok: false,
      action: 'list_windows',
      outcome: 'not_executed',
      error_code: 'invalid_fields',
      message: `list_windows: unknown fields: ${bad.join(', ')} (available: ${LIST_WINDOW_FIELDS.join(', ')})`,
    }
  }
  const unique = [...new Set(list)]
  const windows = Array.isArray(reply?.windows)
    ? reply.windows.map(w => {
        const out = {}
        for (const k of unique) {
          if (k === 'id' && w.id === undefined && w.hwnd !== undefined) out.id = w.hwnd
          else if (k === 'app' && w.app === undefined && w.process_name !== undefined) out.app = w.process_name
          else if (w[k] !== undefined) out[k] = w[k]
        }
        return out
      })
    : []
  return { ...reply, windows, fields: unique }
}

export function canNativeHelperHandle(action, args = {}) {
  if (!hasNativeHelper()) return false
  if (action === 'wait' && args.wait_for) return false
  if (ALWAYS_SUPPORTED.has(action)) return true
  // Rust helper now implements full semantic UIA diffing (full/delta/no_change +
  // stable sparse indexes + diff-too-large fallback), so all screenshot:false
  // get_window_state calls run natively without PowerShell cold-start.
  if (action === 'get_window_state' && args.screenshot === false) return true
  // High-frequency write actions route to Rust when user-input hook guarding is
  // not required (ignore_user_input:true) and no screenshot coordinate binding is used.
  if ((action === 'press_key' || action === 'type_text' || action === 'scroll')
    && args.ignore_user_input === true
    && !args.screenshot_id) {
    return true
  }
  if (action === 'perform_secondary_action' || action === 'set_value' || action === 'click') {
    const sid = typeof args.snapshot_id === 'string' ? args.snapshot_id : ''
    const eid = typeof args.element_id === 'string' ? args.element_id.trim() : ''
    const hasElem = args.element !== undefined || args.element_index !== undefined || Boolean(eid)
    if (action === 'click' && !hasElem) return false
    if (sid.startsWith('rs-')) return true
    if (eid && !sid) return true
  }
  return false
}

export async function invalidateNativeSnapshot() {
  if (!daemon || daemon.dead) return
  try { await nativeHelperRequest('clear_snapshot', {}, undefined, 2000) } catch { }
}

export function getNativeHelperPid() {
  return daemon?.child?.pid ?? null
}

function clearIdleTimer() {
  if (idleTimer) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
}

function armIdleTimer() {
  clearIdleTimer()
  idleTimer = setTimeout(() => {
    idleTimer = null
    stopNativeHelper()
  }, IDLE_MS)
  idleTimer.unref?.()
}

export function stopNativeHelper() {
  clearIdleTimer()
  const current = daemon
  daemon = null
  acquireInFlight = null
  if (!current) return
  for (const pending of current.pending.values()) {
    pending.reject(new Error('native helper stopped'))
  }
  current.pending.clear()
  try { current.child.stdin?.end() } catch { }
  try { current.child.kill() } catch { }
}

function acquireDaemon() {
  if (daemon && !daemon.dead) return Promise.resolve(daemon)
  if (acquireInFlight) return acquireInFlight
  acquireInFlight = new Promise((resolve, reject) => {
    const child = spawn(NATIVE_HELPER_EXE, ['--server', '--parent-pid', String(process.pid)], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const instance = {
      child,
      dead: false,
      buf: '',
      pending: new Map(),
    }
    daemon = instance
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      if (daemon !== instance) return
      instance.buf += chunk
      let nl
      while ((nl = instance.buf.indexOf('\n')) >= 0) {
        const line = instance.buf.slice(0, nl).trim()
        instance.buf = instance.buf.slice(nl + 1)
        if (!line) continue
        try {
          const msg = JSON.parse(line)
          const pending = instance.pending.get(msg.id)
          if (pending) {
            instance.pending.delete(msg.id)
            if (instance.pending.size === 0) armIdleTimer()
            pending.resolve(msg)
          }
        } catch { /* ignore malformed line */ }
      }
    })
    child.once('error', (err) => {
      instance.dead = true
      if (daemon === instance) daemon = null
      for (const p of instance.pending.values()) p.reject(err)
      instance.pending.clear()
      reject(err)
    })
    child.once('close', () => {
      instance.dead = true
      if (daemon === instance) daemon = null
      clearIdleTimer()
      for (const p of instance.pending.values()) p.reject(new Error('native helper exited'))
      instance.pending.clear()
    })
    resolve(instance)
  }).finally(() => {
    acquireInFlight = null
  })
  return acquireInFlight
}

export async function nativeHelperRequest(action, args = {}, signal, timeoutMs = 15000) {
  if (signal?.aborted) {
    return { ok: false, action, outcome: 'not_executed', actionSent: false, error_code: 'action_aborted', message: 'Action cancelled before dispatch.' }
  }
  const inst = await acquireDaemon()
  clearIdleTimer()
  const id = nextId++
  const effectiveTimeoutMs = Math.max(1000, timeoutMs)
  const payload = { ...(args || {}), request_budget_ms: effectiveTimeoutMs, id, action }
  return new Promise((resolve, reject) => {
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      inst.pending.delete(id)
      resolve({ ok: false, action, outcome: 'not_executed', actionSent: false, error_code: 'action_aborted', message: 'Action cancelled.' })
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      inst.pending.delete(id)
      reject(new Error(`native helper timeout (${timeoutMs}ms) on ${action}`))
    }, Math.max(1000, timeoutMs))
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
    inst.pending.set(id, {
      resolve: (msg) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve(action === 'list_windows' && args?.fields !== undefined ? projectListWindowsFields(msg, args.fields) : msg)
      },
      reject: (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        reject(err)
      },
    })
    try {
      inst.child.stdin.write(JSON.stringify(payload) + '\n')
    } catch (err) {
      inst.pending.delete(id)
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(err)
    }
  })
}
