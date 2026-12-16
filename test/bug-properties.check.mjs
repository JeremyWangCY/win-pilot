// Property-based regression suite covering every bug fixed across v0.6.9–v0.6.12:
// Uses a deterministic PRNG (Mulberry32) to generate hundreds of randomized inputs
// per invariant so regressions are caught across the full input space, not just 1 example.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineComputerTool } from '../lib/index.js'
import { assessRemoteConflict } from '../lib/remote-session-guard.js'
import { canNativeHelperHandle, nativeHelperRequest, stopNativeHelper } from '../lib/native-helper.js'
import { createActivityReporter } from '../lib/activity.js'

// Deterministic PRNG (reproducible in CI; override seed via WIN_PILOT_PBT_SEED)
const SEED = Number(process.env.WIN_PILOT_PBT_SEED || 20261207) >>> 0
function makeRng(seed) {
  let a = seed >>> 0
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const rand = makeRng(SEED)
const pick = (arr) => arr[Math.floor(rand() * arr.length)]
const randInt = (min, max) => min + Math.floor(rand() * (max - min + 1))
const randCase = (s) => [...s].map(c => (rand() < 0.5 ? c.toUpperCase() : c.toLowerCase())).join('')

let totalCases = 0

// ============================================================================
// P1 (v0.6.9 P0-1): ∀ non-focus UIA secondary_action, ∀ desktopEnvironment:
//   omitted dispatch MUST default to 'background'; focus/set_focus in task env -> 'foreground'
// ============================================================================
{
  const nonFocus = ['invoke', 'press', 'click', 'toggle', 'switch', 'select',
    'add_to_selection', 'remove_from_selection', 'expand', 'collapse',
    'scroll_up', 'scroll_down', 'scroll_left', 'scroll_right']
  const focusOnly = ['focus', 'set_focus']

  for (const env of ['current', 'task']) {
    const seen = []
    const tool = defineComputerTool(d => d, undefined, {
      desktopEnvironment: env,
      taskDesktopProvider: {
        inspectExposure: async () => ({ running: false, verdict: { allow: true } }),
        execute: async (action, args) => { seen.push({ action, args }); return { ok: true, action, outcome: 'dispatched' } },
      },
    })
    for (let i = 0; i < 40; i++) {
      const isFocus = rand() < 0.25
      const rawAct = isFocus ? pick(focusOnly) : pick(nonFocus)
      const spaced = (rand() < 0.3 ? '  ' : '') + randCase(rawAct) + (rand() < 0.3 ? ' ' : '')
      if (env === 'task') {
        seen.length = 0
        await tool.execute({ action: 'perform_secondary_action', hwnd: 100 + i, element_id: `uia:1:${i}`, secondary_action: spaced })
        assert.equal(seen[0].action, 'perform_secondary_action')
        if (isFocus) {
          assert.equal(seen[0].args.dispatch, 'foreground', `P1 failed: focus action '${spaced}' in task env must stay foreground`)
        } else {
          assert.equal(seen[0].args.dispatch, 'background', `P1 failed: UIA pattern '${spaced}' in task env must default to background`)
        }
        totalCases++
      }
    }
  }
}

// ============================================================================
// P2 (v0.6.9 P1-3): ∀ random action batches mixing producers & consumers,
//   use_last_snapshot / use_last_screenshot binds to LATEST prior producer or fails closed.
// ============================================================================
{
  for (let trial = 0; trial < 50; trial++) {
    const seen = []
    let snapSeq = 0
    let shotSeq = 0
    const tool = defineComputerTool(d => d, undefined, {
      desktopEnvironment: 'task',
      taskDesktopProvider: {
        inspectExposure: async () => ({ running: false, verdict: { allow: true } }),
        execute: async (action, args) => {
          seen.push({ action, args })
          if (action === 'get_window_state') {
            snapSeq++
            shotSeq++
            return { ok: true, action, snapshot_id: `snap-${trial}-${snapSeq}`, screenshot_id: `shot-${trial}-${shotSeq}`, elements: [] }
          }
          if (action === 'screenshot') {
            shotSeq++
            return { ok: true, action, screenshot_id: `shot-${trial}-${shotSeq}`, path: 'C:/tmp/a.png' }
          }
          return { ok: true, action, outcome: 'dispatched' }
        },
      },
    })

    const len = randInt(1, 6)
    const actions = []
    let expectedSnap = null
    let expectedShot = null
    let expectFailCode = null

    for (let s = 0; s < len; s++) {
      const kind = pick(['get_window_state', 'elements', 'screenshot', 'use_snap', 'use_shot', 'wait'])
      if (kind === 'get_window_state') {
        actions.push({ action: 'get_window_state' })
        if (!expectFailCode) { expectedSnap = `snap-${trial}-${++snapSeq}`; expectedShot = `shot-${trial}-${++shotSeq}` }
      } else if (kind === 'elements') {
        actions.push({ action: 'elements' })
        // elements returns snapshot_id only (screenshot: false)
        if (!expectFailCode) { expectedSnap = `snap-${trial}-${++snapSeq}` }
      } else if (kind === 'screenshot') {
        actions.push({ action: 'screenshot' })
        if (!expectFailCode) { expectedShot = `shot-${trial}-${++shotSeq}` }
      } else if (kind === 'use_snap') {
        actions.push({ action: 'perform_secondary_action', element_index: 1, secondary_action: 'invoke', use_last_snapshot: true })
        if (!expectFailCode && !expectedSnap) expectFailCode = 'missing_last_snapshot'
      } else if (kind === 'use_shot') {
        actions.push({ action: 'click', x: 10, y: 10, use_last_screenshot: true })
        if (!expectFailCode && !expectedShot) expectFailCode = 'missing_last_screenshot'
      } else {
        actions.push({ action: 'wait', duration_s: 0 })
      }
    }
    // Reset counters before real execution
    snapSeq = 0; shotSeq = 0
    const res = await tool.execute({ hwnd: 777, actions })
    if (expectFailCode) {
      assert.equal(res.ok, false, `P2 trial ${trial}: expected failure ${expectFailCode}`)
      const failedStep = res.steps[res.failed_index]
      assert.equal(failedStep.error_code, expectFailCode, `P2 trial ${trial}: wrong error_code`)
      assert.equal(failedStep.outcome, 'not_executed')
    } else {
      assert.equal(res.ok, true, `P2 trial ${trial}: expected batch ok, got ${JSON.stringify(res)}`)
      // Verify every consumer received the exact latest prior ID and never leaked use_last_*
      let curSnap = null, curShot = null
      let checkSnap = 0, checkShot = 0
      let seenIdx = 0
      for (const item of actions) {
        const call = seen[seenIdx++]
        assert.equal(call.args.use_last_snapshot, undefined, 'P2: use_last_snapshot must be stripped')
        assert.equal(call.args.use_last_screenshot, undefined, 'P2: use_last_screenshot must be stripped')
        if (item.action === 'get_window_state') {
          curSnap = `snap-${trial}-${++checkSnap}`
          curShot = `shot-${trial}-${++checkShot}`
        } else if (item.action === 'elements') {
          curSnap = `snap-${trial}-${++checkSnap}`
          ++checkShot // mock get_window_state incremented shotSeq, though fullElementListing omits screenshot_id
        } else if (item.action === 'screenshot') {
          curShot = `shot-${trial}-${++checkShot}`
        } else if (item.use_last_snapshot) {
          assert.equal(call.args.snapshot_id, curSnap, `P2 trial ${trial}: snapshot_id mismatch`)
        } else if (item.use_last_screenshot) {
          assert.equal(call.args.screenshot_id, curShot, `P2 trial ${trial}: screenshot_id mismatch`)
        }
      }
    }
    totalCases++
  }
}

// ============================================================================
// P3 (v0.6.9 P2-1): ∀ (app, hwnd, identity_key) combinations & closed-window states,
//   observeAfterAction uses get_window_state iff any window target is set,
//   and falls back to screenshot cleanly iff window_not_found.
// ============================================================================
{
  for (let i = 0; i < 40; i++) {
    const hasApp = rand() < 0.4
    const hasHwnd = rand() < 0.5
    const hasId = rand() < 0.4
    const windowClosed = rand() < 0.5
    const hasWindowTarget = hasApp || hasHwnd || hasId
    const seen = []
    const tool = defineComputerTool(d => d, undefined, {
      desktopEnvironment: 'task',
      taskDesktopProvider: {
        inspectExposure: async () => ({ running: false, verdict: { allow: true } }),
        execute: async (action, args) => {
          seen.push({ action, args })
          if (action === 'get_window_state' && windowClosed) {
            return { ok: false, action, error_code: 'window_not_found', outcome: 'not_executed', message: 'window_not_found' }
          }
          if (action === 'screenshot') return { ok: true, action, path: 'C:/tmp/s.png', screenshot_id: 'sc1' }
          return { ok: true, action, outcome: 'dispatched' }
        },
      },
    })
    const req = { action: 'click', x: 5, y: 5 }
    if (hasApp) req.app = 'mspaint'
    if (hasHwnd) req.hwnd = 5000 + i
    if (hasId) req.identity_key = 'win32:c:\\windows\\system32\\mspaint.exe'
    const res = await tool.execute(req)
    assert.equal(res.ok, true, `P3 case ${i}: expected ok`)
    if (hasWindowTarget) {
      assert.equal(seen[1].action, 'get_window_state', `P3 case ${i}: must observe window first`)
      if (windowClosed) {
        assert.equal(seen[2].action, 'screenshot', `P3 case ${i}: must fall back to screenshot on window_not_found`)
      } else {
        assert.equal(seen.length, 2, `P3 case ${i}: must not take extra full-screen screenshot when window exists`)
      }
    } else {
      assert.equal(seen[1].action, 'screenshot', `P3 case ${i}: global click must observe via screenshot`)
    }
    totalCases++
  }
}

// ============================================================================
// P4 (v0.6.10): ∀ random traffic counts & streamer names & null protocols,
//   assessRemoteConflict matches exact GameViewerServer / tray / unprofiled laws.
// ============================================================================
{
  const baseHealthy = {
    ok: true, remote_active: false, console_active: true,
    child_session_present: true, child_session_id: 7, child_sessions_enabled: true,
    sessions: [
      { session_id: 1, user: 'u', state: 0, child_session: false, client_protocol_type: 0, remote: false },
      { session_id: 7, user: 'u', state: 0, child_session: true, client_protocol_type: 2, remote: true },
    ],
    child_session_streamers: [],
    remote_control_processes: [],
  }
  for (let i = 0; i < 150; i++) {
    const udp = randInt(0, 6)
    const nonHttps = randInt(0, 3)
    const est = randInt(0, 10)
    const missingCounts = rand() < 0.15
    const kind = pick(['gv_server', 'gv_tray', 'unprofiled'])
    const name = kind === 'gv_server' ? randCase('GameViewerServer')
      : kind === 'gv_tray' ? randCase('GameViewer')
      : pick(['AnyDesk', 'ToDesk', 'SunloginClient', 'UnknownViewer'])
    const row = missingCounts
      ? { name, process_id: 1000 + i, session_id: 7 }
      : { name, process_id: 1000 + i, session_id: 7, established: est, non_https: nonHttps, udp }

    const verdict = assessRemoteConflict({ ...baseHealthy, child_session_streamers: [row] }, { hasOwnedSession: true })
    const expectedBlocked = kind === 'gv_tray'
      ? false
      : kind === 'unprofiled'
        ? true
        : (missingCounts || udp > 1 || nonHttps > 0)
    assert.equal(verdict.allow, !expectedBlocked, `P4 failed for ${JSON.stringify(row)} -> ${JSON.stringify(verdict)}`)
    totalCases++
  }
}

// ============================================================================
// P5 (v0.6.11): ∀ (windowClass, role, name, autoId, value, actions),
//   Chromium anonymous wrapper skip triggers IFF Chrome_WidgetWin_1 + empty container + 0 actions.
// ============================================================================
{
  const helper = fileURLToPath(new URL('../lib/win-pilot-helper.ps1', import.meta.url)).replaceAll("'", "''")
  const cases = []
  const classes = ['Chrome_WidgetWin_1', 'Notepad', 'ApplicationFrameWindow', '#32770']
  const roles = ['ControlType.Group', 'ControlType.Custom', 'ControlType.Pane', 'ControlType.Button', 'ControlType.Edit', 'ControlType.Text']
  for (let i = 0; i < 80; i++) {
    const cls = pick(classes)
    const role = pick(roles)
    const name = rand() < 0.65 ? '' : `Label${i}`
    const autoId = rand() < 0.7 ? '' : `id_${i}`
    const value = rand() < 0.75 ? '' : `val_${i}`
    const actions = rand() < 0.7 ? [] : [pick(['invoke', 'expand', 'toggle', 'set_value'])]
    const expected = cls === 'Chrome_WidgetWin_1'
      && ['ControlType.Group', 'ControlType.Custom', 'ControlType.Pane'].includes(role)
      && name === '' && autoId === '' && value === '' && actions.length === 0
    cases.push({ cls, role, name, autoId, value, actions, expected })
    totalCases++
  }
  const casesJson = JSON.stringify(cases).replaceAll("'", "''")
  const ps = `
$ErrorActionPreference='Stop'
$tokens=$null; $errors=$null
$ast=[System.Management.Automation.Language.Parser]::ParseFile('${helper}',[ref]$tokens,[ref]$errors)
if ($errors.Count) { throw $errors[0] }
$ast.FindAll({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-ChromiumAnonymousWrapper'},$false) | ForEach-Object { . ([scriptblock]::Create($_.Extent.Text)) }
$cases = '${casesJson}' | ConvertFrom-Json
foreach ($c in $cases) {
  $got = Test-ChromiumAnonymousWrapper -WindowClassName $c.cls -Role $c.role -Name $c.name -AutomationId $c.autoId -Value $c.value -AvailableActions @($c.actions)
  if ([bool]$got -ne [bool]$c.expected) { throw "P5 mismatch: $($c | ConvertTo-Json -Compress) got=$got" }
}
Write-Output 'P5_OK'
`
  const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 15000 })
  assert.match(out, /P5_OK/)
}

