// Win-Pilot — persistent DSH host bundle.
// Registers the global model tool `win_pilot` on the host (web) profile:
// UIA accessibility tree + WGC/PrintWindow screenshots + background synthetic-cursor
// input (UIA patterns / WM_CHAR / WM_KEY / WM_MOUSEWHEEL, default) with an optional
// white rounded-triangle cursor glyph (blue rim, tip-centered blue glow), click-through;
// real SendInput available via
// dispatch=foreground. Executed through a local Windows PowerShell 5.1 helper bundled
// in this package (copied to %TEMP% once per host start).
//
// Runs as a full Node ESM module inside the host process, so it can spawn
// powershell directly — no subprocess service involved.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { randomUUID, createHash } from 'node:crypto'
import { defaultBrowserProvider } from './browser-provider.js'
import { copyTree, syncTree } from './fs-copy.js'
import { WIN_PILOT_SKILL, WIN_PILOT_SKILL_HINT, createWinPilotSkill } from './win-pilot-skill.js'
import { normalizeComputerAction, clampKeyRepeat, withRecoveryHints, OBSERVE_AFTER_ACTIONS, FOREGROUND_RECOVERY_ACTIONS } from './computer-action.js'
import { normalizedExpectation, evaluatePostconditionObservation, remapStableElementForRecovery } from './postconditions.js'
import { createScreenshotAttacher, WIN_PILOT_VISIBLE_IMAGE_HISTORY, pruneWinPilotImageHistory, suppressDuplicateWinPilotScreenshot } from './image-context.js'
import { getSettings, applyConfigSnapshot, loadSchemastery, buildSettingsSchema } from './settings.js'
import { controlCoordinator, isControlMutation } from './control-session.js'
import { createTaskDesktopProvider } from './task-desktop.js'
import { createActivityReporter } from './activity.js'
import { installHostIntegration } from './host-integration.js'
import { canNativeHelperHandle, nativeHelperRequest, stopNativeHelper, invalidateNativeSnapshot } from './native-helper.js'

function resolveTempDir() {
  const t = os.tmpdir()
  if (t && !t.startsWith('undefined') && fs.existsSync(t)) return t
  const candidates = [
    process.env.TEMP,
    process.env.TMP,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Temp') : null,
    process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'AppData', 'Local', 'Temp') : null,
    'C:\\Windows\\Temp',
  ]
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c
  }
  return t
}
const TEMP_DIR = resolveTempDir()
const attachScreenshot = createScreenshotAttacher({
  screenshotDir: path.join(TEMP_DIR, 'win-pilot'),
  maxPngBytes: () => getSettings().screenshotMaxBytes,
})

// Boot diagnostics: every load/registration step appends here so a silent
// loader failure on the host side can be told apart from a code bug.
const DIAG_LOG = path.join(TEMP_DIR, 'win-pilot-diag.log')
function diag(msg) {
  try { fs.appendFileSync(DIAG_LOG, new Date().toISOString() + ' pid=' + process.pid + ' ' + msg + '\n') } catch { /* best-effort */ }
}
// ponytail: append-only log is unbounded — drop it past 512KB, nobody reads older detail
try { if (fs.statSync(DIAG_LOG).size > 512 * 1024) fs.unlinkSync(DIAG_LOG) } catch { /* first run */ }
diag('module load ' + import.meta.url)

export const name = 'win-pilot'
const LOG_TAG = '[win-pilot]'
// cordis: apply(ctx) touches ctx.tools — declare the dependency so apply runs
// only after the tools service is ready (required since the runtime update).
export const inject = ['tools', 'skills']
const hostTools = new Map()

// Host-visible configuration schema.
//
// The harness projects a plugin's Settings form from `entry.fiber.runtime.Config`
// (`SettingsForms.schema()`), i.e. from this export — there is no plugin-side
// registration API (`settings.register` does not exist on the host service, whose
// surface is configure/describe/update/replace/mutate). Without this export the
// Loader entry reports `status: "absent"`, `settings.describe()` skips it, and the
// Plugins page can only ever show a fallback — which is exactly the bug this
// replaces.
//
// Two further host rules decide whether the form is usable:
//   * every editable field must be `volatile()` — `volatileForm()` drops a schema
//     whose fields are all live-only, so a plain schema projects as no form;
//   * the descriptor's namespace is the Loader ENTRY id (`entry.options.id`), not
//     the package name, so the client half discovers the key from the mirror
//     instead of assuming one spelling.
//
// `loadSchemastery()` stays optional: a profile host hoists the library, a
// standalone CLI/MCP install has no harness at all, and a missing schema must
// never stop the tool from loading.
let Config
try {
  const Schema = loadSchemastery()
  if (Schema) Config = buildSettingsSchema(Schema)
} catch (error) {
  diag('Config schema unavailable (settings stay read-only): ' + (error?.message || String(error)))
}
if (Config !== undefined) diag('Config schema exported; Settings form is projectable')
export { Config }

export { normalizeComputerAction } from './computer-action.js'
export { evaluatePostconditionObservation, remapStableElementForRecovery } from './postconditions.js'
export { pruneWinPilotImageHistory, suppressDuplicateWinPilotScreenshot } from './image-context.js'

// portable: never hardcode the Windows directory; honor SystemRoot
const SYSTEM_ROOT = process.env.SystemRoot || 'C:\\Windows'
const PS_EXE = path.join(SYSTEM_ROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const HELPER_SOURCE = path.join(__dirname, 'win-pilot-helper.ps1')
const HELPER_TARGET = path.join(TEMP_DIR, 'win-pilot-helper.ps1')
const OVERLAY_SOURCE = path.join(__dirname, 'virtual-cursor-overlay.ps1')
const OVERLAY_TARGET = path.join(TEMP_DIR, 'virtual-cursor-overlay.ps1')
const STATUSBAR_SOURCE = path.join(__dirname, 'winpilot-statusbar.ps1')
const STATUSBAR_TARGET = path.join(TEMP_DIR, 'winpilot-statusbar.ps1')
const WGC_SOURCE = path.join(__dirname, 'wgc')
const WGC_TARGET = path.join(TEMP_DIR, 'win-pilot-wgc')

const PACKAGE_VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version } catch { return '' }
})()

// The renderer source is fixed for the life of this module, so hash it once
// instead of re-reading and hashing it on every activity start.
let statusbarVersion = null
async function launchStatusbarRenderer() {
  await ensureHelper()
  statusbarVersion ??= createHash('sha256').update(fs.readFileSync(STATUSBAR_SOURCE)).digest('hex').toUpperCase()
  const version = statusbarVersion
  const readyFile = path.join(TEMP_DIR, 'win-pilot', 'renderer.ready')
  const ready = () => {
    try {
      const value = JSON.parse(fs.readFileSync(readyFile, 'utf8'))
      if (value.version !== version) return false
      process.kill(value.pid, 0)
      return true
    } catch { return false }
  }
  if (ready()) return
  const child = spawn(PS_EXE, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', STATUSBAR_TARGET], {
    cwd: SYSTEM_ROOT, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'],
  })
  child.on('error', error => diag('statusbar launch failed: ' + error.message))
  child.unref()
  // A short CLI request must not finish and expire while PowerShell is still
  // compiling a cold renderer or replacing a previous version.
  const deadline = Date.now() + 10000
  while (!ready() && Date.now() < deadline && child.exitCode !== 1) await new Promise(resolve => setTimeout(resolve, 80))
}

let helperReady = null
// Directory copies go through lib/fs-copy.js: `fs.cpSync` aborts the process on
// Windows when the path contains non-ASCII characters, which is exactly where a
// localized profile installs this package. Re-exported for callers and tests.
export { copyTree }
function ensureHelper() {
  helperReady ??= (async () => {
    fs.mkdirSync(path.dirname(HELPER_TARGET), { recursive: true })
    fs.copyFileSync(HELPER_SOURCE, HELPER_TARGET)
    try { fs.copyFileSync(OVERLAY_SOURCE, OVERLAY_TARGET) } catch { /* overlay optional */ }
    try { fs.copyFileSync(STATUSBAR_SOURCE, STATUSBAR_TARGET) } catch { /* status pill optional */ }
    // WGC is an optional framework-dependent bridge. Copy it beside the helper
    // so the PowerShell process can use it without loading package-relative paths.
    // syncTree, not fs.cpSync: see the note above it for the Windows abort. The
    // bridge is ~28 MB, so an unchanged copy is skipped rather than rewritten on
    // every host start (which also fails while another host runs the exe).
    try { if (fs.existsSync(WGC_SOURCE)) syncTree(WGC_SOURCE, WGC_TARGET, PACKAGE_VERSION) } catch { /* PrintWindow fallback remains available */ }
    return HELPER_TARGET
  })()
  return helperReady
}

// ponytail: code-point-safe split; 6000 chars keeps every spawn far under the argv limit
export function splitText(text, max = 6000) {
  const cp = [...String(text || '')]
  const out = []
  for (let i = 0; i < cp.length; i += max) out.push(cp.slice(i, i + max).join(''))
  return out.length ? out : ['']
}

// Windows PowerShell 5.1 can inherit different console code pages across hosts.
// Keep the Node -> helper wire format ASCII-only so JSON Unicode survives
// identically on local desktops and GitHub-hosted Windows runners.
function stringifyHelperJson(value) {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (ch) =>
    '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'))
}

// Parse the helper's reply from raw stdout. PowerShell banners/warnings can be
// prepended to stdout, so if a plain JSON.parse fails, extract the outermost
// { ... } block and try again. Stray braces inside the banner noise are
// tolerated by retrying from each '{' up to the last '}' (capped, best effort).
export function extractHelperJson(stdout) {
  const s = String(stdout || '')
  try {
    const v = JSON.parse(s)
    if (v && typeof v === 'object') return v
  } catch { /* fall through to block extraction */ }
  const first = s.indexOf('{')
  const last = s.lastIndexOf('}')
  if (first === -1 || last <= first) return null
  let idx = first
  for (let tries = 0; idx !== -1 && idx < last && tries < 64; tries++) {
    try {
      const v = JSON.parse(s.slice(idx, last + 1))
      if (v && typeof v === 'object') return v
    } catch { /* try the next '{' */ }
    idx = s.indexOf('{', idx + 1)
  }
  return null
}

// Failures after dispatch cannot prove whether the helper performed the action.
function unknownOutcome(action, message) {
  return { ok: false, action, outcome: 'unknown', message: message + '; outcome unknown; inspect state before retrying' }
}

function actionTimeoutMs(action) {
  const settings = getSettings()
  return action === 'wait' ? settings.waitActionTimeoutMs : settings.actionTimeoutMs
}
// PowerShell compiles its native types before starting its watchdog.
const PROCESS_STARTUP_GRACE_MS = 10000
// On Windows a child can consume a large redirected stdin payload, reply, and close
// quickly enough that libuv reports write EOF before the close/stdout events arrive.
// Give close/stdout a short bounded chance to win before treating stdin error as unknown.
const STDIN_ERROR_GRACE_MS = 250
const INPUT_CANCEL_GRACE_MS = 750
const HOST_TIMEOUT_MS = 200000

