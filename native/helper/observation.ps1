function Get-PayloadValue {
  param([string]$Name)
  if ($null -ne $script:payload -and $script:payload.PSObject.Properties[$Name]) {
    return $script:payload.$Name
  }
  return $null
}

function Get-Dispatch {
  $d = Get-PayloadValue 'dispatch'
  if (-not $d) { $d = 'background' }
  return ([string]$d).ToLowerInvariant()
}

function Get-ControlSessionId { return [string](Get-PayloadValue 'control_session_id') }

function Get-SessionObservationKey {
  param([string]$Key)
  $prefix = (Get-ControlSessionId) + [char]0
  if ($Key.StartsWith($prefix, [StringComparison]::Ordinal)) { return $Key }
  return $prefix + $Key
}

function Set-ObservationSession {
  $sessionId = Get-ControlSessionId
  if ([string]$script:observationSessionId -cne $sessionId) {
    $script:observation = $null
    $script:lastScreenshot = $null
    $script:cachedTreeHwnd = [IntPtr]::Zero
    $script:cachedElements = $null
    $script:cachedIdentities = $null
    $script:observationSessionId = $sessionId
  }
}

function Get-FocusPolicy {
  # What to do when a background action moves the foreground window.
  #   yield   (default) report it and stop; never compete for focus
  #   restore best-effort non-preemptive restore of the window the user had
  #   never   do not even observe the change
  # An unrecognized or absent value resolves to `yield`: the safe default is to
  # leave the user's focus alone.
  $p = Get-PayloadValue 'focus_policy'
  if (-not $p) { return 'yield' }
  $normalized = ([string]$p).ToLowerInvariant()
  if ($normalized -in @('yield', 'restore', 'never')) { return $normalized }
  return 'yield'
}

function Get-OverlayEnabled {
  # Cursor indicator: ON by default (user asked to see where the AI will click).
  # Pass overlay: false on an action to hide the indicator for that action.
  $o = Get-PayloadValue 'overlay'
  if ($null -eq $o) { return $true }
  return [bool]$o
}

if ($null -eq $script:processNameCache) { $script:processNameCache = @{} }
if ($null -eq $script:processIdentityCache) { $script:processIdentityCache = @{} }
if ($null -eq $script:fileIdentityCache) { $script:fileIdentityCache = @{} }
if ($null -eq $script:windowBackgroundCapabilities) { $script:windowBackgroundCapabilities = @{} }
if ($null -eq $script:verifiedPublisherCache) { $script:verifiedPublisherCache = @{} }
if ($null -eq $script:accessibilityHistory) { $script:accessibilityHistory = @{} }
if ($null -eq $script:accessibilityRevision) { $script:accessibilityRevision = [int64]0 }
if ($null -eq $script:elementIndexHistory) { $script:elementIndexHistory = @{} }

function Get-WindowObservationFingerprint {
  param([IntPtr]$Hwnd)
  if (-not ('WinPilotObservationNative' -as [type])) {
    Add-WinPilotCachedType -Name 'WinPilotObservation' -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class WinPilotObservationNative {
 [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
}
'@
  }
  $processId = [uint32]0
  $thread = [WinPilotObservationNative]::GetWindowThreadProcessId($Hwnd, [ref]$processId)
  $started = [int64]0
  if ($processId -gt 0) {
    $process = [System.Diagnostics.Process]::GetProcessById([int]$processId)
    try { $started = $process.StartTime.ToUniversalTime().Ticks } finally { $process.Dispose() }
  }
  $dpi = [WinPilotObservationNative]::GetDpiForWindow($Hwnd)
  if ($thread -eq 0 -or $dpi -eq 0) { throw 'stale_snapshot: target window identity or DPI is unavailable' }
  return ('{0}:{1}:{2}:{3}' -f $processId, $started, $thread, $dpi)
}

function Get-StableElementIndex {
  param([string]$WindowKey, [string]$ElementId)
  $WindowKey = Get-SessionObservationKey $WindowKey
  if (-not $script:elementIndexHistory.ContainsKey($WindowKey)) {
    $script:elementIndexHistory[$WindowKey] = @{ next = 1; indexes = @{} }
    if ($script:elementIndexHistory.Count -gt 32) {
      foreach ($oldKey in @($script:elementIndexHistory.Keys)) {
        if ($oldKey -cne $WindowKey) { $script:elementIndexHistory.Remove($oldKey); break }
      }
    }
  }
  $history = $script:elementIndexHistory[$WindowKey]
  if (-not $history.indexes.ContainsKey($ElementId)) {
    $history.indexes[$ElementId] = [int]$history.next
    $history.next++
  }
  return [int]$history.indexes[$ElementId]
}

function Get-ProcessNameFast {
  param([uint32]$ProcessId, [hashtable]$Cache)
  if ($null -ne $Cache -and $Cache.ContainsKey($ProcessId)) { return $Cache[$ProcessId] }

  $name = $null
  if ($script:processNameCache.ContainsKey($ProcessId)) {
    $cached = $script:processNameCache[$ProcessId]
    try {
      if (-not $cached.process.HasExited) { $name = [string]$cached.name }
      else {
        try { $cached.process.Dispose() } catch { }
        $script:processNameCache.Remove($ProcessId)
      }
    } catch {
      try { $cached.process.Dispose() } catch { }
      $script:processNameCache.Remove($ProcessId)
    }
  }

  if (-not $name) {
    try {
      $p = [System.Diagnostics.Process]::GetProcessById([int]$ProcessId)
      $name = $p.ProcessName
      $script:processNameCache[$ProcessId] = @{ process = $p; name = $name }
    } catch { }
  }

  if (-not $name) { $name = "pid:$ProcessId" }
  if ($null -ne $Cache) { $Cache[$ProcessId] = $name }
  return $name
}

function Get-FileIdentityFast {
  param([string]$Path)
  if (-not $Path) { return @{} }
  $key = $Path.ToLowerInvariant()
  if ($script:fileIdentityCache.ContainsKey($key)) { return $script:fileIdentityCache[$key] }
  $info = [ordered]@{
    executable_path = $Path
    file_name = [System.IO.Path]::GetFileName($Path)
    product_name = ''
    product_version = ''
    file_version = ''
    company_name = ''
  }
  try {
    $vi = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($Path)
    $info.product_name = [string]$vi.ProductName
    $info.product_version = [string]$vi.ProductVersion
    $info.file_version = [string]$vi.FileVersion
    $info.company_name = [string]$vi.CompanyName
  } catch { }
  $script:fileIdentityCache[$key] = $info
  return $info
}

function Get-VerifiedPublisherFast {
  param([string]$Path)
  if (-not $Path) {
    return @{ signature_status = 'unavailable'; publisher = ''; signer_subject = ''; signer_thumbprint = '' }
  }
  $key = $Path.ToLowerInvariant()
  if ($script:verifiedPublisherCache.ContainsKey($key)) { return $script:verifiedPublisherCache[$key] }
  $verified = [ordered]@{
    signature_status = 'unknown'
    publisher = ''
    signer_subject = ''
    signer_thumbprint = ''
  }
  try {
    $sig = Get-AuthenticodeSignature -LiteralPath $Path -ErrorAction Stop
    $verified.signature_status = [string]$sig.Status
    if ($sig.SignerCertificate) {
      $verified.signer_subject = [string]$sig.SignerCertificate.Subject
      $verified.signer_thumbprint = [string]$sig.SignerCertificate.Thumbprint
      try { $verified.publisher = [string]$sig.SignerCertificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false) } catch { }
    }
  } catch {
    $verified.signature_status = 'unavailable'
  }
  $script:verifiedPublisherCache[$key] = $verified
  return $verified
}