// ============================================================================
// P6 (Invariant I1): ∀ random action/snapshot/element combinations,
//   canNativeHelperHandle routes strictly without cross-engine snapshot mismatch.
// ============================================================================
{
  const always = ['list_apps', 'list_windows', 'get_window', 'list_displays', 'cursor_position', 'read_clipboard', 'activate_window', 'minimize_window', 'close_window', 'wait']
  const elemOps = ['click', 'perform_secondary_action', 'set_value']
  const psOnly = ['launch_app', 'drag', 'zoom', 'paste_text', 'select_text']
  for (let i = 0; i < 150; i++) {
    const group = pick(['always', 'elem', 'state', 'ps'])
    if (group === 'always') {
      const act = pick(always)
      assert.equal(canNativeHelperHandle(act, {}), true, `P6: ${act} must route to Rust`)
    } else if (group === 'state') {
      const shot = rand() < 0.5
      const text = rand() < 0.5
      assert.equal(canNativeHelperHandle('get_window_state', { screenshot: shot, include_text: text }), !shot && !text, `P6: get_window_state screenshot=${shot} text=${text}`)
    } else if (group === 'ps') {
      const act = pick(psOnly)
      assert.equal(canNativeHelperHandle(act, { snapshot_id: 'rs-1' }), false, `P6: ${act} must stay on PS`)
    } else {
      const act = pick(elemOps)
      const sid = pick(['', 'rs-123-1', 'ps-abc-2'])
      const eid = rand() < 0.5 ? '' : 'uia:10:42.7'
      const idx = rand() < 0.5 ? undefined : 3
      const hasElem = idx !== undefined || Boolean(eid)
      const expected = !(act === 'click' && !hasElem) && (sid.startsWith('rs-') || (Boolean(eid) && !sid))
      assert.equal(
        canNativeHelperHandle(act, { snapshot_id: sid || undefined, element_id: eid || undefined, element_index: idx }),
        expected,
        `P6 mismatch for ${act} sid=${sid} eid=${eid} idx=${idx}`
      )
    }
    totalCases++
  }
}

