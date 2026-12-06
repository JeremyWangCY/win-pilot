// list_windows `fields` projection.
//
// Every window carries foreground/id/minimized/rect/process_name/title/app/pid/
// hwnd. For a caller that only needs "which windows exist", that is the bulk of
// a multi-kilobyte reply, and 运维 reported the token cost as feedback 3.
//
// `fields` projects each entry to the named keys. An unknown key must be refused
// with the available list: silently dropping it would let a caller believe it had
// asked for a key it never received.
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { defineComputerTool, stopDaemon } from '../lib/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const tool = defineComputerTool(value => value, {})

let fixturePid = 0
try {
  let full = await tool.execute({ action: 'list_windows' })
  assert.equal(full.ok, true, JSON.stringify(full))
  assert.ok(Array.isArray(full.windows), 'list_windows must return a windows array')

  // On a bare desktop (e.g., CI or an isolated runner) no windows may be open yet;
  // spawn our own owned fixture so the projection assertion still exercises real entries.
  if (full.windows.length === 0) {
    const fixturePath = path.join(__dirname, 'fixtures', 'native-window.ps1')
    const launched = await tool.execute({
      action: 'launch_app',
      name: `powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${fixturePath}"`,
    })
    fixturePid = Number.isSafeInteger(launched.pid) ? launched.pid : 0
    assert.ok(fixturePid > 0, `owned fixture launch must return a PID: ${JSON.stringify(launched)}`)
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      full = await tool.execute({ action: 'list_windows' })
      if (full.ok && Array.isArray(full.windows) && full.windows.length > 0) break
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
  assert.ok(full.windows.length > 0, 'the desktop must expose at least one window')

  const projected = await tool.execute({ action: 'list_windows', fields: 'hwnd,title' })
  assert.equal(projected.ok, true, JSON.stringify(projected))
  assert.deepEqual(projected.fields, ['hwnd', 'title'], `the applied projection must be reported: ${JSON.stringify(projected.fields)}`)
  assert.equal(projected.window_count, full.window_count, 'projection must not change which windows are listed')
  assert.equal(projected.windows.length, full.windows.length, 'projection must keep every window')
  for (const window of projected.windows) {
    assert.deepEqual(
      Object.keys(window).sort(),
      ['hwnd', 'title'],
      `a projected entry must carry exactly the requested keys: ${JSON.stringify(window)}`
    )
  }
  // Same windows, allowing for the desktop changing between the two calls: a
  // window can open or close while the check runs, so compare membership rather
  // than order.
  assert.deepEqual(
    projected.windows.map(window => window.hwnd).sort((a, b) => a - b),
    full.windows.map(window => window.hwnd).sort((a, b) => a - b),
    'projection must preserve window identity'
  )

  const projectedArray = await tool.execute({ action: 'list_windows', fields: ['hwnd', 'title'] })
  assert.equal(projectedArray.ok, true, JSON.stringify(projectedArray))
  assert.deepEqual(projectedArray.fields, ['hwnd', 'title'])
  for (const window of projectedArray.windows) {
    assert.deepEqual(Object.keys(window).sort(), ['hwnd', 'title'])
  }

  const fullWindowsBytes = JSON.stringify(full.windows).length
  const projectedWindowsBytes = JSON.stringify(projected.windows).length
  assert.ok(
    projectedWindowsBytes < fullWindowsBytes * 0.5,
    `projecting to two keys must cut the windows payload substantially: ${projectedWindowsBytes} vs ${fullWindowsBytes} bytes`
  )

  const refused = await tool.execute({ action: 'list_windows', fields: 'hwnd,bogus' })
  assert.equal(refused.ok, false, `an unknown field must be refused: ${JSON.stringify(refused)}`)
  assert.match(String(refused.message), /unknown fields: bogus/, `the error must name the bad key: ${refused.message}`)
  assert.match(String(refused.message), /available:.*hwnd/, `the error must list the available keys: ${refused.message}`)

  console.log(`list windows fields check PASSED (${fullWindowsBytes} -> ${projectedWindowsBytes} bytes)`)
} finally {
  if (fixturePid > 0) {
    try { execFileSync('taskkill', ['/PID', String(fixturePid), '/T', '/F'], { windowsHide: true, timeout: 10000, stdio: 'ignore' }) } catch { /* fixture already exited */ }
  }
  stopDaemon()
}