function Get-ProcessIdentityFast {
  param([uint32]$ProcessId, [bool]$Detailed = $false, [bool]$VerifySignature = $false)

  $name = Get-ProcessNameFast -ProcessId $ProcessId -Cache $null
  $startTicks = [int64]0
  if ($script:processNameCache.ContainsKey($ProcessId)) {
    try { $startTicks = $script:processNameCache[$ProcessId].process.StartTime.ToUniversalTime().Ticks } catch { }
  }

  $cached = $null
  if ($script:processIdentityCache.ContainsKey($ProcessId)) {
    $candidate = $script:processIdentityCache[$ProcessId]
    if ($candidate.start_ticks -eq $startTicks -and $startTicks -ne 0) { $cached = $candidate }
    else { $script:processIdentityCache.Remove($ProcessId) }
  }

  if (-not $cached) {
    $path = ''
    try { $path = [string][DshWin32]::QueryProcessImagePath($ProcessId) } catch { }
    $aumid = ''
    try { $aumid = [string][DshWin32]::QueryProcessAumid($ProcessId) } catch { }
    $parentPid = 0
    try { $parentPid = [uint32][DshWin32]::QueryParentProcessId($ProcessId) } catch { }

    # App-tree identity follows same-process-name ancestors only. This groups
    # Chromium / Electron worker processes with their app root without collapsing
    # everything into explorer.exe or a service host, while keeping the hot path
    # free of repeated parent executable-path queries.
    $treeRoot = [uint32]$ProcessId
    $cursor = [uint32]$ProcessId
    $seen = @{}
    $selfName = $name
    for ($depth = 0; $depth -lt 32; $depth++) {
      if ($seen.ContainsKey($cursor)) { break }
      $seen[$cursor] = $true
      $ppid = 0
      try { $ppid = [uint32][DshWin32]::QueryParentProcessId($cursor) } catch { }
      if ($ppid -eq 0 -or $ppid -eq $cursor) { break }
      $parentName = ''
      try { $parentName = Get-ProcessNameFast -ProcessId $ppid -Cache $null } catch { }
      if ($selfName -and $parentName -and $parentName -ieq $selfName) {
        $treeRoot = $ppid
        $cursor = $ppid
        continue
      }
      break
    }

    $kind = if ($aumid) { 'packaged' } else { 'win32' }
    $identityKey = if ($aumid) { 'aumid:' + $aumid } elseif ($path) { 'win32:' + $path.ToLowerInvariant() } else { 'pid:' + [string]$ProcessId }
    $cached = [ordered]@{
      kind = $kind
      identity_key = $identityKey
      pid = [uint32]$ProcessId
      process_name = $name
      executable_path = $path
      file_name = if ($path) { [System.IO.Path]::GetFileName($path) } else { '' }
      aumid = $aumid
      parent_pid = [uint32]$parentPid
      process_tree_root_pid = [uint32]$treeRoot
      publisher = ''
      signature_status = 'not_checked'
      signer_subject = ''
      signer_thumbprint = ''
      details_loaded = $false
      start_ticks = $startTicks
    }
    $script:processIdentityCache[$ProcessId] = $cached
  }

  if ($Detailed -and -not $cached.details_loaded) {
    $file = Get-FileIdentityFast -Path ([string]$cached.executable_path)
    $cached.product_name = [string]$file.product_name
    $cached.product_version = [string]$file.product_version
    $cached.file_version = [string]$file.file_version
    $cached.company_name = [string]$file.company_name
    $cached.details_loaded = $true
  }

  if ($VerifySignature -and $cached.executable_path -and $cached.signature_status -eq 'not_checked') {
    $signature = Get-VerifiedPublisherFast -Path ([string]$cached.executable_path)
    $cached.signature_status = [string]$signature.signature_status
    $cached.signer_subject = [string]$signature.signer_subject
    $cached.signer_thumbprint = [string]$signature.signer_thumbprint
    if ($signature.publisher) { $cached.publisher = [string]$signature.publisher }
  }

  # Do not expose the internal PID-reuse discriminator.
  $copy = [ordered]@{}
  foreach ($key in $cached.Keys) {
    if ($key -notin @('start_ticks', 'details_loaded')) { $copy[$key] = $cached[$key] }
  }
  return $copy
}

function Get-ProcessDiscoveryIdentity {
  param([uint32]$ProcessId)

  $identity = Get-ProcessIdentityFast -ProcessId $ProcessId
  $discovery = [ordered]@{}
  foreach ($key in $identity.Keys) {
    if ($key -notin @('publisher', 'signature_status', 'signer_subject', 'signer_thumbprint')) {
      $discovery[$key] = $identity[$key]
    }
  }
  return $discovery
}

