import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'

const helper = fileURLToPath(new URL('../lib/win-pilot-helper.ps1', import.meta.url)).replaceAll("'", "''")

// 1. PowerShell helper unit checks for P0-1, P0-2, P1-2, P2-2 using deterministic doubles.
const ps = `
$ErrorActionPreference='Stop'
$tokens=$null; $errors=$null
$ast=[System.Management.Automation.Language.Parser]::ParseFile('${helper}',[ref]$tokens,[ref]$errors)
if ($errors.Count) { throw $errors[0] }
$ast.FindAll({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst]},$false) | ForEach-Object { . ([scriptblock]::Create($_.Extent.Text)) }
Add-Type @'
using System;
using System.Text;
public class FixtureRect { public int Left=0, Top=0, Right=400, Bottom=300; }
public static class DshWin32 {
  public static FixtureRect Rect = new FixtureRect();
  public static IntPtr Foreground = new IntPtr(999);
  public static int ForceForegroundCalls = 0;
  public static FixtureRect GetDwmRect(IntPtr h) { return Rect; }
  public static IntPtr GetForegroundWindow() { return Foreground; }
  public static bool IsChild(IntPtr p, IntPtr c) { return false; }
  public static bool ForceForeground(IntPtr h) { ForceForegroundCalls++; return false; }
  public static uint GetWindowThreadProcessId(IntPtr h, out uint pid) { pid = 1234; return 1; }
  public static int GetWindowText(IntPtr h, StringBuilder sb, int max) { sb.Append("Blocking Window"); return sb.Length; }
  public static bool ProcessIdToSessionId(uint pid, out uint sid) { sid = 3; return true; }
  public static int GetSystemMetrics(int n) { return n == 0x1000 ? 1 : 0; }
  public static bool IsDesktopLocked() { return false; }
}
'@
function Get-ProcessNameFast { param($ProcessId, $Cache) return 'blocker' }

# P0-2: Assert-ForegroundTarget retries within activation_timeout_ms and captures foreground_diagnostics
$script:payload = [pscustomobject]@{ activation_timeout_ms = 220 }
$win = [pscustomobject]@{ Hwnd = [IntPtr]131798; Title = 'Parink'; Rect = (New-Object FixtureRect) }
$caught = $null
try {
  Assert-ForegroundTarget -Win $win | Out-Null
} catch {
  $caught = $_.Exception.Message
}
if (-not $caught) { throw 'Expected Assert-ForegroundTarget to throw' }
if ($caught -notlike 'foreground_activation_unconfirmed:*') { throw "Unexpected error: $caught" }
if ($caught -notmatch 'hwnd=999' -or $caught -notmatch 'pid=1234' -or $caught -notmatch "process='blocker'" -or $caught -notmatch "title='Blocking Window'" -or $caught -notmatch 'session=3' -or $caught -notmatch 'remote=True') {
  throw "Diagnostics missing from message: $caught"
}
$diag = $script:lastForegroundDiagnostics
if ($null -eq $diag -or $diag.foreground_hwnd -ne 999 -or $diag.foreground_pid -ne 1234 -or $diag.foreground_process -ne 'blocker' -or $diag.foreground_title -ne 'Blocking Window' -or $diag.windows_session_id -ne 3 -or $diag.is_remote_session -ne $true -or $diag.attempts -lt 1 -or $diag.reason -ne 'foreground_lock_timeout') {
  throw "Structured foreground_diagnostics invalid: $($diag | ConvertTo-Json -Compress)"
}

Write-Output 'PASS: P0-2 foreground_diagnostics and activation_timeout_ms'
`

const output = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
  encoding: 'utf8',
  windowsHide: true,
  timeout: 15000,
})
assert.match(output, /PASS:/)
console.log(output.trim())