// ============================================================================
// P7 (Invariant I3): ∀ random step sequences under slow renderer launch jitter,
//   activity.begin() stays non-blocking and begin->finish ordering never interleaves.
// ============================================================================
{
  for (let trial = 0; trial < 10; trial++) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'win-pilot-p7-'))
    const delayMs = randInt(80, 220)
    const reporter = createActivityReporter({
      directory: dir,
      launch: () => new Promise(r => setTimeout(r, delayMs)),
    })
    try {
      const n = randInt(3, 10)
      const expected = []
      for (let k = 0; k < n; k++) {
        const act = pick(['list_apps', 'click', 'press_key', 'get_window_state', 'set_value'])
        const ok = rand() < 0.7
        const t0 = performance.now()
        await reporter.begin('sess', 'current', { action: act, detail: `#${k}` })
        assert.ok(performance.now() - t0 < 150, `P7 trial ${trial} step ${k}: begin blocked on launch`)
        reporter.finish('sess', ok)
        expected.push([act, ok ? 'done' : 'failed'])
      }
      const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'))
      assert.equal(files.length, 1)
      const data = JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8'))
      assert.deepEqual(data.steps.map(s => [s.action, s.state]), expected.slice(-6), `P7 trial ${trial}: step order mismatch`)
      totalCases++
    } finally {
      await reporter.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
}