// One-shot helper invocation: JSON payload on stdin, JSON reply on stdout.
export async function runAction(action, args, signal) {
  if (signal?.aborted) return { ok: false, action, message: 'aborted' }
  try {
    await ensureHelper()
  } catch (err) {
    return { ok: false, action, message: 'helper copy failed: ' + err.message }
  }
  if (signal?.aborted) return { ok: false, action, message: 'aborted' }
  return new Promise((resolve) => {
    const cancellationPath = path.join(TEMP_DIR, 'win-pilot', `cancel-${process.pid}-${randomUUID()}.signal`)
    const clearCancellation = () => { try { fs.unlinkSync(cancellationPath) } catch { /* only our own marker */ } }
    let child
    try {
      child = spawn(PS_EXE, [
        '-NoProfile', '-ExecutionPolicy', 'Bypass',
        '-File', HELPER_TARGET,
        '-Action', String(action),
        '-PayloadStdin', '-TimeoutMs', String(actionTimeoutMs(action)),
      ], {
        cwd: SYSTEM_ROOT,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (err) {
      resolve({ ok: false, action, message: 'spawn failed: ' + err.message })
      return
    }
    let settled = false
    let timer
    let stdinErrorTimer
    let cancelTimer
    let stdinErrorMessage = ''
    const chunks = []
    const errChunks = []
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(stdinErrorTimer)
      clearTimeout(cancelTimer)
      if (!signal?.aborted) clearCancellation()
      signal?.removeEventListener('abort', onAbort)
      resolve(value)
    }
    const fail = (message) => {
      if (settled) return
      finish(unknownOutcome(action, message))
      // Settlement does not depend on kill succeeding or a close event arriving.
      try { child.kill() } catch { /* best-effort termination */ }
      child.unref()
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.unref?.()
    }
    const onAbort = () => {
      try { fs.mkdirSync(path.dirname(cancellationPath), {recursive:true}); fs.writeFileSync(cancellationPath, 'cancel') } catch { /* hard cancellation still follows */ }
      cancelTimer = setTimeout(() => fail('aborted'), INPUT_CANCEL_GRACE_MS)
    }
    child.stdin.on('error', (err) => {
      if (settled || stdinErrorTimer) return
      stdinErrorMessage = 'stdin error: ' + err.message
      stdinErrorTimer = setTimeout(() => fail(stdinErrorMessage), STDIN_ERROR_GRACE_MS)
      stdinErrorTimer.unref?.()
    })
    child.stdout.on('data', (d) => { if (!settled) chunks.push(d) })
    child.stderr.on('data', (d) => { if (!settled) errChunks.push(d) })
    child.on('error', (err) => fail('process error: ' + err.message))
    child.on('close', (code) => {
      clearCancellation()
      if (settled) return
      const stdout = Buffer.concat(chunks).toString('utf8').trim()
      const stderr = Buffer.concat(errChunks).toString('utf8')
      const value = stdout && extractHelperJson(stdout)
      if (value) {
        finish(value)
        return
      }
      const failureMessage = stdinErrorMessage || (stdout ? 'helper returned non-JSON output' : 'helper produced no output')
      finish({ ...unknownOutcome(action, failureMessage),
        ...(stdout ? { raw: stdout.slice(0, 4000) } : {}), stderr: stderr.slice(0, 4000), exitCode: code })
    })
    timer = setTimeout(() => fail('helper request timed out'), actionTimeoutMs(action) + PROCESS_STARTUP_GRACE_MS)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) { onAbort(); return }
    try {
      child.stdin.end(stringifyHelperJson({ ...(args || {}), cancellation_path:cancellationPath }), 'ascii')
    } catch (err) {
      fail('stdin write failed: ' + err.message)
    }
  })
}

// ---------------------------------------------------------------- persistent helper daemon (Round 1 latency)
// Spawns ONE PowerShell helper with -Server (JSONL over stdio) and reuses it for
// every action, removing the per-action cold start (PS spawn + Add-Type compile).
// One-shot fallback is permitted only before dispatch. Once a write is attempted,
// transport failure means outcome unknown and must never replay the request.
// Two consecutive daemon failures pin calls to the one-shot path for a cool-down,
// after which one probe spawn may close the breaker again.

const daemon = { child: null, buf: '', pending: new Map(), nextId: 1, failStreak: 0, broken: false, brokenAt: 0 }
// A transient fault (a slow cold start, an antivirus scan) must not cost every
// later action a PowerShell cold start for the rest of the host's life.
const DAEMON_RETRY_MS = 120000

export function getDaemonPid() {
  return daemon.child && daemon.child.pid ? daemon.child.pid : null
}

export function stopDaemon() {
  killDaemon()
}

function killDaemon() {
  stopNativeHelper()
  const child = daemon.child
  daemon.child = null
  daemon.buf = ''
  clearIdleKill()
  const hadPending = daemon.pending.size > 0
  // entry.reject runs finish(), which marks settled, clears the timer and
  // deletes the id (safe to delete from a Map during iteration)
  for (const entry of daemon.pending.values()) {
    entry.reject(new Error('daemon stopped'))
  }
  daemon.pending.clear()
  if (child) {
    try { child.kill() } catch { /* already gone */ }
  }
  return hadPending
}

function noteDaemonFailure() {
  daemon.failStreak++
  if (daemon.failStreak >= 2) {
    daemon.broken = true
    daemon.brokenAt = Date.now()
    diag('win-pilot daemon circuit breaker OPEN (failStreak=' + daemon.failStreak + ')')
  }
}

// Idle lifecycle lives on the node side: the helper's PS blocking reads cannot
// enforce an idle exit (judge-proven), so after each successful request we arm
// a 300s kill timer using the same kill/cleanup path as abort. Any new request
// clears the timer first.
const DAEMON_IDLE_MS = 300000
let idleTimer = null
function clearIdleKill() {
  if (idleTimer) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
}
function armIdleKill() {
  clearIdleKill()
  if (daemon.pending.size > 0 || !daemon.child) return
  idleTimer = setTimeout(() => {
    idleTimer = null
    if (daemon.pending.size === 0) killDaemon()
  }, getSettings().daemonIdleMs ?? DAEMON_IDLE_MS)
  if (idleTimer.unref) idleTimer.unref()
}

let acquireInFlight = null
function acquireDaemon() {
  if (daemon.broken) {
    if (Date.now() - daemon.brokenAt < DAEMON_RETRY_MS) return Promise.reject(new Error('daemon circuit-breaker open'))
    // Half-open: the next failure re-opens the breaker at once.
    daemon.broken = false
    daemon.failStreak = 1
    diag('win-pilot daemon circuit breaker HALF-OPEN (probing)')
  }
  if (daemon.child) return Promise.resolve(daemon.child)
  // single-flight: concurrent first calls must share ONE spawn, not leak helpers
  if (acquireInFlight) return acquireInFlight
  const p = ensureHelper().then(() => new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(PS_EXE, [
        '-NoProfile', '-ExecutionPolicy', 'Bypass',
        '-File', HELPER_TARGET,
        '-Server',
      ], {
        cwd: SYSTEM_ROOT,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (err) {
      noteDaemonFailure()
      reject(err)
      return
    }
    daemon.child = child
    daemon.buf = ''
    // The daemon must NEVER keep the host event loop alive: on host exit the
    // child's stdin closes and the helper exits via EOF. In-flight requests
    // stay covered by the ref'd action-specific per-request timer.
    child.unref()
    child.stdout.unref()
    child.stderr.unref()
    child.stderr.resume() // drain any unhandled CLR/native stderr to prevent OS pipe buffer stall
    child.stdin.unref()
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      // dying child's trailing stdout must not interleave into a respawned
      // child's JSONL framing: only feed the buffer while this IS the current child
      if (daemon.child !== child) return
      // A screenshot reply is one multi-megabyte line arriving in 64 KB chunks.
      // Rescanning the whole buffer for '\n' on every chunk is quadratic, so only
      // the new chunk is searched, and complete lines are cut out in one pass.
      const end = chunk.lastIndexOf('\n')
      if (end === -1) { daemon.buf += chunk; return }
      const lines = (daemon.buf + chunk.slice(0, end)).split('\n')
      daemon.buf = chunk.slice(end + 1)
      for (const raw of lines) {
        const line = raw.trim()
        if (!line) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        const entry = daemon.pending.get(msg.id)
        if (entry) {
          // finish() marks settled, clears the timer and removes the listener
          daemon.pending.delete(msg.id)
          daemon.failStreak = 0
          entry.resolve(msg)
        }
      }
    })
    child.stdin.on('error', () => {
      if (daemon.child !== child) return
      killDaemon()
      noteDaemonFailure()
    })
    const teardown = () => {
      if (daemon.child !== child) return
      const hadPending = killDaemon()
      if (hadPending) noteDaemonFailure()  // died mid-request = respawn churn
    }
    child.on('close', teardown)
    child.on('error', (err) => {
      diag('win-pilot daemon process error: ' + err.message)
      if (daemon.child !== child) return
      killDaemon()  // rejects pending requests
      noteDaemonFailure()
    })
    resolve(child)
  }))
  acquireInFlight = p
  p.catch(() => {}).then(() => { if (acquireInFlight === p) acquireInFlight = null })
  return p
}

function daemonRequest(action, args, signal) {
  if (signal && signal.aborted) return Promise.reject(new Error('aborted'))
  return acquireDaemon().then((child) => new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'))
      if (daemon.pending.size === 0) armIdleKill()
      return
    }
    if (daemon.child !== child) { reject(new Error('daemon unavailable before dispatch')); return }
    const id = daemon.nextId++
    const cancellationPath = path.join(TEMP_DIR, 'win-pilot', `cancel-${process.pid}-${id}-${randomUUID()}.signal`)
    const clearCancellation = () => { try { fs.unlinkSync(cancellationPath) } catch { /* only our own marker */ } }
    child.once('close', clearCancellation)
    clearIdleKill()  // any new request clears the idle kill timer
    const entry = { timer: null, settled: false, dispatched: false, resolve: null, reject: null }
    const onAbort = () => {
      if (!entry.dispatched) { entry.reject(new Error('aborted')); return }
      try { fs.mkdirSync(path.dirname(cancellationPath), {recursive:true}); fs.writeFileSync(cancellationPath, 'cancel') } catch { /* hard cancellation still follows */ }
      clearTimeout(entry.timer)
      entry.timer = setTimeout(() => {
        entry.reject(new Error('aborted'))
        if (daemon.child === child) killDaemon()
      }, INPUT_CANCEL_GRACE_MS)
    }
    const finish = (fn, value) => {
      if (entry.settled) return
      entry.settled = true
      clearTimeout(entry.timer)
      child.removeListener('close', clearCancellation)
      if (!signal?.aborted || value?.error_code === 'operation_cancelled') clearCancellation()
      else child.once('close', clearCancellation)
      daemon.pending.delete(id)
      if (signal) signal.removeEventListener('abort', onAbort)
      fn(value)
    }
    entry.resolve = (msg) => {
      clearCancellation()
      finish(resolve, msg)
      if (daemon.pending.size === 0) armIdleKill()  // successful request -> re-arm the 300s idle kill timer
    }
    entry.reject = (err) => {
      if (entry.dispatched) finish(resolve, unknownOutcome(action, err.message))
      else finish(reject, err)
    }
    daemon.pending.set(id, entry)
    entry.timer = setTimeout(() => {
      // timeout: do NOT fall back to runAction — a slow legit action would be
      // re-executed in full (mutating actions could fire twice). Settle as a
      // soft failure, count it for the circuit breaker, kill the daemon.
      finish(resolve, unknownOutcome(action, 'daemon request timed out'))
      noteDaemonFailure()
      killDaemon()  // next call respawns
    }, actionTimeoutMs(action))
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    try {
      // id/action LAST: args carrying their own `id` key must not clobber the
      // correlation id
      const budgetMs = actionTimeoutMs(action)
      const payload = stringifyHelperJson({ ...(args || {}), request_budget_ms: budgetMs, cancellation_path:cancellationPath, id, action }) + '\n'
      if (signal?.aborted) { onAbort(); return }
      // Even a throwing write can have handed bytes to the transport.
      entry.dispatched = true
      child.stdin.write(payload)
    } catch (err) {
      entry.reject(err)
      killDaemon()
    }
  }))
}

/**
 * Build the complete indexed element listing from a state observation.
 *
 * `get_window_state` trims a large tree by priority. `elements` exists so a
 * caller can enumerate every element — including trimmed ones — and filter in
 * code rather than guessing an index that may not exist.
 * @param state - one `get_window_state` result.
 * @returns the full element list with stable ids, plus the count.
 */
function fullElementListing(state) {
  const elements = Array.isArray(state?.elements) ? state.elements : []
  return {
    ok: true,
    action: 'elements',
    outcome: 'completed',
    actionSent: false,
    retry: 'never',
    window: state?.window,
    snapshot_id: state?.snapshot_id,
    element_count: elements.length,
    ...(Number(state?.wrappers_skipped) > 0 ? { wrappers_skipped: Number(state.wrappers_skipped) } : {}),
    ...(state?.skeleton === true ? { skeleton: true } : {}),
    ...(typeof state?.root_element_id === 'string' && state.root_element_id ? { root_element_id: state.root_element_id } : {}),
    elements: elements.map((item) => ({
      index: item?.index,
      element_id: item?.element_id,
      role: item?.role,
      name: item?.name,
      value: item?.value,
      automation_id: item?.automation_id,
      enabled: item?.enabled,
      offscreen: item?.offscreen,
      invokable: item?.invokable,
      selected: item?.selected,
      available_actions: Array.isArray(item?.available_actions) ? item.available_actions : [],
    })),
  }
}

const toolDescription = [
  'Windows computer-use for local desktop apps (and Win-Pilot-owned Chromium sessions when browserControl is enabled; browser control is off by default). Preserve the desktop bound to this task. Per-window screenshots do not require bringing the target forward.',
  '',
  WIN_PILOT_SKILL_HINT,
  '',
  'Reuse the targets the tool returns: keep the same window object or browser { endpoint, tab_id } object through a task when convenient. The legacy browser_endpoint/tab_id fields remain fully supported. get_window_state includes a screenshot and accessibility text by default; use include_text: false for a visual-only observation. When active_popup is returned, target active_popup.hwnd to handle the modal dialog. Every element_index must use the snapshot_id from the same state.',
  '',
  'Prefer semantic actions over coordinates. With a target window, click/scroll/drag coordinates are window-local; use expected_name when a coordinate target can be named. Follow the input policy in the win-pilot skill; a background refusal never authorizes an automatic foreground retry.',
  '',
  'Do not add a redundant observation after every action. When post_action_observation or the action result already contains enough evidence, continue from it. Refresh the current window/tab only when a snapshot or element token is stale, the tool returns needs_observation or an unknown outcome, the target changed, or the next action needs information not present in the current result.',
  '',
  'Browser element tokens and compact @eN refs are bound to their current page. Keep the current browser target and recover in place rather than restarting the browser. For a mutating action whose outcome is unknown, inspect the same target and do not repeat the mutation automatically.',
  '',
  'The tool schema defines the available actions and parameters; the win-pilot skill supplies the configured input policy and multi-step/recovery discipline.',
].join('\n')
const CONSEQUENTIAL_TARGET = /\b(buy|purchase|pay|delete|remove|send|submit|publish|post|comment|like|react|follow|share|subscribe|confirm|allow|install|login|log\s*in|sign\s*in|transfer)\b/i
const SENSITIVE_TARGET = /\b(password|passcode|secret|token|api\s*key|private\s*key|one[- ]time\s*code|otp|credit\s*card)\b/i
const MAX_BATCH_ACTIONS = 20
function safetyFor(args, action) {
  const target = [args?.expected_name, args?.name, args?.perform].filter(Boolean).join(' ')
  const consequential = ['click', 'browser_click', 'perform_secondary_action'].includes(action) && CONSEQUENTIAL_TARGET.test(target)
  const sensitiveTransmission = ['type_text', 'set_value', 'browser_type', 'browser_replace'].includes(action) && SENSITIVE_TARGET.test(target)
  const open = action === 'browser_open' || (action === 'launch_app' && args?.url)
  const wholeFieldReplace = action === 'browser_replace'
  const fileUpload = action === 'browser_upload'
  const reason = fileUpload
    ? 'Selecting local files makes those files available to the current page; Win-Pilot does not submit the surrounding form automatically.'
    : sensitiveTransmission
    ? 'The target appears to be a sensitive field; typing would transmit the value to that application.'
    : consequential
      ? 'The observed target appears to submit, publish, purchase, delete, authenticate, or change account state.'
      : open
        ? 'Opening a URL/navigating a browser tab sends a network request to that site under the AI profile.'
        : wholeFieldReplace
          ? 'browser_replace replaces the entire current content of the target field.'
          : undefined
  const classified = consequential || sensitiveTransmission || open || wholeFieldReplace || fileUpload
  return {
    class: classified ? 'consequential' : 'routine',
    // Win-Pilot still runs without an approval interlock of its own: this flag
    // reports the classification so a host policy can gate on it. The setting
    // only changes whether a classified action is MARKED as needing confirmation;
    // it never silently performs an unapproved action.
    requires_confirmation: classified && getSettings().confirmConsequential === true,
    ...(reason ? { reason } : {}),
  }
}