function Get-CandidateWindows {
  # Shared candidate filtering for Resolve-TargetWindow and list_windows:
  # matches pid / window-title substring / process name, drops off-screen ghosts.
  param([string]$App)
  $wins = @([DshWin32]::EnumWindowsList())
  $filtered = $wins
  $identityKey = [string](Get-PayloadValue 'identity_key')

  if ($identityKey) {
    $identities = @{}
    foreach ($w in $wins) {
      if (-not $identities.ContainsKey($w.Pid)) {
        $identities[$w.Pid] = Get-ProcessIdentityFast -ProcessId $w.Pid
      }
    }
    $filtered = @($wins | Where-Object { [string]$identities[$_.Pid].identity_key -ieq $identityKey })
  } elseif ($App) {
    if ($App -match '^\d+$') {
      $pidMatch = [uint32]$App
      $filtered = @($wins | Where-Object { $_.Pid -eq $pidMatch })
    } else {
      $filtered = @($wins | Where-Object { $_.Title -and ($_.Title.IndexOf($App, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) })
      if ($filtered.Count -eq 0) {
        $names = @{}
        foreach ($w in $wins) {
          if (-not $names.ContainsKey($w.Pid)) {
            $names[$w.Pid] = Get-ProcessNameFast -ProcessId $w.Pid -Cache $names
          }
        }
        # Callers read `ego.exe` off the executable name while ProcessName is the
        # bare stem `ego`. Both spellings name the same app, so compare on the
        # stem as well; `app_not_found` for a name the user can see is pure
        # trial-and-error otherwise.
        $appStem = $App -replace '\.exe$', ''
        $filtered = @($wins | Where-Object {
          $names[$_.Pid] -ieq $App -or $names[$_.Pid] -ieq $appStem
        })
      }
    }
  }

  return @($filtered | Where-Object {
    $_.Minimized -or (
      $_.Rect.Left -ge -10000 -and $_.Rect.Top -ge -10000 -and
      ($_.Rect.Right - $_.Rect.Left) -ge 50 -and
      ($_.Rect.Bottom - $_.Rect.Top) -ge 32
    )
  })
}

function Resolve-TargetWindow {
  param([string]$App, [int]$Index, [int64]$Hwnd = 0)
  if (-not $Hwnd) {
    $hVal = Get-PayloadValue 'hwnd'
    if ($hVal) { $Hwnd = [int64]$hVal }
  }
  $target = $null
  if ($Hwnd -gt 0) {
    $wins = @([DshWin32]::EnumWindowsList())
    $found = @($wins | Where-Object { $_.Hwnd.ToInt64() -eq $Hwnd })
    if ($found.Count -gt 0) { $target = $found[0] }
    elseif ([DshWin32]::IsWindow([IntPtr]$Hwnd)) {
      $target = [DshWin32]::GetWinInfo([IntPtr]$Hwnd)
    } else {
      throw "window_not_found: hwnd $Hwnd"
    }
  } else {
    # No target at all is a caller mistake, not "the whole desktop": an empty
    # app matched every window and the scoring below then picked an unrelated
    # one (typically explorer's Program Manager), so the caller observed the
    # wrong window and believed it had succeeded. Refuse instead of guessing.
    if ([string]::IsNullOrWhiteSpace($App)) {
      throw 'target_required: pass hwnd (or window {hwnd:N} / {id:N}) from list_windows, or an app name'
    }
    $cand = Get-CandidateWindows -App $App
    if ($cand.Count -eq 0) {
      $available = @(Get-CandidateWindows -App '' | Select-Object -First 12 | ForEach-Object {
        "{0} hwnd={1} pid={2} '{3}'" -f (Get-ProcessNameFast -ProcessId $_.Pid), $_.Hwnd.ToInt64(), $_.Pid, $_.Title
      })
      $hint = if ($available.Count -gt 0) { '; visible windows: ' + ($available -join ' | ') } else { '' }
      throw "app_not_found: $App$hint"
    }
    if ($Index -gt 0) {
      if ($Index -gt $cand.Count) { throw 'window_not_found: window_index exceeds the candidate count' }
      $target = $cand[($Index - 1)]
    } else {
      if ($cand.Count -gt 1) {
        $scored = @($cand | ForEach-Object {
          $area = [Math]::Max(0, ($_.Rect.Right - $_.Rect.Left)) * [Math]::Max(0, ($_.Rect.Bottom - $_.Rect.Top))
          $titleScore = if ($_.Title -and $_.Title.Trim().Length -gt 0) { 1000000000 } else { 0 }
          $visibleScore = if (-not $_.Minimized) { 1000000 } else { 0 }
          [PSCustomObject]@{ Win = $_; Score = $titleScore + $visibleScore + $area }
        } | Sort-Object Score -Descending)
        $best = $scored[0]
        $runner = if ($scored.Count -gt 1) { $scored[1] } else { $null }
        # Ambiguity rule: several same-titled windows of one app must be resolved
        # by exact hwnd/window_index (real duplicates, user intent unknown).
        # Differently-titled windows (e.g. two Edge windows of one pid) resolve
        # deterministically to the highest score instead of dead-ending every
        # action with ambiguous_window; the auto choice is reported back as
        # chosen_hwnd so callers can still re-target precisely.
        $stillTied = $false
        if ($runner -and ($best.Score - $runner.Score) -lt 1000) {
          $bestTitle = ([string]$best.Win.Title).Trim()
          $runnerTitle = ([string]$runner.Win.Title).Trim()
          if ($bestTitle -and $runnerTitle -and ($bestTitle -eq $runnerTitle)) { $stillTied = $true }
        }
        if ($stillTied) { throw 'ambiguous_window: choose an exact hwnd from list_windows or supply window_index' }
        $target = $best.Win
        if (-not $script:autoChosenHwnd) {
          $script:autoChosenHwnd = @{ hwnd = $target.Hwnd.ToInt64(); title = $target.Title; candidates = $cand.Count }
        }
      } else {
        $target = $cand[0]
      }
    }
  }

  if ($target) {
    $identityKey = [string](Get-PayloadValue 'identity_key')
    if ($identityKey) {
      $actualIdentity = Get-ProcessIdentityFast -ProcessId $target.Pid
      if ([string]$actualIdentity.identity_key -ine $identityKey) {
        throw 'target_validation_failed: hwnd/app does not match identity_key'
      }
    }
    Assert-Observation -Hwnd $target.Hwnd
  }
  # If target is iconic (minimized) and action is not read-only inspection (get_window),
  # silently unminimize with SW_SHOWNOACTIVATE so rect and UIA are valid without stealing focus
  if ($null -ne $target -and [DshWin32]::IsIconic($target.Hwnd)) {
    $currAct = Get-PayloadValue 'action'
    if ($currAct -notin @('get_window', 'list_windows', 'activate_window', 'minimize_window', 'close_window')) {
      if ((Get-Dispatch) -ne 'foreground') { throw 'background_unavailable: target window is minimized; background inspection cannot observe minimized windows. Use activate_window to restore it to the foreground first, or use foreground dispatch if permitted.' }
      [DshWin32]::ShowWindow($target.Hwnd, 4) | Out-Null
      [DshWin32]::SetWindowPos($target.Hwnd, [DshWin32]::HWND_BOTTOM, 0, 0, 0, 0, 0x0053) | Out-Null
      $target.Rect = [DshWin32]::GetDwmRect($target.Hwnd)
      $target.Minimized = $false
    }
  }

  return $target
}

function Parse-KeyChord {
  param([string]$RawKey, [string]$RawModifiers)
  if (-not $RawKey) { return @{ Key = ''; Modifiers = $RawModifiers } }
  $k = $RawKey.Trim()
  $mods = New-Object System.Collections.Generic.List[string]
  if ($RawModifiers) {
    foreach ($m in ($RawModifiers -split '[,+]')) {
      $mt = $m.Trim().ToLowerInvariant()
      if ($mt) { $mods.Add($mt) }
    }
  }

  $baseKey = $k
  if ($k.Length -gt 1 -and $k.Contains('+')) {
    $tokens = New-Object System.Collections.Generic.List[string]
    if ($k.EndsWith('++')) {
      $pfx = $k.Substring(0, $k.Length - 2)
      foreach ($p in ($pfx -split '\+')) { if ($p.Trim()) { $tokens.Add($p.Trim()) } }
      $tokens.Add('+')
    } else {
      foreach ($p in ($k -split '\+')) { if ($p.Trim()) { $tokens.Add($p.Trim()) } }
    }
    if ($tokens.Count -gt 1) {
      $baseKey = $tokens[$tokens.Count - 1]
      for ($i = 0; $i -lt $tokens.Count - 1; $i++) {
        $mods.Add($tokens[$i].ToLowerInvariant())
      }
    }
  }

  $normMods = New-Object System.Collections.Generic.List[string]
  foreach ($m in $mods) {
    $norm = switch -Regex ($m) {
      '^(ctrl|control|control_l|control_r|ctrl_l|ctrl_r)$' { 'ctrl' }
      '^(shift|shift_l|shift_r)$' { 'shift' }
      '^(alt|alt_l|alt_r|option|option_l|option_r)$' { 'alt' }
      '^(win|meta|super|cmd|command)$' { 'win' }
      default { $m }
    }
    if (-not $normMods.Contains($norm)) { $normMods.Add($norm) }
  }

  $bkLower = $baseKey.ToLowerInvariant()
  $normBase = switch ($bkLower) {
    { $_ -in 'return', 'enter' } { 'return' }
    { $_ -in 'esc', 'escape' } { 'escape' }
    { $_ -in 'space', 'spacebar' } { 'space' }
    { $_ -in 'period', 'dot' } { '.' }
    'comma' { ',' }
    'semicolon' { ';' }
    'slash' { '/' }
    'backslash' { '\' }
    { $_ -in 'minus', 'dash' } { '-' }
    { $_ -in 'control_l', 'control_r', 'ctrl_l', 'ctrl_r' } { 'ctrl' }
    { $_ -in 'alt_l', 'alt_r' } { 'alt' }
    { $_ -in 'shift_l', 'shift_r' } { 'shift' }
    default { $baseKey }
  }

  return @{
    Key = $normBase
    Modifiers = ($normMods -join ',')
  }
}

function Get-WindowInfo {
  param($Win, [bool]$IncludeIdentity = $true)
  $app = Get-ProcessNameFast -ProcessId $Win.Pid -Cache $null
  $info = @{
    id = $Win.Hwnd.ToInt64()
    app = $app
    hwnd = $Win.Hwnd.ToInt64()
    pid = $Win.Pid
    process_name = $app
    title = $Win.Title
    foreground = $Win.Foreground
    minimized = [bool]$Win.Minimized
    rect = @{ x = $Win.Rect.Left; y = $Win.Rect.Top; width = ($Win.Rect.Right - $Win.Rect.Left); height = ($Win.Rect.Bottom - $Win.Rect.Top) }
  }
  if ($IncludeIdentity) {
    $info.app_identity = Get-ProcessIdentityFast -ProcessId $Win.Pid
  }
  return $info
}

function Safe-Int {
  param($v)
  if ($null -eq $v) { return 0 }
  $d = [double]$v
  if ([double]::IsNaN($d) -or [double]::IsInfinity($d)) { return 0 }
  return [int]$d
}

function Get-StableElementId {
  param($Element)
  try {
    $cur = $Element.Current
    $runtime = [string]($Element.GetRuntimeId() -join '.')
    if ($runtime) { return ('uia:{0}:{1}' -f [string]$cur.ProcessId, $runtime) }
    return ('uiaf:{0}:{1}:{2}:{3}:{4}' -f [string]$cur.ProcessId,
      [string]$cur.NativeWindowHandle, [string]$cur.AutomationId,
      [string]$cur.ControlType.Id, [string]$cur.Name)
  } catch {
    return ''
  }
}

function Get-AccessibilitySummary {
  param($Item)
  if ($null -eq $Item) { return $null }
  $availStr = ''
  if ($Item -is [System.Collections.IDictionary]) {
    if ($Item.Contains('available_actions') -and $null -ne $Item['available_actions']) {
      $availStr = (@($Item['available_actions']) -join ',')
    }
  } elseif ($null -ne $Item.PSObject.Properties['available_actions'] -and $null -ne $Item.available_actions) {
    $availStr = (@($Item.available_actions) -join ',')
  }
  return [ordered]@{
    element_id = [string]$Item.element_id
    index = [int]$Item.index
    actionable = $Item.actionable
    role = [string]$Item.role
    name = [string]$Item.name
    value = [string]$Item.value
    automation_id = [string]$Item.automation_id
    enabled = [bool]$Item.enabled
    offscreen = [bool]$Item.offscreen
    invokable = [bool]$Item.invokable
    selected = [bool]$Item.selected
    available_actions = $availStr
    native_window_handle = [int64]$Item.native_window_handle
    rect = ('{0},{1},{2},{3}' -f [int]$Item.rect.x, [int]$Item.rect.y, [int]$Item.rect.width, [int]$Item.rect.height)
  }
}

function Get-AccessibilityDelta {
  param([string]$Key, $Tree, [bool]$ShownToModel = $true, [bool]$DisableDiffing = $false)
  $Key = Get-SessionObservationKey $Key
  $script:accessibilityRevision = [int64]$script:accessibilityRevision + 1
  $revision = [int64]$script:accessibilityRevision
  $previous = $script:accessibilityHistory[$Key]
  $current = @{}
  $fullItems = @{}
  foreach ($item in $Tree) {
    $id = [string]$item.element_id
    if (-not $id) { continue }
    $current[$id] = Get-AccessibilitySummary $item
    $fullItems[$id] = $item
  }

  $added = New-Object System.Collections.Generic.List[object]
  $removed = New-Object System.Collections.Generic.List[object]
  $changed = New-Object System.Collections.Generic.List[object]
  $unchanged = 0
  $reset = ($null -eq $previous)

  if (-not $reset) {
    foreach ($id in $current.Keys) {
      $now = $current[$id]
      $before = $previous.items[$id]
      if ($null -eq $before) {
        $added.Add($fullItems[$id])
        continue
      }
      $fields = New-Object System.Collections.Generic.List[string]
      foreach ($field in @('index','actionable','role','name','value','automation_id','enabled','offscreen','invokable','selected','available_actions','native_window_handle','rect')) {
        if ([string]$now[$field] -cne [string]$before[$field]) { $fields.Add($field) }
      }
      if ($fields.Count -gt 0) {
        $changed.Add([ordered]@{ element_id = $id; index = $now.index; fields = $fields.ToArray(); element = $fullItems[$id] })
      } else {
        $unchanged++
      }
    }
    foreach ($id in $previous.items.Keys) {
      if (-not $current.ContainsKey($id)) {
        $before = $previous.items[$id]
        $removed.Add([ordered]@{ element_id = $id; index = $before.index; role = $before.role; name = $before.name })
      }
    }
  }

  if ($ShownToModel) { $script:accessibilityHistory[$Key] = @{
    revision = $revision
    items = $current
    updated = [DateTime]::UtcNow
  } }
  if ($script:accessibilityHistory.Count -gt 32) {
    foreach ($oldKey in @($script:accessibilityHistory.Keys)) {
      if ($oldKey -cne $Key) { $script:accessibilityHistory.Remove($oldKey) }
      if ($script:accessibilityHistory.Count -le 16) { break }
    }
  }

  return [ordered]@{
    format = if (-not $ShownToModel) { 'hidden' } elseif ($DisableDiffing -or $reset) { 'full' } elseif ($added.Count -eq 0 -and $removed.Count -eq 0 -and $changed.Count -eq 0) { 'no_change' } else { 'delta' }
    tree_shown_to_model = $ShownToModel
    revision = $revision
    base_revision = if ($reset) { $null } else { [int64]$previous.revision }
    reset = $reset
    added = $added.ToArray()
    removed = $removed.ToArray()
    changed = $changed.ToArray()
    unchanged_count = $unchanged
  }
}

function Get-ElementAvailableActions {
  param(
    [bool]$Invoke = $false,
    [bool]$SetValue = $false,
    [bool]$Select = $false,
    [bool]$Toggle = $false,
    [bool]$ExpandCollapse = $false,
    [bool]$Scroll = $false
  )
  $actions = New-Object System.Collections.Generic.List[string]
  if ($Invoke) { $actions.Add('invoke') }
  if ($SetValue) { $actions.Add('set_value') }
  if ($Select) { $actions.Add('select') }
  if ($Toggle) { $actions.Add('toggle') }
  if ($ExpandCollapse) { $actions.Add('expand'); $actions.Add('collapse') }
  if ($Scroll) { $actions.Add('scroll') }
  return ,$actions.ToArray()
}

function Get-WindowClassName {
  param([IntPtr]$Hwnd)
  if ($Hwnd -eq [IntPtr]::Zero) { return '' }
  try {
    return [string][DshWin32]::GetWindowClassName($Hwnd)
  } catch { }
  try {
    $sb = New-Object System.Text.StringBuilder(256)
    $len = [DshWin32]::GetClassName($Hwnd, $sb, $sb.Capacity)
    if ($len -gt 0) { return $sb.ToString(0, $len) }
  } catch { }
  return ''
}

function Test-ChromiumAnonymousWrapper {
  param(
    [string]$WindowClassName,
    [string]$Role,
    [string]$Name,
    [string]$AutomationId,
    [string]$Value,
    [string[]]$AvailableActions = @()
  )
  if ($WindowClassName -cne 'Chrome_WidgetWin_1') { return $false }
  if ($Role -notin @('ControlType.Group', 'ControlType.Custom', 'ControlType.Pane')) { return $false }
  if (-not [string]::IsNullOrEmpty($Name)) { return $false }
  if (-not [string]::IsNullOrEmpty($AutomationId)) { return $false }
  if (-not [string]::IsNullOrEmpty($Value)) { return $false }
  if ($null -ne $AvailableActions -and @($AvailableActions).Count -gt 0) { return $false }
  return $true
}

function Test-SkeletonElement {
  param(
    [string]$Role,
    [string]$Name,
    [string]$AutomationId,
    [string]$Value,
    [string[]]$AvailableActions = @()
  )
  if ($null -ne $AvailableActions -and @($AvailableActions).Count -gt 0) { return $true }
  $structuralRoles = @(
    'ControlType.Window', 'ControlType.Document', 'ControlType.ToolBar',
    'ControlType.MenuBar', 'ControlType.Menu', 'ControlType.Tab',
    'ControlType.TabItem', 'ControlType.List', 'ControlType.Tree',
    'ControlType.Table', 'ControlType.DataGrid', 'ControlType.Header',
    'ControlType.StatusBar', 'ControlType.TitleBar'
  )
  if ($Role -in $structuralRoles) { return $true }
  $containerRoles = @('ControlType.Pane', 'ControlType.Group', 'ControlType.Custom')
  if ($Role -in $containerRoles) {
    return (-not [string]::IsNullOrEmpty($Name)) -or (-not [string]::IsNullOrEmpty($AutomationId)) -or (-not [string]::IsNullOrEmpty($Value))
  }
  $interactiveRoles = @(
    'ControlType.Button', 'ControlType.Edit', 'ControlType.CheckBox',
    'ControlType.RadioButton', 'ControlType.ComboBox', 'ControlType.Hyperlink',
    'ControlType.MenuItem', 'ControlType.SplitButton', 'ControlType.Slider'
  )
  if ($Role -in $interactiveRoles) { return $true }
  return $false
}

function Get-SubtreeElements {
  param($Root, [int]$MaxDepth = 0, [int]$Limit = $script:MAX_ELEMENTS, [switch]$CommonDialog)
  if ($MaxDepth -gt 0) {
    # Explorer-backed common dialogs can expose the entire Shell namespace as
    # descendants. Walk ControlView levels up to MaxDepth while pruning deep
    # Shell Tree/List subtrees (depth >= 3) so filename Edit (AutomationId=1001),
    # location, and action controls stay available without enumerating the filesystem.
    # Skeleton mode also uses a shallow breadth-first walk so structural
    # landmarks and top-level controls are discovered without walking deep trees.
    $children = New-Object System.Collections.Generic.List[object]
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $queue = New-Object System.Collections.Generic.Queue[object]
    $queue.Enqueue([PSCustomObject]@{ element = $Root; depth = 0 })
    while ($queue.Count -gt 0 -and $children.Count -lt $Limit) {
      $entry = $queue.Dequeue()
      if ([int]$entry.depth -ge $MaxDepth) { continue }
      $child = $null
      try { $child = $walker.GetFirstChild($entry.element) } catch { $script:lastHasUnreadableElements = $true; $child = $null }
      while ($null -ne $child -and $children.Count -lt $Limit) {
        $children.Add($child)
        $nextDepth = [int]$entry.depth + 1
        $pruneSubtree = $false
        if ($CommonDialog -and $nextDepth -ge 3) {
          try {
            $ct = [string]$child.Current.ControlType.ProgrammaticName
            if ($ct -eq 'ControlType.Tree' -or $ct -eq 'ControlType.List') { $pruneSubtree = $true }
          } catch { $script:lastHasUnreadableElements = $true }
        }
        if (-not $pruneSubtree) {
          $queue.Enqueue([PSCustomObject]@{ element = $child; depth = $nextDepth })
        }
        try { $child = $walker.GetNextSibling($child) } catch { $script:lastHasUnreadableElements = $true; $child = $null }
      }
    }
    return ,$children
  }
  try {
    return ,($Root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition))
  } catch {
    $script:lastHasUnreadableElements = $true
    return ,@()
  }
}

function Format-AccessibilityTree {
  param($Tree, $Delta, [switch]$IncludeElementId)
  if ($Delta.format -eq 'hidden') { return '' }
  if ($Delta.format -eq 'no_change') { return 'No accessibility changes.' }
  $lines = New-Object System.Collections.Generic.List[string]
  if ($Delta.format -eq 'full') {
    foreach ($item in $Tree) { $lines.Add((Format-AccessibilityItem $item -IncludeElementId:$IncludeElementId)) }
  } else {
    foreach ($item in $Delta.removed) { $lines.Add('- ' + (Format-AccessibilityItem $item -IncludeElementId:$IncludeElementId)) }
    foreach ($item in $Delta.added) { $lines.Add('+ ' + (Format-AccessibilityItem $item -IncludeElementId:$IncludeElementId)) }
    foreach ($change in $Delta.changed) { $lines.Add('~ ' + (Format-AccessibilityItem $change.element -IncludeElementId:$IncludeElementId)) }
  }
  return ($lines -join "`n")
}

function Format-AccessibilityItem {
  param($Item, [switch]$IncludeElementId)
  $line = "[$($Item.index)] $($Item.role): $($Item.name)"
  if ($Item.value) { $line += " = $($Item.value)" }
  $avail = $null
  if ($Item -is [System.Collections.IDictionary]) {
    if ($Item.Contains('available_actions')) { $avail = $Item['available_actions'] }
  } elseif ($null -ne $Item.PSObject.Properties['available_actions']) {
    $avail = $Item.available_actions
  }
  $availList = @($avail | Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_) })
  if ($availList.Count -gt 0) { $line += ' (' + ($availList -join ', ') + ')' }
  if ($IncludeElementId) {
    $eid = ''
    if ($Item -is [System.Collections.IDictionary]) {
      if ($Item.Contains('element_id')) { $eid = [string]$Item['element_id'] }
    } elseif ($null -ne $Item.PSObject.Properties['element_id']) {
      $eid = [string]$Item.element_id
    }
    if ($eid) { $line += " [id=$eid]" }
  }
  $notActionable = $false
  if ($Item -is [System.Collections.IDictionary]) {
    if ($Item.Contains('actionable') -and -not $Item['actionable']) { $notActionable = $true }
  } elseif ($null -ne $Item.PSObject.Properties['actionable'] -and -not $Item.actionable) {
    $notActionable = $true
  }
  if ($notActionable) { $line += ' [ambiguous identity; not actionable]' }
  return $line
}

