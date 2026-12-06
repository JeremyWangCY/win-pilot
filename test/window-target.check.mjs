// Window-target resolution regressions from the first round of team feedback.
//
// 1. `get_window_state` with no target at all must refuse. It used to match every
//    window and then auto-pick the highest-scoring one, so an untargeted call
//    returned explorer's Program Manager and reported ok:true. A caller that
//    forgot hwnd believed it had observed its own window.
// 2. `app` must accept the executable spelling (`ego.exe`) as well as the bare
//    process stem (`ego`), because both are what a user reads off Task Manager.
// 3. `app_not_found` must list the windows that do exist, so the caller can pick
//    one instead of guessing parameter shapes.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const helper = fileURLToPath(new URL('../lib/win-pilot-helper.ps1', import.meta.url)).replaceAll("'", "''")

// Load only the pure helpers under test, with deterministic doubles standing in
// for the Win32 surface. The real helper compiles its native types at load, so
// dot-sourcing the whole file would drag the whole runtime into this check.
const ps = `
$ErrorActionPreference='Stop'
$tokens=$null; $errors=$null
$ast=[System.Management.Automation.Language.Parser]::ParseFile('${helper}',[ref]$tokens,[ref]$errors)
if ($errors.Count) { throw $errors[0] }
$wanted = @('Get-PayloadValue','Get-CandidateWindows','Resolve-TargetWindow','Get-ProcessNameFast','Assert-Observation','Get-ObservationSessionKey')
$ast.FindAll({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst]},$false) |
  Where-Object { $wanted -contains $_.Name } | ForEach-Object { . ([scriptblock]::Create($_.Extent.Text)) }

Add-Type @'
using System;
public class FixtureRect { public int Left=0, Top=0, Right=800, Bottom=600; }
public class FixtureWin {
  public IntPtr Hwnd; public uint Pid; public string Title; public bool Minimized;
  public FixtureRect Rect = new FixtureRect();
}
public static class DshWin32 {
  public static FixtureWin[] Windows = new FixtureWin[0];
  public static FixtureWin[] EnumWindowsList() { return Windows; }
  public static bool IsWindow(IntPtr h) { return false; }
  public static FixtureWin GetWinInfo(IntPtr h) { return null; }
  public static bool IsIconic(IntPtr h) { return false; }
  public static IntPtr GetForegroundWindow() { return IntPtr.Zero; }
  public static uint GetWindowThreadProcessId(IntPtr h, out uint pid) { pid = 0; return 0; }
}
'@

function Get-ProcessNameFast { param($ProcessId, $Cache)
  $map = @{ 100 = 'explorer'; 200 = 'ego'; 300 = 'Feishu' }
  $name = $map[[int]$ProcessId]
  if (-not $name) { $name = "pid:$ProcessId" }
  if ($null -ne $Cache) { $Cache[$ProcessId] = $name }
  return $name
}
# $Pid is a read-only automatic variable, so the fixture parameter is $OwnerPid.
function New-Win { param([int]$Hwnd, [uint32]$OwnerPid, [string]$Title)
  $w = New-Object FixtureWin
  $w.Hwnd = [IntPtr]$Hwnd; $w.Pid = $OwnerPid; $w.Title = $Title; $w.Minimized = $false
  return $w
}
[DshWin32]::Windows = @(
  (New-Win -Hwnd 65948 -OwnerPid 100 -Title 'Program Manager'),
  (New-Win -Hwnd 33752652 -OwnerPid 200 -Title 'ego - workspace'),
  (New-Win -Hwnd 132454 -OwnerPid 300 -Title '飞书')
)
$script:payload = [pscustomobject]@{}
$script:autoChosenHwnd = $null

# 1. No target must refuse rather than pick a window.
$script:payload = [pscustomobject]@{}
$caught = $null
try { Resolve-TargetWindow -App '' -Index 0 | Out-Null } catch { $caught = $_.Exception.Message }
if (-not $caught) { throw 'Untargeted Resolve-TargetWindow must throw instead of auto-picking a window' }
if ($caught -notlike 'target_required:*') { throw "Untargeted call must fail with target_required, got: $caught" }
if ($caught -notmatch 'hwnd') { throw "target_required must name the accepted targets: $caught" }

# 2. Executable spelling matches the bare process stem, and vice versa.
foreach ($spelling in @('ego', 'ego.exe', 'EGO.EXE')) {
  $win = Resolve-TargetWindow -App $spelling -Index 0
  if ($win.Hwnd.ToInt64() -ne 33752652) { throw "app '$spelling' resolved hwnd $($win.Hwnd.ToInt64()), expected 33752652" }
}

# 3. app_not_found must list the available windows with their hwnd.
$caught = $null
try { Resolve-TargetWindow -App 'no-such-app-9f3a' -Index 0 | Out-Null } catch { $caught = $_.Exception.Message }
if (-not $caught) { throw 'An unknown app must throw app_not_found' }
if ($caught -notlike 'app_not_found:*') { throw "Unexpected error for unknown app: $caught" }
if ($caught -notmatch 'hwnd=132454') { throw "app_not_found must list visible windows with hwnd, got: $caught" }

# 4. An exact hwnd still wins and never depends on app matching.
$win = Resolve-TargetWindow -App '' -Index 0 -Hwnd 132454
if ($win.Hwnd.ToInt64() -ne 132454) { throw "explicit hwnd must target that window, got $($win.Hwnd.ToInt64())" }

Write-Output 'PASS: untargeted observation refuses; exe spelling matches; app_not_found lists windows'
`

const output = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
  encoding: 'utf8',
  windowsHide: true,
  timeout: 30000,
})
assert.match(output, /PASS:/)
console.log(output.trim())
console.log('window target check PASSED')
