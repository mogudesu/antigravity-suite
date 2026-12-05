#!/usr/bin/env node
'use strict';

/**
 * Antigravity 星夜版无闪启动器 (v6.1.0 · EndfieldHUD 灵感星夜战术启动器)
 *
 * 启动时序：
 * 1. 立即弹出 GPU 加速无边框星夜战术 HUD Splash 窗（借鉴 EndfieldHUD 多层反向旋转精密星环、
 *    信号脉冲锁定 flicker、光束扫频、坐标底纹与六阶段实时进度遥测）；
 * 2. 若通过 --handoff-pid 接管直点 exe 的裸启动窗口，先以 Splash 无缝覆盖再优雅关闭原窗，消除闪屏与空窗期；
 * 3. 后台以 --remote-debugging-port=0 --start-minimized 启动 Antigravity.exe，并每 50ms 轮询 CDP；
 * 4. 捕捉主渲染页后第一时间挂载防闪暗幕、等待 Sidecar 就绪并全量注入星夜主题、脚本与壁纸；
 * 5. 确认 .agy-shell 工作台、样式与 UI 脚本全部就绪后，在渲染层预合成匹配 HUD 揭幕幕布（双 rAF 落屏），
 *    随后瞬时撤除原生 Splash 并播放 Endfield 风格光束扫频 + 星核展开揭幕动效进入工作台。
 */

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFile, execFileSync, spawn } = require('child_process');

const cdpBootstrap = require('./cdp-bootstrap');
const applyMod = require('./apply');

const POLL_INTERVAL_MS = 50;
const HARD_TIMEOUT_MS = 30000;
const CDP_FLAG = cdpBootstrap.CDP_FLAG || '--remote-debugging-port=0';
const LAUNCH_LOG_PATH = path.join(__dirname, '..', 'config', 'launch.log');
const LAUNCH_LOCK_PATH = path.join(os.tmpdir(), 'ag-starlight-launch.lock');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function appendLaunchLog(entry) {
  try {
    fs.mkdirSync(path.dirname(LAUNCH_LOG_PATH), { recursive: true });
    const line = JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, ...entry });
    let lines = [];
    if (fs.existsSync(LAUNCH_LOG_PATH)) {
      lines = fs.readFileSync(LAUNCH_LOG_PATH, 'utf8').split(/\r?\n/).filter(Boolean).slice(-39);
    }
    lines.push(line);
    fs.writeFileSync(LAUNCH_LOG_PATH, lines.join('\n') + '\n', 'utf8');
  } catch {
    /* non-fatal */
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function acquireLaunchLock() {
  try {
    if (fs.existsSync(LAUNCH_LOCK_PATH)) {
      const raw = JSON.parse(fs.readFileSync(LAUNCH_LOCK_PATH, 'utf8'));
      const ageMs = Date.now() - Number(raw.ts || 0);
      if (ageMs >= 0 && ageMs < 35000 && isPidAlive(Number(raw.pid)) && Number(raw.pid) !== process.pid) {
        return false;
      }
    }
    fs.writeFileSync(LAUNCH_LOCK_PATH, JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf8');
    return true;
  } catch {
    return true;
  }
}

function releaseLaunchLock() {
  try {
    if (fs.existsSync(LAUNCH_LOCK_PATH)) {
      const raw = JSON.parse(fs.readFileSync(LAUNCH_LOCK_PATH, 'utf8'));
      if (Number(raw.pid) === process.pid) fs.unlinkSync(LAUNCH_LOCK_PATH);
    }
  } catch {
    /* ignore */
  }
}

function readThemeConfigSafe() {
  const cfgPath = path.join(__dirname, '..', 'config', 'config.json');
  try {
    if (!fs.existsSync(cfgPath)) return { enabled: true };
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' ? parsed : { enabled: true };
  } catch {
    return { enabled: true };
  }
}

function getDefaultPortFile() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'Antigravity', 'DevToolsActivePort');
}

function readPortFileSnapshot(portFile) {
  const file = portFile ? path.resolve(String(portFile)) : getDefaultPortFile();
  try {
    const stat = fs.statSync(file);
    const firstLine = fs.readFileSync(file, 'utf8').split(/\r?\n/)[0].trim();
    const port = Number.parseInt(firstLine, 10);
    return {
      exists: true,
      port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : null,
      mtimeMs: stat.mtimeMs,
    };
  } catch {
    return { exists: false, port: null, mtimeMs: 0 };
  }
}

function fetchTargetsFast(port, timeoutMs = 260) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const req = http.get(`http://127.0.0.1:${port}/json`, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 400) return finish(null);
        try {
          const parsed = JSON.parse(body);
          finish(Array.isArray(parsed) ? parsed : null);
        } catch {
          finish(null);
        }
      });
    });
    const timer = setTimeout(() => {
      try { req.destroy(); } catch {}
      finish(null);
    }, timeoutMs);
    req.setTimeout(timeoutMs, () => {
      try { req.destroy(); } catch {}
      finish(null);
    });
    req.on('error', () => finish(null));
  });
}