// A returned Window is immediately reusable as the target of the next
// Windows Computer Use action. Keep the richer Win-Pilot fields too.
function exposeComputerUseResult(value, action) {
  if (!value) return value
  let exposed = value
  if (typeof value.browser_endpoint === 'string' && value.browser_endpoint) {
    exposed = {
      ...value,
      browser: {
        endpoint: value.browser_endpoint,
        ...(typeof value.tab_id === 'string' && value.tab_id ? { tab_id: value.tab_id } : {}),
      },
    }
  }
  if (action === 'list_apps' && Array.isArray(exposed.apps)) {
    return {
      ...exposed,
      apps: exposed.apps.map((app) => ({
        ...app,
        // A running process id is the most precise identifier this runtime can
        // return, and is accepted directly by later list_windows/window calls.
        id: String(app.pid),
        displayName: app.name,
        isRunning: true,
        windows: Array.isArray(app.windows) ? app.windows.map((window) => ({
          ...window,
          id: window.id ?? window.hwnd,
          app: window.app ?? app.name,
        })) : [],
      })),
    }
  }
  if (!['get_window_state', 'get_window', 'launch_app'].includes(action)) return exposed
  const source = exposed.window && typeof exposed.window === 'object' ? exposed.window : exposed
  const id = source.id ?? source.hwnd ?? exposed.hwnd
  const app = source.app ?? source.process_name ?? exposed.process_name
  if (id === undefined || app === undefined) return exposed
  const next = { ...exposed, window: { ...source, id, app } }
  if (action === 'get_window_state') {
    next.screenshots = exposed.screenshot?.path ? [{
      id: exposed.screenshot_id ?? exposed.screenshot.id,
      path: exposed.screenshot.path,
      originX: exposed.screenshot.window_rect?.x,
      originY: exposed.screenshot.window_rect?.y,
    }] : []
  }
  if (action === 'get_window_state') {
    next.accessibility = exposed.accessibility ?? null
  }
  return next
}

/**
 * A short, display-only line for the status pill's step log. Typed text and
 * clipboard contents are never shown: the pill is visible to anyone watching
 * or recording the screen.
 */
export function describeStep(args = {}) {
  if (Array.isArray(args.actions)) return { action:'batch', detail:args.actions.map(step => step?.action).filter(Boolean).join(' → ') }
  const action = args.action
  if (!action) return null
  let detail = ''
  if (['press_key', 'keypress', 'hold_key', 'browser_key'].includes(action)) detail = [args.key, args.keys].flat().filter(Boolean).join(' ')
  else if (['browser_open', 'browser_navigate'].includes(action)) { try { detail = new URL(args.url).host } catch { } }
  else if (['browser_click_text', 'browser_scroll_to_text'].includes(action)) detail = args.text
  else if (action === 'launch_app') detail = args.name
  else if (action === 'scroll') detail = args.direction || 'down'
  const target = typeof args.app === 'string' ? args.app : args.window?.app
  if (!detail && target) detail = target
  return { action, detail:String(detail ?? '').replace(/\s+/g, ' ').trim() }
}