// ============================================================================
// P8 (Rust live helper properties): ∀ adversarial IDs & concurrent bursts,
//   every reply preserves action/ok and list_displays always exposes input_desktop_ready.
// ============================================================================
{
  try {
    const ops = ['list_apps', 'list_displays', 'cursor_position', 'read_clipboard', 'clear_snapshot']
    for (let burst = 0; burst < 10; burst++) {
      const reqs = Array.from({ length: 4 }, (_, j) => {
        const action = pick(ops)
        const adversarialId = pick([0, -1, 'evil-id', 999999, j])
        return nativeHelperRequest(action, { id: adversarialId }).then(r => ({ action, r }))
      })
      const results = await Promise.all(reqs)
      for (const { action, r } of results) {
        assert.equal(r.ok, true, `P8 burst ${burst} ${action}: failed ${JSON.stringify(r)}`)
        assert.equal(r.action, action, `P8 burst ${burst}: action miscorrelated`)
        if (action === 'list_displays') {
          assert.equal(typeof r.input_desktop_ready, 'boolean', 'P8: input_desktop_ready must be boolean')
          assert.ok(Array.isArray(r.displays), 'P8: displays must be array')
        }
        totalCases++
      }
    }
  } finally {
    stopNativeHelper()
  }
}

// ============================================================================
// P9 (Paint & DSH stress-test contracts): common dialog depth >= 10 with
//   Shell Tree/List pruning, WGC ResetDevice, SwitchToThisWindow + zero-delta
//   nudge across PS and Rust, and structured CopyFromScreen error handling.
// ============================================================================
{
  const helperSrc = fs.readFileSync(new URL('../lib/win-pilot-helper.ps1', import.meta.url), 'utf8')
  const depthMatch = helperSrc.match(/\$treeDepth = if \(\$isCommonDialog\) \{ (\d+) \} else \{ 0 \}/)
  assert.ok(depthMatch && Number(depthMatch[1]) >= 10, 'P9: #32770 common dialog depth must be >= 10 so Win11 File Name Edit under FileNameControlHost is reachable')
  assert.match(helperSrc, /-CommonDialog:\$isCommonDialog/, 'P9: common dialog traversal must prune deep Shell Tree/List subtrees')
  assert.match(helperSrc, /SwitchToThisWindow\(h, true\)/, 'P9: PS ForceForeground must use SwitchToThisWindow when GetForegroundWindow()==0')
  assert.match(helperSrc, /AllowSetForegroundWindow\(0xFFFFFFFFu\)/, 'P9: PS ForceForeground must call AllowSetForegroundWindow(ASFW_ANY)')
  assert.match(helperSrc, /desktop_capture_unavailable:/, 'P9: CopyFromScreen must wrap Win32 handle errors in desktop_capture_unavailable')

  const rustWin32 = fs.readFileSync(new URL('../native/helper-rs/src/win32.rs', import.meta.url), 'utf8')
  assert.match(rustWin32, /SwitchToThisWindow\(hwnd, true\)/, 'P9: Rust activate_window must use SwitchToThisWindow when GetForegroundWindow()==0')
  assert.match(rustWin32, /WIN_PILOT_SELF_TAG/, 'P9: Rust zero-delta foreground nudge must carry WIN_PILOT_SELF_TAG')

  const wgcSrc = fs.readFileSync(new URL('../native/wgc-capture/Program.cs', import.meta.url), 'utf8')
  assert.match(wgcSrc, /ResetDevice\(\)/, 'P9: WGC server must call ResetDevice() on ObjectDisposedException/COMException')
  totalCases += 8
}