function isMainIdePage(target) {
  if (!target || target.type !== 'page' || !target.webSocketDebuggerUrl) return false;
  const u = String(target.url || '');
  const base = u.split(/[?#]/, 1)[0];
  if (!/^https?:\/\/(?:127\.0\.0\.1|localhost):\d+\//i.test(base)) return false;
  if (/sidecar|devtools|chrome-extension:|plugin:/i.test(base)) return false;
  return true;
}

function connectCdp(wsUrl, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();
    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error('CDP WebSocket timeout'));
    }, timeoutMs);

    ws.onopen = () => {
      clearTimeout(timer);
      resolve({
        rpc(method, params = {}, rpcTimeoutMs = 4000) {
          return new Promise((resRpc, rejRpc) => {
            const id = nextId++;
            const t = setTimeout(() => {
              pending.delete(id);
              rejRpc(new Error('CDP RPC timeout: ' + method));
            }, rpcTimeoutMs);
            pending.set(id, { resolve: resRpc, reject: rejRpc, timer: t });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        close() {
          for (const entry of pending.values()) clearTimeout(entry.timer);
          pending.clear();
          try { ws.close(); } catch {}
        },
      });
    };

    ws.onmessage = (msg) => {
      let parsed = null;
      try { parsed = JSON.parse(msg.data); } catch { return; }
      if (parsed && parsed.id && pending.has(parsed.id)) {
        const entry = pending.get(parsed.id);
        pending.delete(parsed.id);
        clearTimeout(entry.timer);
        if (parsed.error) entry.reject(new Error(parsed.error.message || 'CDP error'));
        else entry.resolve(parsed.result);
      }
    };

    ws.onerror = (err) => {
      clearTimeout(timer);
      reject(new Error(err?.message || 'CDP WebSocket error'));
    };
  });
}

/**
 * 构建契合星夜梦幻画风的「星夜星盘 · 织梦启幕」启动 Splash (WPF GPU 硬件加速)
 * 借鉴 EndfieldHUD 的多层反向旋转星盘与细腻分步入场编排，视觉完全统一为星夜紫 × 香槟流金 × 柔雾极光玻璃：
 * - 远景深空紫夜星云光晕 + 多层次柔和闪烁星尘与四芒微星（去除工业网格与硬核终端字标）
 * - 1px 极光彩边微晶玻璃浮卡 + 轻柔极光丝绸扫光
 * - 四层反向旋转星夜星盘仪（外层星轨双弦与星点 + 中层香槟金新月星环 + 内层冰蓝樱粉极光弧 + 中心八芒星花结晶核）
 * - 柔和星轨渐进绽放入场 + 细润流金星光进度丝带
 */
function buildSplashPsScript(signalFile, maxLifetimeMs = 15000, initialTargetPid = 0) {
  const safeSignal = String(signalFile).replace(/'/g, "''");
  const maxSec = Math.max(6, Math.ceil(maxLifetimeMs / 1000));
  const initPidNum = Number.isInteger(Number(initialTargetPid)) && Number(initialTargetPid) > 0
    ? Number(initialTargetPid)
    : 0;
  return [
    "$ProgressPreference = 'SilentlyContinue'",
    'Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase',
    `$signalFile = '${safeSignal}'`,
    `$statusFile = '${safeSignal}.status'`,
    `$script:initialTargetPid = ${initPidNum}`,
    fs.readFileSync(path.join(__dirname, 'splash-placement.ps1'), 'utf8'),
    `$xaml = @'`,
    `<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"`,
    `        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"`,
    `        WindowStyle="None" AllowsTransparency="True"`,
    `        Background="#090717" Topmost="True" ShowInTaskbar="False"`,
    `        ResizeMode="NoResize" WindowStartupLocation="Manual">`,
    `  <Grid ClipToBounds="True">`,
    `    <!-- 深邃梦幻紫夜星云底景 -->`,
    `    <Grid.Background>`,
    `      <RadialGradientBrush GradientOrigin="0.26,0.18" Center="0.48,0.44" RadiusX="0.92" RadiusY="0.92">`,
    `        <GradientStop Color="#FF221549" Offset="0.0"/>`,
    `        <GradientStop Color="#FF130D2E" Offset="0.48"/>`,
    `        <GradientStop Color="#FF090717" Offset="1.0"/>`,
    `      </RadialGradientBrush>`,
    `    </Grid.Background>`,
    `    <!-- 柔雾星云光团（香槟金 + 樱雾粉紫） -->`,
    `    <Ellipse Width="520" Height="520" HorizontalAlignment="Right" VerticalAlignment="Top" Margin="0,-160,-140,0" IsHitTestVisible="False" Opacity="0.42">`,
    `      <Ellipse.Fill>`,
    `        <RadialGradientBrush>`,
    `          <GradientStop Color="#44F6D893" Offset="0.0"/>`,
    `          <GradientStop Color="#22C4B5FD" Offset="0.42"/>`,
    `          <GradientStop Color="#00090717" Offset="1.0"/>`,
    `        </RadialGradientBrush>`,
    `      </Ellipse.Fill>`,
    `    </Ellipse>`,
    `    <Ellipse Width="560" Height="560" HorizontalAlignment="Left" VerticalAlignment="Bottom" Margin="-170,0,0,-180" IsHitTestVisible="False" Opacity="0.45">`,
    `      <Ellipse.Fill>`,
    `        <RadialGradientBrush>`,
    `          <GradientStop Color="#44F0ABFC" Offset="0.0"/>`,
    `          <GradientStop Color="#227DD3FC" Offset="0.48"/>`,
    `          <GradientStop Color="#00090717" Offset="1.0"/>`,
    `        </RadialGradientBrush>`,
    `      </Ellipse.Fill>`,
    `    </Ellipse>`,
    `    <!-- 梦幻闪烁微星层 -->`,
    `    <Canvas x:Name="StarfieldLayer" IsHitTestVisible="False" Opacity="0.92">`,
    `      <Path x:Name="Star1" Canvas.Left="76" Canvas.Top="64" Data="M 6,0 L 7.4,4.6 L 12,6 L 7.4,7.4 L 6,12 L 4.6,7.4 L 0,6 L 4.6,4.6 Z" Fill="#CCF6D893" Opacity="0.72"/>`,
    `      <Path x:Name="Star2" Canvas.Left="192" Canvas.Top="118" Data="M 4,0 L 5,3 L 8,4 L 5,5 L 4,8 L 3,5 L 0,4 L 3,3 Z" Fill="#AAE9D5FF" Opacity="0.58"/>`,
    `      <Ellipse x:Name="Star3" Canvas.Left="128" Canvas.Top="210" Width="3" Height="3" Fill="#BB7DD3FC" Opacity="0.55"/>`,
    `      <Ellipse x:Name="Star4" Canvas.Left="320" Canvas.Top="48" Width="2.5" Height="2.5" Fill="#CCF6D893" Opacity="0.65"/>`,
    `      <Path x:Name="Star5" Canvas.Left="480" Canvas.Top="86" Data="M 5,0 L 6.2,3.8 L 10,5 L 6.2,6.2 L 5,10 L 3.8,6.2 L 0,5 L 3.8,3.8 Z" Fill="#99F0ABFC" Opacity="0.54"/>`,
    `      <Ellipse x:Name="Star6" Canvas.Left="248" Canvas.Top="290" Width="3.5" Height="3.5" Fill="#AAE9D5FF" Opacity="0.50"/>`,
    `      <Path x:Name="Star7" Canvas.Left="640" Canvas.Top="150" Data="M 5,0 L 6,4 L 10,5 L 6,6 L 5,10 L 4,6 L 0,5 L 4,4 Z" Fill="#CCF6D893" Opacity="0.66"/>`,
    `      <Ellipse x:Name="Star8" Canvas.Left="84" Canvas.Top="360" Width="2.8" Height="2.8" Fill="#BBF0ABFC" Opacity="0.48"/>`,
    `      <Ellipse x:Name="Star9" Canvas.Left="540" Canvas.Top="340" Width="3" Height="3" Fill="#BB7DD3FC" Opacity="0.55"/>`,
    `      <Path x:Name="Star10" Canvas.Left="780" Canvas.Top="92" Data="M 4,0 L 5,3 L 8,4 L 5,5 L 4,8 L 3,5 L 0,4 L 3,3 Z" Fill="#BBE9D5FF" Opacity="0.58"/>`,
    `    </Canvas>`,
    `    <!-- 纤细星轨视口四角星纹装饰（柔和星夜仪式感，无硬核军事终端字标） -->`,
    `    <Grid Margin="26" IsHitTestVisible="False" x:Name="ViewportOrnament" Opacity="0">`,
    `      <Path Data="M 0,14 A 14,14 0 0 1 14,0" Stroke="#48F6D893" StrokeThickness="1.1" HorizontalAlignment="Left" VerticalAlignment="Top"/>`,
    `      <Path Data="M 0,0 A 14,14 0 0 1 14,14" Stroke="#44C4B5FD" StrokeThickness="1.1" HorizontalAlignment="Right" VerticalAlignment="Top"/>`,
    `      <Path Data="M 0,0 A 14,14 0 0 0 14,14" Stroke="#44C4B5FD" StrokeThickness="1.1" HorizontalAlignment="Left" VerticalAlignment="Bottom"/>`,
    `      <Path Data="M 14,0 A 14,14 0 0 1 0,14" Stroke="#48F6D893" StrokeThickness="1.1" HorizontalAlignment="Right" VerticalAlignment="Bottom"/>`,
    `      <Path Data="M 4,0 L 5.2,2.8 L 8,4 L 5.2,5.2 L 4,8 L 2.8,5.2 L 0,4 L 2.8,2.8 Z" Fill="#77F6D893" HorizontalAlignment="Left" VerticalAlignment="Top" Margin="12,12,0,0"/>`,
    `      <Path Data="M 4,0 L 5.2,2.8 L 8,4 L 5.2,5.2 L 4,8 L 2.8,5.2 L 0,4 L 2.8,2.8 Z" Fill="#66C4B5FD" HorizontalAlignment="Right" VerticalAlignment="Bottom" Margin="0,0,12,12"/>`,
    `    </Grid>`,
    `    <!-- 中央星夜织梦微晶玻璃卡片 -->`,
    `    <Grid x:Name="HudCard" Width="468" Height="326" HorizontalAlignment="Center" VerticalAlignment="Center" Opacity="0" RenderTransformOrigin="0.5,0.5">`,
    `      <Grid.RenderTransform>`,
    `        <TransformGroup>`,
    `          <ScaleTransform x:Name="HudScale" ScaleX="0.95" ScaleY="0.95"/>`,
    `          <TranslateTransform x:Name="HudSlide" Y="12"/>`,
    `        </TransformGroup>`,
    `      </Grid.RenderTransform>`,
    `      <Border CornerRadius="24" BorderThickness="1" ClipToBounds="True">`,
    `        <!-- 与对话输入框一致的 1px 星云极光渐变细边 -->`,
    `        <Border.BorderBrush>`,
    `          <LinearGradientBrush StartPoint="0,0" EndPoint="1,1">`,
    `            <GradientStop Color="#8CC4B5FD" Offset="0.0"/>`,
    `            <GradientStop Color="#6C7DD3FC" Offset="0.36"/>`,
    `            <GradientStop Color="#72F0ABFC" Offset="0.68"/>`,
    `            <GradientStop Color="#96F6D893" Offset="1.0"/>`,
    `          </LinearGradientBrush>`,
    `        </Border.BorderBrush>`,
    `        <Border.Background>`,
    `          <RadialGradientBrush GradientOrigin="0.24,0.12" Center="0.48,0.34" RadiusX="0.98" RadiusY="0.98">`,
    `            <GradientStop Color="#EE1F1546" Offset="0.0"/>`,
    `            <GradientStop Color="#F4130E2D" Offset="0.54"/>`,
    `            <GradientStop Color="#F90A081A" Offset="1.0"/>`,
    `          </RadialGradientBrush>`,
    `        </Border.Background>`,
    `        <Border.Effect>`,
    `          <DropShadowEffect Color="#040212" BlurRadius="36" ShadowDepth="10" Opacity="0.72"/>`,
    `        </Border.Effect>`,
    `        <Grid>`,
    `          <!-- 柔雾极光丝绸扫光（柔和丝滑替代硬激光扫描线） -->`,
    `          <Rectangle x:Name="AuroraSheen" Width="160" Height="460" VerticalAlignment="Center" HorizontalAlignment="Left" IsHitTestVisible="False" Opacity="0.34">`,
    `            <Rectangle.RenderTransform>`,
    `              <TransformGroup>`,
    `                <RotateTransform Angle="22"/>`,
    `                <TranslateTransform x:Name="SheenX" X="-220"/>`,
    `              </TransformGroup>`,
    `            </Rectangle.RenderTransform>`,
    `            <Rectangle.Fill>`,
    `              <LinearGradientBrush StartPoint="0,0" EndPoint="1,0">`,
    `                <GradientStop Color="#00C4B5FD" Offset="0.0"/>`,
    `                <GradientStop Color="#2AC4B5FD" Offset="0.38"/>`,
    `                <GradientStop Color="#44F6D893" Offset="0.52"/>`,
    `                <GradientStop Color="#22F0ABFC" Offset="0.68"/>`,
    `                <GradientStop Color="#007DD3FC" Offset="1.0"/>`,
    `              </LinearGradientBrush>`,
    `            </Rectangle.Fill>`,
    `          </Rectangle>`,
    `          <!-- 顶部微光细边折光 -->`,
    `          <Rectangle Height="1" Margin="44,0,44,0" VerticalAlignment="Top" Opacity="0.7">`,
    `            <Rectangle.Fill>`,
    `              <LinearGradientBrush StartPoint="0,0" EndPoint="1,0">`,
    `                <GradientStop Color="#00FFFFFF" Offset="0.0"/>`,
    `                <GradientStop Color="#66F6D893" Offset="0.5"/>`,
    `                <GradientStop Color="#00FFFFFF" Offset="1.0"/>`,
    `              </LinearGradientBrush>`,
    `            </Rectangle.Fill>`,
    `          </Rectangle>`,
    `          <!-- 中央四层梦幻星夜星盘仪 -->`,
    `          <Grid x:Name="InstrumentStage" Width="168" Height="168" Margin="0,24,0,0" VerticalAlignment="Top" HorizontalAlignment="Center" Opacity="0">`,
    `            <!-- 星云柔和呼吸光晕 -->`,
    `            <Ellipse x:Name="CoreHalo" Width="152" Height="152" Opacity="0.68">`,
    `              <Ellipse.Fill>`,
    `                <RadialGradientBrush>`,
    `                  <GradientStop Color="#58A78BFA" Offset="0.0"/>`,
    `                  <GradientStop Color="#30F0ABFC" Offset="0.34"/>`,
    `                  <GradientStop Color="#20F6D893" Offset="0.62"/>`,
    `                  <GradientStop Color="#00090717" Offset="1.0"/>`,
    `                </RadialGradientBrush>`,
    `              </Ellipse.Fill>`,
    `            </Ellipse>`,
    `            <!-- 外层星轨柔纱环 + 四向星芒节点（顺时针 24s 悠然旋转） -->`,
    `            <Canvas Width="168" Height="168" RenderTransformOrigin="0.5,0.5">`,
    `              <Canvas.RenderTransform><RotateTransform x:Name="OuterAngle" Angle="0"/></Canvas.RenderTransform>`,
    `              <Ellipse Canvas.Left="6" Canvas.Top="6" Width="156" Height="156" Stroke="#34C4B5FD" StrokeThickness="0.9"/>`,
    `              <Path Data="M 44,18 A 76,76 0 0 1 124,18" Stroke="#AAC4B5FD" StrokeThickness="1.7" StrokeStartLineCap="Round" StrokeEndLineCap="Round"/>`,
    `              <Path Data="M 124,150 A 76,76 0 0 1 44,150" Stroke="#99F0ABFC" StrokeThickness="1.7" StrokeStartLineCap="Round" StrokeEndLineCap="Round"/>`,
    `              <Path Data="M 84,2 L 86.2,6.8 L 91,9 L 86.2,11.2 L 84,16 L 81.8,11.2 L 77,9 L 81.8,6.8 Z" Fill="#CCF6D893"/>`,
    `              <Path Data="M 84,152 L 86,156.2 L 90,158 L 86,159.8 L 84,164 L 82,159.8 L 78,158 L 82,156.2 Z" Fill="#BBE9D5FF"/>`,
    `              <Ellipse Canvas.Left="4" Canvas.Top="82" Width="4" Height="4" Fill="#AA7DD3FC"/>`,
    `              <Ellipse Canvas.Left="160" Canvas.Top="82" Width="4" Height="4" Fill="#AAF6D893"/>`,
    `            </Canvas>`,
    `            <!-- 中层香槟流金星轨环 + 弦月与星钻（逆时针 15s 旋转） -->`,
    `            <Canvas Width="168" Height="168" RenderTransformOrigin="0.5,0.5">`,
    `              <Canvas.RenderTransform><RotateTransform x:Name="MidAngle" Angle="0"/></Canvas.RenderTransform>`,
    `              <Ellipse Canvas.Left="22" Canvas.Top="22" Width="124" Height="124" Stroke="#76F6D893" StrokeThickness="1.1" StrokeDashArray="3 4"/>`,
    `              <!-- 香槟金微弯新月 -->`,
    `              <Path Data="M 86,15 A 6.5,6.5 0 1 0 86,27 A 4.8,4.8 0 1 1 86,15 Z" Fill="#FFF6D893"/>`,
    `              <!-- 两颗轨道星钻 -->`,
    `              <Path Data="M 139,115 L 143,119 L 139,123 L 135,119 Z" Fill="#E9D5FF"/>`,
    `              <Path Data="M 29,115 L 33,119 L 29,123 L 25,119 Z" Fill="#7DD3FC"/>`,
    `            </Canvas>`,
    `            <!-- 内层冰蓝樱粉极光丝弧 + 彗星光点（顺时针 7s 旋转） -->`,
    `            <Canvas Width="168" Height="168" RenderTransformOrigin="0.5,0.5">`,
    `              <Canvas.RenderTransform><RotateTransform x:Name="InnerAngle" Angle="0"/></Canvas.RenderTransform>`,
    `              <Path Data="M 48,60 A 44,44 0 0 1 120,60" Stroke="#AA7DD3FC" StrokeThickness="1.5" StrokeStartLineCap="Round" StrokeEndLineCap="Round"/>`,
    `              <Path Data="M 120,108 A 44,44 0 0 1 48,108" Stroke="#AAF0ABFC" StrokeThickness="1.5" StrokeStartLineCap="Round" StrokeEndLineCap="Round"/>`,
    `              <Ellipse Canvas.Left="80" Canvas.Top="36" Width="7" Height="7" Fill="#FFFFF7DF"/>`,
    `            </Canvas>`,
    `            <!-- 中心星夜八芒花星核 -->`,
    `            <Grid Width="64" Height="64" RenderTransformOrigin="0.5,0.5">`,
    `              <Grid.RenderTransform><ScaleTransform x:Name="CoreScale" ScaleX="1" ScaleY="1"/></Grid.RenderTransform>`,
    `              <Path Data="M 32,12 L 35,28 L 52,32 L 35,36 L 32,52 L 29,36 L 12,32 L 29,28 Z" Fill="#55F6D893" RenderTransformOrigin="0.5,0.5">`,
    `                <Path.RenderTransform><RotateTransform Angle="45"/></Path.RenderTransform>`,
    `              </Path>`,
    `              <Path Data="M 32,4 L 37.5,26.5 L 60,32 L 37.5,37.5 L 32,60 L 26.5,37.5 L 4,32 L 26.5,26.5 Z">`,
    `                <Path.Fill>`,
    `                  <LinearGradientBrush StartPoint="0,0" EndPoint="1,1">`,
    `                    <GradientStop Color="#FFFFFFFF" Offset="0.0"/>`,
    `                    <GradientStop Color="#FFF3E8FF" Offset="0.52"/>`,
    `                    <GradientStop Color="#FFF6D893" Offset="1.0"/>`,
    `                  </LinearGradientBrush>`,
    `                </Path.Fill>`,
    `              </Path>`,
    `              <Path Data="M 32,24 L 36.5,32 L 32,40 L 27.5,32 Z" Fill="#FF130D2E"/>`,
    `              <Path Data="M 32,27 L 34.8,32 L 32,37 L 29.2,32 Z" Fill="#FFF6D893"/>`,
    `            </Grid>`,
    `          </Grid>`,
    `          <!-- 雅致标题与轻盈星光进度丝带 -->`,
    `          <StackPanel x:Name="TelemetryFooter" Margin="34,0,34,26" VerticalAlignment="Bottom" Opacity="0">`,
    `            <TextBlock Text="Antigravity · 星夜" Foreground="#FAF7FF" FontSize="18.5" FontWeight="SemiBold" HorizontalAlignment="Center"`,
    `                       FontFamily="Segoe UI Variable Display, Microsoft YaHei UI, Segoe UI"/>`,
    `            <TextBlock x:Name="SubStatusText" Text="Starlight Sanctuary" Foreground="#B4A9DC" FontSize="10.5" FontStyle="Italic" Margin="0,2,0,14" HorizontalAlignment="Center"`,
    `                       FontFamily="Georgia, Palatino Linotype, Times New Roman"/>`,
    `            <!-- 4px 柔光星轨进度丝带 -->`,
    `            <Border Height="4.5" CornerRadius="2.25" Background="#241B46" ClipToBounds="True">`,
    `              <Grid x:Name="ProgressTrack">`,
    `                <Border x:Name="ProgressFill" Width="72" HorizontalAlignment="Left" CornerRadius="2.25">`,
    `                  <Border.Background>`,
    `                    <LinearGradientBrush StartPoint="0,0" EndPoint="1,0">`,
    `                      <GradientStop Color="#FF7C3AED" Offset="0.0"/>`,
    `                      <GradientStop Color="#FFC4B5FD" Offset="0.46"/>`,
    `                      <GradientStop Color="#FFF0ABFC" Offset="0.76"/>`,
    `                      <GradientStop Color="#FFF6D893" Offset="1.0"/>`,
    `                    </LinearGradientBrush>`,
    `                  </Border.Background>`,
    `                </Border>`,
    `              </Grid>`,
    `            </Border>`,
    `            <Grid Margin="2,9,2,0">`,
    `              <TextBlock x:Name="MainStatusText" Text="正在点亮星夜画卷…" Foreground="#D7CEF4" FontSize="11.5" HorizontalAlignment="Left"`,
    `                         FontFamily="Segoe UI Variable Text, Microsoft YaHei UI, Segoe UI"/>`,
    `              <TextBlock x:Name="PercentText" Text="18%" Foreground="#F6D893" FontSize="11.5" FontWeight="SemiBold" HorizontalAlignment="Right"`,
    `                         FontFamily="Segoe UI Variable Text, Microsoft YaHei UI, Segoe UI"/>`,
    `            </Grid>`,
    `          </StackPanel>`,
    `        </Grid>`,
    `      </Border>`,
    `    </Grid>`,
    `  </Grid>`,
    `</Window>`,
    `'@`,
    '$reader = New-Object System.Xml.XmlNodeReader ([xml]$xaml)',
    '$window = [Windows.Markup.XamlReader]::Load($reader)',
    '$script:hostProcess = $null',
    '$window.Add_SourceInitialized({ Set-InitialSplashBounds $window })',
    '$window.Add_ContentRendered({ [System.IO.File]::WriteAllText(($signalFile + ".ready"), ([string]$script:initialTargetPid)) })',
    '',
    '# 丝滑星光绽放入场（柔缓 CubicEase，契合星夜梦幻气质）',
    'function Start-SilkFadeIn($el, [int]$delayMs, [int]$durMs, [double]$targetOp) {',
    '  if (-not $el) { return }',
    '  $ease = New-Object System.Windows.Media.Animation.CubicEase',
    '  $ease.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseOut',
    '  $anim = New-Object System.Windows.Media.Animation.DoubleAnimation(0.0, $targetOp, [TimeSpan]::FromMilliseconds($durMs))',
    '  $anim.BeginTime = [TimeSpan]::FromMilliseconds($delayMs)',
    '  $anim.EasingFunction = $ease',
    '  $el.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $anim)',
    '}',
    'function Start-StarTwinkle($el, [int]$delayMs, [int]$durMs, [double]$lo, [double]$hi) {',
    '  if (-not $el) { return }',
    '  $sine = New-Object System.Windows.Media.Animation.SineEase',
    '  $sine.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseInOut',
    '  $anim = New-Object System.Windows.Media.Animation.DoubleAnimation($lo, $hi, [TimeSpan]::FromMilliseconds($durMs))',
    '  $anim.BeginTime = [TimeSpan]::FromMilliseconds($delayMs)',
    '  $anim.AutoReverse = $true',
    '  $anim.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever',
    '  $anim.EasingFunction = $sine',
    '  $el.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $anim)',
    '}',
    '',
    '$outerAngle = $window.FindName("OuterAngle")',
    '$midAngle = $window.FindName("MidAngle")',
    '$innerAngle = $window.FindName("InnerAngle")',
    '$coreScale = $window.FindName("CoreScale")',
    '$coreHalo = $window.FindName("CoreHalo")',
    '$sheenX = $window.FindName("SheenX")',
    '$hudCard = $window.FindName("HudCard")',
    '$hudScale = $window.FindName("HudScale")',
    '$hudSlide = $window.FindName("HudSlide")',
    '$instrumentStage = $window.FindName("InstrumentStage")',
    '$telemetryFooter = $window.FindName("TelemetryFooter")',
    '$viewportOrnament = $window.FindName("ViewportOrnament")',
    '$mainStatusText = $window.FindName("MainStatusText")',
    '$subStatusText = $window.FindName("SubStatusText")',
    '$percentText = $window.FindName("PercentText")',
    '$progressFill = $window.FindName("ProgressFill")',
    '$progressTrack = $window.FindName("ProgressTrack")',
    '',
    '$lastStatusRaw = ""',
    '$currentPct = 18.0',
    '$targetPct = 18.0',
    'function Update-HudProgress([double]$pct) {',
    '  if (-not $progressFill) { return }',
    '  $trackW = if ($progressTrack -and $progressTrack.ActualWidth -gt 40) { $progressTrack.ActualWidth } else { 400.0 }',
    '  $clamped = [Math]::Max(6.0, [Math]::Min(100.0, $pct))',
    '  $progressFill.Width = ($trackW * ($clamped / 100.0))',
    '  if ($percentText) { $percentText.Text = ([string][int][Math]::Round($clamped) + "%") }',
    '}',
    '',
    '$closing = $false',
    '$startedAt = [DateTime]::UtcNow',
    '$timer = New-Object System.Windows.Threading.DispatcherTimer',
    '$timer.Interval = [TimeSpan]::FromMilliseconds(40)',
    '$timer.Add_Tick({',
    '  if ($closing) { return }',
    `  $expired = (([DateTime]::UtcNow - $startedAt).TotalSeconds -ge ${maxSec})`,
    '  if ($expired -or (Test-Path -LiteralPath $signalFile)) {',
    '    $closing = $true',
    '    $timer.Stop()',
    '    $window.Close()',
    '    return',
    '  }',
    '  if (Test-Path -LiteralPath $statusFile) {',
    '    try {',
    '      $raw = [IO.File]::ReadAllText($statusFile).Trim()',
    '      if ($raw -and $raw -ne $lastStatusRaw) {',
    '        $lastStatusRaw = $raw',
    '        $parts = $raw.Split("|")',
    '        if ($parts.Length -ge 4) {',
    '          $pVal = 0.0',
    '          if ([double]::TryParse($parts[1], [ref]$pVal)) { $targetPct = [Math]::Max($targetPct, $pVal) }',
    '          if ($subStatusText -and $parts[2]) { $subStatusText.Text = $parts[2] }',
    '          if ($mainStatusText -and $parts[3]) { $mainStatusText.Text = $parts[3] }',
    '        }',
    '      }',
    '    } catch {}',
    '  }',
    '  if ($currentPct -lt $targetPct) {',
    '    $currentPct = [Math]::Min($targetPct, $currentPct + [Math]::Max(1.1, ($targetPct - $currentPct) * 0.22))',
    '    Update-HudProgress $currentPct',
    '  } elseif ($currentPct -lt 92.0) {',
    '    $currentPct = [Math]::Min(92.0, $currentPct + 0.14)',
    '    Update-HudProgress $currentPct',
    '  }',
    '  Sync-SplashBounds $window',
    '})',
    '',
    '$window.Add_Loaded({',
    '  $easeOut = New-Object System.Windows.Media.Animation.CubicEase',
    '  $easeOut.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseOut',
    '  $sineEase = New-Object System.Windows.Media.Animation.SineEase',
    '  $sineEase.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseInOut',
    '  Start-SilkFadeIn $hudCard 0 380 1.0',
    '  Start-SilkFadeIn $viewportOrnament 80 460 1.0',
    '  Start-SilkFadeIn $instrumentStage 60 460 1.0',
    '  Start-SilkFadeIn $telemetryFooter 140 460 1.0',
    '  if ($hudSlide) {',
    '    $slideAnim = New-Object System.Windows.Media.Animation.DoubleAnimation(12, 0, [TimeSpan]::FromMilliseconds(460))',
    '    $slideAnim.EasingFunction = $easeOut',
    '    $hudSlide.BeginAnimation([System.Windows.Media.TranslateTransform]::YProperty, $slideAnim)',
    '  }',
    '  if ($hudScale) {',
    '    $scAnim = New-Object System.Windows.Media.Animation.DoubleAnimation(0.95, 1.0, [TimeSpan]::FromMilliseconds(460))',
    '    $scAnim.EasingFunction = $easeOut',
    '    $hudScale.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleXProperty, $scAnim)',
    '    $hudScale.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleYProperty, $scAnim)',
    '  }',
    '  Start-StarTwinkle ($window.FindName("Star1")) 0 1900 0.24 0.92',
    '  Start-StarTwinkle ($window.FindName("Star2")) 320 2200 0.18 0.85',
    '  Start-StarTwinkle ($window.FindName("Star3")) 180 1750 0.20 0.78',
    '  Start-StarTwinkle ($window.FindName("Star4")) 520 2400 0.22 0.88',
    '  Start-StarTwinkle ($window.FindName("Star5")) 260 2050 0.16 0.82',
    '  Start-StarTwinkle ($window.FindName("Star6")) 640 1950 0.18 0.76',
    '  Start-StarTwinkle ($window.FindName("Star7")) 110 2300 0.26 0.94',
    '  Start-StarTwinkle ($window.FindName("Star8")) 420 1850 0.15 0.74',
    '  Start-StarTwinkle ($window.FindName("Star9")) 760 2150 0.20 0.84',
    '  Start-StarTwinkle ($window.FindName("Star10")) 300 2000 0.22 0.86',
    '  if ($outerAngle) {',
    '    $a1 = New-Object System.Windows.Media.Animation.DoubleAnimation(0, 360, [TimeSpan]::FromSeconds(24))',
    '    $a1.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever',
    '    $outerAngle.BeginAnimation([System.Windows.Media.RotateTransform]::AngleProperty, $a1)',
    '  }',
    '  if ($midAngle) {',
    '    $a2 = New-Object System.Windows.Media.Animation.DoubleAnimation(360, 0, [TimeSpan]::FromSeconds(15))',
    '    $a2.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever',
    '    $midAngle.BeginAnimation([System.Windows.Media.RotateTransform]::AngleProperty, $a2)',
    '  }',
    '  if ($innerAngle) {',
    '    $a3 = New-Object System.Windows.Media.Animation.DoubleAnimation(0, 360, [TimeSpan]::FromSeconds(7))',
    '    $a3.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever',
    '    $innerAngle.BeginAnimation([System.Windows.Media.RotateTransform]::AngleProperty, $a3)',
    '  }',
    '  if ($coreScale) {',
    '    $cs = New-Object System.Windows.Media.Animation.DoubleAnimation(0.95, 1.06, [TimeSpan]::FromMilliseconds(1600))',
    '    $cs.AutoReverse = $true; $cs.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever; $cs.EasingFunction = $sineEase',
    '    $coreScale.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleXProperty, $cs)',
    '    $coreScale.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleYProperty, $cs)',
    '  }',
    '  if ($coreHalo) {',
    '    $ch = New-Object System.Windows.Media.Animation.DoubleAnimation(0.46, 0.88, [TimeSpan]::FromMilliseconds(1600))',
    '    $ch.AutoReverse = $true; $ch.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever; $ch.EasingFunction = $sineEase',
    '    $coreHalo.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $ch)',
    '  }',
    '  if ($sheenX) {',
    '    $sx = New-Object System.Windows.Media.Animation.DoubleAnimation(-220, 620, [TimeSpan]::FromMilliseconds(3200))',
    '    $sx.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever; $sx.EasingFunction = $sineEase',
    '    $sheenX.BeginAnimation([System.Windows.Media.TranslateTransform]::XProperty, $sx)',
    '  }',
    '  Update-HudProgress $currentPct',
    '  $timer.Start()',
    '})',
    'try { [void]$window.ShowDialog() } finally {',
    '  foreach ($f in @($signalFile, ($signalFile + ".ready"), $statusFile, ($signalFile + ".ps1"))) {',
    '    if (Test-Path -LiteralPath $f) { Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue }',
    '  }',
    '}',
  ].join('\n');
}

function spawnSplashWindow(maxLifetimeMs = 15000, initialTargetPid = 0) {
  if (process.platform !== 'win32') {
    return { setStatus() {}, setTargetPid() {}, close() {}, async waitUntilVisible() {}, async waitUntilClosed() {} };
  }
  const signalFile = path.join(os.tmpdir(), `ag-starlight-splash-${process.pid}-${Date.now()}.close`);
  const readyFile = signalFile + '.ready';
  const statusFile = signalFile + '.status';
  const scriptFile = signalFile + '.ps1';
  for (const f of [signalFile, readyFile, statusFile, scriptFile]) {
    try { fs.unlinkSync(f); } catch {}
  }
  const ps = buildSplashPsScript(signalFile, maxLifetimeMs, initialTargetPid);
  // Write UTF-8 with BOM so Windows PowerShell 5.1 parses Chinese text accurately and bypasses the 32KB Win32 cmdline limit.
  let child = null;
  try {
    fs.writeFileSync(scriptFile, '\uFEFF' + ps, 'utf8');
    child = spawn(
      'powershell.exe',
      ['-STA', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', scriptFile],
      { detached: false, stdio: 'ignore', windowsHide: true },
    );
    child.unref();
  } catch {
    child = null;
  }

  let closed = false;
  return {
    signalFile,
    setStatus(phase, pct, subEn, mainZh) {
      if (closed) return;
      try {
        const clean = (s) => String(s || '').replace(/\|/g, '/').replace(/[\r\n]+/g, ' ');
        fs.writeFileSync(statusFile, `${clean(phase)}|${Math.round(Number(pct) || 0)}|${clean(subEn)}|${clean(mainZh)}`, 'utf8');
      } catch {
        /* ignore */
      }
    },
    setTargetPid(pid) {
      if (closed || !pid) return;
      try {
        fs.writeFileSync(readyFile, String(pid), 'utf8');
      } catch {
        /* ignore */
      }
    },
    async waitUntilClosed() {
      const deadline = Date.now() + 2200;
      while (fs.existsSync(readyFile) && Date.now() < deadline) await sleep(25);
    },
    async waitUntilVisible(maxWaitMs = 5000) {
      if (!child) return false;
      const deadline = Date.now() + maxWaitMs;
      while (Date.now() < deadline && child.exitCode === null) {
        if (fs.existsSync(readyFile)) return true;
        await sleep(25);
      }
      return fs.existsSync(readyFile);
    },
    close() {
      if (closed) return;
      closed = true;
      try { fs.writeFileSync(signalFile, '1', 'utf8'); } catch {}
    },
  };
}

function closeProcessGracefullyWin(targetPid, waitMs = 8000) {
  if (process.platform !== 'win32' || !Number.isInteger(targetPid) || targetPid <= 0) {
    return Promise.resolve(false);
  }
  const safeWait = Math.max(1500, Math.min(15000, Number(waitMs) || 8000));
  const ps = [
    "$ProgressPreference = 'SilentlyContinue'",
    'Add-Type @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class AgCloseHelper {',
    '  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);',
    '}',
    '"@',
    `$p = Get-Process -Id ${targetPid} -ErrorAction SilentlyContinue`,
    'if (-not $p) { "1"; exit 0 }',
    'try { if ($p.MainWindowHandle -ne [IntPtr]::Zero) { [void][AgCloseHelper]::ShowWindowAsync($p.MainWindowHandle, 0) } } catch {}',
    'try { [void]$p.CloseMainWindow() } catch {}',
    `if ($p.WaitForExit(${safeWait})) { "1"; exit 0 }`,
    '# Fallback: ask all Antigravity processes without CDP to close cleanly',
    'try { $p.Kill() } catch {}',
    'if ($p.WaitForExit(2500)) { "1" } else { "0" }',
  ].join('\n');
  const encoded = Buffer.from(ps, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: safeWait + 4500 },
      (error, stdout) => {
        resolve(!error && String(stdout || '').trim() === '1');
      },
    );
  });
}

