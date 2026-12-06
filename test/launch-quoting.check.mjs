// Regression: a quoted launch argument containing spaces must reach the child
// process intact.
//
// `Split-AppCommand` strips the quotes it uses to tokenize, and
// `Start-Process -ArgumentList` joins the array with plain spaces. A stripped
// `C:\Program Files\App\app.exe` argument therefore arrived as two arguments and
// the launched process got a truncated path — silently, since the launch itself
// succeeded. The fixture is copied into a directory with a space so the test
// fails on that behaviour instead of depending on where the repo happens to live.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { defineComputerTool, stopDaemon } from '../lib/index.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const fixtureSource = path.join(root, 'test', 'fixtures', 'native-window.ps1')
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'win-pilot quoting '))
const fixture = path.join(scratch, 'native window fixture.ps1')
fs.copyFileSync(fixtureSource, fixture)
assert.ok(fixture.includes(' '), 'the fixture path must contain a space for this regression to be meaningful')

const tool = defineComputerTool(value => value, {})
let fixtureHwnd = 0

try {
  const launched = await tool.execute({
    action: 'launch_app',
    name: `powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${fixture}"`,
  })
  assert.equal(launched.ok, true, `quoted launch must succeed: ${JSON.stringify(launched)}`)
  assert.ok(
    Number.isInteger(launched.pid) && launched.pid > 0,
    `quoted launch must report the started process: ${JSON.stringify(launched)}`
  )
  // The child only survives when the whole quoted path survived: a truncated
  // `-File` path makes PowerShell exit immediately without a window.
  const deadline = Date.now() + 20000
  let window = null
  while (Date.now() < deadline) {
    const listed = await tool.execute({ action: 'list_windows', app: String(launched.pid) })
    window = listed.windows?.find(entry => entry.title === 'Win-Pilot native test fixture') || null
    if (window) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.ok(window, `the fixture launched through a quoted spaced path must expose its window: ${JSON.stringify(window)}`)
  fixtureHwnd = window.hwnd
} finally {
  if (fixtureHwnd) {
    try { await tool.execute({ action: 'close_window', hwnd: fixtureHwnd }) } catch { /* best effort cleanup */ }
  }
  try {
    execFileSync('taskkill', ['/FI', 'WINDOWTITLE eq Win-Pilot native test fixture', '/F'], { windowsHide: true, stdio: 'ignore' })
  } catch { /* no fixture remains */ }
  try { fs.rmSync(scratch, { recursive: true, force: true }) } catch { /* temp dir cleanup is best effort */ }
  stopDaemon()
}

console.log('launch quoting check PASSED')