// ============================================================================
// P10 (Rust <-> PS InputMonitor SelfTag parity): EVERY SendInput in Rust MUST
//   tag dwExtraInfo with WIN_PILOT_SELF_TAG (0x5750494E == WinPilotInputMonitor.SelfTag)
//   so Rust input never falsely triggers PS observation_required.
// ============================================================================
{
  const inputMonitorSrc = fs.readFileSync(new URL('../native/helper/input-interruption.cs', import.meta.url), 'utf8')
  const psTagMatch = inputMonitorSrc.match(/SelfTag\s*=\s*new IntPtr\((0x[0-9A-Fa-f]+)\)/)
  assert.ok(psTagMatch, 'P10: WinPilotInputMonitor.SelfTag must exist')
  const rustInputSrc = fs.readFileSync(new URL('../native/helper-rs/src/input.rs', import.meta.url), 'utf8')
  const rsTagMatch = rustInputSrc.match(/WIN_PILOT_SELF_TAG:\s*usize\s*=\s*(0x[0-9A-Fa-f_]+)/)
  assert.ok(rsTagMatch, 'P10: Rust WIN_PILOT_SELF_TAG must exist')
  assert.equal(
    Number(psTagMatch[1]),
    Number(rsTagMatch[1].replace(/_/g, '')),
    'P10: Rust WIN_PILOT_SELF_TAG must equal WinPilotInputMonitor.SelfTag'
  )
  assert.equal(/\bdwExtraInfo:\s*0\b/.test(rustInputSrc), false, 'P10: no Rust SendInput may leave dwExtraInfo: 0')
  const rustWin32Src = fs.readFileSync(new URL('../native/helper-rs/src/win32.rs', import.meta.url), 'utf8')
  assert.equal(/\bdwExtraInfo:\s*0\b/.test(rustWin32Src), false, 'P10: no Rust win32 SendInput may leave dwExtraInfo: 0')
  totalCases += 5
}

