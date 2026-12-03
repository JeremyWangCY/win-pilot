import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { defineComputerTool } from '../lib/index.js'

const helper = fileURLToPath(new URL('../lib/win-pilot-helper.ps1', import.meta.url)).replaceAll("'", "''")

// 1. PowerShell helper unit/integration checks against deterministic UIA doubles.
const ps = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile('${helper}', [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw $errors[0] }
$ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false) | ForEach-Object {
  . ([scriptblock]::Create($_.Extent.Text))
}

Add-Type @'
using System;
using System.Text;
public class FixtureRect { public int Left = 0, Top = 0, Right = 800, Bottom = 600; }
public static class DshWin32 {
  public static FixtureRect Rect = new FixtureRect();
  public static string ClassName = "Chrome_WidgetWin_1";
  public static FixtureRect GetRect(IntPtr h) { return Rect; }
  public static FixtureRect GetDwmRect(IntPtr h) { return Rect; }
  public static IntPtr GetForegroundWindow() { return IntPtr.Zero; }
  public static string GetWindowClassName(IntPtr h) { return ClassName; }
  public static int GetClassName(IntPtr h, StringBuilder sb, int max) {
    sb.Append(ClassName);
    return sb.Length;
  }
}
'@

$script:accessibilityHistory = @{}
$script:accessibilityRevision = 0
$script:elementIndexHistory = @{}
$script:windowBackgroundCapabilities = @{}
function Get-WindowObservationFingerprint { param($Hwnd) return 'pid77:start1:thread4:dpi96' }

function New-MockUiaElement {
  param(
    [int[]]$RuntimeId,
    [string]$Role,
    [string]$Name = '',
    [string]$AutoId = '',
    [hashtable]$Patterns = @{},
    [int]$X = 10, [int]$Y = 10, [int]$W = 100, [int]$H = 30,
    [object[]]$Descendants = @()
  )
  $el = [pscustomobject]@{
    Current = [pscustomobject]@{
      ProcessId = 77
      Name = $Name
      AutomationId = $AutoId
      ControlType = [pscustomobject]@{ Id = 50000; ProgrammaticName = $Role }
      IsEnabled = $true
      IsOffscreen = $false
      NativeWindowHandle = 0
      BoundingRectangle = [pscustomobject]@{ X = $X; Y = $Y; Width = $W; Height = $H }
    }
    _runtimeId = $RuntimeId
    _patterns = $Patterns
    _descendants = $Descendants
  }
  $el | Add-Member ScriptMethod GetRuntimeId { return $this._runtimeId }
  $el | Add-Member ScriptMethod TryGetCurrentPattern {
    param($pattern, [ref]$outPattern)
    $pidKey = [int]$pattern.Id
    if ($this._patterns.ContainsKey($pidKey)) {
      $outPattern.Value = $this._patterns[$pidKey]
      return $true
    }
    $outPattern.Value = $null
    return $false
  }
  $el | Add-Member ScriptMethod FindAll {
    param($scope, $cond)
    return ,$this._descendants
  }
  return $el
}

$INV = [int][System.Windows.Automation.InvokePattern]::Pattern.Id
$VAL = [int][System.Windows.Automation.ValuePattern]::Pattern.Id
$SEL = [int][System.Windows.Automation.SelectionItemPattern]::Pattern.Id
$TOG = [int][System.Windows.Automation.TogglePattern]::Pattern.Id
$EXP = [int][System.Windows.Automation.ExpandCollapsePattern]::Pattern.Id
$SCR = [int][System.Windows.Automation.ScrollPattern]::Pattern.Id

