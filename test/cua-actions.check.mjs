import assert from 'node:assert/strict'
import { defineComputerTool, normalizeComputerAction } from '../lib/index.js'

const tool = defineComputerTool((value) => value, {})
const parameters = tool.parameters.properties
const actionEnum = parameters.action.enum
assert.deepEqual(actionEnum.slice(0, 14), [
  'list_apps', 'list_windows', 'get_window', 'launch_app', 'get_window_state',
  'click', 'press_key', 'type_text', 'scroll', 'set_value', 'drag',
  'perform_secondary_action', 'activate_window', 'minimize_window',
])
for (const removed of ['get_app_state', 'open_app', 'click_element', 'key', 'perform_action']) {
  assert.ok(!actionEnum.includes(removed), `legacy action must not be model-callable: ${removed}`)
}
assert.equal(parameters.keys.type, 'array')
assert.equal(parameters.path.type, 'array', 'drag path must use a Gemini-compatible array schema')
assert.equal(parameters.path.items.type, 'object', 'drag path points must have one unambiguous type')
assert.equal(parameters.screenshot_path.type, 'string', 'zoom must expose a separate screenshot path')
assert.equal(parameters.start.description,
  'Character offset for select_text (start of range, or caret when length is 0), or zero-based start character for browser_replace range replacement.')
assert.equal(parameters.actions.type, 'array')
assert.equal(parameters.action.required, undefined, 'action is optional when an ordered actions array is supplied')
assert.ok(parameters.url, 'computer schema must expose initial browser URL')
assert.equal(parameters.activate.type, 'boolean', 'launch_app foreground activation must be model-callable')
assert.ok(parameters.include_text, 'computer schema must expose screenshot-first include_text control')
assert.match(parameters.include_text.description, /default true/i)
assert.ok(actionEnum.includes('browser_observe'), 'browser_observe must remain model-callable')
assert.ok(actionEnum.includes('browser_upload'), 'browser_upload must remain model-callable')
assert.ok(actionEnum.includes('browser_click_point'), 'browser_click_point must remain model-callable')
assert.equal(parameters.browser.type, 'object', 'computer schema must expose reusable browser targets')
assert.match(parameters.browser_element.description, /@eN/, 'browser_element must document compact semantic refs')
assert.equal(parameters.files.type, 'array', 'browser_upload must expose explicit local file paths')
assert.equal(parameters.with_screenshot.type, 'boolean', 'browser observations must expose screenshot binding control')
assert.match(parameters.screenshot_id.description, /browser_click_point/, 'screenshot_id must document browser coordinate binding')
assert.equal(normalizeComputerAction({ action: 'browser_observe', browser: { endpoint: 'ws://127.0.0.1:9222/devtools/browser/test', tab_id: 'tab-1' } }).args.browser_endpoint, 'ws://127.0.0.1:9222/devtools/browser/test')
assert.equal(normalizeComputerAction({ action: 'browser_observe', browser: { endpoint: 'ws://127.0.0.1:9222/devtools/browser/test', tab_id: 'tab-1' } }).args.tab_id, 'tab-1')

assert.deepEqual(normalizeComputerAction({ action: 'scroll', x: 10, y: 20, scrollX: 240, scrollY: 0 }).args, {
  action: 'scroll', x: 10, y: 20, scrollX: 240, scrollY: 0, scroll_x: 240, scroll_y: 0, amount: 2, direction: 'right',
})
assert.deepEqual(normalizeComputerAction({ action: 'scroll', scroll_x: 120, scroll_y: -240 }).args.scroll_components, [
  { amount: 1, direction: 'right' },
  { amount: 2, direction: 'up' },
])
assert.deepEqual(normalizeComputerAction({ action: 'drag', path: [[1, 2], [30, 40], [50, 60]] }).args, {
  action: 'drag', path: [[1, 2], [30, 40], [50, 60]], from_x: 1, from_y: 2, to_x: 50, to_y: 60,
})
assert.deepEqual(normalizeComputerAction({ action: 'zoom', screenshot_path: 'C:\\capture.png' }).args, {
  action: 'zoom', path: 'C:\\capture.png',
})
assert.deepEqual(normalizeComputerAction({ action: 'zoom', path: 'C:\\legacy.png' }).args, {
  action: 'zoom', path: 'C:\\legacy.png',
})
assert.equal(normalizeComputerAction({ action: 'click', keys: ['CTRL'], x: 1, y: 2 }).args.modifiers, 'CTRL')
assert.equal(normalizeComputerAction({ action: 'click', screenshotId: 'shot-1' }).args.screenshot_id, 'shot-1')
assert.equal(normalizeComputerAction({ action: 'click', mouse_button: 'l' }).args.button, 'left')
assert.equal(normalizeComputerAction({ action: 'click', mouse_button: 'r' }).args.button, 'right')
assert.equal(normalizeComputerAction({ action: 'click', mouse_button: 'm' }).args.button, 'middle')
assert.equal(normalizeComputerAction({ action: 'click', button: 'wheel' }).args.button, 'middle')
for (const button of ['left', 'right', 'middle', 'wheel', 'back', 'forward']) {
  assert.ok(parameters.button.enum.includes(button), `Click button must be model-callable: ${button}`)
}
assert.deepEqual(normalizeComputerAction({ action: 'get_window_state', window: { id: 42, app: 'notepad.exe' }, include_screenshot: false }), {
  requestedAction: 'get_window_state', action: 'get_window_state', args: { action: 'get_window_state', window: { id: 42, app: 'notepad.exe' }, include_screenshot: false, hwnd: 42, app: 'notepad.exe', screenshot: false },
})
// list_windows exposes both `id` and `hwnd`; a caller reading either one into the
// window object must hit that exact window. Dropping `hwnd` used to leave the
// target empty, so the helper auto-picked an unrelated window and reported
// success against the wrong one.
for (const handleKey of ['hwnd', 'handle']) {
  const normalized = normalizeComputerAction({ action: 'get_window_state', window: { [handleKey]: 132454 } })
  assert.equal(normalized.args.hwnd, 132454, `window.${handleKey} must become the target hwnd`)
}
assert.equal(normalizeComputerAction({ action: 'get_window_state', window: { id: 7, hwnd: 132454 } }).args.hwnd, 7,
  'window.id keeps precedence when a caller supplies both')