function getProcessAgeMsWin(targetPid) {
  if (process.platform !== 'win32' || !Number.isInteger(targetPid) || targetPid <= 0) {
    return Promise.resolve(Infinity);
  }
  const ps = [
    "$ProgressPreference = 'SilentlyContinue'",
    `$p = Get-Process -Id ${targetPid} -ErrorAction SilentlyContinue`,
    'if ($p) { [long](([DateTime]::Now - $p.StartTime).TotalMilliseconds) } else { -1 }',
  ].join('\n');
  const encoded = Buffer.from(ps, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: 2500 },
      (error, stdout) => {
        const val = Number.parseInt(String(stdout || '').trim(), 10);
        resolve(!error && Number.isFinite(val) && val >= 0 ? val : Infinity);
      },
    );
  });
}

function restoreAntigravityWindow() {
  if (process.platform !== 'win32') return Promise.resolve(false);
  const ps = [
    "$ProgressPreference = 'SilentlyContinue'",
    'Add-Type @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class AgWin32 {',
    '  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);',
    '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);',
    '}',
    '"@',
    '$procs = @(Get-Process -Name "Antigravity" -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero })',
    '$restored = $false',
    'foreach ($p in $procs) {',
    '  $h = $p.MainWindowHandle',
    '  if ([AgWin32]::IsIconic($h)) { [void][AgWin32]::ShowWindowAsync($h, 9) } else { [void][AgWin32]::ShowWindowAsync($h, 5) }',
    '  [void][AgWin32]::SetForegroundWindow($h)',
    '  $restored = $true',
    '}',
    'if ($restored) { "1" } else { "0" }',
  ].join('\n');
  const encoded = Buffer.from(ps, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: 2500 },
      (error, stdout) => {
        resolve(!error && String(stdout || '').trim() === '1');
      },
    );
  });
}

function buildCleanEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') delete env[key];
  }

  const proxyKeys = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'AGY_PROXY_URL'];
  if (process.platform !== 'win32' || proxyKeys.some((key) => process.env[key])) {
    return env;
  }

  // The Windows language server inherits environment proxies from Antigravity.
  // Forward the active local system proxy without changing other applications.
  let settings;
  try {
    settings = execFileSync('reg.exe', [
      'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    ], { encoding: 'utf8', windowsHide: true, timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return env;
  }

  if (!/^[ \t]*ProxyEnable[ \t]+REG_DWORD[ \t]+0x1[ \t]*$/im.test(settings)) return env;
  const proxy = settings.match(/^[ \t]*ProxyServer[ \t]+REG_SZ[ \t]+([^\r\n]+)/im)?.[1].trim();
  if (!proxy) return env;

  for (const protocol of ['http', 'https']) {
    const prefix = protocol + '=';
    const endpoint = proxy.includes('=')
      ? proxy.split(';').map((item) => item.trim()).find((item) => item.toLowerCase().startsWith(prefix))?.slice(prefix.length)
      : proxy;
    const local = endpoint?.trim().match(/^(?:http:\/\/)?((?:localhost|127\.0\.0\.1|\[::1\]):(\d{1,5}))$/i);
    if (local && Number(local[2]) > 0 && Number(local[2]) <= 65535) {
      env[protocol.toUpperCase() + '_PROXY'] = 'http://' + local[1];
    }
  }

  if (env.HTTP_PROXY || env.HTTPS_PROXY) {
    const existing = (process.env.NO_PROXY || '').split(',').map((item) => item.trim()).filter(Boolean);
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === 'NO_PROXY') delete env[key];
    }
    env.NO_PROXY = [...new Set([...existing, 'localhost', '127.0.0.1', '::1'])].join(',');
  }

  return env;
}

function parseLaunchArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const valOf = (flag) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : '';
  };
  const timeoutParsed = Number.parseInt(valOf('--timeout-ms'), 10);
  const timeoutMs = Number.isFinite(timeoutParsed) && timeoutParsed >= 1000 ? timeoutParsed : HARD_TIMEOUT_MS;
  const handoffParsed = Number.parseInt(valOf('--handoff-pid'), 10);
  const handoffPid = Number.isInteger(handoffParsed) && handoffParsed > 0 ? handoffParsed : 0;
  return {
    dryRun: args.includes('--dry-run'),
    noSplash: args.includes('--no-splash'),
    timeoutMs,
    handoffPid,
    exePath: valOf('--exe') || '',
    portFile: valOf('--port-file') || '',
  };
}

async function waitForMainIdePage(portFile, baseline, deadlineMs) {
  while (Date.now() < deadlineMs) {
    const snap = readPortFileSnapshot(portFile);
    if (snap.port && (!baseline.exists || snap.mtimeMs !== baseline.mtimeMs || snap.port !== baseline.port)) {
      const targets = await fetchTargetsFast(snap.port, 260);
      const page = Array.isArray(targets) ? targets.find(isMainIdePage) : null;
      if (page) return { port: snap.port, page };
    } else if (snap.port) {
      const targets = await fetchTargetsFast(snap.port, 220);
      const page = Array.isArray(targets) ? targets.find(isMainIdePage) : null;
      if (page) return { port: snap.port, page };
    }
    await sleep(POLL_INTERVAL_MS);
  }
  return null;
}