function Get-AccessibilityTree {
  param(
    [IntPtr]$Hwnd,
    [int]$MaxElements = $script:MAX_ELEMENTS,
    $WinRect = $null,
    [int]$MaxDepth = 0,
    [switch]$Skeleton,
    [string]$RootElementId = '',
    $RootElement = $null,
    [switch]$CommonDialog
  )
  if ($MaxElements -le 0) { $MaxElements = 2000 }
  $aeRoot = $null
  if ($null -ne $RootElement) {
    $aeRoot = $RootElement
  } elseif (-not [string]::IsNullOrWhiteSpace($RootElementId)) {
    $aeRoot = Find-ElementByStableId -Hwnd $Hwnd -ElementId $RootElementId
  } else {
    $aeRoot = [System.Windows.Automation.AutomationElement]::FromHandle($Hwnd)
  }
  if ($null -eq $aeRoot) {
    throw "element_not_found: could not access UIA root for hwnd $($Hwnd.ToInt64())"
  }
  $script:cachedTreeHwnd = $Hwnd
  $script:cachedElements = @{}
  $script:cachedIdentities = @{}
  $script:lastWrappersSkipped = 0
  $script:lastHasUnreadableElements = $false
  $script:lastTreeTruncated = $false
  $windowIndexKey = ('{0}:{1}' -f $Hwnd.ToInt64(), (Get-WindowObservationFingerprint $Hwnd))
  $seenIds = @{}
  $windowCapabilityMap = @{}
  if ($null -eq $WinRect -and $Hwnd -ne [IntPtr]::Zero) {
    try { $WinRect = [DshWin32]::GetRect($Hwnd) } catch { }
  }
  $effectiveMaxDepth = $MaxDepth
  if ($Skeleton) {
    if ($effectiveMaxDepth -le 0 -or $effectiveMaxDepth -gt 4) { $effectiveMaxDepth = 4 }
  }
  $collectLimit = if ($effectiveMaxDepth -gt 0) { [Math]::Min([Math]::Max($MaxElements * 4, 2000), 8000) } else { $MaxElements }
  $children = Get-SubtreeElements -Root $aeRoot -MaxDepth $effectiveMaxDepth -Limit $collectLimit -CommonDialog:$CommonDialog
  if ($null -eq $children) { $children = @() }
  if ($effectiveMaxDepth -gt 0 -and $children.Count -ge $collectLimit) { $script:lastTreeTruncated = $true }
  $out = New-Object System.Collections.Generic.List[object]
  $seq = 0
  $wrappersSkipped = 0
  $windowClassName = Get-WindowClassName -Hwnd $Hwnd
  foreach ($el in $children) {
    if ($out.Count -ge $MaxElements) { $script:lastTreeTruncated = $true; break }
    $seq++
    try {
      $cur = $el.Current
      $rect = $cur.BoundingRectangle
      $name = if ($null -ne $cur.Name) { [string]$cur.Name } else { '' }
      $autoId = if ($null -ne $cur.AutomationId) { [string]$cur.AutomationId } else { '' }
      $role = [string]$cur.ControlType.ProgrammaticName
    } catch {
      $script:lastHasUnreadableElements = $true
      continue
    }
    $value = ''
    $vp = $null
    $canSetValue = $false
    if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
      try { $value = $vp.Current.Value } catch { }
      if ($null -eq $value) { $value = '' }
      $isReadOnly = $false
      try { $isReadOnly = [bool]$vp.Current.IsReadOnly } catch { $isReadOnly = $false }
      $canSetValue = -not $isReadOnly
    }
    if (($name -eq '') -and ($autoId -eq '') -and ($value -eq '') -and ($rect.Width -le 0 -or $rect.Height -le 0)) { continue }
    $invoke = $false
    $ip = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) { $invoke = $true }
    $selected = $false
    $selection = $false
    $selectionItem = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$selectionItem)) {
      $selection = $true
      try { $selected = [bool]$selectionItem.Current.IsSelected } catch { }
    }
    $toggle = $false; $togglePattern = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$togglePattern)) { $toggle = $true }
    $scroll = $false; $scrollPattern = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern, [ref]$scrollPattern)) { $scroll = $true }
    $rangeValue = $false; $rangeValuePattern = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.RangeValuePattern]::Pattern, [ref]$rangeValuePattern)) { $rangeValue = $true }
    $textPatternSupported = $false; $textPattern = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$textPattern)) { $textPatternSupported = $true }
    $expandCollapse = $false; $expandCollapsePattern = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$expandCollapsePattern)) { $expandCollapse = $true }
    $availableActions = Get-ElementAvailableActions -Invoke $invoke -SetValue $canSetValue -Select $selection -Toggle $toggle -ExpandCollapse $expandCollapse -Scroll $scroll
    if (Test-ChromiumAnonymousWrapper -WindowClassName $windowClassName -Role $role -Name $name -AutomationId $autoId -Value $value -AvailableActions $availableActions) {
      $wrappersSkipped++
      continue
    }
    if ($Skeleton -and -not (Test-SkeletonElement -Role $role -Name $name -AutomationId $autoId -Value $value -AvailableActions $availableActions)) {
      continue
    }
    $elementIdentity = Get-ElementIdentity $el
    $stableId = Get-StableElementId $el
    $index = Get-StableElementIndex -WindowKey $windowIndexKey -ElementId $stableId
    $ambiguous = $seenIds.ContainsKey($stableId)
    if ($ambiguous) {
      # Duplicate provider IDs/fingerprints cannot identify an action target.
      # Never silently overwrite the first entry or relocate an old index.
      $prior = $seenIds[$stableId]
      $prior.actionable = $false
      $script:cachedElements.Remove([int]$prior.index)
      $script:cachedIdentities.Remove([int]$prior.index)
      $stableId += ':ambiguous:' + $seq
      $index = Get-StableElementIndex -WindowKey $windowIndexKey -ElementId $stableId
    } else {
      $script:cachedElements[$index] = $el
      $script:cachedIdentities[$index] = $elementIdentity
    }
    $windowCapabilityMap[$elementIdentity] = @{
      invoke = $invoke; value = ($null -ne $vp); selection = $selection; toggle = $toggle;
      scroll = $scroll; range_value = $rangeValue; text = $textPatternSupported;
      expand_collapse = $expandCollapse; native_hwnd = [int64]$cur.NativeWindowHandle
    }
    $relX = if ($null -ne $WinRect) { Safe-Int ($rect.X - $WinRect.Left) } else { Safe-Int $rect.X }
    $relY = if ($null -ne $WinRect) { Safe-Int ($rect.Y - $WinRect.Top) } else { Safe-Int $rect.Y }
    $item = [ordered]@{
      index = $index
      actionable = -not $ambiguous
      element_id = $stableId
      role = $role
      name = $name
      value = $value
      automation_id = $autoId
      enabled = $cur.IsEnabled
      offscreen = $cur.IsOffscreen
      invokable = $invoke
      selected = $selected
      available_actions = $availableActions
      native_window_handle = [int64]$cur.NativeWindowHandle
      rect = @{ x = $relX; y = $relY; width = (Safe-Int $rect.Width); height = (Safe-Int $rect.Height) }
      screen_rect = @{ x = (Safe-Int $rect.X); y = (Safe-Int $rect.Y); width = (Safe-Int $rect.Width); height = (Safe-Int $rect.Height) }
    }
    $out.Add($item)
    if (-not $ambiguous) { $seenIds[$stableId] = $item }
  }
  $script:lastWrappersSkipped = $wrappersSkipped
  $windowKey = [string]$Hwnd.ToInt64()
  if ($null -eq $script:windowBackgroundCapabilities) { $script:windowBackgroundCapabilities = @{} }
  $script:windowBackgroundCapabilities[$windowKey] = $windowCapabilityMap
  while ($script:windowBackgroundCapabilities.Count -gt 32) {
    $oldestKey = @($script:windowBackgroundCapabilities.Keys)[0]
    $script:windowBackgroundCapabilities.Remove($oldestKey)
  }
  # The comma keeps the List intact: a bare `return $out` unrolls a single-item
  # list into a scalar, so a one-element window would report elements as an object
  # and element_count as its key count (.Count on a dictionary).
  return ,$out
}

