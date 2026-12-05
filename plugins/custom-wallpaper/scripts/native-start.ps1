param(
    [Parameter(Mandatory)][int]$SidecarPid,
    [Parameter(Mandatory)][string]$NodePath,
    [int]$HostPid,
    [long]$HostStartTicks
)
$ErrorActionPreference = 'Stop'
$pluginRoot = Split-Path -Parent $PSScriptRoot
$expectedExe = Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe'

function Test-DirectExeCommandLine([string]$cmdLine, [string]$exePath) {
    if ([string]::IsNullOrWhiteSpace($cmdLine)) { return $false }
    if ($cmdLine -match '--remote-debugging-port\b' -or $cmdLine -match '--type=') { return $false }
    $trimmed = $cmdLine.Trim()
    # Extract executable token (quoted or unquoted) and inspect remaining args
    $rest = ''
    if ($trimmed.StartsWith('"')) {
        $endQuote = $trimmed.IndexOf('"', 1)
        if ($endQuote -lt 1) { return $false }
        $exePart = $trimmed.Substring(1, $endQuote - 1)
        $rest = $trimmed.Substring($endQuote + 1).Trim()
    } else {
        if ($trimmed.StartsWith($exePath, [System.StringComparison]::OrdinalIgnoreCase)) {
            $exePart = $trimmed.Substring(0, $exePath.Length)
            $rest = $trimmed.Substring($exePath.Length).Trim()
        } else {
            return $false
        }
    }
    if (-not [string]::Equals($exePart, $exePath, [System.StringComparison]::OrdinalIgnoreCase)) { return $false }
    # Allow empty args or harmless Windows Explorer / shortcut metadata flags; preserve explicit file/folder launches
    if ([string]::IsNullOrWhiteSpace($rest)) { return $true }
    if ($rest -match '^(--source-shortcut-location=\S+\s*)+$') { return $true }
    return $false
}

function Start-DetachedPowerShell([string]$argString, [string]$workDir) {
    $psExe = Join-Path $PSHOME 'powershell.exe'
    # Primary: WMI Win32_Process.Create spawns completely outside Electron's sidecar job/tree even if Explorer shell COM is unavailable.
    try {
        $cmd = '"{0}" {1}' -f $psExe, $argString
        $res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
            CommandLine = $cmd
            CurrentDirectory = $workDir
        } -ErrorAction Stop
        if ($res -and $res.ReturnValue -eq 0) { return $true }
    } catch {}
    # Fallback: Desktop Shell COM
    try {
        $shell = New-Object -ComObject Shell.Application
        $desktopHandle = 0
        $desktop = $shell.Windows().FindWindowSW(0, 0, 8, [ref]$desktopHandle, 1)
        if ($desktop -and $desktop.Document -and $desktop.Document.Application) {
            $desktop.Document.Application.ShellExecute($psExe, $argString, $workDir, 'open', 0)
            return $true
        }
    } catch {}
    return $false
}

if (-not $HostPid) {
    # Match this sidecar's own host ancestry (supports py.exe, python.exe, language_server*.exe -> Antigravity.exe)
    $chain = @{}
    Get-CimInstance Win32_Process -Filter "ProcessId=$SidecarPid OR Name='py.exe' OR Name='python.exe' OR Name='language_server.exe' OR Name='language_server_windows_x64.exe' OR Name='Antigravity.exe'" |
        ForEach-Object { $chain[[int]$_.ProcessId] = $_ }
    $current = $chain[$SidecarPid]
    $hops = 0
    while ($current -and $hops -lt 12 -and -not [string]::Equals([string]$current.ExecutablePath, $expectedExe, [System.StringComparison]::OrdinalIgnoreCase)) {
        $parent = $chain[[int]$current.ParentProcessId]
        if (-not $parent -or $parent.CreationDate -gt $current.CreationDate) { return }
        $current = $parent
        $hops++
    }
    if (-not $current -or -not (Test-DirectExeCommandLine ([string]$current.CommandLine) $expectedExe)) { return }
    $app = Get-Process -Id $current.ProcessId -ErrorAction SilentlyContinue
    if (-not $app -or (Get-Date) -ge $app.StartTime.AddSeconds(30)) { return }

    $arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -File "{0}" -SidecarPid {1} -NodePath "{2}" -HostPid {3} -HostStartTicks {4}' -f $PSCommandPath, $SidecarPid, $NodePath, $app.Id, $app.StartTime.Ticks
    [void](Start-DetachedPowerShell $arguments $pluginRoot)
    return
}

$app = Get-Process -Id $HostPid -ErrorAction SilentlyContinue
if (-not $app -or -not [string]::Equals([string]$app.Path, $expectedExe, [System.StringComparison]::OrdinalIgnoreCase) -or $app.StartTime.Ticks -ne $HostStartTicks) { return }
$deadline = $app.StartTime.AddSeconds(30)
$lock = [Threading.Mutex]::new($false, "Local\MoguStarlightNative-$HostPid")
$ownsLock = $false
try {
    $ownsLock = $lock.WaitOne(0)
    if (-not $ownsLock) { return }
    while (-not $app.HasExited -and $app.MainWindowHandle -eq 0 -and (Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 50
        $app.Refresh()
    }
    if ($app.HasExited -or (Get-Date) -ge $deadline) { return }
    $cfgPath = Join-Path $pluginRoot 'config\config.json'
    if (Test-Path -LiteralPath $cfgPath) {
        try {
            $config = Get-Content -LiteralPath $cfgPath -Encoding UTF8 -Raw | ConvertFrom-Json
            if ($config.enabled -eq $false) { return }
        } catch {}
    }
    $launcher = Join-Path $PSScriptRoot 'starlight-launch.js'
    $node = Get-Command $NodePath -CommandType Application -ErrorAction SilentlyContinue
    if (-not $node -or -not (Test-Path -LiteralPath $launcher -PathType Leaf)) { return }
    # Hand off directly to starlight-launch.js --handoff-pid so the Starlight HUD Splash covers the window
    # BEFORE the non-CDP host closes (zero blank desktop gap!).
    & $node.Source $launcher --exe $expectedExe --handoff-pid $HostPid
    $launchExit = $LASTEXITCODE
    if ($launchExit -ne 0) {
        Start-Process -FilePath $expectedExe -ArgumentList '--remote-debugging-port=0'
    }
    exit $launchExit
} finally {
    if ($ownsLock) { $lock.ReleaseMutex() }
    $lock.Dispose()
}