async function injectInitialBootVeil(wsUrl) {
  const veilScript = applyMod.BOOT_VEIL_PRELOAD_SCRIPT;
  if (!wsUrl || !veilScript) return false;
  let client = null;
  try {
    client = await connectCdp(wsUrl, 2500);
    await client.rpc('Page.enable', {}, 2000).catch(() => {});
    await client.rpc('Page.addScriptToEvaluateOnNewDocument', { source: veilScript }, 2000).catch(() => {});
    await client.rpc('Runtime.evaluate', {
      expression: veilScript,
      returnByValue: true,
    }, 2000);
    return true;
  } catch {
    return false;
  } finally {
    client?.close();
  }
}

async function waitForStarlightReady(wsUrl, deadlineMs) {
  if (!wsUrl) return false;
  let client = null;
  const shellGraceUntil = Math.min(deadlineMs, Date.now() + 3500);
  try {
    client = await connectCdp(wsUrl, 2500);
    while (Date.now() < deadlineMs) {
      const res = await client.rpc('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => ({
          ui: window.__agExtendedUiInstalled === true,
          style: Boolean(document.getElementById('antigravity-custom-bg-style')),
          layer: Boolean(document.getElementById('antigravity-custom-bg-layer')),
          shell: Boolean(document.querySelector('.agy-shell') || document.getElementById('antigravity.agentSidePanelInputBox'))
        }))()`,
      }, 1200).catch(() => null);
      const v = res?.result?.value;
      if (v && v.ui && v.style && v.layer && (v.shell || Date.now() >= shellGraceUntil)) {
        return true;
      }
      await sleep(POLL_INTERVAL_MS);
    }
    return false;
  } catch {
    return false;
  } finally {
    client?.close();
  }
}

/**
 * 阶段二：渲染层星夜星盘花绽揭幕动效（与 WPF 梦幻星盘 Splash 视觉完全同源）
 * 先通过双 rAF 确认幕布物理落屏，再瞬时撤除原生 Splash，实现 0 帧缝隙无缝接管。
 */
async function revealSkinnedPage(wsUrl, splash) {
  if (!wsUrl) {
    splash?.close();
    await splash?.waitUntilClosed?.();
    return;
  }
  const client = await connectCdp(wsUrl, 3000);
  try {
    const prepared = await client.rpc('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        window.__agHoldBootVeil = false;
        window.__agClearBootVeil?.();
        if (matchMedia('(prefers-reduced-motion: reduce)').matches) return false;
        document.getElementById('ag-launch-curtain')?.remove();
        const curtain = document.createElement('div');
        curtain.id = 'ag-launch-curtain';
        curtain.setAttribute('aria-hidden', 'true');
        curtain.style.cssText = [
          'position:fixed', 'inset:0', 'z-index:2147483647', 'pointer-events:none', 'overflow:hidden',
          'background:radial-gradient(92% 92% at 28% 18%, rgba(34,21,73,0.98) 0%, rgba(19,13,46,0.99) 50%, #090717 100%)',
          'display:flex', 'align-items:center', 'justify-content:center'
        ].join(';');
        curtain.innerHTML = \`
          <div data-ag-curtain-mist style="position:absolute;inset:0;background:radial-gradient(circle at 82% 16%,rgba(246,216,147,0.16),transparent 42%),radial-gradient(circle at 18% 84%,rgba(240,171,252,0.16),transparent 46%);"></div>
          <div data-ag-curtain-halo style="position:absolute;width:280px;height:280px;border-radius:50%;background:radial-gradient(circle,rgba(196,181,253,0.26) 0%,rgba(246,216,147,0.12) 48%,transparent 72%);"></div>
          <div data-ag-curtain-core style="position:relative;display:flex;flex-direction:column;align-items:center;gap:14px;">
            <svg width="132" height="132" viewBox="0 0 132 132" fill="none">
              <circle cx="66" cy="66" r="60" stroke="rgba(196,181,253,0.34)" stroke-width="1"/>
              <path d="M34 18A58 58 0 0 1 98 18" stroke="rgba(196,181,253,0.72)" stroke-width="1.6" stroke-linecap="round"/>
              <path d="M98 114A58 58 0 0 1 34 114" stroke="rgba(240,171,252,0.68)" stroke-width="1.6" stroke-linecap="round"/>
              <circle cx="66" cy="66" r="46" stroke="rgba(246,216,147,0.58)" stroke-width="1.1" stroke-dasharray="3 4"/>
              <path d="M66 24L72.5 59.5L108 66L72.5 72.5L66 108L59.5 72.5L24 66L59.5 59.5Z" fill="url(#agStarBloomGrad)"/>
              <path d="M66 56L71 66L66 76L61 66Z" fill="#130D2E"/>
              <path d="M66 60L69 66L66 72L63 66Z" fill="#F6D893"/>
              <defs>
                <linearGradient id="agStarBloomGrad" x1="24" y1="24" x2="108" y2="108" gradientUnits="userSpaceOnUse">
                  <stop stop-color="#FFFFFF"/><stop offset="0.52" stop-color="#F3E8FF"/><stop offset="1" stop-color="#F6D893"/>
                </linearGradient>
              </defs>
            </svg>
            <div style="font:500 12px/1 'Segoe UI Variable Display','Microsoft YaHei UI',sans-serif;letter-spacing:0.18em;color:#F6D893;text-shadow:0 0 16px rgba(246,216,147,0.45);">✦ 欢迎回到星夜</div>
          </div>
        \`;
        document.documentElement.append(curtain);
        setTimeout(() => curtain.remove(), 4500);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return true;
      })()`,
    }, 3000);
    splash?.close();
    await splash?.waitUntilClosed?.();
    if (prepared?.exceptionDetails || !prepared?.result?.value) return;
    await client.rpc('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const curtain = document.getElementById('ag-launch-curtain');
        if (!curtain) return false;
        const ease = 'cubic-bezier(0.16, 1, 0.3, 1)';
        const core = curtain.querySelector('[data-ag-curtain-core]');
        const halo = curtain.querySelector('[data-ag-curtain-halo]');
        if (core) {
          core.animate([
            { opacity: 1, transform: 'scale(1)' },
            { opacity: 1, transform: 'scale(1.05)', offset: 0.22 },
            { opacity: 0, transform: 'scale(1.18)' }
          ], { duration: 540, easing: ease, fill: 'forwards' });
        }
        if (halo) {
          halo.animate([
            { opacity: 0.72, transform: 'scale(1)' },
            { opacity: 0, transform: 'scale(2.4)' }
          ], { duration: 680, easing: ease, fill: 'forwards' });
        }
        const fade = curtain.animate([
          { opacity: 1 },
          { opacity: 0.94, offset: 0.16 },
          { opacity: 0 }
        ], { duration: 740, easing: ease, fill: 'forwards' });
        fade.id = 'ag-workbench-reveal';
        fade.onfinish = fade.oncancel = () => curtain.remove();
        const shell = document.querySelector('.agy-shell');
        if (shell) {
          shell.animate([
            { opacity: 0.45, transform: 'translateY(8px) scale(0.994)' },
            { opacity: 1, transform: 'translateY(0) scale(1)' }
          ], { duration: 740, easing: ease });
        }
        return true;
      })()`,
    }, 2500).catch(() => {});
  } catch {
    splash?.close();
    await splash?.waitUntilClosed?.();
  } finally {
    client.close();
  }
}

async function waitForLocalSidecar(deadline) {
  while (Date.now() < deadline) {
    const service = applyMod.readSidecarConnection();
    if (service) {
      try {
        const response = await fetch(`http://127.0.0.1:${service.port}/api/health`, {
          signal: AbortSignal.timeout(450),
          redirect: 'error',
        });
        const health = response.ok && await response.json();
        if (health?.ok && health.port === service.port) return true;
      } catch {
        // Sidecar starts asynchronously alongside renderer
      }
    }
    await sleep(140);
  }
  return false;
}