# --- 1A. available_actions unit + Get-AccessibilityTree integration ---
$invokeBtn = New-MockUiaElement -RuntimeId @(1, 1) -Role 'ControlType.Button' -Name 'Run' -Patterns @{ $INV = [pscustomobject]@{} }
$treeItem = New-MockUiaElement -RuntimeId @(1, 2) -Role 'ControlType.TreeItem' -Name 'Src' -Patterns @{
  $EXP = [pscustomobject]@{}
  $SEL = [pscustomobject]@{ Current = [pscustomobject]@{ IsSelected = $true } }
}
$editBox = New-MockUiaElement -RuntimeId @(1, 3) -Role 'ControlType.Edit' -Name 'Search' -Patterns @{
  $VAL = [pscustomobject]@{ Current = [pscustomobject]@{ Value = 'abc'; IsReadOnly = $false } }
}
$readOnlyBox = New-MockUiaElement -RuntimeId @(1, 4) -Role 'ControlType.Edit' -Name 'Status' -Patterns @{
  $VAL = [pscustomobject]@{ Current = [pscustomobject]@{ Value = 'locked'; IsReadOnly = $true } }
}
$toggleScroll = New-MockUiaElement -RuntimeId @(1, 5) -Role 'ControlType.CheckBox' -Name 'Wrap' -Patterns @{
  $TOG = [pscustomobject]@{}
  $SCR = [pscustomobject]@{}
}
$plainText = New-MockUiaElement -RuntimeId @(1, 6) -Role 'ControlType.Text' -Name 'Hello'

# --- 1B. Chromium anonymous wrappers vs preserved containers ---
$anonGroup = New-MockUiaElement -RuntimeId @(2, 1) -Role 'ControlType.Group'
$anonCustom = New-MockUiaElement -RuntimeId @(2, 2) -Role 'ControlType.Custom'
$anonPane = New-MockUiaElement -RuntimeId @(2, 3) -Role 'ControlType.Pane'
$namedGroup = New-MockUiaElement -RuntimeId @(2, 4) -Role 'ControlType.Group' -Name 'Navigation'
$idCustom = New-MockUiaElement -RuntimeId @(2, 5) -Role 'ControlType.Custom' -AutoId 'sidebar-root'
$valuedPane = New-MockUiaElement -RuntimeId @(2, 6) -Role 'ControlType.Pane' -Patterns @{
  $VAL = [pscustomobject]@{ Current = [pscustomobject]@{ Value = 'draft'; IsReadOnly = $true } }
}
$scrollableGroup = New-MockUiaElement -RuntimeId @(2, 7) -Role 'ControlType.Group' -Patterns @{ $SCR = [pscustomobject]@{} }
$anonBtn = New-MockUiaElement -RuntimeId @(2, 8) -Role 'ControlType.Button'

$mockRoot = New-MockUiaElement -RuntimeId @(0, 1) -Role 'ControlType.Window' -Name 'App' -Descendants @(
  $invokeBtn, $treeItem, $editBox, $readOnlyBox, $toggleScroll, $plainText,
  $anonGroup, $anonCustom, $anonPane, $namedGroup, $idCustom, $valuedPane, $scrollableGroup, $anonBtn
)

[DshWin32]::ClassName = 'Chrome_WidgetWin_1'
$chromeTree = Get-AccessibilityTree -Hwnd ([IntPtr]100) -RootElement $mockRoot
if ($script:lastWrappersSkipped -ne 3) {
  throw "Expected 3 Chromium anonymous wrappers skipped, got $($script:lastWrappersSkipped)"
}
if ($chromeTree.Count -ne 11) {
  throw "Expected 11 surviving elements on Chrome_WidgetWin_1, got $($chromeTree.Count)"
}

$byId = @{}
foreach ($item in $chromeTree) { $byId[$item.element_id] = $item }