assert.equal(normalizeComputerAction({ action: 'get_window_state', hwnd: 99, window: { hwnd: 132454 } }).args.hwnd, 99,
  'an explicit top-level hwnd always wins over the window object')
assert.equal(normalizeComputerAction({ action: 'get_window_state', window: { hwnd: '132454' } }).args.hwnd, 132454,
  'a numeric string handle is accepted rather than dropped')
assert.equal(normalizeComputerAction({ action: 'get_window_state', window: { app: 'Feishu' } }).args.hwnd, undefined,
  'a window object with only an app must not invent an hwnd')
assert.deepEqual(normalizeComputerAction({ action: 'launch_app', app: 'notepad.exe' }), {
  requestedAction: 'launch_app', action: 'launch_app', args: { action: 'launch_app', name: 'notepad.exe' },
})
assert.equal(normalizeComputerAction({ action: 'press_key', window: { id: 42, app: 'notepad.exe' }, key: 'Return' }).action, 'press_key')
assert.equal(normalizeComputerAction({ action: 'type_text', text: 'hello' }).action, 'type_text')
assert.deepEqual(normalizeComputerAction({ action: 'double_click', x: 7, y: 9 }), {
  requestedAction: 'double_click', action: 'click', args: { action: 'click', x: 7, y: 9, click_count: 2 },
})
assert.deepEqual(normalizeComputerAction({ action: 'type', text: 'hello' }), {
  requestedAction: 'type', action: 'type_text', args: { action: 'type_text', text: 'hello' },
})
assert.deepEqual(normalizeComputerAction({ action: 'keypress', keys: ['CTRL', 'L'] }), {
  requestedAction: 'keypress', action: 'press_key', args: { action: 'press_key', keys: ['CTRL', 'L'], key: 'CTRL+L' },
})
assert.deepEqual(normalizeComputerAction({ action: 'move', x: 7, y: 9 }), {
  requestedAction: 'move', action: 'mouse_move', args: { action: 'mouse_move', x: 7, y: 9 },
})
for (const alias of ['double_click', 'type', 'keypress', 'move']) assert.ok(actionEnum.includes(alias), `Action alias must be model-callable: ${alias}`)
assert.deepEqual(normalizeComputerAction({ action: 'perform_secondary_action', secondary_action: 'expand' }), {
  requestedAction: 'perform_secondary_action', action: 'perform_secondary_action', args: { action: 'perform_secondary_action', secondary_action: 'expand' },
})
assert.equal(normalizeComputerAction({ action: 'perform_secondary_action', secondary_action: 'Scroll Down' }).args.secondary_action, 'scroll_down')
assert.equal(normalizeComputerAction({ action: 'perform_secondary_action', secondary_action: 'scroll-left' }).args.secondary_action, 'scroll_left')
assert.equal(parameters.screenshot_id.type, 'string')

// System shortcuts remain available; normalization must preserve them.
assert.equal(normalizeComputerAction({ action: 'press_key', key: 'Meta+R' }).args.key, 'Meta+R')
assert.equal(normalizeComputerAction({ action: 'keypress', keys: ['Meta', 'R'] }).args.key, 'Meta+R')

assert.equal((await tool.execute({ action: 'stop' })).ok, true)
for (const action of ['paste', 'launch_app', 'select_text', 'perform_secondary_action', 'activate_window', 'close_window']) {
  const blocked = await tool.execute({ action })
  assert.equal(blocked.error_code, 'control_stopped', `stop must cover ${action}`)
  assert.equal(blocked.actionSent, false)
}

// Hosts validate tool output as lossless JSON (a value that survives
// JSON.parse(JSON.stringify(value)) unchanged). A key holding `undefined` is
// dropped by JSON.stringify, so every control action must stay lossless and may
// only carry a `message` when there is text to report.
for (const action of ['control_status', 'resume', 'stop']) {
  const result = await tool.execute({ action })
  assert.equal(result.ok, true, `${action} must succeed`)
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result, `${action} result must be lossless JSON`)
  assert.equal(Object.prototype.hasOwnProperty.call(result, 'message'), action === 'stop',
    `${action} must only carry message when it has text`)
}
console.log('canonical computer-use actions check PASSED')