async function launchStarlight(options = {}) {
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) >= 1000
    ? Number(options.timeoutMs)
    : HARD_TIMEOUT_MS;
  const handoffPid = Number.isInteger(Number(options.handoffPid)) && Number(options.handoffPid) > 0
    ? Number(options.handoffPid)
    : 0;
  const portFile = options.portFile ? path.resolve(String(options.portFile)) : getDefaultPortFile();
  const exePath = options.exePath ? path.resolve(String(options.exePath)) : cdpBootstrap.findAntigravityExe();

  if (options.dryRun) {
    return {
      ok: Boolean(exePath),
      dryRun: true,
      exePath,
      portFile,
      handoffPid,
      launchArgs: [CDP_FLAG, '--start-minimized'],
      pollIntervalMs: POLL_INTERVAL_MS,
      hardTimeoutMs: timeoutMs,
      bootVeilBytes: Buffer.byteLength(applyMod.BOOT_VEIL_PRELOAD_SCRIPT || '', 'utf8'),
      splashEnabled: !options.noSplash,
      splashStyle: 'starlight-astrolabe-sanctuary-v6.1',
      message: exePath
        ? `Dry-run: 将通过星夜星盘启动器拉起 ${exePath}（${CDP_FLAG} --start-minimized，每 ${POLL_INTERVAL_MS}ms 抢注，硬超时 ${timeoutMs}ms）`
        : 'Dry-run: 未找到 Antigravity.exe',
    };
  }

  if (!exePath || !fs.existsSync(exePath)) {
    const res = { ok: false, error: 'exe-not-found', message: '未找到 Antigravity.exe' };
    appendLaunchLog(res);
    return res;
  }

  const config = readThemeConfigSafe();
  if (config.enabled === false) {
    const child = spawn(exePath, [CDP_FLAG], { detached: true, stdio: 'ignore', env: buildCleanEnv() });
    child.unref();
    const res = { ok: true, mode: 'theme-disabled' };
    appendLaunchLog(res);
    return res;
  }

  if (!acquireLaunchLock()) {
    await restoreAntigravityWindow();
    return { ok: true, mode: 'launch-in-progress', message: '星夜启动流程已在进行中' };
  }

  let splash = { setStatus() {}, setTargetPid() {}, close() {}, async waitUntilVisible() {}, async waitUntilClosed() {} };
  const startedAt = Date.now();
  try {
    let activeHandoffPid = handoffPid;
    if (!activeHandoffPid) {
      const existing = await cdpBootstrap.probeCdp(portFile);
      if (existing.ok && existing.antigravityRunning && existing.hasIdePage) {
        const applied = await applyMod.applyWallpaper({ reloadLegacy: false });
        await restoreAntigravityWindow();
        const pages = await fetchTargetsFast(existing.port);
        const page = pages?.find(isMainIdePage);
        if (page) await revealSkinnedPage(page.webSocketDebuggerUrl);
        const res = {
          ok: Boolean(applied?.ok),
          mode: 'already-running',
          port: existing.port,
          message: 'Antigravity 已运行，已同步星夜主题并置前窗口',
        };
        appendLaunchLog(res);
        return res;
      }

      if (existing.antigravityRunning && !existing.hasCdpSwitch) {
        const proc = await cdpBootstrap.inspectAntigravityProcess();
        const mainPid = proc.pids && proc.pids[0] ? proc.pids[0] : 0;
        const ageMs = mainPid ? await getProcessAgeMsWin(mainPid) : Infinity;
        if (mainPid && ageMs < 45000) {
          // 刚打开不久的无 CDP 实例：自动进入无缝切换流程，不再静默失败
          activeHandoffPid = mainPid;
        } else {
          // 已运行较久的工作会话：直接置前避免误关用户未保存对话
          await restoreAntigravityWindow();
          const res = {
            ok: true,
            mode: 'existing-non-cdp-focused',
            message: '检测到已运行的无调试参数 Antigravity 会话，已置前窗口（退出后通过星夜快捷方式打开即可生效）',
          };
          appendLaunchLog(res);
          return res;
        }
      }
    }

    const deadlineMs = startedAt + timeoutMs;
    splash = options.noSplash
      ? splash
      : spawnSplashWindow(timeoutMs + 10000, activeHandoffPid);

    if (activeHandoffPid) {
      splash.setStatus('01', 16, 'Starlight Sanctuary', '正在无缝切换至星夜模式…');
    } else {
      splash.setStatus('01', 18, 'Starlight Sanctuary', '正在点亮星夜画卷…');
    }

    // 软等待 Splash 渲染上屏：确保原生窗口被遮罩覆盖后再拉起 Antigravity，但即使 WPF 异常也绝不阻断启动
    await splash.waitUntilVisible(4500).catch(() => false);

    if (activeHandoffPid) {
      splash.setStatus('02', 28, 'Connecting Starlight Orbit', '正在平滑连接星夜调试通道…');
      await closeProcessGracefullyWin(activeHandoffPid, 8000);
      await sleep(260);
    }

    const baseline = readPortFileSnapshot(portFile);
    splash.setStatus('02', 38, 'Awakening Workbench', '正在唤醒星轨工作台…');
    const child = spawn(exePath, [CDP_FLAG, '--start-minimized'], {
      detached: true,
      stdio: 'ignore',
      cwd: path.dirname(exePath),
      env: buildCleanEnv(),
    });
    child.unref();

    if (child.pid) splash.setTargetPid(child.pid);

    const found = await waitForMainIdePage(portFile, baseline, deadlineMs);
    if (!found) {
      await restoreAntigravityWindow();
      const res = {
        ok: false,
        timedOut: true,
        mode: activeHandoffPid ? 'handoff-timeout' : 'cold-start-timeout',
        elapsedMs: Date.now() - startedAt,
        message: `等待 Antigravity CDP 渲染页超时（${timeoutMs}ms），已兜底恢复窗口`,
      };
      appendLaunchLog(res);
      return res;
    }

    let targetWsUrl = found.page.webSocketDebuggerUrl;
    splash.setStatus('03', 56, 'Weaving Night Sky Veil', '已连接工作台，正在铺展星夜帷幕…');
    await injectInitialBootVeil(targetWsUrl);

    splash.setStatus('04', 70, 'Syncing Starlight Engine', '正在唤醒星夜主题引擎与壁纸…');
    await waitForLocalSidecar(Math.min(deadlineMs, Date.now() + 4500));

    splash.setStatus('05', 86, 'Painting Obsidian Glass', '正在渲染微晶玻璃与星轨光效…');
    let ready = false;
    do {
      const latestTargets = await fetchTargetsFast(found.port, 400);
      const latestPage = Array.isArray(latestTargets) ? latestTargets.find(isMainIdePage) : null;
      if (latestPage?.webSocketDebuggerUrl) targetWsUrl = latestPage.webSocketDebuggerUrl;

      const applied = await applyMod.applyWallpaper({ reloadLegacy: false, keepBootVeil: true, preVeil: false });
      if (applied?.ok) {
        ready = await waitForStarlightReady(targetWsUrl, Math.min(deadlineMs, Date.now() + 2600));
      }
      if (!ready) await sleep(220);
    } while (!ready && Date.now() < deadlineMs);

    splash.setStatus('06', 100, 'Starlight Ready', '✦ 欢迎回到星夜');
    await restoreAntigravityWindow();
    await sleep(90);

    const finalTargets = await fetchTargetsFast(found.port, 400);
    const finalPage = Array.isArray(finalTargets) ? finalTargets.find(isMainIdePage) : null;
    if (finalPage?.webSocketDebuggerUrl) targetWsUrl = finalPage.webSocketDebuggerUrl;

    await revealSkinnedPage(targetWsUrl, splash);

    const res = {
      ok: ready,
      mode: activeHandoffPid ? 'exe-handoff' : 'cold-start',
      ready,
      timedOut: !ready,
      port: found.port,
      elapsedMs: Date.now() - startedAt,
      message: ready
        ? `星夜启动完成（${Date.now() - startedAt}ms），已完成主题注入并丝滑揭幕`
        : `已达到 ${timeoutMs}ms 兜底超时，已恢复主窗口并撤除启动幕布`,
    };
    appendLaunchLog(res);
    return res;
  } finally {
    splash.close();
    await splash.waitUntilClosed().catch(() => {});
    releaseLaunchLock();
  }
}

if (require.main === module) {
  const opts = parseLaunchArgs(process.argv.slice(2));
  launchStarlight(opts)
    .then((result) => {
      process.stdout.write(JSON.stringify(result) + '\n');
      process.exit(result && result.ok ? 0 : 1);
    })
    .catch((error) => {
      const msg = error?.message || String(error);
      appendLaunchLog({ ok: false, error: msg });
      process.stdout.write(JSON.stringify({ ok: false, error: msg }) + '\n');
      process.exit(1);
    });
}

module.exports = {
  POLL_INTERVAL_MS,
  HARD_TIMEOUT_MS,
  parseLaunchArgs,
  buildSplashPsScript,
  isMainIdePage,
  launchStarlight,
  restoreAntigravityWindow,
};
