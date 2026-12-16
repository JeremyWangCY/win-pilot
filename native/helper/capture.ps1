function Test-BitmapBlank {
  # True when the sampled quadrant points AND the border/title points are all pure
  # black — the PrintWindow / screen-DC signature of DirectComposition/UWP/
  # hardware-accelerated frames. Small bitmaps (<= 4px) are never flagged.
  param($bmp, [int]$w, [int]$h)
  if ($w -le 4 -or $h -le 4) { return $false }
  $samplePoints = @(
    @{ X = [int]($w * 0.5);  Y = [int]($h * 0.5) },
    @{ X = [int]($w * 0.25); Y = [int]($h * 0.25) },
    @{ X = [int]($w * 0.75); Y = [int]($h * 0.25) },
    @{ X = [int]($w * 0.25); Y = [int]($h * 0.75) },
    @{ X = [int]($w * 0.75); Y = [int]($h * 0.75) }
  )
  foreach ($pt in $samplePoints) {
    $px = $bmp.GetPixel($pt.X, $pt.Y)
    if ($px.R -ne 0 -or $px.G -ne 0 -or $px.B -ne 0) { return $false }
  }
  $borderTitlePoints = @(
    @{ X = [int]($w * 0.5);  Y = [Math]::Min($h - 1, 10) },
    @{ X = [int]($w * 0.25); Y = [Math]::Min($h - 1, 10) },
    @{ X = [int]($w * 0.75); Y = [Math]::Min($h - 1, 10) },
    @{ X = [Math]::Max(0, $w - 15); Y = [Math]::Min($h - 1, 10) },
    @{ X = [Math]::Min($w - 1, 5); Y = [int]($h * 0.5) },
    @{ X = [Math]::Max(0, $w - 5); Y = [int]($h * 0.5) },
    @{ X = [int]($w * 0.5);  Y = [Math]::Max(0, $h - 5) }
  )
  foreach ($pt in $borderTitlePoints) {
    $px = $bmp.GetPixel($pt.X, $pt.Y)
    if ($px.R -ne 0 -or $px.G -ne 0 -or $px.B -ne 0) { return $false }
  }
  return $true
}

$script:wgcServer = $null

function Reset-WgcCaptureServer {
  if ($script:wgcServer) {
    try { if (-not $script:wgcServer.HasExited) { $script:wgcServer.Kill() } } catch { }
    try { $script:wgcServer.Dispose() } catch { }
  }
  $script:wgcServer = $null
}

function Get-WgcCaptureServer {
  # The child worker runs the packaged helper directly. Prefer its matching
  # bridge instead of an older temp copy left by another plugin/runtime.
  $packaged = Join-Path (Join-Path $PSScriptRoot 'wgc') 'win-pilot-wgc.exe'
  $exe = if (Test-Path -LiteralPath $packaged -PathType Leaf) { $packaged } else { Join-Path (Join-Path $env:TEMP 'win-pilot-wgc') 'win-pilot-wgc.exe' }
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { return $null }
  if ($script:wgcServer) {
    try { if (-not $script:wgcServer.HasExited) { return $script:wgcServer } } catch { }
    Reset-WgcCaptureServer
  }

  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exe
  $psi.Arguments = "--server --parent-pid $PID"
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $false
  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  try {
    if (-not $proc.Start()) { $proc.Dispose(); return $null }
    $script:wgcServer = $proc
    return $proc
  } catch {
    try { $proc.Dispose() } catch { }
    return $null
  }
}

