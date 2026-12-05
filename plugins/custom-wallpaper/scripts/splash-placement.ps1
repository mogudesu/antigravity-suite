# Electron persists its restore bounds in device-independent pixels. Once its
# HWND exists, follow the visible DWM frame (excluding invisible resize borders)
# while staying strictly HWND_TOPMOST so raw Electron frames never peek through.
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class StarlightFrame {
    [StructLayout(LayoutKind.Sequential)]
    public struct Rect { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr hwnd, System.Text.StringBuilder name, int size);
    public static bool IsWorkbenchWindow(IntPtr hwnd) {
        var name = new System.Text.StringBuilder(128);
        return hwnd != IntPtr.Zero && !IsIconic(hwnd) && GetClassName(hwnd, name, name.Capacity) > 0 && name.ToString() == "Chrome_WidgetWin_1";
    }
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out Rect rect, int size);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int width, int height, uint flags);
}
"@

function Set-SplashRect($window, $rect) {
    $hwnd = ([Windows.Interop.WindowInteropHelper]::new($window)).Handle
    # HWND_TOPMOST (-1) + SWP_NOACTIVATE (0x10) keeps the Starlight HUD splash strictly above raw Electron frames.
    [void][StarlightFrame]::SetWindowPos($hwnd, [IntPtr](-1), $rect.X, $rect.Y, $rect.Width, $rect.Height, 0x10)
}

function Get-ProcessDwmRect($appPid) {
    if ($appPid -le 0) { return [Drawing.Rectangle]::Empty }
    $proc = Get-Process -Id $appPid -ErrorAction SilentlyContinue
    if (-not $proc) { return [Drawing.Rectangle]::Empty }
    $hwnd = $proc.MainWindowHandle
    if (-not [StarlightFrame]::IsWorkbenchWindow($hwnd)) { return [Drawing.Rectangle]::Empty }
    $frame = [StarlightFrame+Rect]::new()
    if ([StarlightFrame]::DwmGetWindowAttribute($hwnd, 9, [ref]$frame, 16) -ne 0) { return [Drawing.Rectangle]::Empty }
    $rect = [Drawing.Rectangle]::FromLTRB($frame.Left, $frame.Top, $frame.Right, $frame.Bottom)
    if ($rect.Width -le 0 -or $rect.Height -le 0) { return [Drawing.Rectangle]::Empty }
    return $rect
}

function Set-InitialSplashBounds($window) {
    $context = [StarlightFrame]::SetThreadDpiAwarenessContext([IntPtr](-4))
    try {
        $rect = [Drawing.Rectangle]::Empty
        if ($script:initialTargetPid -and $script:initialTargetPid -gt 0) {
            $rect = Get-ProcessDwmRect $script:initialTargetPid
        }
        $screen = [Windows.Forms.Screen]::PrimaryScreen
        $source = [Windows.PresentationSource]::FromVisual($window)
        $scale = if ($source -and $source.CompositionTarget) { $source.CompositionTarget.TransformToDevice.M11 } else { 1.0 }
        if ($rect.Width -lt 1 -or $rect.Height -lt 1) {
            $state = $null
            try {
                $state = Get-Content -Raw -LiteralPath (Join-Path $env:APPDATA 'Antigravity\window_state.json') -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
            } catch {}
            if ($null -ne $state -and $null -ne $state.x -and $null -ne $state.y -and $state.width -gt 0 -and $state.height -gt 0) {
                $rect = [Drawing.Rectangle]::new([int]($state.x * $scale), [int]($state.y * $scale), [int]($state.width * $scale), [int]($state.height * $scale))
                $screen = [Windows.Forms.Screen]::FromRectangle($rect)
                if ($state.isFullScreen) { $rect = $screen.Bounds }
                elseif ($state.isMaximized) { $rect = $screen.WorkingArea }
                else { $rect = [Drawing.Rectangle]::Intersect($rect, $screen.Bounds) }
            }
        }
        if ($rect.Width -lt 1 -or $rect.Height -lt 1) {
            $area = $screen.WorkingArea
            $width = [Math]::Min($area.Width, [int](560 * $scale))
            $height = [Math]::Min($area.Height, [int](360 * $scale))
            $rect = [Drawing.Rectangle]::new([int]($area.X + ($area.Width - $width) / 2), [int]($area.Y + ($area.Height - $height) / 2), $width, $height)
        }
        Set-SplashRect $window $rect
        $script:lastSplashFrame = $rect
    } finally { [void][StarlightFrame]::SetThreadDpiAwarenessContext($context) }
}

function Sync-SplashBounds($window) {
    $targetPid = 0
    try {
        $pidText = ([IO.File]::ReadAllText($signalFile + '.ready')).Trim()
        [void][int]::TryParse($pidText, [ref]$targetPid)
    } catch {}
    if ($targetPid -gt 0 -and (-not $script:hostProcess -or $script:hostProcess.Id -ne $targetPid)) {
        $script:hostProcess = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
    }
    if (-not $script:hostProcess) { return }
    try { $script:hostProcess.Refresh() } catch { $script:hostProcess = $null; return }
    if ($script:hostProcess.HasExited) { $script:hostProcess = $null; return }
    $hwnd = $script:hostProcess.MainWindowHandle
    if (-not [StarlightFrame]::IsWorkbenchWindow($hwnd)) { return }
    $frame = [StarlightFrame+Rect]::new()
    if ([StarlightFrame]::DwmGetWindowAttribute($hwnd, 9, [ref]$frame, 16) -ne 0) { return }
    $rect = [Drawing.Rectangle]::FromLTRB($frame.Left, $frame.Top, $frame.Right, $frame.Bottom)
    if ($rect.Width -le 0 -or $rect.Height -le 0 -or $rect -eq $script:lastSplashFrame) { return }
    $context = [StarlightFrame]::SetThreadDpiAwarenessContext([IntPtr](-4))
    try {
        Set-SplashRect $window $rect
        $script:lastSplashFrame = $rect
    } finally { [void][StarlightFrame]::SetThreadDpiAwarenessContext($context) }
}