# Verify exact available_actions and backward-compatible fields
if (($byId['uia:77:1.1'].available_actions -join ',') -cne 'invoke' -or -not $byId['uia:77:1.1'].invokable) {
  throw "InvokePattern element mismatch: $($byId['uia:77:1.1'] | ConvertTo-Json -Compress)"
}
if (($byId['uia:77:1.2'].available_actions -join ',') -cne 'select,expand,collapse' -or -not $byId['uia:77:1.2'].selected) {
  throw "ExpandCollapse+Selection element mismatch: $($byId['uia:77:1.2'] | ConvertTo-Json -Compress)"
}
if (($byId['uia:77:1.3'].available_actions -join ',') -cne 'set_value') {
  throw "Writable ValuePattern element mismatch: $($byId['uia:77:1.3'] | ConvertTo-Json -Compress)"
}
if (@($byId['uia:77:1.4'].available_actions).Count -ne 0) {
  throw "Read-only ValuePattern must not advertise set_value: $($byId['uia:77:1.4'] | ConvertTo-Json -Compress)"
}
if (($byId['uia:77:1.5'].available_actions -join ',') -cne 'toggle,scroll') {
  throw "Toggle+Scroll element mismatch: $($byId['uia:77:1.5'] | ConvertTo-Json -Compress)"
}
if (@($byId['uia:77:1.6'].available_actions).Count -ne 0) {
  throw "Plain text must have empty available_actions"
}

# Verify anonymous wrappers were skipped and named/id/valued/actionable/non-wrapper were kept
foreach ($skippedId in @('uia:77:2.1', 'uia:77:2.2', 'uia:77:2.3')) {
  if ($byId.ContainsKey($skippedId)) { throw "Anonymous Chromium wrapper $skippedId should have been skipped" }
}
foreach ($keptId in @('uia:77:2.4', 'uia:77:2.5', 'uia:77:2.6', 'uia:77:2.7', 'uia:77:2.8')) {
  if (-not $byId.ContainsKey($keptId)) { throw "Expected container/control $keptId to be kept" }
}
if (($byId['uia:77:2.7'].available_actions -join ',') -cne 'scroll') {
  throw "Scrollable anonymous Group must advertise scroll"
}

# Verify Format-AccessibilityItem includes available_actions when non-empty and omits when empty
$btnLine = Format-AccessibilityItem $byId['uia:77:1.1']
if ($btnLine -notmatch '\\(invoke\\)$') { throw "Compact tree line missing (invoke): $btnLine" }
$treeLine = Format-AccessibilityItem $byId['uia:77:1.2']
if ($treeLine -notmatch '\\(select, expand, collapse\\)$') { throw "Compact tree line missing actions: $treeLine" }
$plainLine = Format-AccessibilityItem $byId['uia:77:1.6']
if ($plainLine -match '\\(') { throw "Plain element with empty available_actions must not append parens: $plainLine" }
$skelLine = Format-AccessibilityItem $byId['uia:77:2.4'] -IncludeElementId
if ($skelLine -notmatch '\\[id=uia:77:2\\.4\\]') { throw "Skeleton line must include [id=...]: $skelLine" }

# Non-Chromium window class must NOT skip anonymous Group/Custom/Pane
[DshWin32]::ClassName = 'Notepad'
$nativeTree = Get-AccessibilityTree -Hwnd ([IntPtr]101) -RootElement $mockRoot
if ($script:lastWrappersSkipped -ne 0) {
  throw "Non-Chromium window must skip 0 wrappers, got $($script:lastWrappersSkipped)"
}
if ($nativeTree.Count -ne 14) {
  throw "Non-Chromium window must keep all 14 elements, got $($nativeTree.Count)"
}

# --- 1C. skeleton mode & root_element_id drill-down ---
$script:capturedMaxDepth = -1
$origGetSubtree = (Get-Item function:Get-SubtreeElements).ScriptBlock
function Get-SubtreeElements {
  param($Root, [int]$MaxDepth = 0, [int]$Limit = 2000)
  $script:capturedMaxDepth = $MaxDepth
  return ,$Root._descendants
}

