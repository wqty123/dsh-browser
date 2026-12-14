<#
Requests the verified DSH Tauri process's own File > Quit action through UI Automation.
The helper opens the shell menu itself and never dismisses or approves a subsequent confirmation.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateRange(1, 2147483647)]
  [int]$TargetPid,

  [Parameter(Mandatory = $true)]
  [ValidateNotNullOrEmpty()]
  [string]$ExpectedExecutable,

  [ValidateRange(1, 120)]
  [int]$TimeoutSeconds = 15,

  [string]$ExpectedStartTimeUtc
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding

function Complete-Request([hashtable]$Result, [int]$Code) {
  $Result['pid'] = $TargetPid
  Write-Output ($Result | ConvertTo-Json -Compress -Depth 4)
  exit $Code
}

function Fail-Request([string]$Code, [string]$Message) {
  Complete-Request @{ ok = $false; code = $Code; error = $Message } 1
}

function Read-TargetProcess {
  return Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId = ' + $TargetPid.ToString([Globalization.CultureInfo]::InvariantCulture)) -Property ProcessId, ExecutablePath, CreationDate -OperationTimeoutSec 3
}

function Read-CreationTicks($Process) {
  if ($null -eq $Process.CreationDate) {
    Fail-Request 'PROCESS_IDENTITY_UNAVAILABLE' 'The target process creation time is unavailable; no quit action was sent.'
  }
  return $Process.CreationDate.ToUniversalTime().Ticks
}

function Assert-TargetIdentity($Process, [long]$CreationTicks) {
  if ([string]::IsNullOrWhiteSpace($Process.ExecutablePath)) {
    Fail-Request 'PROCESS_IDENTITY_UNAVAILABLE' 'The target executable could not be verified; no quit action was sent.'
  }
  $actualPath = [IO.Path]::GetFullPath($Process.ExecutablePath)
  if (-not [StringComparer]::OrdinalIgnoreCase.Equals($script:verifiedExecutable, $actualPath)) {
    Fail-Request 'PROCESS_IDENTITY_MISMATCH' 'The PID belongs to a different executable; no quit action was sent.'
  }
  if ((Read-CreationTicks $Process) -ne $CreationTicks) {
    Fail-Request 'PID_REUSED' 'The original process has exited and its PID was reused; no quit action was sent.'
  }
}

function Read-TrustedProcessIds {
  # Chromium/electron-rs put the HTML document's accessibility nodes in renderer child
  # processes while the verified target PID owns the top-level shell. Trust only same-image
  # descendants of that verified process; never every process using the same executable.
  $trusted = @{}
  $trusted[[int]$TargetPid] = $true
  $rows = Get-CimInstance -ClassName Win32_Process -Property ProcessId, ParentProcessId, ExecutablePath -OperationTimeoutSec 3
  do {
    $added = $false
    foreach ($row in $rows) {
      $processId = [int]$row.ProcessId
      if ($trusted.ContainsKey($processId)) { continue }
      if (-not $trusted.ContainsKey([int]$row.ParentProcessId)) { continue }
      if ([string]::IsNullOrWhiteSpace($row.ExecutablePath)) { continue }
      try {
        $childPath = [IO.Path]::GetFullPath($row.ExecutablePath)
      } catch {
        continue
      }
      if (-not [StringComparer]::OrdinalIgnoreCase.Equals($script:verifiedExecutable, $childPath)) { continue }
      $trusted[$processId] = $true
      $added = $true
    }
  } while ($added)
  return $trusted
}

function Request-AccessibilityTree {
  # Chromium creates renderer accessibility objects lazily. UIA enumeration alone can therefore
  # see only the outer pane of a fresh electron-rs window; sending WM_GETOBJECT/OBJID_CLIENT is
  # what a real accessibility client does and materializes the document tree without input.
  if (-not ('NativeAccessibilityActivation' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class NativeAccessibilityActivation {
  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);
}
'@
  }
  $windows = [Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children, [Windows.Automation.Condition]::TrueCondition)
  foreach ($window in $windows) {
    try {
      if (-not $script:targetPids.ContainsKey([int]$window.Current.ProcessId)) { continue }
      $handle = [IntPtr]$window.Current.NativeWindowHandle
      if ($handle -eq [IntPtr]::Zero) { continue }
      $result = [IntPtr]::Zero
      [void][NativeAccessibilityActivation]::SendMessageTimeout($handle, 0x003D, [IntPtr]::Zero, [IntPtr](-4), 0x0002, 250, [ref]$result)
    } catch [Windows.Automation.ElementNotAvailableException] {
    }
  }
}

function Get-ContainingWindow($Element) {
  $current = $Element
  for ($depth = 0; $depth -lt 32 -and $null -ne $current; $depth++) {
    if ($current.Current.ControlType -eq [Windows.Automation.ControlType]::Window) { return $current }
    $current = [Windows.Automation.TreeWalker]::RawViewWalker.GetParent($current)
  }
  return $null
}

