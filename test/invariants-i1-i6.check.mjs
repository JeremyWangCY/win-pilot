import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createActivityReporter } from '../lib/activity.js'
import { canNativeHelperHandle, nativeHelperRequest, stopNativeHelper } from '../lib/native-helper.js'

// I1: click with rs-* snapshot or direct element_id must route to Rust native helper
assert.equal(canNativeHelperHandle('click', { hwnd: 1, element_index: 5, snapshot_id: 'rs-123-1' }), true, 'I1: rs-* click must route to Rust')
assert.equal(canNativeHelperHandle('click', { hwnd: 1, element_id: 'uia:10:42.1' }), true, 'I1: element_id click without snapshot must route to Rust')
assert.equal(canNativeHelperHandle('click', { hwnd: 1, x: 10, y: 20 }), false, 'I1: raw coordinate click stays on PS path')
assert.equal(canNativeHelperHandle('click', { hwnd: 1, element_index: 5, snapshot_id: 'ps-snap-1' }), false, 'I1: PS snapshot click stays on PS path')

// I1 + I4 + I5 source-level contracts
const indexSrc = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
assert.match(indexSrc, /invalidateNativeSnapshot\(\)/, 'I1: PS mutation must invalidate Rust snapshot')
assert.match(indexSrc, /if \(command === 'close' \|\| command === 'restart'\)\s*\{\s*cachedExposure = null/, 'I4: task_desktop close/restart must clear cachedExposure')

const progSrc = fs.readFileSync(new URL('../native/task-desktop/Program.cs', import.meta.url), 'utf8')
assert.match(progSrc, /StopAllHelpers/, 'I5: Task Desktop Worker must broadcast stop/pause/close to BOTH nativeHelper and psHelper')
assert.match(progSrc, /"clear_snapshot"/, 'I1: Task Desktop Worker must invalidate nativeHelper snapshot after psHelper mutation')

const uiaSrc = fs.readFileSync(new URL('../native/helper-rs/src/uia.rs', import.meta.url), 'utf8')
assert.match(uiaSrc, /snap\.control_session_id != control_session_id/, 'I2: Rust resolve_element must check control_session_id')
assert.match(uiaSrc, /snap\.pid != win\.pid/, 'I2: Rust resolve_element must check pid against HWND reuse')
assert.match(uiaSrc, /live_id != \*expected/, 'I2: Rust resolve_element must verify live ElementIdentity')
assert.match(uiaSrc, /"screen_rect"/, 'I6: Rust get_window_state must preserve screen_rect parity')

// I3: activity.begin() must NOT block on slow visual launch, yet must strictly order begin -> finish across rapid back-to-back calls!
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'win-pilot-i3-'))
const reporter = createActivityReporter({
  directory: dir,
  launch: () => new Promise(resolve => setTimeout(resolve, 400)), // simulate slow PS statusbar spawn
})
try {
  const t0 = performance.now()
  await reporter.begin('s1', 'current', { action: 'list_apps', detail: '1' })
  const beginMs = performance.now() - t0
  assert.ok(beginMs < 200, `I3: activity.begin must not block on slow renderer launch (took ${Math.round(beginMs)}ms)`)
  reporter.finish('s1', true)

  await reporter.begin('s1', 'current', { action: 'list_windows', detail: '2' })
  reporter.finish('s1', false)

  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'))
  assert.equal(files.length, 1)
  const data = JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8'))
  assert.deepEqual(
    data.steps.map(s => [s.action, s.state]),
    [['list_apps', 'done'], ['list_windows', 'failed']],
    'I3: rapid consecutive begin/finish calls must never interleave or mislabel steps'
  )
} finally {
  await reporter.close()
  fs.rmSync(dir, { recursive: true, force: true })
}

// Runtime clear_snapshot + list_displays input_desktop_ready check on Rust helper
const disp = await nativeHelperRequest('list_displays', {})
assert.equal(disp.ok, true)
assert.equal(typeof disp.input_desktop_ready, 'boolean', 'list_displays must report input_desktop_ready for Task Desktop DesktopReadiness')
const clr = await nativeHelperRequest('clear_snapshot', {})
assert.equal(clr.ok, true)
stopNativeHelper()

console.log('invariants I1-I6 check PASSED')