function Invoke-WgcCapture {
  # Keep one .NET 8 WGC bridge alive for the PowerShell helper lifetime. The
  # bridge reuses a bounded capture slot (GraphicsCaptureItem + frame pool +
  # capture session) per HWND, so repeated observations avoid recreating WGC
  # state. Broken slots are evicted in the bridge; a broken bridge process is
  # discarded here and the frame falls back to PrintWindow.
  param([IntPtr]$Hwnd, [string]$Path)
  $safePath = ([string]$Path).Replace('"', '').Replace([string][char]9, '').Replace([string][char]13, '').Replace([string][char]10, '')
  $proc = Get-WgcCaptureServer
  if (-not $proc) { return $null }
  try {
    $proc.StandardInput.WriteLine(('{0}{1}{2}' -f $Hwnd.ToInt64(), [char]9, $safePath))
    $proc.StandardInput.Flush()
    # The bridge owns its bounded 2.5s frame timeout. Keep this pipe read simple
    # and synchronous; the outer Win-Pilot action timeout remains the final guard
    # if the bridge process itself becomes unhealthy.
    $line = [string]$proc.StandardOutput.ReadLine()
    if (-not $line) {
      Reset-WgcCaptureServer
      return @{ ok = $false; error = 'wgc_capture_failed'; detail = 'wgc_server_closed_pipe' }
    }
    $dims = [regex]::Match($line, '^OK\s+(\d+)\s+(\d+)$')
    if (-not $dims.Success -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) {
      if ($line -notmatch '^ERR\s+') { Reset-WgcCaptureServer }
      return @{ ok = $false; error = 'wgc_capture_failed'; detail = $line }
    }
    return @{ ok = $true; width = [int]$dims.Groups[1].Value; height = [int]$dims.Groups[2].Value }
  } catch {
    Reset-WgcCaptureServer
    return @{ ok = $false; error = 'wgc_capture_exception' }
  }
}