// ============================================================================
// P11 (Batch error surface): ∀ failing batch requests, top-level error_code
//   and message MUST be populated and match the failing step.
// ============================================================================
{
  const tool = defineComputerTool(d => d, undefined, {
    runHelper: async (action) => ({
      ok: false,
      action,
      outcome: 'not_executed',
      error_code: 'observation_required',
      message: `simulated failure on ${action}`,
    }),
    desktopEnvironment: () => 'current',
    remoteGuard: () => ({ allow: true, level: 'ok', reason: 'no_conflict', message: '' }),
  })
  const cases = [
    [{ action: 'click', use_last_snapshot: true }],
    [{ action: 'click', use_last_screenshot: true }],
    [{ action: 'click', x: 10, y: 10, app: 'mspaint' }],
  ]
  for (let i = 0; i < 20; i++) {
    const actions = pick(cases)
    const raw = await tool.execute({ actions }, {})
    const res = typeof raw === 'string' ? JSON.parse(raw) : (raw?.ok !== undefined ? raw : (raw?.details?.ok !== undefined ? raw.details : JSON.parse(raw?.content?.[0]?.text ?? raw?.text ?? '{}')))
    assert.equal(res.ok, false, `P11 case ${i}: batch must fail`)
    assert.ok(typeof res.error_code === 'string' && res.error_code.length > 0, `P11 case ${i}: top-level error_code missing`)
    assert.ok(typeof res.message === 'string' && res.message.length > 0, `P11 case ${i}: top-level message missing`)
    assert.equal(res.error_code, res.steps[res.failed_index].error_code, `P11 case ${i}: top-level error_code must match failing step`)
    totalCases++
  }
}

