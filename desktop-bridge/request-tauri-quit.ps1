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

function Get-ContainingWindow($Element) {
  $current = $Element
  for ($depth = 0; $depth -lt 32 -and $null -ne $current; $depth++) {
    if ($current.Current.ControlType -eq [Windows.Automation.ControlType]::Window) { return $current }
    $current = [Windows.Automation.TreeWalker]::RawViewWalker.GetParent($current)
  }
  return $null
}

function Test-ShellFileButton($Element) {
  $current = $Element.Current
  if (-not $current.IsEnabled -or $current.IsOffscreen -or $script:fileLabels -cnotcontains $current.Name) { return $false }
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
  if (-not $current.IsEnabled -or $current.IsOffscreen -or $script:quitLabels -cnotcontains $current.Name) { return $false }
  $item = $current.BoundingRectangle
  $button = $FileElement.Current.BoundingRectangle
  $across = $item.Left - $button.Left
  $down = $item.Top - $button.Top
  return $across -ge -40 -and $across -le 300 -and $down -ge 0 -and $down -le 300
}

function Test-Expanded($Element) {
  $pattern = $null
  if (-not $Element.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) { return $false }
  return $pattern.Current.ExpandCollapseState -eq [Windows.Automation.ExpandCollapseState]::Expanded
}

function Invoke-Control($Element) {
  $pattern = $null
  if ($Element.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
    $pattern.Invoke()
    return $true
  }
  $expand = $null
  if ($Element.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$expand)) {
    $expand.Expand()
    return $true
  }
  $selection = $null
  if ($Element.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$selection)) {
    $selection.Select()
    return $true
  }
  $legacy = $null
  if ($Element.TryGetCurrentPattern([Windows.Automation.LegacyIAccessiblePattern]::Pattern, [ref]$legacy)) {
    $legacy.DoDefaultAction()
    return $true
  }
  return $false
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

  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  $script:fileLabels = '["File","\u6587\u4ef6","\ud30c\uc77c","\u0424\u0430\u0439\u043b","\u0645\u0644\u0641"]' | ConvertFrom-Json
  $script:quitLabels = '["Quit","\u9000\u51fa","\uc885\ub8cc","\u0412\u044b\u0445\u043e\u0434","\u0625\u0646\u0647\u0627\u0621"]' | ConvertFrom-Json
  $buttonCondition = [Windows.Automation.AndCondition]::new(
    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty, $TargetPid),
    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Button)
  )
  $itemCondition = [Windows.Automation.AndCondition]::new(
    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty, $TargetPid),
    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::MenuItem)
  )
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $fileElement = $null
  while ($watch.Elapsed.TotalSeconds -lt $TimeoutSeconds) {
    $process = Read-TargetProcess
    if ($null -eq $process) {
      Complete-Request @{ ok = $true; alreadyExited = $true; action = 'already-exited' } 0
    }
    Assert-TargetIdentity $process $creationTicks

    if ($null -ne $fileElement) {
      $candidates = [Collections.Generic.List[object]]::new()
      $elements = [Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Descendants, $itemCondition)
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
      $buttons = [Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Descendants, $buttonCondition)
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