function ConvertTo-MenuLabel([string]$Name) {
  # UIA exposes some HTML menu items with their accelerator/access-key suffix in the same
  # accessible name (for example "Quit Ctrl+Q" or "退出 Ctrl+Q"). Menu ownership and position
  # are still verified separately; the label comparison itself only needs the leading action.
  $text = [regex]::Replace([string]$Name, '&', '')
  $text = [regex]::Replace($text, '\t.*$', '')
  $text = [regex]::Replace($text, '\s+(?:(?:Ctrl|Control|Alt|Shift|Cmd|Command|⌘|⌃|⇧|⌥).*)$', '', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
  return ($text -replace '\s+', ' ').Trim()
}

function Test-MenuLabel([string]$Name, $Labels) {
  $normalized = ConvertTo-MenuLabel $Name
  foreach ($label in $Labels) {
    if ($normalized -eq $label -or $normalized.StartsWith($label + ' ') -or $normalized.StartsWith($label + '(')) { return $true }
  }
  return $false
}

function Test-ShellFileButton($Element) {
  $current = $Element.Current
  if (-not $current.IsEnabled -or $current.IsOffscreen -or -not (Test-MenuLabel $current.Name $script:fileLabels)) { return $false }
  $window = Get-ContainingWindow $Element
  if ($null -eq $window) { return $false }
  $button = $current.BoundingRectangle
  $frame = $window.Current.BoundingRectangle
  $top = $button.Top - $frame.Top
  $left = $button.Left - $frame.Left
  return $top -ge -2 -and $top -le 52 -and $left -ge -2 -and $left -le 500
}

function Test-QuitForFile($Element, $FileElement) {
  $current = $Element.Current
  if (-not $current.IsEnabled -or $current.IsOffscreen -or -not (Test-MenuLabel $current.Name $script:quitLabels)) { return $false }
  $item = $current.BoundingRectangle
  $button = $FileElement.Current.BoundingRectangle
  $across = $item.Left - $button.Left
  $down = $item.Top - $button.Top
  # BoundingRectangle is physical pixels. At 125%/150% desktop scaling a bottom-of-menu
  # Quit item can sit well beyond the original 300px allowance even though it is visible.
  return $across -ge -40 -and $across -le 500 -and $down -ge 0 -and $down -le 600
}

function Test-Expanded($Element) {
  $pattern = $null
  if (-not $Element.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) { return $false }
  return $pattern.Current.ExpandCollapseState -eq [Windows.Automation.ExpandCollapseState]::Expanded
}

function Invoke-MouseClick($Element) {
  $bounds = $Element.Current.BoundingRectangle
  if ($bounds.Width -lt 1 -or $bounds.Height -lt 1) { return $false }
  if (-not ('NativeMouse' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class NativeMouse {
  public struct POINT { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT point);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
}
'@
  }
  $original = New-Object NativeMouse+POINT
  [void][NativeMouse]::GetCursorPos([ref]$original)
  $x = [int]($bounds.Left + ($bounds.Width / 2))
  $y = [int]($bounds.Top + ($bounds.Height / 2))
  try {
    $hit = [Windows.Automation.AutomationElement]::FromPoint([System.Windows.Point]::new($x, $y))
    if ($null -eq $hit -or -not $script:targetPids.ContainsKey([int]$hit.Current.ProcessId)) { return $false }
  } catch {
    return $false
  }
  if (-not [NativeMouse]::SetCursorPos($x, $y)) { return $false }
  [NativeMouse]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 30
  [NativeMouse]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 30
  [void][NativeMouse]::SetCursorPos($original.X, $original.Y)
  return $true
}

function Invoke-Control($Element) {
  $pattern = $null
  if ($Element.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
    try {
      $pattern.Invoke()
      return $true
    } catch {
    }
  }
  $expand = $null
  if ($Element.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$expand)) {
    try {
      $expand.Expand()
      return $true
    } catch {
    }
  }
  $selection = $null
  if ($Element.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$selection)) {
    try {
      $selection.Select()
      return $true
    } catch {
    }
  }
  # Chromium's HTML/menu accessibility nodes do not always expose a working action
  # pattern (Expand can itself return E_FAIL after partially opening the menu). The
  # element has already been scoped to the verified application's menu geometry, so
  # one physical click at its center is the final carrier-compatible action.
  return Invoke-MouseClick $Element
}