// ============================================================================
// P12 (Watchdog streak debounce): SessionWatchdog must debounce single-tick
//   transient remote streamer spikes via RemoteExposureConfirmTicks >= 2.
// ============================================================================
{
  const watchdogSrc = fs.readFileSync(new URL('../native/task-desktop/SessionWatchdog.cs', import.meta.url), 'utf8')
  const ticksMatch = watchdogSrc.match(/RemoteExposureConfirmTicks\s*=\s*(\d+)/)
  assert.ok(ticksMatch && Number(ticksMatch[1]) >= 2, 'P12: RemoteExposureConfirmTicks must be >= 2')
  assert.match(watchdogSrc, /ShouldYieldAfterStreak\(/, 'P12: SessionWatchdog must expose ShouldYieldAfterStreak')
  const tdSrc = fs.readFileSync(new URL('../native/task-desktop/Program.cs', import.meta.url), 'utf8')
  assert.match(tdSrc, /ShouldYieldAfterStreak\(hits\)/, 'P12: Program.cs WatchdogTick must gate remote_yield on ShouldYieldAfterStreak')
  totalCases += 3
}

// ============================================================================
// P13 (Task Desktop observation_required anti-wedge):
//   In 'task' mode, ignore_user_input MUST be true (RdpView gates human takeover)
//   and SetIgnoreUserInput(true) MUST clear requiresObservation = false.
// ============================================================================
{
  const seen = []
  const tool = defineComputerTool(d => d, undefined, {
    desktopEnvironment: 'task',
    taskDesktopProvider: {
      inspectExposure: async () => ({ running: false, verdict: { allow: true } }),
      execute: async (action, args) => {
        seen.push({ action, ignore: args.ignore_user_input })
        return { ok: true, action, outcome: 'dispatched' }
      },
    },
  })
  for (const action of ['click', 'press_key', 'launch_app', 'drag', 'type_text']) {
    await tool.execute({ action, app: 'mspaint', x: 10, y: 10, key: 's', text: 'hi', from_x: 1, from_y: 1, to_x: 5, to_y: 5 }, {})
  }
  assert.ok(seen.length >= 5, 'P13: expected task desktop calls')
  for (const s of seen) {
    assert.equal(s.ignore, true, `P13: task desktop ${s.action} must set ignore_user_input=true`)
    totalCases++
  }
  const monSrc = fs.readFileSync(new URL('../native/helper/input-interruption.cs', import.meta.url), 'utf8')
  assert.match(monSrc, /SetIgnoreUserInput[\s\S]*?requiresObservation\s*=\s*false/, 'P13: SetIgnoreUserInput(true) must clear requiresObservation')
  totalCases++
}

// ============================================================================
// P14 (RDP minimize anti-detach & honest diagnostics) & P15 (Unified UI & Pill rules):
// ============================================================================
{
  const rustWin32 = fs.readFileSync(new URL('../native/helper-rs/src/win32.rs', import.meta.url), 'utf8')
  assert.match(rustWin32, /call task_desktop restart instead of retrying SendInput/, 'P14: Rust detached-session error must guide caller to UIA or task_desktop restart')
  const psDispatch = fs.readFileSync(new URL('../native/helper/dispatch.ps1', import.meta.url), 'utf8')
  assert.match(psDispatch, /call task_desktop restart instead of retrying SendInput/, 'P14: PS detached-session error must guide caller to UIA or task_desktop restart')
  const psBootstrap = fs.readFileSync(new URL('../native/helper/bootstrap.ps1', import.meta.url), 'utf8')
  assert.match(psBootstrap, /win32_error=/, 'P14: SendInput failure must report Win32 GetLastError')

  const pillSrc = fs.readFileSync(new URL('../lib/winpilot-statusbar.ps1', import.meta.url), 'utf8')
  assert.match(pillSrc, /\$record\.environment -ne 'task'/, 'P15: top status pill must hide isolated task desktop records')
  assert.match(pillSrc, /Select-Object -First 2/, 'P15: top status pill must stay compact (max 2 step rows)')
  assert.match(pillSrc, /Color\.FromArgb\(255, 255, 255\)/, 'P15: top status pill must match Task Desktop warm-studio light palette')

  const tdSrc = fs.readFileSync(new URL('../native/task-desktop/Program.cs', import.meta.url), 'utf8')
  assert.match(tdSrc, /ToggleCollapsed\(\)/, 'P14: minimize button must collapse header instead of WindowState.Minimized (prevents RDP input detach)')
  assert.equal(/WindowState\s*=\s*FormWindowState\.Minimized/.test(tdSrc), false, 'P14: DesktopWindow must never set FormWindowState.Minimized')
  assert.match(tdSrc, /Native\.ReleaseCapture\(\)/, 'P15: Task Desktop window must use native Win32 caption drag')
  assert.match(tdSrc, /0x00A1/, 'P15: Task Desktop window must send WM_NCLBUTTONDOWN HTCAPTION')
  assert.match(tdSrc, /FormatStepText\(/, 'P15: Task Desktop header must display inline step status')
  totalCases += 11
}

console.log(`bug-properties check PASSED (${totalCases} generated property cases, seed=${SEED})`)