// 2. Source-level contract checks for P0-1, P1-3, P1-4, P2-1, P2-2
const dispatchSrc = fs.readFileSync(new URL('../native/helper/dispatch.ps1', import.meta.url), 'utf8')
assert.match(dispatchSrc, /if \(\$needsForeground -and \$dispatch -eq 'foreground'\)/, 'P0-1: perform_secondary_action must gate foreground only on focus/set_focus')
assert.match(dispatchSrc, /element_disabled: element/, 'P0-1: disabled element must fail clearly with element_disabled')
assert.match(dispatchSrc, /supported_secondary_actions/, 'P0-1: unsupported InvokePattern must suggest supported_secondary_actions (e.g. expand)')
assert.match(dispatchSrc, /\$chordLabel = if \(\$mods\) \{ "\$mods\+\$key" \} else \{ \$key \}/, 'P2-2: press_key must include modifiers in message')

const captureSrc = fs.readFileSync(new URL('../native/helper/capture.ps1', import.meta.url), 'utf8')
assert.match(captureSrc, /RedrawWindow\(\$win\.Hwnd/, 'P1-4: PrintWindow fallback must trigger RedrawWindow first')
assert.match(captureSrc, /\$shot\.stale_frame = \$true/, 'P1-4: WGC->PrintWindow fallback must mark stale_frame=true')
assert.match(captureSrc, /captured_at = \[DateTime\]::UtcNow\.ToString\('o'\)/, 'P1-4: screenshots must record captured_at')

const indexSrc = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
assert.match(indexSrc, /Boolean\(requestArgs\.app \|\| requestArgs\.hwnd \|\| requestArgs\.identity_key\)/, 'P2-1: observeAfterAction must detect hwnd and identity_key targets')
assert.match(indexSrc, /use_last_snapshot/, 'P1-3: batch must support use_last_snapshot')
assert.match(indexSrc, /use_last_screenshot/, 'P1-3: batch must support use_last_screenshot')
assert.match(indexSrc, /missing_last_snapshot/, 'P1-3: missing_last_snapshot must fail clearly')
assert.match(indexSrc, /missing_last_screenshot/, 'P1-3: missing_last_screenshot must fail clearly')

// 3. Runtime checks for defineComputerTool (P0-1 default dispatch=background in task env, P1-3 batch snapshot binding, P2-1 observeAfterAction with hwnd)
const { defineComputerTool } = await import('../lib/index.js')
const seen = []
const tool = defineComputerTool(def => def, undefined, {
  desktopEnvironment: 'task',
  taskDesktopProvider: {
    inspectExposure: async () => ({ running: false, verdict: { allow: true } }),
    execute: async (action, args) => {
      seen.push({ action, args })
      if (action === 'get_window_state') return { ok: true, action, snapshot_id: 'snap-123', screenshot_id: 'shot-456', window: { hwnd: 131798 } }
      return { ok: true, action, outcome: 'dispatched' }
    },
  },
})

const miss = await tool.execute({ actions: [{ action: 'click', hwnd: 131798, element_index: 1, use_last_snapshot: true }] })
assert.equal(miss.ok, false)
assert.equal(miss.steps[0].error_code, 'missing_last_snapshot')

const missShot = await tool.execute({ actions: [{ action: 'click', x: 10, y: 20, use_last_screenshot: true }] })
assert.equal(missShot.ok, false)
assert.equal(missShot.steps[0].error_code, 'missing_last_screenshot')

seen.length = 0
const okBatch = await tool.execute({
  hwnd: 131798,
  actions: [
    { action: 'get_window_state' },
    { action: 'perform_secondary_action', element_index: 69, secondary_action: 'invoke', use_last_snapshot: true },
  ],
})
assert.equal(okBatch.ok, true, JSON.stringify(okBatch))
assert.equal(seen[1].action, 'perform_secondary_action')
assert.equal(seen[1].args.snapshot_id, 'snap-123')
assert.equal(seen[1].args.dispatch, 'background')

// P2-1: observeAfterAction with hwnd target must call get_window_state (not full-screen screenshot)
seen.length = 0
const clickRes = await tool.execute({
  action: 'click',
  hwnd: 131798,
  element_id: 'uia:31484:42.210',
})
assert.equal(clickRes.ok, true, JSON.stringify(clickRes))
assert.equal(seen[0].action, 'click')
assert.equal(seen[0].args.element_id, 'uia:31484:42.210')
assert.equal(seen[1].action, 'get_window_state')
assert.equal(seen[1].args.hwnd, 131798)

console.log('feedback P0-P2 check PASSED')