$imgLeaf = New-MockUiaElement -RuntimeId @(3, 1) -Role 'ControlType.Image' -Name 'Icon'
$sepLeaf = New-MockUiaElement -RuntimeId @(3, 2) -Role 'ControlType.Separator'
$toolbar = New-MockUiaElement -RuntimeId @(3, 3) -Role 'ControlType.ToolBar' -Name 'Main' -Descendants @(
  (New-MockUiaElement -RuntimeId @(3, 30) -Role 'ControlType.Button' -Name 'Save' -Patterns @{ $INV = [pscustomobject]@{} }),
  (New-MockUiaElement -RuntimeId @(3, 31) -Role 'ControlType.Button' -Name 'Export' -Patterns @{ $INV = [pscustomobject]@{} })
)
$skelRoot = New-MockUiaElement -RuntimeId @(0, 2) -Role 'ControlType.Window' -Name 'Editor' -Descendants @(
  $toolbar, $namedGroup, $invokeBtn, $plainText, $imgLeaf, $sepLeaf, $anonPane
)

[DshWin32]::ClassName = 'Chrome_WidgetWin_1'
$skelTree = Get-AccessibilityTree -Hwnd ([IntPtr]102) -RootElement $skelRoot -Skeleton
if ($script:capturedMaxDepth -ne 4) {
  throw "Skeleton mode must cap MaxDepth at 4, got $($script:capturedMaxDepth)"
}
$skelIds = @($skelTree | ForEach-Object { $_.element_id })
if ($skelIds -notcontains 'uia:77:3.3' -or $skelIds -notcontains 'uia:77:2.4' -or $skelIds -notcontains 'uia:77:1.1') {
  throw "Skeleton mode missing expected structural/interactive landmarks: $($skelIds -join ',')"
}
if ($skelIds -contains 'uia:77:1.6' -or $skelIds -contains 'uia:77:3.1' -or $skelIds -contains 'uia:77:3.2' -or $skelIds -contains 'uia:77:2.3') {
  throw "Skeleton mode should exclude static leaf noise and anonymous wrappers: $($skelIds -join ',')"
}

# Drill down into toolbar using root_element_id (resolves from live cache of hwnd 102!)
$drillTree = Get-AccessibilityTree -Hwnd ([IntPtr]102) -RootElementId 'uia:77:3.3'
if ($script:capturedMaxDepth -ne 0) {
  throw "Non-skeleton drill-down should walk full subtree depth (MaxDepth=0), got $($script:capturedMaxDepth)"
}
$drillIds = @($drillTree | ForEach-Object { $_.element_id })
if (($drillIds -join ',') -cne 'uia:77:3.30,uia:77:3.31') {
  throw "root_element_id drill-down must walk ONLY target subtree, got: $($drillIds -join ',')"
}

# Fail closed when root_element_id does not exist
$missingCaught = $false
try {
  Get-AccessibilityTree -Hwnd ([IntPtr]102) -RootElementId 'uia:77:999.999' | Out-Null
} catch {
  if ($_.Exception.Message -like 'element_not_found:*') { $missingCaught = $true }
  else { throw }
}
if (-not $missingCaught) {
  throw 'Missing root_element_id must fail closed with element_not_found'
}

# Empty root_element_id in get_window_state dispatch must fail closed
$emptyRes = Invoke-ActionRequest -Action get_window_state -Payload ([pscustomobject]@{ hwnd = 102; root_element_id = '   ' })
if ($emptyRes.ok -or $emptyRes.error_code -ne 'element_not_found' -or $emptyRes.outcome -ne 'not_executed') {
  throw "Empty root_element_id must fail closed cleanly: $($emptyRes | ConvertTo-Json -Compress)"
}