function Do-AppState {
  param([string]$App, [int]$WindowIndex, [bool]$WithScreenshot, [bool]$WithText, [string]$Dispatch, [bool]$DisableDiffing = $false, [bool]$TreeShownToModel = $true, [bool]$Skeleton = $false, [string]$RootElementId = '')
  $script:observation = $null
  $win = Resolve-TargetWindow -App $App -Index $WindowIndex
  $rootElement = $null
  if (-not [string]::IsNullOrWhiteSpace($RootElementId)) {
    $RootElementId = $RootElementId.Trim()
    # Resolve before clearing cachedElements so drill-down from a skeleton/state
    # observation hits the live cache fast path and fails closed if missing.
    $rootElement = Find-ElementByStableId -Hwnd $win.Hwnd -ElementId $RootElementId
  } else {
    $RootElementId = ''
  }
  $fingerprint = Get-WindowObservationFingerprint $win.Hwnd
  # Observation never needs the foreground: WGC and PrintWindow both capture an
  # occluded window, and the UIA tree is read without activation. Forcing the
  # target forward here stole the user's focus for a pure read.
  if ($Dispatch -eq 'foreground') {
    $fresh = @([DshWin32]::EnumWindowsList() | Where-Object { $_.Hwnd -eq $win.Hwnd })
    if ($fresh.Count -gt 0) { $win = $fresh[0] }
  }
  $dwmRect = [DshWin32]::GetDwmRect($win.Hwnd)
  if ($dwmRect.Right -gt $dwmRect.Left -and $dwmRect.Bottom -gt $dwmRect.Top) {
    $win.Rect = $dwmRect
  }
  $shot = $null
  if ($WithScreenshot) {
    $dir = Join-Path $env:TEMP 'win-pilot'
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $path = Join-Path $dir ("shot-{0}.png" -f ([guid]::NewGuid().ToString('N')))
    $w = $win.Rect.Right - $win.Rect.Left
    $h = $win.Rect.Bottom - $win.Rect.Top
    $wgc = Invoke-WgcCapture -Hwnd $win.Hwnd -Path $path
    if ($wgc -and $wgc.ok) {
      $w = $wgc.width
      $h = $wgc.height
      $shot = @{
        path = $path
        width = $w
        height = $h
        scale = 1
        window_rect = @{ x = $win.Rect.Left; y = $win.Rect.Top }
        method = 'windows_graphics_capture'
        captured_at = [DateTime]::UtcNow.ToString('o')
        stale_frame = $false
      }
    }
    if (-not $shot) {
    # Occlusion-immune capture ONLY (no screen-DC degradation): tier 1 WGC bridge,
    # tier 2 PrintWindow multi-mode (flags 2 -> 0 -> 3). Both ask the WINDOW to
    # produce its own frame, so a covering window can never leak into the shot.
    # When WGC failed, nudge the window to repaint before PrintWindow so cached
    # compositor buffers are less likely to return an old frame.
    if ($wgc -and -not $wgc.ok) {
      try {
        $rdwFlags = [uint32]([DshWin32]::RDW_INVALIDATE -bor [DshWin32]::RDW_ERASE -bor [DshWin32]::RDW_ALLCHILDREN -bor [DshWin32]::RDW_UPDATENOW -bor [DshWin32]::RDW_FRAME)
        $null = [DshWin32]::RedrawWindow($win.Hwnd, [IntPtr]::Zero, [IntPtr]::Zero, $rdwFlags)
        Start-Sleep -Milliseconds 30
      } catch { }
    }
    $bmp = $null
    $ok = $false
    $black = $true
    foreach ($flag in @(2, 0, 3)) {
      if ($bmp) { $bmp.Dispose(); $bmp = $null }
      $bmp = New-Object System.Drawing.Bitmap([Math]::Max(1, $w), [Math]::Max(1, $h))
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $hdc = $g.GetHdc()
      $tryOk = [DshWin32]::PrintWindow($win.Hwnd, $hdc, [uint32]$flag)
      $g.ReleaseHdc($hdc)
      $g.Dispose()
      if ($tryOk) {
        if (-not (Test-BitmapBlank $bmp $w $h)) {
          $ok = $true
          $black = $false
          break
        }
      }
    }
    if ($ok) { $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png) }
    # ponytail: GUID shot files are unbounded — keep newest 50, self-prunes the backlog too
    Get-ChildItem $dir -Filter 'shot-*.png' -ea SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -Skip 50 | Remove-Item -Force -ea SilentlyContinue
    if ($bmp) { $bmp.Dispose() }
    $minimized = [DshWin32]::IsIconic($win.Hwnd)
    if ($ok -and -not $black) {
      # tier 2 rendered real content (implicit method = print_window)
      $shot = @{
        path = $path
        width = $w
        height = $h
        scale = 1
        window_rect = @{ x = $win.Rect.Left; y = $win.Rect.Top }
        method = 'print_window'
        captured_at = [DateTime]::UtcNow.ToString('o')
      }
      if ($wgc -and -not $wgc.ok) {
        $shot.wgc_error = $wgc.error
        if ($wgc.detail) { $shot.wgc_detail = $wgc.detail }
        $shot.stale_frame = $true
        $shot.fallback_reason = if ($wgc.detail) { "$($wgc.error): $($wgc.detail)" } else { [string]$wgc.error }
      }
      if ($minimized) { $shot.error = 'window_minimized; screenshot is blank' }
    } elseif (-not $minimized) {
      # Both occlusion-immune tiers failed. NEVER fall back to a screen-DC copy:
      # CopyFromScreen grabs whatever is visible in the rect, i.e. possibly the
      # occluding window — that frame would masquerade as the target.
      $shot = @{
        path = $null
        width = $w
        height = $h
        scale = 1
        window_rect = @{ x = $win.Rect.Left; y = $win.Rect.Top }
        error = 'screenshot_black: WGC and PrintWindow both produced no frame; inspect capture diagnostics. No screen-copy or foreground fallback was used'
      }
    } else {
      # both tiers unavailable: minimized window (PrintWindow output is blank by definition)
      $shot = @{
        path = if ($ok) { $path } else { $null }
        width = if ($ok) { $w } else { 0 }
        height = if ($ok) { $h } else { 0 }
        scale = 1
        window_rect = @{ x = $win.Rect.Left; y = $win.Rect.Top }
        error = 'window_minimized; screenshot is blank'
      }
    }
    }
  }
  # A screenshot-only observation is the native Computer Use default.  Avoid
  # walking a potentially huge UIA tree unless the caller specifically needs
  # element indexes or document text; this keeps canvas/Chromium observations
  # responsive while preserving screenshot-id coordinate binding below.
  $tree = @()
  $docText = ''
  $focusedElement = ''
  $selectedText = ''
  $selectedElements = @()
  # Keep "no tree was requested" distinct from "the app exposed no usable UIA
  # descendants".  Modern WinUI/UWP apps regularly have a valid HWND and WGC
  # frame while their accessibility provider is still loading (or unavailable).
  # A plain successful response with elements:[] encouraged callers to invent
  # an element index and then fail later without a recovery direction.
  $accessibilityStatus = 'not_requested'
  $accessibilityRevision = $null
  $accessibilityDelta = $null
  $accessibilityFormat = 'not_requested'
  $accessibilityTree = ''
  $accessibilityBaseRevision = $null
  $wrappersSkipped = 0
  $script:cachedTreeHwnd = [IntPtr]::Zero
  $script:cachedElements = $null
  $script:cachedIdentities = $null
  if ($WithText) {
    $isCommonDialog = $false
    try {
      $dialogRoot = [System.Windows.Automation.AutomationElement]::FromHandle($win.Hwnd)
      $isCommonDialog = ([string]$dialogRoot.Current.ClassName -eq '#32770')
    } catch { }
    if (-not $isCommonDialog) {
      $isCommonDialog = ([string]$win.Title -match '(?i)^(save as|save|open|另存为|保存|打开)(\s.*)?$')
    }
    # Windows 11 Save/Open common dialogs nest FileNameControlHost -> Pane/ComboBox [1001] -> Edit [1001]
    # at depth 7-9; depth 6 truncated at the parent Pane [1001]. Walk to depth 10 while pruning
    # Shell Tree/List containers (CommonDialog) so File Name Edit is always discovered quickly.
    $treeDepth = if ($isCommonDialog) { 10 } else { 0 }
    $tree = Get-AccessibilityTree $win.Hwnd -WinRect $win.Rect -MaxDepth $treeDepth -Skeleton:$Skeleton -RootElement $rootElement -CommonDialog:$isCommonDialog
    $wrappersSkipped = [int]$script:lastWrappersSkipped
    $hasUnreadableElements = [bool]$script:lastHasUnreadableElements
    $treeTruncated = [bool]$script:lastTreeTruncated
    $bestCachedElements = $script:cachedElements
    $bestCachedIdentities = $script:cachedIdentities
    # DESK-03: a freshly launched Win11 Notepad (and several WinUI apps) can
    # expose only a root pane or no descendants while the first frame settles.
    # A partial tree has evidence that the provider is coming up, so allow it a
    # bounded 2s stabilization pass.  A completely absent tree is commonly a
    # permanent WinUI/UWP limitation; only probe it twice (500ms) before
    # returning the explicit unavailable diagnosis.  We retain the largest tree
    # seen, and never turn a missing provider into a fake element target.
    $needsStabilization = (-not $RootElementId) -and ($tree.Count -le 2)
    if ($needsStabilization -and $tree.Count -gt 0 -and $tree.Count -le 2) {
      for ($i = 0; $i -lt $tree.Count; $i++) {
        $item = $tree[$i]
        $role = '' + $item.role
        $name = '' + $item.name
        $value = '' + $item.value
        $autoId = '' + $item.automation_id
        $hasSemanticControl = $item.invokable -or $value -or $autoId -or
          ($name -and $role -match '(?i)(Button|Edit|Text|ListItem|MenuItem|CheckBox|RadioButton|ComboBox|TabItem|Hyperlink|Slider|TreeItem)')
        if ($hasSemanticControl) { $needsStabilization = $false; break }
      }
    }
    if ($needsStabilization) {
      $retryLimit = if ($tree.Count -eq 0) { 2 } else { 8 }
      for ($attempt = 0; $attempt -lt $retryLimit -and $needsStabilization; $attempt++) {
        Start-Sleep -Milliseconds 250
        $retryTree = Get-AccessibilityTree $win.Hwnd -WinRect $win.Rect -MaxDepth $treeDepth -Skeleton:$Skeleton -RootElement $rootElement -CommonDialog:$isCommonDialog
        if ($retryTree.Count -gt $tree.Count) {
          $tree = $retryTree
          $wrappersSkipped = [int]$script:lastWrappersSkipped
          $hasUnreadableElements = [bool]$script:lastHasUnreadableElements
          $treeTruncated = [bool]$script:lastTreeTruncated
          $bestCachedElements = $script:cachedElements
          $bestCachedIdentities = $script:cachedIdentities
        }

        if ($tree.Count -gt 2) {
          $needsStabilization = $false
        } elseif ($tree.Count -gt 0) {
          for ($i = 0; $i -lt $tree.Count; $i++) {
            $item = $tree[$i]
            $role = '' + $item.role
            $name = '' + $item.name
            $value = '' + $item.value
            $autoId = '' + $item.automation_id
            $hasSemanticControl = $item.invokable -or $value -or $autoId -or
              ($name -and $role -match '(?i)(Button|Edit|Text|ListItem|MenuItem|CheckBox|RadioButton|ComboBox|TabItem|Hyperlink|Slider|TreeItem)')
            if ($hasSemanticControl) { $needsStabilization = $false; break }
          }
        }
      }
    }
    $script:cachedTreeHwnd = $win.Hwnd
    $script:cachedElements = $bestCachedElements
    $script:cachedIdentities = $bestCachedIdentities
    if ($tree.Count -eq 0) { $accessibilityStatus = 'unavailable' }
    elseif ($tree.Count -le 2) { $accessibilityStatus = 'partial' }
    else { $accessibilityStatus = 'available' }
    $deltaKeyRaw = '{0}:{1}' -f [string]$win.Hwnd.ToInt64(), $fingerprint
    if ($Skeleton) { $deltaKeyRaw += ':skeleton' }
    if ($RootElementId) { $deltaKeyRaw += ':root=' + $RootElementId }
    $deltaKey = Get-SessionObservationKey $deltaKeyRaw
    # Only a tree delivered to the model becomes the next incremental baseline.
    # Readiness probes and internal preconditions must not hide pending changes.
    $accessibilityDelta = Get-AccessibilityDelta -Key $deltaKey -Tree $tree -ShownToModel $TreeShownToModel -DisableDiffing $DisableDiffing
    $accessibilityRevision = $accessibilityDelta.revision
    $accessibilityBaseRevision = $accessibilityDelta.base_revision
    $accessibilityFormat = $accessibilityDelta.format
    $accessibilityTree = Format-AccessibilityTree -Tree $tree -Delta $accessibilityDelta -IncludeElementId:$Skeleton
    if ($accessibilityFormat -eq 'delta' -and $tree.Count -gt 0) {
      $fullFormatted = Format-AccessibilityTree -Tree $tree -Delta @{ format = 'full' } -IncludeElementId:$Skeleton
      if ($fullFormatted.Length -gt 0 -and $accessibilityTree.Length -ge $fullFormatted.Length) {
        $accessibilityFormat = 'full'
        $accessibilityTree = $fullFormatted
        $accessibilityDelta = [ordered]@{ format = 'full'; revision = $accessibilityRevision; base_revision = $accessibilityBaseRevision; fallback_reason = 'diff_too_large'; unchanged_count = $accessibilityDelta.unchanged_count }
      }
    }
    if ($DisableDiffing) { $accessibilityDelta = $null }
    $docText = if ($Skeleton) {
      ''
    } elseif ($isCommonDialog) {
      [string](($tree | ForEach-Object { @($_.name, $_.value) } | Where-Object { $_ }) -join "`n")
    } else { Get-DocumentText $win.Hwnd -RootElement $rootElement }
    $focusedElement = Get-FocusedElementText $win.Hwnd
    $selectedText = if ($isCommonDialog -or $Skeleton) { '' } else { Get-SelectedText $win.Hwnd -RootElement $rootElement }
    $selectedElements = @($tree | Where-Object { $_.selected } | ForEach-Object { "[$($_.index)] $($_.role): $($_.name)" })
  }
  if ((Get-WindowObservationFingerprint $win.Hwnd) -cne $fingerprint) {
    if ($deltaKey) { $script:accessibilityHistory.Remove($deltaKey) }
    throw 'stale_snapshot: window identity or DPI changed during observation; refresh get_app_state'
  }
  $liveRect = [DshWin32]::GetDwmRect($win.Hwnd)
  if ($liveRect.Left -ne $win.Rect.Left -or $liveRect.Top -ne $win.Rect.Top -or
      $liveRect.Right -ne $win.Rect.Right -or $liveRect.Bottom -ne $win.Rect.Bottom) {
    if ($deltaKey) { $script:accessibilityHistory.Remove($deltaKey) }
    throw 'stale_snapshot: window moved or resized during observation; refresh get_app_state'
  }
  $script:observation = @{ id = [guid]::NewGuid().ToString('N'); control_session_id = (Get-ControlSessionId); hwnd = $win.Hwnd; rect = $win.Rect; fingerprint = $fingerprint; created = [DateTime]::UtcNow; tree_shown_to_model = ($WithText -and $TreeShownToModel) }
  $script:lastScreenshot = $null
  if ($shot) {
    $shot.id = $script:observation.id
    $shot.coordinate_space = 'window'
    $shot.viewport = @{ coordinate_space = 'window'; x = 0; y = 0; width = $w; height = $h; screen_x = $win.Rect.Left; screen_y = $win.Rect.Top; scale = 1 }
    $shot.trusted = (-not $shot.error)
    if ($shot.path) { $script:lastScreenshot = @{ id = $shot.id; control_session_id = (Get-ControlSessionId); hwnd = $win.Hwnd; rect = $win.Rect; fingerprint = $fingerprint; width = $shot.width; height = $shot.height; trusted = $shot.trusted; created = $script:observation.created } }
  }
  $popupInfo = [DshWin32]::GetEnabledPopupInfo($win.Hwnd)
  $activePopup = if ($popupInfo.Hwnd -ne [IntPtr]::Zero) {
    @{
      hwnd = [int64]$popupInfo.Hwnd
      pid = [int]$popupInfo.Pid
      title = $popupInfo.Title
      foreground = [bool]$popupInfo.Foreground
    }
  } else { $null }
  return @{
    snapshot_id = $script:observation.id
    observed_at = $script:observation.created.ToString('o')
    window = (Get-WindowInfo $win)
    active_popup = $activePopup
    screenshot = $shot
    screenshot_id = if ($shot -and $shot.path) { $shot.id } else { $null }
    elements = $tree
    element_count = $tree.Count
    wrappers_skipped = $wrappersSkipped
    has_unreadable_elements = [bool]$hasUnreadableElements
    truncated = [bool]$treeTruncated
    skeleton = $Skeleton
    root_element_id = $RootElementId
    accessibility_status = $accessibilityStatus
    accessibility_revision = $accessibilityRevision
    accessibility_delta = $accessibilityDelta
    accessibility_format = $accessibilityFormat
    accessibility_tree = $accessibilityTree
    accessibility_base_revision = $accessibilityBaseRevision
    tree_shown_to_model = ($WithText -and $TreeShownToModel)
    document_text = if ($docText) { $docText } else { '' }
    focused_element = if ($focusedElement) { $focusedElement } else { '' }
    selected_text = if ($selectedText) { $selectedText } else { '' }
    selected_elements = $selectedElements
    note = if (-not $WithText) { 'Screenshot-only state: request include_text:true before using element_index.' }
      elseif ($accessibilityStatus -eq 'unavailable') { 'No usable UI Automation descendants were exposed. Wait and re-observe, or use a screenshot-bound foreground coordinate path only when the task permits it; do not invent an element_index.' }
      elseif ($accessibilityStatus -eq 'partial') { 'Only a partial UI Automation tree is available. Re-observe before relying on element indexes.' }
      else { 'Element indexes are only valid together with this state; refresh after any UI change.' }
  }
}

# ---------------------------------------------------------------- actions