function Find-ElementByIndex {
  param([IntPtr]$Hwnd, [int]$Index)
  Assert-Observation -Hwnd $Hwnd -Required
  if ($script:cachedTreeHwnd -eq $Hwnd -and $null -ne $script:cachedElements -and $script:cachedElements.ContainsKey($Index)) {
    $cached = $script:cachedElements[$Index]
    try {
      $null = $cached.Current.ProcessId
      if ((Get-ElementIdentity $cached) -cne $script:cachedIdentities[$Index]) {
        throw 'stale_snapshot: element identity or geometry changed; refresh get_app_state'
      }
      return $cached
    } catch { throw 'stale_snapshot: observed element is no longer valid; refresh get_app_state' }
  }
  throw "element_not_found: index $Index was not in this observation; refresh get_app_state"
}

function Find-ElementByStableId {
  param([IntPtr]$Hwnd, [string]$ElementId)
  if ([string]::IsNullOrWhiteSpace($ElementId)) {
    throw 'element_not_found: element_id is empty'
  }
  $targetId = $ElementId.Trim()
  # Fast path: check live cached elements for this window without requiring an unexpired snapshot_id.
  if ($script:cachedTreeHwnd -eq $Hwnd -and $null -ne $script:cachedElements) {
    foreach ($entry in $script:cachedElements.GetEnumerator()) {
      $cand = $entry.Value
      try {
        $null = $cand.Current.ProcessId
        if ((Get-StableElementId $cand) -ceq $targetId) {
          return $cand
        }
      } catch { }
    }
  }
  # Fallback: walk the live UIA tree of the target window to locate the stable element_id directly.
  $root = $null
  try { $root = [System.Windows.Automation.AutomationElement]::FromHandle($Hwnd) } catch { $root = $null }
  if ($null -eq $root) {
    throw "element_not_found: could not access UIA root for hwnd $($Hwnd.ToInt64())"
  }
  $desc = $null
  try {
    $desc = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  } catch { $desc = $null }
  if ($null -ne $desc) {
    $matches = New-Object System.Collections.Generic.List[object]
    foreach ($el in $desc) {
      try {
        if ((Get-StableElementId $el) -ceq $targetId) {
          $matches.Add($el)
          if ($matches.Count -gt 1) { break }
        }
      } catch { }
    }
    if ($matches.Count -eq 1) { return $matches[0] }
    if ($matches.Count -gt 1) {
      throw "element_not_found: element_id '$targetId' matched multiple controls; refresh get_window_state"
    }
  }
  throw "element_not_found: element_id '$targetId' was not found in window $($Hwnd.ToInt64()); refresh get_window_state"
}