Write-Output 'PASS: available_actions, Chrome_WidgetWin_1 wrapper skip, skeleton mode, and root_element_id drill-down'
`

const output = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
  encoding: 'utf8',
  windowsHide: true,
  timeout: 15000,
})
assert.match(output, /PASS:/)
console.log(output.trim())

// 2. Node schema exposure + elements / get_window_state pass-through checks.
const seen = []
const tool = defineComputerTool(def => def, undefined, {
  desktopEnvironment: 'task',
  taskDesktopProvider: {
    inspectExposure: async () => ({ running: false, verdict: { allow: true } }),
    execute: async (action, args) => {
      seen.push({ action, args })
      if (action === 'get_window_state' && args.root_element_id === 'uia:77:missing') {
        return {
          ok: false,
          action,
          outcome: 'not_executed',
          error_code: 'element_not_found',
          message: "element_not_found: element_id 'uia:77:missing' was not found",
        }
      }
      if (action === 'get_window_state') {
        return {
          ok: true,
          action,
          snapshot_id: 'snap-uia-1',
          window: { hwnd: 555, app: 'chrome.exe' },
          wrappers_skipped: 42,
          ...(args.skeleton ? { skeleton: true } : {}),
          ...(args.root_element_id ? { root_element_id: args.root_element_id } : {}),
          elements: [
            {
              index: 1,
              element_id: 'uia:77:1.1',
              role: 'ControlType.Button',
              name: 'Submit',
              value: '',
              automation_id: 'submit-btn',
              enabled: true,
              offscreen: false,
              invokable: true,
              selected: false,
              available_actions: ['invoke'],
            },
            {
              index: 2,
              element_id: 'uia:77:1.2',
              role: 'ControlType.TreeItem',
              name: 'Folder',
              value: '',
              automation_id: 'folder-1',
              enabled: true,
              offscreen: false,
              invokable: false,
              selected: true,
              available_actions: ['select', 'expand', 'collapse'],
            },
          ],
        }
      }
      return { ok: true, action, outcome: 'completed' }
    },
  },
})

const props = tool.parameters.properties
assert.equal(props.skeleton?.type, 'boolean', 'schema must expose skeleton boolean parameter')
assert.equal(props.root_element_id?.type, 'string', 'schema must expose root_element_id string parameter')

// get_window_state passes skeleton & root_element_id through and preserves available_actions & wrappers_skipped
seen.length = 0
const stateRes = await tool.execute({
  action: 'get_window_state',
  hwnd: 555,
  skeleton: true,
  root_element_id: 'uia:77:root.1',
  include_screenshot: false,
})
assert.equal(stateRes.ok, true)
assert.equal(seen[0].action, 'get_window_state')
assert.equal(seen[0].args.skeleton, true)
assert.equal(seen[0].args.root_element_id, 'uia:77:root.1')
assert.equal(stateRes.wrappers_skipped, 42)
assert.deepEqual(stateRes.elements[0].available_actions, ['invoke'])
assert.deepEqual(stateRes.elements[1].available_actions, ['select', 'expand', 'collapse'])

// elements action passes skeleton & root_element_id through and surfaces available_actions + metadata
seen.length = 0
const elemRes = await tool.execute({
  action: 'elements',
  hwnd: 555,
  skeleton: true,
  root_element_id: 'uia:77:root.2',
})
assert.equal(elemRes.ok, true)
assert.equal(elemRes.action, 'elements')
assert.equal(seen[0].action, 'get_window_state')
assert.equal(seen[0].args.skeleton, true)
assert.equal(seen[0].args.root_element_id, 'uia:77:root.2')
assert.equal(elemRes.wrappers_skipped, 42)
assert.equal(elemRes.skeleton, true)
assert.equal(elemRes.root_element_id, 'uia:77:root.2')
assert.deepEqual(elemRes.elements[0].available_actions, ['invoke'])
assert.equal(elemRes.elements[0].invokable, true)
assert.deepEqual(elemRes.elements[1].available_actions, ['select', 'expand', 'collapse'])
assert.equal(elemRes.elements[1].selected, true)

// elements fails closed when root_element_id is not found
seen.length = 0
const missRes = await tool.execute({
  action: 'elements',
  hwnd: 555,
  root_element_id: 'uia:77:missing',
})
assert.equal(missRes.ok, false)
assert.equal(missRes.action, 'elements')
assert.equal(missRes.error_code, 'element_not_found')
assert.equal(missRes.outcome, 'not_executed')

console.log('UIA tree upgrades contract check PASSED')