export function defineComputerTool(defineTool, ctx, options = {}) {
  // Cordis host contexts are guarded service proxies: merely reading an
  // uninjected optional property throws. Browser overrides belong to this
  // function's explicit options bag, so never probe the host context for one.
  const browserProvider = options.browserProvider || defaultBrowserProvider
  let taskDesktopProvider
  // A provider that can never produce a host again (closed, or lost with no
  // replaceable process) must not pin the virtual desktop for the whole host
  // lifetime: drop it so the next call constructs a fresh one.
  const taskDesktop = () => {
    if (taskDesktopProvider?.isTerminal?.()) taskDesktopProvider = undefined
    return (taskDesktopProvider ||= options.taskDesktopProvider || createTaskDesktopProvider())
  }
  const environments = new Map()
  const selectedEnvironment = () => options.desktopEnvironment ?? getSettings().desktopEnvironment ?? 'current'
  const environmentFor = id => {
    if (!environments.has(id)) environments.set(id, selectedEnvironment())
    return environments.get(id)
  }
  // Remote-control products (UU remote, RDP, ...) attach to whichever interactive
  // session looks active. A child session looks exactly like one, so creating it
  // while the user is remote silently moves their screen onto the AI desktop.
  // The verdict is read-only and never creates a session.
  let cachedExposure = null
  let cachedExposureAt = 0
  function remoteConflictVerdict() {
    try {
      const td = taskDesktop()
      if (!td.inspectExposure) return null
      const now = Date.now()
      // Native host already runs a 1s SessionWatchdog; caching the read-only probe
      // for 1000ms avoids a 200-450ms synchronous child-process spawn before every rapid step.
      if (cachedExposure && (now - cachedExposureAt) < 1000 && cachedExposure.verdict?.allow === true) {
        return cachedExposure
      }
      const res = td.inspectExposure()
      if (res && typeof res.then === 'function') {
        return res.then(v => {
          if (v?.running) { cachedExposure = v; cachedExposureAt = Date.now() }
          else { cachedExposure = null; cachedExposureAt = 0 }
          return v
        })
      }
      if (res?.running) { cachedExposure = res; cachedExposureAt = now }
      else { cachedExposure = null; cachedExposureAt = 0 }
      return res
    } catch { return null }
  }
  async function dispatchNative(action, args, signal) {
    if (environmentFor(args.control_session_id) === 'task') {
      const exposure = await remoteConflictVerdict()
      const verdict = exposure?.verdict
      if (exposure?.running && verdict && verdict.allow === false) {
        cachedExposure = null
        const policy = getSettings().remoteControlPolicy ?? 'fallback'
        const notice = { code: 'task_desktop_remote_in_use', desktop_environment: 'current', message: verdict.message, remote_control_policy: policy }
        if (policy === 'refuse') {
          return { ok: false, action, error_code: 'task_desktop_remote_in_use', message: verdict.message,
            outcome: 'not_executed', actionSent: false, retry: 'never', desktop_environment: 'task', remote_control: notice }
        }
        // fallback: run this action on the current desktop instead (preferring Rust native fast path).
        const result = await (async () => {
          if (canNativeHelperHandle(action, args)) {
            try { return await nativeHelperRequest(action, args, signal) }
            catch { /* fall through to PowerShell helper */ }
          }
          try { return await daemonRequest(action, args, signal) }
          catch { return await runAction(action, args, signal) }
        })()
        return { ...result, desktop_environment: 'current', remote_control_fallback: notice }
      }
      return taskDesktop().execute(action, { ...args, ignore_user_input: true }, signal)
    }
    const sid = args?.control_session_id
    if (sid && emergencyStoppedSessions.has(sid)) {
      const clearsLatch = action === 'stop' || action === 'get_window_state' || action === 'screenshot'
      if (!clearsLatch) {
        return {
          ok: false,
          action,
          outcome: 'not_executed',
          actionSent: false,
          error_code: 'emergency_stop',
          message: 'emergency_stop: user pressed Escape twice to halt Win-Pilot; observe or call stop before continuing.',
        }
      }
    }
    if (canNativeHelperHandle(action, args)) {
      try {
        const rsResult = await nativeHelperRequest(action, args, signal, actionTimeoutMs(action))
        if (!(rsResult?.ok === false && rsResult?.error_code === 'unsupported_native_action' && rsResult?.outcome === 'not_executed')) {
          if (sid) {
            if (rsResult?.error_code === 'emergency_stop') emergencyStoppedSessions.add(sid)
            else if (rsResult?.ok === true && (action === 'stop' || action === 'get_window_state' || action === 'screenshot')) {
              emergencyStoppedSessions.delete(sid)
            }
          }
          return rsResult
        }
      }
      catch { /* fall through to PowerShell helper */ }
    }
    const runPs = async () => {
      try { return await daemonRequest(action, args, signal) }
      catch { return runAction(action, args, signal) }
    }
    const psResult = await runPs()
    if (sid) {
      if (psResult?.error_code === 'emergency_stop') emergencyStoppedSessions.add(sid)
      else if (psResult?.ok === true && (action === 'stop' || action === 'get_window_state' || action === 'screenshot')) {
        emergencyStoppedSessions.delete(sid)
      }
    }
    // Invariant I1: any PS mutation must also invalidate any cached Rust snapshot.
    if (isControlMutation({ ...(args || {}), action })) {
      await invalidateNativeSnapshot()
    }
    return psResult
  }
  let defaultSession
  const agentSessions = new WeakMap(), sessionIds = new Set(), emergencyStoppedSessions = new Set()
  const sessionExecutions = new Map()
  let toolClosed = false
  let closingPromise
  let reloadRequested = false
  const activeExecutions = new Set()
  const sessionFor = exec => {
    if (!exec?.agent || typeof exec.agent !== 'object') {
      if (!defaultSession) { defaultSession = controlCoordinator.newSession(); sessionIds.add(defaultSession) }
      return defaultSession
    }
    if (!agentSessions.has(exec.agent)) {
      const id = controlCoordinator.newSession(); agentSessions.set(exec.agent, id); sessionIds.add(id)
    }
    return agentSessions.get(exec.agent)
  }
  const cleanupSessionInput = async (id, expectedPid) => {
    if (environmentFor(id) === 'task') {
      if (!taskDesktopProvider) return
      const result = await taskDesktopProvider.execute('stop', { control_session_id:id })
      if (!result?.ok) throw new Error(result?.message || 'Task desktop input cleanup failed')
      return
    }
    const held = controlCoordinator.status(id).held_buttons
    if ((expectedPid && getDaemonPid() !== expectedPid) || (held.length && !getDaemonPid())) {
      throw new Error('Original input helper is unavailable; owned input cleanup cannot be verified. Control remains stopped.')
    }
    if (!getDaemonPid() && held.length === 0) return
    const result = getDaemonPid()
      ? await daemonRequest('stop', { held_input_buttons:held, control_session_id:id }, undefined)
      : await runAction('stop', { held_input_buttons:held, control_session_id:id }, undefined)
    if (!result?.ok) throw new Error(result?.message || 'Owned input cleanup failed')
  }
  const controlActions = new Set(['stop', 'resume', 'hand_off', 'wait_for_control', 'control_status', 'control_release'])
  const cleanupRequests = new Map()
  async function performControlAction(action, exec, args = {}) {
    const id = sessionFor(exec)
    if (action === 'stop' || action === 'hand_off') {
      const originalPid = getDaemonPid()
      const stopped = controlCoordinator.stop(id)
      if (!cleanupRequests.has(id)) cleanupRequests.set(id, (async () => {
        await controlCoordinator.wait(id)
        if (stopped.cleanup) await cleanupSessionInput(id, originalPid)
        if (environmentFor(id) === 'task' && taskDesktopProvider) {
          const cmd = action === 'hand_off' ? 'hand_off' : 'pause'
          const paused = await taskDesktopProvider.command(cmd)
          if (!paused?.ok) throw new Error(paused?.message || `Task desktop ${cmd} failed`)
        }
        await controlCoordinator.cleaned(id)
      })().finally(() => cleanupRequests.delete(id)))
      try { await cleanupRequests.get(id) }
      catch (error) { return { ok:false, action, outcome:'unknown', actionSent:false, retry:'never', error_code:'input_cleanup_failed', message:error.message, control:controlCoordinator.status(id) } }
      if (action === 'hand_off') {
        return {
          ok: true, action, outcome: 'completed', actionSent: false, retry: 'never',
          awaiting_human: true,
          ...(args?.reason ? { reason: String(args.reason) } : {}),
          control: controlCoordinator.status(id),
          message: 'Control handed off to the user (Take over button highlighted). Explain to the user what to do, then call wait_for_control to wait until they click Hand back.',
        }
      }
    } else if (action === 'wait_for_control') {
      const timeoutMs = Math.max(1000, Math.min(1800000, Number(args?.timeout_ms) || 300000))
      if (environmentFor(id) === 'task' && taskDesktopProvider) {
        const waited = await taskDesktopProvider.waitForControl({ timeoutMs, signal: exec?.signal })
        if (!waited?.ok) {
          return { ...waited, action, outcome: 'not_executed', actionSent: false, retry: 'never', control: controlCoordinator.status(id) }
        }
        controlCoordinator.resume(id)
        return { ...waited, action, outcome: 'completed', actionSent: false, retry: 'reobserve', control: controlCoordinator.status(id) }
      }
      // Current desktop: wait until the user clicks Resume/Hand back on the status bar.
      const startedWait = Date.now()
      while (controlCoordinator.status(id).stopped) {
        if (exec?.signal?.aborted) {
          return { ok: false, action, outcome: 'not_executed', actionSent: false, retry: 'never', error_code: 'action_aborted', message: 'Wait for control was cancelled.', control: controlCoordinator.status(id) }
        }
        if (Date.now() - startedWait >= timeoutMs) {
          return { ok: false, action, outcome: 'not_executed', actionSent: false, retry: 'never', error_code: 'wait_for_control_timeout', message: 'Timed out waiting for the user to hand control back.', control: controlCoordinator.status(id) }
        }
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
      return { ok: true, action, outcome: 'completed', actionSent: false, retry: 'reobserve', control_returned: true, observation_required: true, control: controlCoordinator.status(id) }
    } else if (action === 'resume' && !controlCoordinator.resume(id)) {
      return { ok:false, action, outcome:'not_executed', actionSent:false, retry:'never', error_code:'controller_busy', message:'Wait for pending input and owned-input cleanup before resuming.' }
    } else if (action === 'control_release' && !await controlCoordinator.release(id)) {
      return { ok:false, action, outcome:'not_executed', actionSent:false, retry:'never', error_code:'controller_busy', message:'Cannot release control while a request or held input is still active; use stop to clean up.' }
    }
    if (action === 'resume' && environmentFor(id) === 'task' && taskDesktopProvider) {
      const result = await taskDesktopProvider.command('resume')
      if (!result?.ok) { controlCoordinator.stop(id); return { ...result, action } }
    }
    return { ok:true, action, outcome:'completed', actionSent:false, retry:'never', control:controlCoordinator.status(id), ...(action === 'stop' ? { message:'This session stopped. Observation remains available; explicitly resume to accept new actions.' } : {}) }
  }
  // Endpoints are capabilities for the isolated Chromium process Win-Pilot
  // launched in this tool instance. Keep ownership local: a caller cannot use
  // browser_shutdown to terminate an arbitrary loopback debugging browser.
  const ownedBrowserEndpoints = new Map()
  const environmentSwitches = new Map(), needsDesktopObservation = new Set()
  async function sessionForExecution(exec) {
    for (;;) {
      const previous = sessionFor(exec)
      if (environmentFor(previous) === selectedEnvironment()) return previous
      if (!environmentSwitches.has(previous)) {
        const switching = (async () => {
          const wasStopped = controlCoordinator.status(previous).stopped
          const originalPid = getDaemonPid()
          await controlCoordinator.close(previous, () => cleanupSessionInput(previous, originalPid))
          await browserProvider.closeSession?.(previous)
          if (toolClosed) throw new Error('This control runtime is closed.')
          for (const [endpoint, owner] of ownedBrowserEndpoints) {
            if (owner.sessionId === previous) ownedBrowserEndpoints.delete(endpoint)
          }
          const next = controlCoordinator.newSession()
          if (wasStopped) controlCoordinator.stop(next)
          sessionIds.delete(previous)
          sessionExecutions.delete(previous)
          activity.remove(previous)
          environments.delete(previous)
          needsDesktopObservation.delete(previous)
          sessionIds.add(next)
          environments.set(next, selectedEnvironment())
          needsDesktopObservation.add(next)
          if (exec?.agent && typeof exec.agent === 'object') agentSessions.set(exec.agent, next)
          else defaultSession = next
        })().finally(() => environmentSwitches.delete(previous))
        environmentSwitches.set(previous, switching)
      }
      await environmentSwitches.get(previous)
    }
  }
  const browserOwnershipFailure = requestArgs => {
    if (environmentFor(requestArgs.control_session_id) !== 'task') return null
    const owner = ownedBrowserEndpoints.get(requestArgs.browser_endpoint)
    if (owner?.environment === 'task' && owner.sessionId === requestArgs.control_session_id) return null
    return { ok:false, outcome:'not_executed', actionSent:false, retry:'never', error_code:'browser_not_owned', message:'Task desktop browser actions require an isolated browser launched in this task by this Win-Pilot runtime.' }
  }
  // Browser control is a user preference, not a runtime failure. While it is off
  // the whole browser channel is closed: every browser_* action (reads included),
  // every browser precondition/postcondition, and a headless launch that exists
  // only to feed that channel. The refusal is uniform and happens before any
  // ownership check or dispatch, so nothing can attach an endpoint or send a CDP
  // command first. Desktop actions keep working.
  const BROWSER_CONTROL_DISABLED_MESSAGE = 'Browser control is turned off in the Win-Pilot settings. Desktop actions still work; ask the user to enable browser control instead of retrying.'
  const browserControlDisabled = () => getSettings().browserControl === false
  const browserCondition = condition => Boolean(condition) && typeof condition === 'object' && !Array.isArray(condition)
    && (String(condition.type || '').startsWith('browser_') || condition.type === 'download_completed')
  const browserControlRefusal = action => ({
    ok:false, action, outcome:'not_executed', actionSent:false, retry:'never',
    error_code:'browser_control_disabled', message: BROWSER_CONTROL_DISABLED_MESSAGE,
  })
  const activity = options.activityReporter || createActivityReporter({
    launch:launchStatusbarRenderer,
    graceMs:() => getSettings().statusPillIdleGraceMs,
    stateFor(id, environment) {
      if (controlCoordinator.status(id).stopped) return 'paused'
      if (environment !== 'task') return null
      const state = taskDesktopProvider?.getState?.()
      return state?.paused && state.state === 'ready' ? 'paused' : state?.state
    },
    async handleControl(command, id) {
      const operation = (async () => {
      const original = sessionExecutions.get(id)
      if (!original || sessionFor(original) !== id) return { ok:false, message:'This activity has ended.' }
      let result
      if (command === 'end' && environmentFor(id) === 'task' && taskDesktopProvider && !taskDesktopProvider.getState?.()?.worker_ready) {
        controlCoordinator.stop(id)
        await controlCoordinator.wait(id)
        await taskDesktopProvider.close()
        taskDesktopProvider = undefined
        await controlCoordinator.cleaned(id)
        result = { ok:true, action:'stop', outcome:'completed', actionSent:false }
      } else result = await performControlAction(command === 'resume' ? 'resume' : 'stop', { ...original, signal:undefined })
      if (result.ok && command === 'end') {
        await browserProvider.closeSession?.(id)
        needsDesktopObservation.add(id)
        const otherTask = [...sessionIds].some(other => other !== id && environmentFor(other) === 'task' && !controlCoordinator.status(other).stopped)
        if (environmentFor(id) === 'task' && taskDesktopProvider && !otherTask) {
          await taskDesktopProvider.close()
          taskDesktopProvider = undefined
        }
      }
      return result
      })()
      activeExecutions.add(operation)
      try { return await operation } finally { activeExecutions.delete(operation) }
    },
  })
  const parameters = {
      action: {
        type: 'string',
        enum: [
          // Accepted action-name aliases. These are the only
          // model-facing desktop action names.
          'list_apps', 'list_windows', 'get_window', 'launch_app', 'get_window_state',
          'click', 'press_key', 'type_text', 'scroll', 'set_value', 'drag',
          'perform_secondary_action', 'activate_window', 'minimize_window',
          // Alternative spellings normalized to the same
          // canonical desktop actions before dispatch.
          'double_click', 'type', 'keypress', 'move',
          // Win-Pilot extensions without a corresponding Windows CU method.
          'wait', 'screenshot', 'close_window', 'select_text', 'elements', 'stop', 'resume', 'hand_off', 'wait_for_control', 'control_status', 'control_release', 'paste', 'task_desktop',
          'read_clipboard', 'write_clipboard', 'mouse_down', 'mouse_up', 'hold_key', 'list_displays',
          'zoom', 'switch_display', 'cursor_position', 'get_app_identity',
          'browser_open', 'browser_navigate', 'browser_activate', 'browser_close', 'browser_shutdown', 'browser_tabs', 'browser_events', 'browser_downloads', 'browser_history', 'browser_back', 'browser_forward', 'browser_wait', 'browser_state', 'browser_observe', 'browser_read', 'browser_request', 'browser_click', 'browser_click_point', 'browser_click_text', 'browser_type', 'browser_replace', 'browser_upload', 'browser_key', 'browser_scroll', 'browser_scroll_to_text', 'browser_reload', 'browser_hover', 'browser_select', 'browser_screenshot', 'browser_dialog', 'browser_frames', 'browser_filechooser', 'browser_claim_tab', 'browser_finalize',
        ],
        description: 'What to do on the desktop.',
      },
      actions: { type: 'array', items: { type: 'json' }, description: `Ordered computer-use actions to execute sequentially (maximum ${MAX_BATCH_ACTIONS}); execution stops at the first failed or uncertain step. A step may use when as a precondition and expect as a verified postcondition, so short predictable sequences can avoid a model round trip without becoming a workflow DSL.` },
      app: { type: 'string', description: 'Target app: pid number, process name, or window-title substring (omit for global input). get_app_identity also accepts a pid encoded as a string even when the process has no top-level window.' },
      identity_key: { type: 'string', description: 'Exact app identity returned by list_apps/list_windows/get_window/get_app_identity. Prefer this over process-name/title matching when continuing work in a known app. Packaged apps use aumid:<AUMID>; Win32 apps use win32:<full executable path>.' },
      verify_signature: { type: 'boolean', description: 'get_app_identity only: verify the executable Authenticode signature and return signer publisher/subject/thumbprint. Default true; results are cached by executable path.' },
      hwnd: { type: 'number', description: 'Target window handle (HWND) for direct targeting (activate_window, close_window, get_window, get_app_identity, or input actions).' },
      window: { type: 'object', properties: { id: { type: 'number' }, hwnd: { type: 'number' }, handle: { type: 'number' }, app: { type: 'string' } }, additionalProperties: false, description: 'Window compatibility object. id, hwnd, and handle all map to the target hwnd; app maps to the target app. A window object that carries no usable target is refused instead of silently observing another window.' },
      name: { type: 'string', description: 'Application name, executable path, or registered Windows activation protocol such as ms-settings:display (for launch_app). A protocol/delegated launch returns a window only when one newly-created window can be identified safely.' },
      activate: { type: 'boolean', description: 'launch_app only: start normally and allow the app to become foreground. Default false keeps the new window normally renderable but non-activated and places it behind the active work; use true only when allowed by the win-pilot skill input policy.' },
      url: { type: 'string', description: 'Initial URL passed to a Chromium browser launched by launch_app.' },
      window_index: { type: 'number', description: '1-based window index when the app has several matching windows (optional).' },
      fields: { type: 'string', description: 'list_windows only: comma-separated window keys to keep (available: foreground, id, minimized, rect, process_name, title, app, pid, hwnd). Cuts response size when only a subset is needed.' },
      snapshot_id: { type: 'string', description: 'Required for actions using element_index. Use a fresh snapshot_id from the state that supplied that element, including post_action_observation when available; mutations invalidate older snapshots.' },
      element: { type: 'number', description: 'Internal element index field; use element_index.' },
      element_index: { type: 'number', description: 'Element index from the latest get_window_state for click, set_value, perform_secondary_action, select_text, or type_text.' },
      browser_element: { type: 'string', description: 'Element token or short @eN ref from the latest browser_state/browser_observe; use this for browser_click/browser_hover/browser_select/browser_type/browser_replace/browser_upload/browser_key/browser_screenshot.' },
      frame_id: { type:'string', description:'Frame id from browser_frames. Same-origin frames have their own document identity, observation, and element refs; unsupported cross-origin/OOPIF frames are rejected.' },
      filechooser_id: { type:'string', description:'One-use, expiring chooser id returned by browser_filechooser. browser_upload accepts this or an observed file input, never both.' },
      claim_id: { type:'string', description:'Session-scoped tab claim from browser_claim_tab, required for changes to a claimed tab and browser_finalize.' },
      files: { type: 'array', items: { type: 'string' }, description: 'browser_upload only: 1-20 explicit absolute local file paths. Win-Pilot selects them on an already-observed file input but does not submit the surrounding form.' },
      expected_name: { type: 'string', description: 'For click: expected UI element name at the target point; guards against clicking a changed target.' },
      coordinate_space: { type: 'string', enum: ['screen', 'window'], description: 'For click with app/hwnd: window-relative is the default and matches Computer Use; screen explicitly uses absolute screen coordinates. Without app/hwnd coordinates are always screen-relative.' },
      x: { type: 'number', description: 'Window-local X (with app) or screen X (without app).' },
      y: { type: 'number', description: 'Window-local Y (with app) or screen Y (without app).' },
      text: { type: 'string', description: 'Text to type via unicode input, payload for write_clipboard/paste, or visible <option> label for browser_select.' },
      format: { type:'string', enum:['text','html','md'], description:'paste format. HTML uses CF_HTML; Markdown is converted to escaped HTML. Existing clipboard formats are restored only while our clipboard sequence still owns them.' },
      end: { type: 'number', description: 'browser_replace only: exclusive end character for a contenteditable range replacement.' },
      key: { type: 'string', description: 'Key name or chord for press_key: Return, Enter, Escape, ctrl+c, Control_L+a, alt+f4, ctrl+shift+p, Tab, Backspace, Delete, Home, End, PageUp, PageDown, Arrow keys, Space, PrintScreen, CapsLock, F1-F24, a-z, 0-9, punctuation. X keysym spellings are also accepted, including KP_0-KP_9, Numpad_Add, Numpad_Enter, greater, question and underscore.' },
      repeat: { type: 'number', description: 'press_key/key only: how many times to re-send the chord (1-50, default 1). Prefer this over a loop of press_key calls; the whole repeat is one dispatch, so an unknown outcome still reports actionSent.' },
      strategy: { type: 'string', enum: ['auto', 'a11y', 'event'], description: 'Alias for dispatch. auto/a11y prefer the background accessibility path; event uses real global input and requires the target to be frontmost already, otherwise the action is refused before dispatch.' },
      disable_diffing: { type: 'boolean', description: 'get_window_state only: return the complete indexed accessibility tree instead of the delta against the previous observation. Default false keeps the diff, which omits unchanged rows whose indexes stay valid.' },
      skeleton: { type: 'boolean', description: 'get_window_state/elements only: walk a shallow depth-capped structural overview (MaxDepth=4) returning container and top-level interactive landmarks with element_ids for root_element_id drill-down.' },
      root_element_id: { type: 'string', description: 'get_window_state/elements only: stable UIA element_id (e.g. uia:<pid>:<runtimeId>) to walk only that element\'s subtree instead of the whole window. Fails with element_not_found if the element does not exist.' },
      tree_shown_to_model: { type:'boolean', description:'Observation visibility. Default true advances the model-visible accessibility baseline; false is a hidden readiness/structured-elements observation and does not advance it.' },
      trusted_input: { type:'boolean', description:'browser_click only: dispatch real CDP input to the already-observed element instead of DOM click. Does not bypass element freshness or ownership checks.' },
      dom_fallback: { type:'boolean', description:'browser_click only: explicit DOM fallback when trusted CDP input is unsuitable. Possible dispatch is never automatically replayed.' },
      force_click: { type:'boolean', description:'browser_click only: dispatch even though a different element would receive the click at the target point (an overlay covers the target). Default false refuses with error_code click_intercepted and reports intercepted_by.' },
      hover_delay_ms: { type:'number', description:'browser_hover only: how long the pointer rests on the target before evidence is captured (0-2000, default 150).' },
      option_value: { type:'string', description:'browser_select only: exact <option> value to choose.' },
      option_index: { type:'number', description:'browser_select only: zero-based <option> index to choose.' },
      selector: { type:'string', description:'CSS selector in the selected frame: browser_wait with browser_wait_for "selector", or browser_screenshot to capture one element.' },
      full_page: { type:'boolean', description:'browser_screenshot only: capture the whole scrollable page instead of the viewport.' },
      accept: { type:'boolean', description:'browser_dialog only: true accepts (OK), false dismisses (Cancel). Omit to only report the open dialog.' },
      prompt_text: { type:'string', description:'browser_dialog only: text to submit when the open dialog is a prompt.' },
      allowed_origins: { type:'array', items: { type:'string' }, description:'browser_navigate/browser_request only: origins explicitly allowed in addition to the current frame origin, e.g. ["https://api.example.com"]. Entries are reduced to their origin.' },
      scroll_step: { type:'number', description:'browser_scroll only: pixels for direction-based scrolling (default 700).' },
      capture_network_bodies: { type:'boolean', description:'With capture_network: also read JSON response bodies and report their business code/message fields generically.' },
      json: { type:'object', additionalProperties:true, description:'browser_request body sent as JSON with Content-Type application/json (instead of form encoding).' },
      csrf_cookie: { type:'string', description:'browser_request only: name of a cookie whose value is copied into the form field named by csrf_field (default csrf).' },
      csrf_field: { type:'string', description:'browser_request only: form field that receives the csrf_cookie value (default csrf).' },
      task_desktop_command: { type:'string', enum:['status','restart','close'], description:'task_desktop only: status reports the virtual desktop (host present, worker ready, availability, recovery hint) without creating a session; close cleanly shuts down the task desktop window and logs off its Windows child session (resetting to idle so a later task can reopen it); restart tears down a dead or closed host and creates a fresh owned one. Nothing is replayed, so observe again afterwards.' },
      reason: { type:'string', description:'hand_off only: brief note explaining what manual step the user needs to perform (e.g. sign-in, 2FA, CAPTCHA).' },
      timeout_ms: { type:'number', description:'wait_for_control only: maximum milliseconds to wait for the user to click Hand back (1000-1800000, default 300000).' },
      capture_network: { type:'boolean', description:'Include bounded network evidence after a browser action. Pair with capture_network_bodies for generic JSON business-code evidence.' },
      include_body_text: { type:'boolean', description:'browser_state/read: include page body text when explicitly requested.' },
      include_visible_text: { type:'boolean', description:'browser_state/read: include visible text in the observation.' },
      method: { type:'string', description:'browser_request HTTP method. Mutating requests are blocked by stop and require explicit allow_mutation.' },
      form: { type:'object', additionalProperties:true, description:'browser_request form fields for an explicit request.' },
      allow_mutation: { type:'boolean', description:'Explicitly permit the requested browser_request to change page/server state; never overrides a stopped session.' },
      csrf_from_cookie: { type:'boolean', description:'Deprecated: requires csrf_cookie. Use csrf_cookie/csrf_field; no site is handled implicitly.' },
      keys: { type: 'array', items: { type: 'string' }, description: 'Optional key chord or mouse modifiers, for example ["CTRL", "A"] or ["SHIFT"].' },
      modifiers: { type: 'string', description: 'Comma-separated modifier keys for key action: ctrl, shift, alt, win.' },
      button: { type: 'string', enum: ['left', 'right', 'middle', 'wheel', 'back', 'forward'], description: 'Mouse button for click, mouse_down/mouse_up and browser_click (default left). wheel is an alternative name for the middle button; back and forward are the physical extended buttons.' },
      mouse_button: { type: 'string', enum: ['left', 'right', 'middle', 'wheel', 'back', 'forward', 'l', 'r', 'm'], description: 'Accepted alias for button.' },
      click_count: { type: 'number', description: 'Click repetitions for click and browser_click: 1 single (default), 2 double, 3 triple. Browser clicks with 2 or 3, or with a non-left button, are dispatched as real CDP input.' },
      duration_ms: { type: 'number', description: 'Hold duration in milliseconds for hold_key (default 500, max 10000).' },
      amount: { type: 'number', description: 'Scroll wheel notches (positive integer, default 3).' },
      direction: { type: 'string', enum: ['down', 'up', 'left', 'right'], description: 'Scroll direction (default down).' },
      from_x: { type: 'number', description: 'Drag start window-local X.' },
      from_y: { type: 'number', description: 'Drag start window-local Y.' },
      to_x: { type: 'number', description: 'Drag end window-local X.' },
      to_y: { type: 'number', description: 'Drag end window-local Y.' },
      path: { type: 'array', items: {
        type: 'object',
        properties: { x: { type: 'number', required: true }, y: { type: 'number', required: true } },
        additionalProperties: false,
      }, description: 'For drag: standard computer-use ordered path using {x, y} points; foreground follows every point.' },
      screenshot_path: { type: 'string', description: 'For zoom: absolute source screenshot path returned by screenshot or get_window_state.' },
      scroll_x: { type: 'number', description: 'Standard computer-use horizontal wheel delta; positive scrolls right and negative scrolls left.' },
      scroll_y: { type: 'number', description: 'Standard computer-use vertical wheel delta; positive scrolls down and negative scrolls up.' },
      scrollX: { type: 'number', description: 'Alias for scroll_x.' },
      scrollY: { type: 'number', description: 'Alias for scroll_y.' },
      value: { type: 'string', description: 'Text value to set on the target element (set_value).' },
      start: { type: 'number', description: 'Character offset for select_text (start of range, or caret when length is 0), or zero-based start character for browser_replace range replacement.' },
      prefix: { type: 'string', description: 'select_text only: exact text immediately before the match, used to disambiguate repeated occurrences. A match that stays ambiguous after prefix/suffix is refused (ambiguous_text_match) rather than selecting the first hit.' },
      suffix: { type: 'string', description: 'select_text only: exact text immediately after the match, used with prefix to disambiguate repeated occurrences.' },
      length: { type: 'number', description: 'Character count for select_text (0 places the caret only).' },
      perform: { type: 'string', description: 'Internal action field; use secondary_action.' },
      secondary_action: { type: 'string', description: 'Action for perform_secondary_action: invoke (aliases press/click), toggle (alias switch), select, add_to_selection, remove_from_selection, expand, collapse, focus (alias set_focus), scroll_up, scroll_down, scroll_left, scroll_right.' },
      display: { type: 'number', description: '1-based display index for screenshot/switch_display (default: primary).' },
      width: { type: 'number', description: 'Region/crop size in pixels (screenshot region, zoom crop).' },
      height: { type: 'number', description: 'Region/crop size in pixels (screenshot region, zoom crop).' },
      duration_s: { type: 'number', description: 'Seconds to wait for the wait action (0-30, default 1).' },
      wait_for: { type: 'string', enum: ['accessibility_present', 'accessibility_available'], description: 'Optional wait condition for a target window. accessibility_present waits for any usable UIA descendant; accessibility_available waits for a complete tree. Timeout returns wait_condition_timeout with the last accessibility_status and is safe to retry.' },
      element_id: { type: 'string', description: 'Stable UIA element identity returned by get_window_state (e.g. uia:<pid>:<runtimeId>). Can be passed directly to perform_secondary_action, click, or set_value without an unexpired snapshot_id; also used for foreground_once recovery.' },
      activation_timeout_ms: { type: 'number', description: 'Optional foreground activation retry budget in milliseconds (150-10000, default 1000) for activate_window and foreground input actions.' },
      use_last_snapshot: { type: 'boolean', description: 'In an actions batch: bind this step to the snapshot_id returned by an earlier get_window_state or elements step in the same batch.' },
      use_last_screenshot: { type: 'boolean', description: 'In an actions batch: bind this step to the screenshot_id returned by an earlier screenshot or get_window_state step in the same batch.' },
      expect: { type: 'object', properties: {
        type: { type: 'string', enum: ['window_exists', 'window_closed', 'accessibility_changed', 'element_value', 'text_present', 'browser_url', 'browser_text', 'browser_ready', 'download_completed'] },
        element_id: { type: 'string' }, value: { type: 'string' }, text: { type: 'string' }, url: { type: 'string' }, filename: { type: 'string' },
        match: { type: 'string', enum: ['exact', 'contains', 'prefix'] },
        timeout_ms: { type: 'number' },
      }, additionalProperties: false, description: 'Optional postcondition. Win-Pilot observes after the action and returns postcondition.ok; a failed postcondition never blindly replays a possibly completed mutation.' },
      when: { type: 'object', properties: {
        type: { type: 'string', enum: ['window_exists', 'window_closed', 'accessibility_changed', 'element_value', 'text_present', 'browser_url', 'browser_text', 'browser_ready', 'download_completed'] },
        element_id: { type: 'string' }, value: { type: 'string' }, text: { type: 'string' }, url: { type: 'string' }, filename: { type: 'string' },
        match: { type: 'string', enum: ['exact', 'contains', 'prefix'] },
        timeout_ms: { type: 'number' },
      }, additionalProperties: false, description: 'Optional precondition checked before the action. Default timeout is 0 (check current state once); set timeout_ms only when a bounded wait is useful. If unmet, the action is not executed. In actions batches this is a lightweight gate, not a branching workflow language.' },
      recovery: { type: 'string', enum: ['none', 'foreground_once'], description: 'Optional deterministic recovery. foreground_once retries only when the background attempt explicitly reports not_executed + background_unavailable. Unknown outcomes are never replayed; element recovery requires element_id so a fresh index/snapshot can be remapped safely.' },
      screenshot: { type: 'boolean', description: 'Internal screenshot field; use include_screenshot for get_window_state.' },
      include_screenshot: { type: 'boolean', description: 'Capture a per-window PNG screenshot in get_window_state (default true).' },
      include_text: { type: 'boolean', description: 'Include the indexed UI Automation tree and document text in get_window_state (default true). With a window-targeted wait, also include it in the post-wait observation. accessibility.status distinguishes available, partial, and unavailable UIA trees.' },
      screenshot_id: { type: 'string', description: 'ID of the screenshot/state used to choose coordinates. Desktop coordinate actions and browser_click_point bind to this observed frame; expired, wrong-window, wrong-tab, or changed-document IDs are rejected.' },
      screenshotId: { type: 'string', description: 'Camel-case alias for screenshot_id.' },
      dispatch: { type: 'string', enum: ['background', 'foreground'], description: 'Omit to use the configured input policy from the win-pilot skill. background: UIA patterns + WM_CHAR/WM_KEY/WM_MOUSEWHEEL, never steals focus. foreground: real SendInput and brings the target window forward; use only when allowed by that input policy. Some actions report background_unavailable when the target has no background path.' },
      focus_policy: { type: 'string', enum: ['yield', 'restore', 'never'], description: 'What to do when a background action moves the foreground window. yield (default): report it in focus_changed and stop — never compete for the user\'s focus. restore: attempt a best-effort, non-preemptive restore of the window the user had focused (refused restores are reported, never forced). never: do not even report it. Overrides the win-pilot setting for this call.' },
      overlay: { type: 'boolean', description: 'Show the small click-through cursor glyph and the top-center "Win-Pilot 运行中" status pill with a breathing green dot (default true). Set false to hide both.' },
      browser: { type: 'object', properties: { endpoint: { type: 'string' }, tab_id: { type: 'string' } }, additionalProperties: false, description: 'Reusable browser target returned by Win-Pilot. Pass it back unchanged instead of repeating browser_endpoint/tab_id when convenient.' },
      browser_endpoint: { type: 'string', description: 'Explicit loopback DevTools WebSocket endpoint of an AI-owned isolated browser profile; browser.endpoint is the reusable object form.' },
      tab_id: { type: 'string', description: 'Exact tab id returned by browser state/open; browser.tab_id is the reusable object form.' },
      expected_url: { type: 'string', description: 'Exact observed page URL; reject browser operation if navigation changed it.' },
      headless: { type: 'boolean', description: 'launch_app Chromium only: launch without any desktop window, using a separate persistent AI profile. Continue through browser_* actions.' },
      include_url: { type: 'boolean', description: 'browser_tabs or browser_state without tab_id: also return each tab url/title (default false — ids only).' },
      with_screenshot: { type: 'boolean', description: 'browser_state/browser_observe only: include a CDP viewport screenshot with screenshot_id. Use that exact id for browser_click_point.' },
      browser_wait_for: { type: 'string', enum: ['ready', 'url_change', 'text', 'selector'], description: 'browser_wait condition: document ready, URL changed from expected_url, page text contains text, or a CSS selector matches.' },
      browser_wait_timeout_ms: { type: 'number', description: 'browser_wait timeout in milliseconds (0-30000, default 10000).' },
      event_cursor: { type: 'string', description: 'Opaque cursor returned by browser_state/browser_events/browser_downloads; pass it back to receive only newer browser events while preserving reset/truncation detection.' },
      command_timeout_ms: { type: 'number', description: 'browser_* only: per-CDP-command timeout in milliseconds (2000-30000, default 12000). Raise for slow pages; error pages still fail fast.' },
      capture_network_wait_ms: { type: 'number', description: 'browser_click with capture_network only: bounded post-click evidence wait in milliseconds (0-10000, default 1500). Use for a known asynchronous submit before declaring its outcome unknown.' },
  }

  async function observeAfterAction(action, requestArgs, signal) {
    if (!OBSERVE_AFTER_ACTIONS.has(action)) return null
    const hasWindowTarget = Boolean(requestArgs.app || requestArgs.hwnd || requestArgs.identity_key)
    const observationArgs = hasWindowTarget
      ? { app: requestArgs.app, identity_key: requestArgs.identity_key, hwnd: requestArgs.hwnd, window_index: requestArgs.window_index, screenshot: true, include_text: requestArgs.include_text === true, dispatch: 'background' }
      : { display: requestArgs.display, dispatch: 'background' }
    observationArgs.control_session_id = requestArgs.control_session_id
    const obsAction = hasWindowTarget ? 'get_window_state' : 'screenshot'
    const normalizeObs = value => value?.path && !value.screenshot
      ? { ...value, screenshot: { path: value.path, screenshot_id: value.screenshot_id, width: value.width, height: value.height, rect: value.rect, viewport: value.viewport } }
      : value
    try {
      let value = await dispatchNative(obsAction, observationArgs, signal)
      if (hasWindowTarget && value?.ok === false && value?.error_code === 'window_not_found') {
        value = await dispatchNative('screenshot', { display: requestArgs.display, dispatch: 'background', control_session_id: requestArgs.control_session_id }, signal)
      }
      return normalizeObs(value)
    } catch (err) {
      if (signal?.aborted) return { ok: false, outcome: 'not_executed', error_code: 'observation_aborted', message: 'post-action observation aborted' }
      try {
        if (environmentFor(requestArgs.control_session_id) === 'task') throw err
        let value = await runAction(obsAction, observationArgs, signal)
        if (hasWindowTarget && value?.ok === false && value?.error_code === 'window_not_found') {
          value = await runAction('screenshot', { display: requestArgs.display, dispatch: 'background', control_session_id: requestArgs.control_session_id }, signal)
        }
        return normalizeObs(value)
      } catch (fallbackErr) {
        return { ok: false, outcome: 'unknown', error_code: 'observation_failed', message: fallbackErr.message || err.message }
      }
    }
  }

  async function observeForPostcondition(expect, requestArgs, actionResult, signal) {
    const e = normalizedExpectation(expect)
    if (!e) return null
    const browser = e.type.startsWith('browser_') || e.type === 'download_completed'
    if (browser) {
      const ownershipFailure = browserOwnershipFailure(requestArgs)
      if (ownershipFailure) return ownershipFailure
      const browser_endpoint = requestArgs.browser_endpoint
      const tab_id = requestArgs.tab_id || actionResult?.tab_id
      if (!browser_endpoint) return { ok: false, outcome: 'not_executed', error_code: 'postcondition_target_missing', message: 'browser_endpoint required for browser postcondition' }
      const session = { control_session_id:requestArgs.control_session_id }
      if (e.type === 'download_completed') return browserProvider.execute('browser_downloads', { browser_endpoint, ...session }, signal)
      if (!tab_id) return { ok: false, outcome: 'not_executed', error_code: 'postcondition_target_missing', message: 'tab_id required for browser postcondition' }
      if (e.type === 'browser_ready') return browserProvider.execute('browser_wait', { browser_endpoint, tab_id, ...session, browser_wait_for: 'ready', browser_wait_timeout_ms: Math.min(30000, e.timeout_ms) }, signal)
      if (e.type === 'browser_text') return browserProvider.execute('browser_read', { browser_endpoint, tab_id, ...session }, signal)
      return browserProvider.execute('browser_state', { browser_endpoint, tab_id, ...session }, signal)
    }

    const target = { app: requestArgs.app, identity_key: requestArgs.identity_key, hwnd: requestArgs.hwnd, window_index: requestArgs.window_index, dispatch: 'background', control_session_id:requestArgs.control_session_id }
    if (e.type === 'window_exists' || e.type === 'window_closed') {
      if (!target.app && !target.identity_key && target.hwnd === undefined) return { ok: false, error_code: 'postcondition_target_missing' }
      try { return await dispatchNative('get_window', target, signal) }
      catch { return { ok: false, outcome: 'not_executed' } }
    }
    if (!target.app && !target.identity_key && target.hwnd === undefined) return { ok: false, error_code: 'postcondition_target_missing' }
    const stateArgs = { ...target, screenshot: false, include_text: true, tree_shown_to_model:false }
    return dispatchNative('get_window_state', stateArgs, signal)
  }

  async function verifyPostcondition(expect, requestArgs, actionResult, signal) {
    const e = normalizedExpectation(expect)
    if (!e) return null
    const started = Date.now()
    let lastObservation = actionResult?.post_action_observation || null
    let lastEvaluation = lastObservation ? evaluatePostconditionObservation(e, lastObservation) : null
    if (lastEvaluation?.ok) return { ...lastEvaluation, verified: true, waited_ms: 0 }
    if (e.type === 'accessibility_changed' && lastObservation?.accessibility_delta && !lastObservation.accessibility_delta.reset) {
      return { ...lastEvaluation, verified: false, waited_ms: 0 }
    }
    while (true) {
      signal?.throwIfAborted?.()
      lastObservation = await observeForPostcondition(e, requestArgs, actionResult, signal)
      lastEvaluation = evaluatePostconditionObservation(e, lastObservation)
      if (lastEvaluation.ok) {
        return { ...lastEvaluation, verified: true, waited_ms: Date.now() - started }
      }
      if (e.type === 'accessibility_changed' && lastEvaluation.reason === 'accessibility_baseline_unavailable') {
        return { ...lastEvaluation, verified: false, waited_ms: Date.now() - started }
      }
      if (Date.now() - started >= e.timeout_ms) {
        return { ...lastEvaluation, verified: false, waited_ms: Date.now() - started, timed_out: true }
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }

  async function verifyPrecondition(raw, requestArgs, signal) {
    const prepared = raw && typeof raw === 'object' && !Array.isArray(raw) && raw.timeout_ms === undefined
      ? { ...raw, timeout_ms: 0 }
      : raw
    const condition = normalizedExpectation(prepared)
    if (!condition) return null
    const started = Date.now()
    while (true) {
      signal?.throwIfAborted?.()
      let observation
      try {
        observation = await observeForPostcondition(condition, requestArgs, null, signal)
      } catch (err) {
        return {
          type: condition.type,
          ok: false,
          verified: false,
          reason: 'observation_failed',
          message: err?.message || String(err),
          waited_ms: Date.now() - started,
        }
      }
      const evaluation = evaluatePostconditionObservation(condition, observation)
      if (evaluation.ok) return { ...evaluation, verified: true, waited_ms: Date.now() - started }
      if (condition.type === 'accessibility_changed' && evaluation.reason === 'accessibility_baseline_unavailable') {
        return { ...evaluation, verified: false, waited_ms: Date.now() - started }
      }
      if (Date.now() - started >= condition.timeout_ms) {
        return {
          ...evaluation,
          verified: false,
          waited_ms: Date.now() - started,
          ...(condition.timeout_ms > 0 ? { timed_out: true } : {}),
          ...(observation?.error_code ? { observation_error_code: observation.error_code } : {}),
        }
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }

  async function maybeRecoverForeground(result, requestArgs, action, invokeNative, signal) {
    // An explicit per-request `recovery` always wins. When the caller named
    // none, the `foregroundRecovery` setting decides whether a background
    // refusal is retried once in the foreground; its default (false) keeps
    // today's behavior of never escalating without being asked.
    const requested = requestArgs.recovery
      ?? (getSettings().foregroundRecovery === true ? 'foreground_once' : 'none')
    if (requested !== 'foreground_once') return result
    if (requestArgs.dispatch === 'foreground' || !FOREGROUND_RECOVERY_ACTIONS.has(action)) return result
    if (result?.ok !== false || result?.outcome !== 'not_executed' || result?.error_code !== 'background_unavailable') return result

    let retryArgs = { ...requestArgs, dispatch: 'foreground', recovery: 'none' }
    if (retryArgs.element !== undefined) {
      const target = { app: retryArgs.app, identity_key: retryArgs.identity_key, hwnd: retryArgs.hwnd, window_index: retryArgs.window_index, screenshot: false, include_text: true, tree_shown_to_model:false, dispatch: 'background', control_session_id:requestArgs.control_session_id }
      let state
      state = await dispatchNative('get_window_state', target, signal)
      const remapped = remapStableElementForRecovery(retryArgs, state)
      if (!remapped.ok) {
        return { ...result, recovery: { attempted: false, mode: 'foreground_once', reason: remapped.reason } }
      }
      retryArgs = remapped.args
    }
    const retry = await invokeNative(retryArgs)
    return {
      ...retry,
      recovery: {
        attempted: true,
        mode: 'foreground_once',
        from_error_code: 'background_unavailable',
        recovered: retry?.ok === true,
        ...(retryArgs.element !== undefined ? { remapped_element_index: retryArgs.element, element_id: requestArgs.element_id } : {}),
      },
    }
  }

  async function executeSingleAction(args, exec, options = {}) {
      const normalized = normalizeComputerAction(args)
      const action = normalized.action
      const requestArgs = normalized.args
      // Desktop selection is trusted host configuration, never model input.
      for (const key of ['desktopEnvironment', 'desktop_environment', 'task_desktop', 'taskDesktop']) delete requestArgs[key]
      const signal = exec ? exec.signal : undefined
      // User-settings defaults the helper would otherwise hardcode. An explicit
      // per-request value always wins, so these only fill absent fields.
      const settings = getSettings()
      if (requestArgs.dispatch === undefined) {
        const secondaryPerform = String(requestArgs.secondary_action || requestArgs.perform || '').trim().toLowerCase()
        if (action === 'perform_secondary_action' && !['focus', 'set_focus'].includes(secondaryPerform)) {
          requestArgs.dispatch = 'background'
        } else if (settings.defaultDispatch === 'background' || settings.defaultDispatch === 'foreground') {
          requestArgs.dispatch = environmentFor(requestArgs.control_session_id) === 'task' ? 'foreground' : settings.defaultDispatch
        }
      }
      if (requestArgs.overlay === undefined) requestArgs.overlay = settings.overlay !== false
      if (requestArgs.include_text === undefined) requestArgs.include_text = settings.includeTextDefault === true
      // Focus policy travels as a per-request field so the helper is the only
      // place that decides it, and an explicit per-call value still wins.
      if (requestArgs.focus_policy === undefined) requestArgs.focus_policy = settings.focusPolicy ?? 'yield'
      // Required desktop protections cannot be disabled by a request.
      requestArgs.lock_guard = true
      requestArgs.status_pill = settings.statusPill !== false
      // In isolated Task Desktop mode, human takeover is already gated by DesktopWindow/RdpView
      // (Take over / Hand back), so child-session low-level hooks must not misclassify RDP cursor
      // syncs or dialog closes as user interruption and permanently wedge observation_required.
      requestArgs.ignore_user_input = environmentFor(requestArgs.control_session_id) === 'task' || settings.ignoreUserInput === true || process.env.WIN_PILOT_IGNORE_USER_INPUT === '1'
      requestArgs.status_managed = true
      // `launch_app` alone can start a headless Chromium session. That default is
      // a browser-channel preference, so it is not applied while the user has
      // browser control off: a headed launch is a desktop action and must keep
      // working there (an explicit `headless: true` is still refused below).
      if (action === 'launch_app' && requestArgs.headless === undefined
          && settings.browserHeadlessDefault === true && settings.browserControl !== false) {
        requestArgs.headless = true
      }
      // The browser-control preference is enforced before any ownership check,
      // native dispatch, or CDP call. Every browser_* name (read-only ones
      // included), every browser precondition/postcondition, and a headless
      // launch (which exists only to feed that channel) is refused uniformly.
      if (browserControlDisabled()) {
        const browserConditional = [requestArgs.when, requestArgs.expect].some(browserCondition)
        if (action.startsWith('browser_')
            || browserConditional
            || (action === 'launch_app' && requestArgs.headless === true)) {
          return browserControlRefusal(normalized.requestedAction)
        }
      }
      if (signal?.aborted) return { ok:false, action:normalized.requestedAction, outcome:'not_executed', actionSent:false, error_code:'action_aborted', message:'Action cancelled before dispatch.' }
      // Virtual-desktop lifecycle. Available in either environment: a lost task
      // desktop is exactly what a caller must be able to inspect and repair
      // before any desktop action can run again.
      if (action === 'task_desktop') {
        const command = String(requestArgs.task_desktop_command || 'status')
        if (!['status', 'restart', 'close'].includes(command)) {
          return { ok: false, action: 'task_desktop', outcome: 'not_executed', actionSent: false, retry: 'never',
            error_code: 'invalid_task_desktop_command', message: 'task_desktop_command must be status, restart, or close' }
        }
        if (command === 'close' && !taskDesktopProvider) {
          return { ok: true, closed: true, cleanup_confirmed: true, state: 'idle', action: 'task_desktop', task_desktop_command: 'close', desktop_environment: selectedEnvironment() }
        }
        const result = await taskDesktop().command(command, {}, signal)
        if (command === 'close' || command === 'restart') {
          cachedExposure = null
          cachedExposureAt = 0
        }
        if (command === 'close' && result?.ok) needsDesktopObservation.add(requestArgs.control_session_id)
        return { ...result, action: 'task_desktop', task_desktop_command: command, desktop_environment: selectedEnvironment() }
      }
      // `elements` returns every element of a full-text observation so a caller
      // can filter in code instead of guessing an index the trimmed tree omitted.
      if (action === 'elements') {
        const target = {
          app: requestArgs.app,
          identity_key: requestArgs.identity_key,
          hwnd: requestArgs.hwnd,
          window_index: requestArgs.window_index,
          screenshot: false,
          include_text: true,
          tree_shown_to_model: false,
          control_session_id:requestArgs.control_session_id,
          dispatch: requestArgs.dispatch || 'background',
          ...(requestArgs.skeleton !== undefined ? { skeleton: requestArgs.skeleton } : {}),
          ...(requestArgs.root_element_id !== undefined ? { root_element_id: requestArgs.root_element_id } : {}),
        }
        let state
        state = await dispatchNative('get_window_state', target, signal)
        if (!state?.ok) {
          return { ...state, action: 'elements', outcome: state?.outcome || 'not_executed' }
        }
        return fullElementListing(state)
      }
      let expectation
      try { expectation = normalizedExpectation(requestArgs.expect) }
      catch (err) {
        return { ok: false, action: normalized.requestedAction, outcome: 'not_executed', error_code: 'invalid_postcondition', message: err.message }
      }
      let precondition
      try {
        const rawWhen = requestArgs.when && typeof requestArgs.when === 'object' && !Array.isArray(requestArgs.when) && requestArgs.when.timeout_ms === undefined
          ? { ...requestArgs.when, timeout_ms: 0 }
          : requestArgs.when
        precondition = normalizedExpectation(rawWhen)
      } catch (err) {
        return { ok: false, action: normalized.requestedAction, outcome: 'not_executed', error_code: 'invalid_precondition', message: err.message }
      }
      // Check before browser preconditions too: an observation must not attach
      // this task to a debugging endpoint belonging to the user's main desktop.
      if (action.startsWith('browser_') || [precondition, expectation].some(condition => condition && (condition.type.startsWith('browser_') || condition.type === 'download_completed'))) {
        const ownershipFailure = browserOwnershipFailure(requestArgs)
        if (ownershipFailure) return { ...ownershipFailure, action:normalized.requestedAction }
      }
      let preconditionResult = null
      if (precondition) {
        try { preconditionResult = await verifyPrecondition(requestArgs.when, requestArgs, signal) }
        catch (err) {
          if (signal?.aborted) return { ok: false, action: normalized.requestedAction, outcome: 'not_executed', error_code: 'precondition_aborted', message: 'Precondition observation aborted.' }
          return { ok: false, action: normalized.requestedAction, outcome: 'not_executed', error_code: 'precondition_observation_failed', message: err?.message || String(err) }
        }
        if (!preconditionResult?.ok) {
          return {
            ok: false,
            action: normalized.requestedAction,
            outcome: 'not_executed',
            error_code: preconditionResult?.reason === 'observation_failed' ? 'precondition_observation_failed' : 'precondition_not_met',
            retry_safe: true,
            message: 'Precondition was not verified; the action was not executed.',
            precondition: preconditionResult,
            safety: safetyFor(args, normalized.requestedAction),
          }
        }
      }
      if (action.startsWith('browser_')) {
        if (signal?.aborted) return { ok:false, action, outcome:'not_executed', actionSent:false, error_code:'action_aborted', message:'Browser action cancelled before dispatch.' }
        let browserMutationCompleted = false
        try {
          const browserArgs = { ...requestArgs }
          if (browserArgs.element === undefined && browserArgs.browser_element !== undefined) browserArgs.element = browserArgs.browser_element
          // Browser timeouts default from the user settings when the request
          // does not name one; the per-request fields stay authoritative.
          if (browserArgs.command_timeout_ms === undefined) browserArgs.command_timeout_ms = getSettings().browserCommandTimeoutMs
          if (browserArgs.capture_network_wait_ms === undefined) browserArgs.capture_network_wait_ms = getSettings().browserCaptureNetworkWaitMs
          if (action === 'browser_shutdown' && !ownedBrowserEndpoints.has(browserArgs.browser_endpoint)) {
            return { ok: false, action: normalized.requestedAction, outcome: 'not_executed', error_code: 'browser_not_owned', message: 'browser_shutdown is limited to an isolated browser launched by this Win-Pilot tool instance.' }
          }
          const browserResult = await browserProvider.execute(action, browserArgs, signal)
          browserMutationCompleted = isControlMutation({ ...browserArgs, action }) && (browserResult.ok !== false || browserResult.outcome === 'unknown')
          if (action === 'browser_shutdown' && browserResult.ok) ownedBrowserEndpoints.delete(browserArgs.browser_endpoint)
          const browserObservation = browserResult.screenshot
            ? { ok: true, action: 'screenshot', outcome: 'completed', screenshot: browserResult.screenshot }
            : ((browserResult.dialog_opened || ['browser_tabs', 'browser_events', 'browser_downloads', 'browser_history', 'browser_wait', 'browser_state', 'browser_observe', 'browser_read', 'browser_request', 'browser_open', 'browser_navigate', 'browser_back', 'browser_forward', 'browser_activate', 'browser_close', 'browser_shutdown', 'browser_frames', 'browser_filechooser', 'browser_claim_tab', 'browser_finalize', 'browser_screenshot', 'browser_dialog'].includes(action)) ? null : { ok: false, action: 'screenshot', outcome: 'unknown', error_code: 'observation_failed', message: 'browser mutation completed without a post-action screenshot' })
          const observationFailed = browserObservation?.ok === false
          const resultEndpoint = browserResult.browser_endpoint || browserArgs.browser_endpoint
          const resultTab = browserResult.tab_id || browserArgs.tab_id
          const browserTarget = typeof resultEndpoint === 'string' && resultEndpoint
            ? { endpoint: resultEndpoint, ...(typeof resultTab === 'string' && resultTab ? { tab_id: resultTab } : {}) }
            : null
          const value = { ...browserResult, ...(browserTarget ? { browser: browserTarget } : {}), ok: browserResult.ok !== false && !observationFailed, action, outcome: browserResult.outcome || (observationFailed ? 'unknown' : ['browser_state', 'browser_observe'].includes(action) ? 'completed' : 'dispatched'),
            actionSent:browserResult.actionSent ?? browserResult.action_sent ?? (isControlMutation({ ...browserArgs, action }) && (browserResult.ok !== false || browserResult.outcome === 'unknown')),
            ...(preconditionResult ? { precondition: preconditionResult } : {}),
            ...(browserObservation ? { post_action_observation: browserObservation } : {}) }
          if (value.ok && expectation) {
            value.postcondition = await verifyPostcondition(expectation, browserArgs, value, signal)
            if (!value.postcondition?.ok) {
              value.ok = false
              value.outcome = 'unknown'
              value.error_code = 'postcondition_failed'
              value.message = 'Browser action completed but the requested postcondition was not verified.'
            }
          }
          value.safety = safetyFor(args, normalized.requestedAction)
          return normalized.requestedAction === action ? value : { ...value, action: normalized.requestedAction, normalized_action: action }
        } catch (err) {
          const uncertain = browserMutationCompleted || err.outcome === 'unknown'
          return { ok: false, action: normalized.requestedAction, outcome: uncertain ? 'unknown' : err.outcome || 'not_executed', actionSent:uncertain, error_code: 'browser_action_rejected', message: err.message }
        }
      }
      let nativeDispatchAttempted = false
      try {
        // Persistent daemon first (no per-action cold start). A pre-dispatch
        // daemon failure may use the one-shot fallback; post-dispatch failures
        // resolve as unknown and are never replayed.
        const invokeNative = async (nativeArgs) => {
          if (signal?.aborted) return { ok:false, action, outcome:'not_executed', actionSent:false, error_code:'action_aborted', message:'Desktop action cancelled before dispatch.' }
          nativeDispatchAttempted = true
          return dispatchNative(action, nativeArgs, signal)
        }
        let value
        if (action === 'scroll' && Array.isArray(requestArgs.scroll_components) && requestArgs.scroll_components.length > 1) {
          const completed = []
          for (const component of requestArgs.scroll_components) {
            const nativeArgs = { ...requestArgs, ...component }
            delete nativeArgs.scroll_components
            const part = await invokeNative(nativeArgs)
            if (!part?.ok || ['unknown', 'not_executed'].includes(part.outcome)) {
              value = completed.length === 0 ? part : {
                ...part,
                ok: false,
                outcome: 'unknown',
                error_code: 'partial_scroll',
                action_sent: true,
                cause_error_code: part.error_code,
                completed_components: completed,
                message: 'A multi-axis scroll completed only some axes; re-observe before retrying.',
              }
              break
            }
            completed.push({ direction: component.direction, amount: component.amount })
          }
          value ??= { ok: true, action: 'scroll', outcome: 'completed', scroll_components: completed, message: 'Completed multi-axis scroll.' }
        } else if (action === 'press_key' && clampKeyRepeat(requestArgs.repeat) > 1) {
          // One dispatch, N sends: a repeat is a single logical action, so a
          // partial failure reports `unknown` for the whole request rather than
          // silently completing a prefix the caller never asked about.
          const total = clampKeyRepeat(requestArgs.repeat)
          const repeatArgs = { ...requestArgs }
          delete repeatArgs.repeat
          let sent = 0
          for (let index = 0; index < total; index++) {
            const part = await invokeNative(repeatArgs)
            if (!part?.ok || ['unknown', 'not_executed'].includes(part.outcome)) {
              value = sent === 0 ? part : {
                ...part,
                ok: false,
                outcome: 'unknown',
                error_code: 'partial_key_repeat',
                action_sent: true,
                cause_error_code: part.error_code,
                completed_repeats: sent,
                requested_repeats: total,
                message: `Re-sent the key ${sent} of ${total} times before an uncertain result; re-observe before retrying.`,
              }
              break
            }
            sent++
          }
          value ??= { ok: true, action: 'press_key', outcome: 'completed', repeats: sent, message: `Pressed the key ${sent} time(s).` }
        } else {
          value = await invokeNative(requestArgs)
        }
        let result = exposeComputerUseResult(normalized.requestedAction === action ? value : { ...value, action: normalized.requestedAction, normalized_action: action }, action)
        result = await maybeRecoverForeground(result, requestArgs, action, invokeNative, signal)
        result = exposeComputerUseResult(normalized.requestedAction === action ? result : { ...result, action: normalized.requestedAction, normalized_action: action }, action)
        if (preconditionResult) result.precondition = preconditionResult
        if (action === 'launch_app' && result?.ok === true && result?.headless && result?.browser_profile_owned && typeof result.browser_endpoint === 'string' && Number.isSafeInteger(result.pid)) {
          ownedBrowserEndpoints.set(result.browser_endpoint, { pid:result.pid, environment:environmentFor(requestArgs.control_session_id), sessionId:requestArgs.control_session_id })
          if (!result.tab_id && typeof requestArgs.url === 'string' && requestArgs.url.trim() && getSettings().browserControl !== false && typeof browserProvider?.execute === 'function') {
            try {
              const tabsResult = await browserProvider.execute('browser_tabs', {
                browser_endpoint: result.browser_endpoint,
                control_session_id: requestArgs.control_session_id,
                command_timeout_ms: 4000,
              }, signal)
              const initialTabId = tabsResult?.pages?.[0]?.tab_id || tabsResult?.tabs?.[0]?.tab_id
              if (initialTabId) {
                result.tab_id = initialTabId
                result.browser = { ...(result.browser || {}), endpoint: result.browser_endpoint, tab_id: initialTabId }
                result.message = 'Headless browser ready; reuse browser: { endpoint, tab_id } directly for browser_observe or browser_read.'
              }
            } catch { /* best-effort: caller can still query browser_tabs explicitly */ }
          }
        }
        if (options.observe !== false && result?.ok && OBSERVE_AFTER_ACTIONS.has(action) && getSettings().observeAfterAction !== false) {
          const semanticExpectation = expectation && ['accessibility_changed', 'element_value', 'text_present'].includes(expectation.type)
          result.post_action_observation = await observeAfterAction(action, semanticExpectation ? { ...requestArgs, include_text: true } : requestArgs, signal)
          if (!result.post_action_observation?.ok) {
            result.ok = false
            result.outcome = 'unknown'
          }
        }
        if (result?.ok && expectation) {
          result.postcondition = await verifyPostcondition(expectation, requestArgs, result, signal)
          if (!result.postcondition?.ok) {
            result.ok = false
            result.outcome = 'unknown'
            result.error_code = 'postcondition_failed'
            result.message = 'Action completed but the requested postcondition was not verified.'
          }
        }
        result.safety ??= safetyFor(args, action)
        return result
      } catch (err) {
        const uncertain = nativeDispatchAttempted && isControlMutation(requestArgs)
        return { ok:false, action:normalized.requestedAction, outcome:uncertain ? 'unknown' : 'not_executed', actionSent:uncertain,
          error_code:signal?.aborted ? 'action_aborted' : 'native_action_rejected', message:err.message, retry:uncertain ? 'reobserve' : 'never' }
      }
  }

  async function executeAction(args, exec) {
    if (!Array.isArray(args?.actions)) return executeSingleAction(args, exec)
    const maxBatchActions = getSettings().maxBatchActions ?? MAX_BATCH_ACTIONS
    if (args.actions.length > maxBatchActions) {
      return { ok: false, action: 'batch', outcome: 'not_executed', error_code: 'batch_limit_exceeded', max_actions: maxBatchActions, message: `At most ${maxBatchActions} actions may be sent in one batch.` }
    }
    const inherited = {}
    // `headless` is inherited too: a batch-level headless launch is the same
    // browser-channel request as a per-item one, so the browser-control refusal
    // must see it (and a headed batch must not silently drop the field either).
    for (const key of ['app', 'identity_key', 'hwnd', 'window_index', 'snapshot_id', 'activation_timeout_ms', 'browser', 'browser_endpoint', 'tab_id', 'frame_id', 'claim_id', 'filechooser_id', 'control_session_id', 'dispatch', 'overlay', 'focus_policy', 'display', 'confirmation', 'include_text', 'tree_shown_to_model', 'wait_for', 'recovery', 'headless']) {
      if (args[key] !== undefined) inherited[key] = args[key]
    }
    const steps = []
    const failedBatchOutcome = fallback => steps.some((value, position) => isControlMutation(args.actions[position] ?? {}) && (value.ok || value.outcome === 'unknown' || value.actionSent === true || value.action_sent === true)) ? 'unknown' : fallback
    let lastRequest
    let lastSnapshotId = null
    let lastScreenshotId = null
    for (let index = 0; index < args.actions.length; index++) {
      const item = args.actions[index]
      if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.action !== 'string') {
        const err = { ok: false, action: 'batch', outcome: 'not_executed', error_code: 'invalid_batch_step', message: 'Each batch item must be an action object.' }
        steps.push(err)
        return { ok: false, action: 'batch', outcome: failedBatchOutcome('not_executed'), error_code: err.error_code, message: err.message, failed_index: index, completed_count: index, steps }
      }
      if (Array.isArray(item.actions)) {
        const err = { ok: false, action: item.action, outcome: 'not_executed', error_code: 'nested_batch_not_allowed', message: 'Nested action batches are not allowed.' }
        steps.push(err)
        return { ok: false, action: 'batch', outcome: failedBatchOutcome('not_executed'), error_code: err.error_code, message: err.message, failed_index: index, completed_count: index, steps }
      }
      const request = { ...inherited, ...item, control_session_id:args.control_session_id }
      if (item.use_last_snapshot === true) {
        if (!lastSnapshotId) {
          const err = { ok: false, action: item.action, outcome: 'not_executed', error_code: 'missing_last_snapshot', message: 'use_last_snapshot requires an earlier get_window_state step in this batch.' }
          steps.push(err)
          return { ok: false, action: 'batch', outcome: failedBatchOutcome('not_executed'), error_code: err.error_code, message: err.message, failed_index: index, completed_count: index, steps }
        }
        request.snapshot_id = lastSnapshotId
      }
      if (item.use_last_screenshot === true) {
        if (!lastScreenshotId) {
          const err = { ok: false, action: item.action, outcome: 'not_executed', error_code: 'missing_last_screenshot', message: 'use_last_screenshot requires an earlier screenshot or get_window_state step in this batch.' }
          steps.push(err)
          return { ok: false, action: 'batch', outcome: failedBatchOutcome('not_executed'), error_code: err.error_code, message: err.message, failed_index: index, completed_count: index, steps }
        }
        request.screenshot_id = lastScreenshotId
      }
      delete request.use_last_snapshot
      delete request.use_last_screenshot
      const step = await executeSingleAction(request, exec, { observe: false })
      steps.push(step)
      if (!step?.ok || ['unknown', 'not_executed'].includes(step.outcome)) {
        const sent = steps.some((value, position) => isControlMutation(args.actions[position]) && (value.ok || value.outcome === 'unknown' || value.actionSent === true || value.action_sent === true))
        const errorCode = step?.error_code || 'batch_step_failed'
        const message = step?.message || `Batch failed at step ${index} (${item.action})`
        return { ok: false, action: 'batch', outcome: sent ? 'unknown' : step.outcome || 'not_executed', error_code: errorCode, message, actionSent:sent, failed_index: index, completed_count: index, steps }
      }
      if (typeof step.snapshot_id === 'string' && step.snapshot_id) lastSnapshotId = step.snapshot_id
      const stepShotId = (typeof step.screenshot_id === 'string' && step.screenshot_id) || (typeof step.screenshot?.screenshot_id === 'string' && step.screenshot.screenshot_id) || null
      if (stepShotId) lastScreenshotId = stepShotId
      lastRequest = request
    }
    const lastAction = steps.length > 0 ? normalizeComputerAction(lastRequest).action : null
    if (lastAction && OBSERVE_AFTER_ACTIONS.has(lastAction)) {
      const observation = await observeAfterAction(lastAction, normalizeComputerAction(lastRequest).args, exec?.signal)
      if (observation) steps.at(-1).post_action_observation = observation
      if (!observation?.ok) {
        steps.at(-1).ok = false
        steps.at(-1).outcome = 'unknown'
      }
    }
    const finalStep = steps.at(-1)
    const uncertain = finalStep && ['unknown', 'not_executed'].includes(finalStep.outcome)
    return { ok: !uncertain, action: 'batch', outcome: uncertain ? finalStep.outcome : 'completed', completed_count: steps.length, steps,
      ...(steps.at(-1)?.post_action_observation ? { post_action_observation: steps.at(-1).post_action_observation } : {}) }
  }

  const toolDef = {
    name: 'win_pilot',
    description: toolDescription,
    parameters,
    timeoutMs: HOST_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(args, value) {
        let text
        try {
          const { screenshot_attachment: _attachment, ...modelValue } = value || {}
          text = JSON.stringify(modelValue, null, 1)
        } catch (e) {
          text = String(value)
        }
        if (text.length > 400000) text = text.slice(0, 400000) + '\n...[truncated JSON]'
        const blocks = [{ type: 'text', text }]
        if (value?.screenshot_attachment) blocks.push({ type: 'image', attachment: value.screenshot_attachment })
        return blocks
      },
    },
    async execute(args, exec) {
      const startedAt = new Date().toISOString()
      const started = performance.now()
      // Recovery hints are attached at the outermost boundary so every path —
      // single action, batch, browser, and the early refusals that return
      // before the native dispatch — reports the same `actionSent`/`retry`.
      let sessionId
      try { sessionId = toolClosed ? sessionFor(exec) : await sessionForExecution(exec) }
      catch (error) {
        return { ok:false, action:args?.action ?? 'batch', outcome:'not_executed', actionSent:false, retry:'never',
          error_code:'desktop_environment_switch_failed', message:error.message, desktop_environment:selectedEnvironment() }
      }
      const desktopEnvironment = environmentFor(sessionId)
      sessionExecutions.set(sessionId, exec || {})
      const invalidControlBatch = Array.isArray(args?.actions) && args.actions.some(step => controlActions.has(step?.action))
      let raw
      if (toolClosed) raw = { ok:false, action:args?.action ?? 'batch', outcome:'not_executed', actionSent:false, retry:'never', error_code:'runtime_closed', message:'This control runtime is closed.' }
      else if (invalidControlBatch) raw = { ok:false, action:'batch', outcome:'not_executed', actionSent:false, retry:'never', error_code:'invalid_batch_step', message:'stop/resume/hand_off/wait_for_control/control_status/control_release must be separate calls, not batch items.' }
      else if (controlActions.has(args?.action)) raw = await performControlAction(args.action, exec, args)
      else if (needsDesktopObservation.has(sessionId) && !(['list_apps', 'list_windows'].includes(args?.action)
        || (args?.action === 'screenshot' && !args.hwnd && !args.app && !args.window && !args.window_index))) {
        raw = { ok:false, action:args?.action ?? 'batch', outcome:'not_executed', actionSent:false, retry:'reobserve',
          error_code:'desktop_environment_changed', needs_observation:true,
          message:'The desktop setting changed. Run list_windows or screenshot on the selected desktop before using new targets; old targets and snapshots are invalid.' }
      } else {
        raw = await controlCoordinator.run(sessionId, args, exec?.signal, async signal => {
          const showActivity = getSettings().statusPill !== false && !signal?.aborted
          if (showActivity) try { await activity.begin(sessionId, desktopEnvironment, describeStep(args)) } catch (error) { diag('activity display failed: ' + error.message) }
          let value
          try { return value = await executeAction({ ...args, control_session_id:sessionId }, { ...exec, signal }) }
          finally { if (showActivity) activity.finish(sessionId, value?.ok !== false) }
        })
        if (raw?.ok) needsDesktopObservation.delete(sessionId)
      }
      // A remote-control fallback ran on the current desktop; labelling it with the
      // selected environment would let the model treat main-desktop windows as task ones.
      const value = withRecoveryHints({ ...raw, desktop_environment:raw?.remote_control_fallback ? 'current' : desktopEnvironment })
      const attached = await attachScreenshot(value, args, exec, ctx)
      const result = suppressDuplicateWinPilotScreenshot(attached, exec?.agent?.session)
      try {
        const history = getSettings().visibleImageHistory ?? WIN_PILOT_VISIBLE_IMAGE_HISTORY
        const keepExisting = result?.screenshot_attachment
          ? Math.max(0, history - 1)
          : history
        const pruned = pruneWinPilotImageHistory(exec?.agent?.session, keepExisting)
        if (pruned.pruned > 0) {
          diag(`image history pruned=${pruned.pruned} remaining_before_current=${pruned.remaining}`)
        }
      } catch (error) {
        // Context hygiene must never turn a completed computer action into a retry.
        diag('image history prune failed: ' + (error?.message || String(error)))
      }
      return { ...result, timing: { started_at: startedAt, finished_at: new Date().toISOString(), elapsed_ms: Math.round(performance.now() - started) } }

    },
    taskDesktop(command, args = {}, signal) { return taskDesktop().command(command, args, signal) },
    waitForTaskDesktopClose(signal) { return taskDesktopProvider?.waitForClose(signal) },
    async prepareReload() {
      reloadRequested = true
      while (activeExecutions.size) await Promise.allSettled([...activeExecutions])
    },
    cancelReload() { reloadRequested = false },
    async close() {
      if (closingPromise) return closingPromise
      toolClosed = true
      closingPromise = (async () => {
        await Promise.allSettled([...environmentSwitches.values()])
        const results = await Promise.allSettled([...sessionIds].map(async id => {
          const originalPid = getDaemonPid()
          await controlCoordinator.close(id, () => cleanupSessionInput(id, originalPid))
          await browserProvider.closeSession?.(id)
          sessionIds.delete(id)
          environments.delete(id)
          needsDesktopObservation.delete(id)
          sessionExecutions.delete(id)
        }))
        if (controlCoordinator.idle()) stopDaemon()
        const errors = results.filter(result => result.status === 'rejected').map(result => result.reason)
        if (taskDesktopProvider) try { await taskDesktopProvider.close() } catch (error) { errors.push(error) }
        try { await activity.close() } catch (error) { errors.push(error) }
        if (errors.length) {
          const detail = errors.map(error => error?.message || String(error)).filter(Boolean).join('; ')
          throw new AggregateError(errors, `Session cleanup failed${detail ? ` (${detail})` : ''}; retry close before reusing its resources.`)
        }
      })()
      try { await closingPromise } finally { closingPromise = undefined }
    },
  }

  const execute = toolDef.execute
  toolDef.execute = async function(args, exec) {
    if (reloadRequested && !controlActions.has(args?.action)) return { ok:false, action:args?.action ?? 'batch',
      error_code:'runtime_reloading', outcome:'not_executed', actionSent:false, retry:'never',
      message:'Win-Pilot is waiting for active operations to finish before reloading.' }
    const work = execute.call(this, args, exec)
    activeExecutions.add(work)
    try { return await work } finally { activeExecutions.delete(work) }
  }

  const dt = typeof defineTool === 'function' ? defineTool : (loadDefineToolSync() || ((t) => ({ ...t, parameters: { type: 'object', properties: t.parameters } })))
  const res = dt(toolDef)
  if (res && res.parameters && !res.parameters.properties) {
    res.parameters = { type: 'object', properties: res.parameters }
  }
  // The host validates and reads `timeoutMs` per call, so expose it as a live
  // getter over the user settings instead of the value frozen at registration.
  if (res && typeof res === 'object') {
    // defineTool copies only its public tool contract. Keep runtime lifecycle
    // and scope lookup on the returned definition, outside model schemas.
    for (const key of ['close', 'taskDesktop', 'waitForTaskDesktopClose', 'prepareReload', 'cancelReload']) {
      Object.defineProperty(res, key, { configurable:true, value:toolDef[key] })
    }
    Object.defineProperty(res, 'skillForAgent', {
      configurable:true,
      value:agent => {
        environmentFor(sessionFor({ agent }))
        // Read the live setting per lookup: a user edit must reach the next
        // skill load without remounting the plugin or freezing the old body.
        return createWinPilotSkill(selectedEnvironment(), getSettings().browserControl !== false)
      },
    })
    try {
      Object.defineProperty(res, 'timeoutMs', {
        configurable: true,
        enumerable: true,
        get: () => getSettings().hostTimeoutMs ?? HOST_TIMEOUT_MS,
      })
    } catch { /* a frozen definition keeps the registered timeout */ }
  }
  return res
}

function loadDefineToolSync() {
  try {
    const req = createRequire(import.meta.url)
    const mod = req('@deepseek-ai/dsh-tools')
    diag('defineTool via createRequire: ' + (mod && mod.defineTool ? 'OK' : 'defineTool MISSING'))
    return mod.defineTool || null
  } catch (e) {
    try {
      const runtimePath = path.join(process.env.APPDATA || '', 'com.jeremy.deepx-workbench', 'runtime', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js')
      const req = createRequire(import.meta.url)
      const mod = req(runtimePath)
      if (mod && mod.defineTool) return mod.defineTool
    } catch { /* ignore */ }
    diag('createRequire path failed: ' + (e && e.message))
    return null
  }
}

async function loadDefineToolAsync() {
  const attempts = []
  const runtimePath = 'file:///' + path.join(process.env.APPDATA || '', 'com.jeremy.deepx-workbench', 'runtime', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js').replace(/\\/g, '/')
  for (const spec of ['@deepseek-ai/dsh-tools', runtimePath]) {
    try {
      const m = await import(spec)
      diag('defineTool via dynamic import OK')
      return m.defineTool
    } catch (e) {
      attempts.push(spec.substring(0, 44) + ': ' + (e && e.message))
    }
  }
  throw new Error('defineTool unavailable - ' + attempts.join(' | '))
}

function computerUseRuntimeFile() {
  return path.join(process.env.APPDATA || '', 'com.jeremy.deepx-workbench', 'runtime', 'node_modules', '@deepseek-ai', 'dsh-computer-use', 'lib', 'index.js')
}

function canLoadComputerUseRegistry() {
  try {
    createRequire(import.meta.url).resolve('@deepseek-ai/dsh-computer-use')
    return true
  } catch { /* old DSH or non-DSH host */ }
  return fs.existsSync(computerUseRuntimeFile())
}

async function loadComputerUseRegistry() {
  const attempts = []
  const runtimePath = 'file:///' + computerUseRuntimeFile().replace(/\\/g, '/')
  for (const spec of ['@deepseek-ai/dsh-computer-use', runtimePath]) {
    try {
      const m = await import(spec)
      const Registry = m.default || m.ComputerUseRegistry
      if (typeof Registry === 'function') return Registry
      attempts.push(spec.substring(0, 52) + ': registry export missing')
    } catch (e) {
      attempts.push(spec.substring(0, 52) + ': ' + (e && e.message))
    }
  }
  diag('computerUse registry unavailable; legacy tool-only mode: ' + attempts.join(' | '))
  return null
}

export function reserveComputerUseProvider(ctx, options = {}) {
  if (typeof ctx?.get !== 'function' || typeof ctx?.effect !== 'function') return false
  let registry
  try { registry = ctx.get('computerUse') } catch { return false }
  const claim = () => {
    if (!registry || typeof registry.register !== 'function') return false
    ctx.effect(() => registry.register('win-pilot'), 'win-pilot.computer-use-provider')
    diag('computerUse provider reserved: win-pilot')
    return true
  }
  if (registry) return claim()
  if (!options.loadRegistry && !canLoadComputerUseRegistry()) return false
  if (typeof ctx.plugin !== 'function') return false
  const loadRegistry = options.loadRegistry || loadComputerUseRegistry
  return Promise.resolve(loadRegistry()).then(async (Registry) => {
    if (!Registry) return false
    const child = ctx.plugin(Registry)
    await child
    registry = ctx.get('computerUse')
    return claim()
  })
}

export function apply(ctx, config) {
  diag('apply called; ctx.tools=' + (ctx.tools ? 'present' : 'MISSING') + ' register=' + typeof ctx.tools?.register + ' ctx.skills=' + (ctx.skills ? 'present' : 'MISSING'))
  if (typeof ctx.tools?.register !== 'function') {
    console.error(LOG_TAG + ' ctx.tools.register unavailable on host ctx; win_pilot tool NOT registered')
    return
  }
  // Adopt the config the host resolved through the exported `Config` schema.
  // A volatile field arrives as a live reference (`{ get() }`) that the Loader
  // updates in place on a settings edit, so `getSettings()` re-reads it and the
  // next request already sees a stored value without a remount.
  try {
    applyConfigSnapshot(config, { mirrorToUserConfig: true })
    diag('host config applied; overlay=' + getSettings().overlay)
  } catch (error) {
    diag('host config rejected, using defaults: ' + (error?.message || String(error)))
  }
  const finishRegistration = () => {
    const registerWith = (defineTool) => {
      const tool = defineComputerTool(defineTool, ctx)
      // DSH's register(skill) spreads the definition once. A provider resolves
      // the body at load time with the calling agent, sharing its route binding.
      if (typeof ctx.skills?.registerProvider === 'function') {
        ctx.skills.registerProvider(() => ({
          name:'win-pilot',
          list:async () => [{ name:WIN_PILOT_SKILL.name, description:WIN_PILOT_SKILL.description, whenToUse:WIN_PILOT_SKILL.whenToUse, source:'runtime', provider:'win-pilot', rank:250, invocation:{ modelInvocable:true, userInvocable:true }, locator:'win-pilot' }],
          get:async (_candidate, lookup = {}) => ({ ...tool.skillForAgent(lookup.scope), provider:'win-pilot', invocation:{ modelInvocable:true, userInvocable:true } }),
        }))
        diag('win-pilot scope-aware skill provider registered OK')
      } else if (typeof ctx.skills?.register === 'function') {
        // A host without providers clones content once at registration; the
        // live value is still resolved here rather than shipped as a constant.
        ctx.skills.register(createWinPilotSkill(getSettings().desktopEnvironment, getSettings().browserControl !== false))
        diag('win-pilot skill registered; host without providers requires reload after settings changes')
      } else {
        diag('ctx.skills.register unavailable; win-pilot skill NOT registered')
      }
      ctx.tools.register(tool)
      if (ctx.fiber) hostTools.set(ctx.fiber, tool)
      if (typeof ctx.effect === 'function') ctx.effect(() => async () => {
        if (ctx.fiber) hostTools.delete(ctx.fiber)
        await tool.close()
      }, 'win-pilot.control-session')
      installHostIntegration(ctx, {
        prepare:async () => { await Promise.all([...hostTools.values()].map(active => active.prepareReload())) },
        closeTools:async () => { await Promise.all([...hostTools.values()].map(active => active.close())) },
        cancel:() => { for (const active of hostTools.values()) active.cancelReload() },
      })
      diag('win_pilot tool registered OK')
      console.log(LOG_TAG + ' win_pilot tool registered globally (persistent profile plugin; helper at ' + HELPER_TARGET + ')')
      ensureHelper().catch(() => { /* helper distribution failed; nothing to bootstrap */ })
    }
    const syncTool = loadDefineToolSync()
    try {
      // defineComputerTool has a deterministic plain-object fallback, so tool
      // registration never depends on an async module-resolution race.
      registerWith(syncTool || null)
    } catch (e) {
      diag('register threw: ' + (e && e.stack || e))
      console.error(LOG_TAG + ' registration failed:', e)
    }
  }
  const reservation = reserveComputerUseProvider(ctx)
  return reservation && typeof reservation.then === 'function'
    ? reservation.then(finishRegistration)
    : finishRegistration()
}