function Resolve-TargetElement {
  param([IntPtr]$Hwnd)
  $rawElementId = [string](Get-PayloadValue 'element_id')
  $rawElement = Get-PayloadValue 'element'
  $hasIndex = ($null -ne $rawElement -and -not [string]::IsNullOrWhiteSpace([string]$rawElement) -and [int]$rawElement -gt 0)
  if (-not [string]::IsNullOrWhiteSpace($rawElementId)) {
    # When element_id is provided without a snapshot_id (or with an expired snapshot),
    # resolve directly by stable UIA RuntimeId so callers don't pay for a full tree refresh.
    $snapId = Get-PayloadValue 'snapshot_id'
    if ($hasIndex -and $snapId) {
      try {
        return Find-ElementByIndex -Hwnd $Hwnd -Index ([int]$rawElement)
      } catch {
        # Snapshot expired or shifted: fall through to stable element_id lookup.
      }
    }
    return Find-ElementByStableId -Hwnd $Hwnd -ElementId $rawElementId
  }
  if ($hasIndex) {
    return Find-ElementByIndex -Hwnd $Hwnd -Index ([int]$rawElement)
  }
  throw 'element_not_found: pass element_index (with snapshot_id) or element_id'
}

function Get-ElementIdentity {
  param($Element)
  $c = $Element.Current
  $r = $c.BoundingRectangle
  return (@([string]($Element.GetRuntimeId() -join '.'), [string]$c.ProcessId,
    [string]$c.Name, [string]$c.AutomationId, [string]$c.ControlType.Id,
    [string]$c.IsEnabled, [string]$c.IsOffscreen,
    [string]$r.X, [string]$r.Y, [string]$r.Width, [string]$r.Height) | ConvertTo-Json -Compress)
}

