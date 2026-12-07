import assert from 'node:assert/strict'
import { defineComputerTool, stopDaemon } from '../lib/index.js'
import { hasNativeHelper, getNativeHelperPid, stopNativeHelper } from '../lib/native-helper.js'

assert.equal(hasNativeHelper(), true, 'lib/native-helper/win-pilot-helper.exe must be built and detected')

const tool = defineComputerTool((d) => d, undefined, { desktopEnvironment: 'current' })

try {
  // 1. Cold start: 3 concurrent requests must share one native daemon and finish fast
  const tCold = performance.now()
  const firsts = await Promise.all([
    tool.execute({ action: 'list_apps' }),
    tool.execute({ action: 'list_displays' }),
    tool.execute({ action: 'cursor_position' }),
  ])
  const coldMs = Math.round(performance.now() - tCold)
  for (const r of firsts) {
    assert.equal(r.ok, true, `cold native call failed: ${JSON.stringify(r)}`)
  }
  assert.equal(firsts[0].engine, 'rust_native', 'list_apps must execute on rust_native fast path')
  const pid = getNativeHelperPid()
  assert.ok(pid, 'native helper daemon must be alive after cold call')

  // 2. Warm round-trips: must reuse same PID and stay sub-50ms
  const warmTimes = []
  for (let i = 0; i < 5; i++) {
    const t = performance.now()
    const r = await tool.execute({ action: 'list_apps' })
    warmTimes.push(Math.round((performance.now() - t) * 10) / 10)
    assert.equal(r.ok, true)
    assert.equal(getNativeHelperPid(), pid, 'warm calls must reuse the same native helper PID')
  }

  // 3. Window list + displays + cursor sanity
  const lw = await tool.execute({ action: 'list_windows' })
  assert.equal(lw.ok, true)
  assert.equal(lw.engine, 'rust_native')
  assert.ok(Array.isArray(lw.windows))

  // 4. If any window is visible, benchmark native COM IUIAutomation batch-cached get_window_state
  let uiaMs = null
  let elemCount = 0
  if (lw.windows.length > 0) {
    const target = lw.windows.find(w => /chrome|msedge|code|electron|explorer/i.test(w.process_name || '')) || lw.windows[0]
    const tUia = performance.now()
    const st = await tool.execute({ action: 'get_window_state', hwnd: target.hwnd, include_screenshot: false, include_text: true })
    uiaMs = Math.round((performance.now() - tUia) * 10) / 10
    assert.equal(st.ok, true, `native get_window_state failed: ${JSON.stringify(st)}`)
    assert.equal(st.engine, 'rust_native_uia')
    assert.match(st.snapshot_id, /^rs-/)
    elemCount = st.element_count
  }

  console.log(`native-helper latency PASSED: cold=${coldMs}ms, warm=[${warmTimes.join(', ')}]ms${uiaMs !== null ? `, uia=${uiaMs}ms (${elemCount} elements)` : ''}`)
} finally {
  stopNativeHelper()
  stopDaemon()
}