try {
  if ($env:DSH_BROWSER_TEST -eq '1' -or $null -ne $env:NODE_TEST_CONTEXT) {
    Fail-Request 'TEST_CONTEXT_REFUSED' 'Native Tauri quit requests are disabled in automated test contexts.'
  }
  if ($ExpectedExecutable -notmatch '^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+[\\/])') {
    Fail-Request 'INVALID_EXECUTABLE' 'ExpectedExecutable must be an absolute Windows executable path.'
  }
  $script:verifiedExecutable = [IO.Path]::GetFullPath($ExpectedExecutable)
  $file = Get-Item -LiteralPath $script:verifiedExecutable
  if ($file.PSIsContainer -or $file.Extension -ine '.exe') {
    Fail-Request 'INVALID_EXECUTABLE' 'ExpectedExecutable must identify an existing executable file.'
  }

  $process = Read-TargetProcess
  if ($null -eq $process) {
    Complete-Request @{ ok = $true; alreadyExited = $true; action = 'already-exited' } 0
  }
  $creationTicks = Read-CreationTicks $process
  if (-not [string]::IsNullOrWhiteSpace($ExpectedStartTimeUtc)) {
    $expectedStart = [DateTimeOffset]::Parse($ExpectedStartTimeUtc, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind)
    if ($expectedStart.UtcTicks -ne $creationTicks) {
      Fail-Request 'PID_REUSED' 'The PID does not match the coordinator original process creation time; no quit action was sent.'
    }
  }
  Assert-TargetIdentity $process $creationTicks
  $script:targetPids = Read-TrustedProcessIds

  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  $script:fileLabels = '["File","\u6587\u4ef6","\ud30c\uc77c","\u0424\u0430\u0439\u043b","\u0645\u0644\u0641"]' | ConvertFrom-Json
  $script:quitLabels = '["Quit","\u9000\u51fa","\uc885\ub8cc","\u0412\u044b\u0445\u043e\u0434","\u0625\u0646\u0647\u0627\u0621"]' | ConvertFrom-Json
  $menuControlTypes = [Windows.Automation.OrCondition]::new(
    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Button),
    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::MenuItem),
    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Hyperlink),
    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Text),
    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::ListItem),
    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Custom)
  )
  $buttonCondition = $menuControlTypes
  $itemCondition = $buttonCondition
  function Find-TargetElements($Condition) {
    $found = [Collections.Generic.List[object]]::new()
    # Only a few dozen top-level windows exist, while a whole-desktop descendant scan is
    # expensive. Popup menus may themselves be top-level renderer windows, so do not
    # require ControlType.Window here; ownership by the verified process tree is enough.
    $windows = [Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children, [Windows.Automation.Condition]::TrueCondition)
    foreach ($window in $windows) {
      try {
        if (-not $script:targetPids.ContainsKey([int]$window.Current.ProcessId)) { continue }
        foreach ($element in $window.FindAll([Windows.Automation.TreeScope]::Descendants, $Condition)) { $found.Add($element) }
      } catch [Windows.Automation.ElementNotAvailableException] {
      }
    }
    return $found
  }
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $fileElement = $null
  while ($watch.Elapsed.TotalSeconds -lt $TimeoutSeconds) {
    $process = Read-TargetProcess
    if ($null -eq $process) {
      Complete-Request @{ ok = $true; alreadyExited = $true; action = 'already-exited' } 0
    }
    Assert-TargetIdentity $process $creationTicks
    Request-AccessibilityTree

    if ($null -ne $fileElement) {
      $candidates = [Collections.Generic.List[object]]::new()
      $elements = Find-TargetElements $itemCondition
      foreach ($element in $elements) {
        try {
          if (Test-QuitForFile $element $fileElement) { $candidates.Add($element) }
        } catch [Windows.Automation.ElementNotAvailableException] {
        }
      }
      if ($candidates.Count -gt 1) {
        Fail-Request 'AMBIGUOUS_QUIT_MENU' 'More than one Tauri quit menu item is open; no quit action was sent.'
      }
      if ($candidates.Count -eq 1) {
        $process = Read-TargetProcess
        if ($null -eq $process) {
          Complete-Request @{ ok = $true; alreadyExited = $true; action = 'already-exited' } 0
        }
        Assert-TargetIdentity $process $creationTicks
        if (-not (Invoke-Control $candidates[0])) { Fail-Request 'QUIT_INVOKE_FAILED' 'The Tauri quit menu action could not be invoked.' }
        Complete-Request @{ ok = $true; action = 'quit-requested'; method = 'uia-html-menu' } 0
      }
    }

    if ($null -eq $fileElement) {
      $buttons = Find-TargetElements $buttonCondition
      foreach ($button in $buttons) {
        try {
          if (Test-ShellFileButton $button) {
            if (-not (Test-Expanded $button) -and -not (Invoke-Control $button)) { continue }
            $fileElement = $button
            break
          }
        } catch [Windows.Automation.ElementNotAvailableException] {
        }
      }
    }
    Start-Sleep -Milliseconds 120
  }
  Fail-Request 'QUIT_MENU_TIMEOUT' 'The Tauri File > Quit menu action was not available before the deadline.'
} catch {
  Fail-Request 'QUIT_REQUEST_FAILED' 'The Tauri quit request could not be verified or UI Automation was unavailable; no subsequent dialog was approved.'
}