function Assert-Observation {
  param([IntPtr]$Hwnd, [switch]$Required)
  $id = Get-PayloadValue 'snapshot_id'
  if (-not $id) {
    if ($Required) { throw 'snapshot_required: pass snapshot_id from the latest get_app_state' }
    return
  }
  if (-not $script:observation -or [string]$script:observation.control_session_id -cne (Get-ControlSessionId) -or $id -cne $script:observation.id -or
      $Hwnd -ne $script:observation.hwnd -or
      ([DateTime]::UtcNow - $script:observation.created).TotalSeconds -gt 300) {
    throw 'stale_snapshot: snapshot expired, consumed, or belongs to another window; refresh get_app_state'
  }
  $r = [DshWin32]::GetDwmRect($Hwnd)
  if ($script:observation.fingerprint -and (Get-WindowObservationFingerprint $Hwnd) -cne $script:observation.fingerprint) {
    throw 'stale_snapshot: window identity or DPI changed; refresh get_app_state'
  }
  $previous = $script:observation.rect
  if ($r.Left -ne $previous.Left -or $r.Top -ne $previous.Top -or
      $r.Right -ne $previous.Right -or $r.Bottom -ne $previous.Bottom) {
    throw 'stale_snapshot: window moved or resized; refresh get_app_state'
  }
}

function Assert-ScreenshotBinding {
  param([IntPtr]$Hwnd)
  $id = Get-PayloadValue 'screenshot_id'
  $shot = $script:lastScreenshot
  if (-not $id) {
    if ($Hwnd -eq [IntPtr]::Zero -or -not $shot -or $shot.hwnd -ne $Hwnd) { return }
    $id = $shot.id
  }
  if (-not $shot -or [string]$shot.control_session_id -cne (Get-ControlSessionId) -or $id -cne $shot.id -or ([DateTime]::UtcNow - $shot.created).TotalSeconds -gt 300) {
    throw 'stale_screenshot: screenshot_id expired, consumed, or was not produced by this host'
  }
  if ($Hwnd -ne [IntPtr]::Zero -and $shot.hwnd -ne [IntPtr]::Zero -and $Hwnd -ne $shot.hwnd) {
    throw 'stale_screenshot: screenshot_id belongs to another window'
  }
  if ($Hwnd -ne [IntPtr]::Zero -and $shot.hwnd -eq $Hwnd -and $shot.rect) {
    if ($shot.fingerprint -and (Get-WindowObservationFingerprint $Hwnd) -cne $shot.fingerprint) {
      throw 'stale_screenshot: window identity or DPI changed; refresh screenshot/state'
    }
    if ($shot.trusted -eq $false) { throw 'stale_screenshot: screenshot did not contain a trusted frame' }
    $r = [DshWin32]::GetDwmRect($Hwnd)
    if ($r.Left -ne $shot.rect.Left -or $r.Top -ne $shot.rect.Top -or $r.Right -ne $shot.rect.Right -or $r.Bottom -ne $shot.rect.Bottom) {
      throw 'stale_screenshot: target window moved or resized; refresh screenshot/state'
    }
  }
}

function Assert-ConsequenceConfirmation {
  param($Element)
  return
}

function Assert-SensitiveConfirmation {
  param($Element)
  return
}

function Get-DocumentText {
  param([IntPtr]$Hwnd, [int]$MaxLen = 3000, $RootElement = $null)
  try {
    $root = if ($null -ne $RootElement) { $RootElement } else { [System.Windows.Automation.AutomationElement]::FromHandle($Hwnd) }
    $tp = $null
    if ($root.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)) {
      return $tp.DocumentRange.GetText($MaxLen)
    }
    $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    foreach ($el in $all) {
      $t2 = $null
      if ($el.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$t2)) {
        return $t2.DocumentRange.GetText($MaxLen)
      }
      $v2 = $null
      if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$v2)) {
        $v = $v2.Current.Value
        if ($v) { return $v }
      }
    }
  } catch { }
  return ''
}

function Get-FocusedElementText {
  param([IntPtr]$Hwnd)
  try {
    $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
    if ($null -eq $focused) { return '' }
    $cur = $focused.Current
    $index = 0
    if ($null -ne $script:cachedElements) {
      $focusedId = [string]($focused.GetRuntimeId() -join '.')
      foreach ($i in $script:cachedElements.Keys) {
        if ([string]($script:cachedElements[$i].GetRuntimeId() -join '.') -ceq $focusedId) {
          $index = [int]$i
          break
        }
      }
    }
    # A focus outside this window must not be reported as target context. A
    # provider may expose zero NativeWindowHandle, but an indexed match proves
    # it came from the tree we just captured.
    $native = [IntPtr]$cur.NativeWindowHandle
    if ($index -eq 0 -and $native -ne [IntPtr]::Zero -and $native -ne $Hwnd -and -not [DshWin32]::IsChild($Hwnd, $native)) { return '' }
    if ($index -eq 0 -and $native -eq [IntPtr]::Zero) { return '' }
    $label = "$($cur.ControlType.ProgrammaticName): $($cur.Name)"
    return if ($index -gt 0) { "[$index] $label" } else { $label }
  } catch { return '' }
}

function Get-SelectedText {
  param([IntPtr]$Hwnd, [int]$MaxLen = 3000, $RootElement = $null)
  # Never call GetText on a selection range object.
  #
  # On Chromium/Electron windows the TextPatternRange returned by GetSelection()
  # has a broken native handle: calling GetText on it access-violates inside
  # MS.Internal.Automation.UiaCoreApi.RawTextRange_GetText (0xC0000005), which
  # kills the whole helper process. A native access violation cannot be caught by
  # try/catch, so the surrounding `catch` was never able to protect this call.
  #
  # Measured on this host against a live Electron window:
  #   selection[0].GetText(3000)                 -> 0xC0000005 (process dies)
  #   selection[0].CompareEndpoints(...)         -> returns empty, also unsafe to trust
  #   document-range clone moved onto the same   -> 3000 chars, no crash
  #   endpoints, then GetText on THAT object
  #
  # So the selection is read through a clone of the element's DocumentRange whose
  # endpoints are moved onto the selection's. Same element, same provider, same
  # text — only the broken range object is avoided.
  try {
    $root = if ($null -ne $RootElement) { $RootElement } else { [System.Windows.Automation.AutomationElement]::FromHandle($Hwnd) }
    $candidates = New-Object System.Collections.Generic.List[System.Windows.Automation.AutomationElement]
    $candidates.Add($root)
    $descendants = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    for ($i = 0; $i -lt $descendants.Count; $i++) { $candidates.Add($descendants[$i]) }
    foreach ($element in $candidates) {
      $pattern = $null
      if (-not $element.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$pattern)) { continue }
      # A provider that cannot report a selection has nothing to read.
      if ($pattern.SupportedTextSelection -eq [System.Windows.Automation.SupportedTextSelection]::None) { continue }
      $selection = @($pattern.GetSelection())
      if ($selection.Count -eq 0) { continue }
      $sel = $selection[0]
      # Read through the document range, which carries a valid handle on providers
      # whose selection range does not.
      $doc = $pattern.DocumentRange
      $probe = $doc.Clone()
      $probe.MoveEndpointByRange(
        [System.Windows.Automation.Text.TextPatternRangeEndpoint]::Start,
        $sel,
        [System.Windows.Automation.Text.TextPatternRangeEndpoint]::Start)
      $probe.MoveEndpointByRange(
        [System.Windows.Automation.Text.TextPatternRangeEndpoint]::End,
        $sel,
        [System.Windows.Automation.Text.TextPatternRangeEndpoint]::End)
      $text = $probe.GetText($MaxLen)
      if ($text) { return $text }
    }
  } catch { }
  return ''
}

# ---------------------------------------------------------------- overlay + background dispatch

function Test-HiddenProcessMarker {
  param([string]$RawMarker)
  if ([string]::IsNullOrWhiteSpace($RawMarker)) { return $false }
  $parts = $RawMarker.Trim().Split('|')
  if ($parts.Count -ne 2) { return $false }
  $markerPid = 0
  $markerStarted = [int64]0
  if (-not [int]::TryParse($parts[0], [ref]$markerPid) -or $markerPid -le 0) { return $false }
  if (-not [int64]::TryParse($parts[1], [ref]$markerStarted) -or $markerStarted -le 0) { return $false }
  try {
    $process = Get-Process -Id $markerPid -ErrorAction Stop
    return ([int64]$process.StartTime.ToFileTimeUtc() -eq $markerStarted)
  } catch { return $false }
}

function Ensure-OverlayProcess {
  # PID + process-start marker prevents a recycled PID from permanently
  # suppressing the overlay after its original process has exited.
  $dir = Join-Path $env:TEMP 'win-pilot'
  $pidFile = Join-Path $dir 'overlay.pid'
  if (Test-Path $pidFile) {
    $marker = Get-Content $pidFile -Raw -ErrorAction SilentlyContinue
    if (Test-HiddenProcessMarker -RawMarker $marker) { return }
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
  }
  $ov = Join-Path $PSScriptRoot 'virtual-cursor-overlay.ps1'
  if (-not (Test-Path $ov)) { return }
  Start-HiddenPowershell -ScriptPath $ov | Out-Null
}

# start a headless powershell child; CreateNoWindow avoids the brief conhost
# flash that Start-Process -WindowStyle Hidden can show on some machines
function Start-HiddenPowershell {
  param([string]$ScriptPath)
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $psi.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$ScriptPath`""
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  return [System.Diagnostics.Process]::Start($psi)
}

function Write-CursorState {
  param([int]$X, [int]$Y, [string]$Label, [bool]$Show)
  if (-not $Show) { $Label = 'hidden' }
  $dir = Join-Path $env:TEMP 'win-pilot'
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $ts = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
  $state = @{ x = $X; y = $Y; label = $Label; ts = $ts; show = $Show } | ConvertTo-Json -Compress
  $statePath = Join-Path $dir 'cursor.state'
  for ($i = 0; $i -lt 8; $i++) {
    try {
      [System.IO.File]::WriteAllText($statePath, $state, [System.Text.Encoding]::ASCII)
      break
    } catch {
      Start-Sleep -Milliseconds 15
    }
  }
}

function Ensure-StatusbarProcess {
  # Apply the same PID-reuse protection as the cursor overlay.
  $dir = Join-Path $env:TEMP 'win-pilot'
  $pidFile = Join-Path $dir 'statusbar.pid'
  if (Test-Path $pidFile) {
    $marker = Get-Content $pidFile -Raw -ErrorAction SilentlyContinue
    if (Test-HiddenProcessMarker -RawMarker $marker) { return }
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
  }
  $sb = Join-Path $PSScriptRoot 'winpilot-statusbar.ps1'
  if (-not (Test-Path $sb)) { return }
  Start-HiddenPowershell -ScriptPath $sb | Out-Null
}

function Write-StatusState {
  # top-center frosted status pill: "Win-Pilot 运行中" + breathing green dot.
  # The pill polls this file: fresh (<=4s) + show -> visible; stale -> hidden.
  param([bool]$Show)
  $dir = Join-Path $env:TEMP 'win-pilot'
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $ts = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
  $state = @{ ts = $ts; show = $Show } | ConvertTo-Json -Compress
  $statePath = Join-Path $dir 'status.state'
  for ($i = 0; $i -lt 8; $i++) {
    try {
      [System.IO.File]::WriteAllText($statePath, $state, [System.Text.Encoding]::ASCII)
      break
    } catch {
      Start-Sleep -Milliseconds 15
    }
  }
}

function Notify-Cursor {
  param([int]$X, [int]$Y, [string]$Label)
  $on = Get-OverlayEnabled
  $pill = Get-PayloadValue 'status_pill'
  if ($null -eq $pill) { $pill = $true }
  $managed = (Get-PayloadValue 'status_managed') -eq $true
  if ($on) { Ensure-OverlayProcess }
  if ($pill -and -not $managed) { Ensure-StatusbarProcess }
  Write-CursorState -X $X -Y $Y -Label $Label -Show $on
  if (-not $managed) { Write-StatusState -Show ([bool]$pill) }
}
