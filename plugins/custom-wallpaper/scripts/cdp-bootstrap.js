#!/usr/bin/env node
'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');

const CDP_FLAG = '--remote-debugging-port=0';
const CDP_SWITCH_RE = /--remote-debugging-port(?:=\d+|\s+\d+|=0)?(?:\s|$)/i;
const CDP_ARG_PRESENT_RE = /--remote-debugging-port\b/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getHomeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function getDefaultPortFile() {
  const appData = process.env.APPDATA || path.join(getHomeDir(), 'AppData', 'Roaming');
  return path.join(appData, 'Antigravity', 'DevToolsActivePort');
}

function getDevToolsPort(portFile) {
  const file = portFile ? path.resolve(String(portFile)) : getDefaultPortFile();
  if (!fs.existsSync(file)) return null;
  try {
    const firstLine = fs.readFileSync(file, 'utf8').split(/\r?\n/)[0].trim();
    const port = Number.parseInt(firstLine, 10);
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

function antigravityExeCandidates() {
  const local = process.env.LOCALAPPDATA || path.join(getHomeDir(), 'AppData', 'Local');
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const candidates = [
    process.env.AG_EXE ? String(process.env.AG_EXE).trim() : '',
    path.join(local, 'Programs', 'antigravity', 'Antigravity.exe'),
    path.join(local, 'Programs', 'Antigravity', 'Antigravity.exe'),
    path.join(local, 'Programs', 'Antigravity IDE', 'Antigravity.exe'),
    path.join(local, 'Programs', 'antigravity-ide', 'Antigravity.exe'),
    path.join(programFiles, 'Antigravity', 'Antigravity.exe'),
  ].filter(Boolean);
  return Array.from(new Set(candidates.map((item) => path.resolve(item))));
}

function findAntigravityExe() {
  for (const candidate of antigravityExeCandidates()) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* continue */
    }
  }
  return '';
}

function normalizeWinPath(targetPath) {
  if (!targetPath) return '';
  try {
    return path.resolve(String(targetPath).trim()).replace(/\//g, '\\').toLowerCase();
  } catch {
    return String(targetPath).trim().replace(/\//g, '\\').toLowerCase();
  }
}

function isManagedShortcutTarget(targetPath, detectedExePath) {
  const normTarget = normalizeWinPath(targetPath);
  if (!normTarget) return false;
  // Strictly restrict to standard Antigravity installation or detected current exe; never touch legacy D:\antigravity\*.lnk
  if (/\\appdata\\local\\programs\\antigravity\\antigravity\.exe$/i.test(normTarget)) {
    return true;
  }
  const normExe = normalizeWinPath(detectedExePath);
  return Boolean(normExe && normTarget === normExe);
}

function runPowerShellEncoded(scriptText, extraEnv = {}, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const fullScript = `$ProgressPreference = 'SilentlyContinue'\n${scriptText}`;
    const encoded = Buffer.from(fullScript, 'utf16le').toString('base64');
    execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded],
      {
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, ...extraEnv },
      },
      (error, stdout, stderr) => {
        if (error) {
          error.stderr = stderr;
          error.stdout = stdout;
          reject(error);
          return;
        }
        resolve(String(stdout || ''));
      },
    );
  });
}

function parsePsJsonArray(stdout) {
  const text = String(stdout || '').replace(/^\uFEFF/, '').trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
  } catch {
    return [];
  }
}

async function inspectAntigravityProcess() {
  const fallbackExe = findAntigravityExe();
  if (process.platform !== 'win32') {
    return {
      running: false,
      hasCdpSwitch: false,
      pids: [],
      exePath: fallbackExe,
      commandLines: [],
    };
  }

  const psScript = [
    '$OutputEncoding = [System.Text.Encoding]::UTF8',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$procs = @(Get-CimInstance Win32_Process -Filter "Name=\'Antigravity.exe\'" -ErrorAction SilentlyContinue | Select-Object ProcessId, ExecutablePath, CommandLine)',
    'if ($procs.Count -eq 0) { "[]" } else { $procs | ConvertTo-Json -Compress -Depth 3 }',
  ].join('\n');

  try {
    const stdout = await runPowerShellEncoded(psScript);
    const rows = parsePsJsonArray(stdout);
    const mainProcs = rows.filter((row) => {
      const cmd = String(row?.CommandLine || '');
      return !/--type=/i.test(cmd) && !/sidecar_sdk/i.test(cmd);
    });
    const pids = mainProcs
      .map((row) => Number(row?.ProcessId))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
    const commandLines = mainProcs.map((row) => String(row?.CommandLine || ''));
    const hasCdpSwitch = commandLines.some((cmd) => CDP_SWITCH_RE.test(cmd));
    const detectedExe = mainProcs.map((row) => String(row?.ExecutablePath || '').trim()).find(Boolean) || fallbackExe;
    return {
      running: mainProcs.length > 0,
      hasCdpSwitch,
      pids,
      exePath: detectedExe,
      commandLines,
    };
  } catch {
    return {
      running: false,
      hasCdpSwitch: false,
      pids: [],
      exePath: fallbackExe,
      commandLines: [],
    };
  }
}

async function listAntigravityShortcuts(shortcutDirs) {
  if (process.platform !== 'win32') return [];
  const hasCustomDirs = Array.isArray(shortcutDirs);
  const customDirs = hasCustomDirs
    ? shortcutDirs.map((dir) => path.resolve(String(dir))).filter(Boolean)
    : null;
  if (hasCustomDirs && customDirs.length === 0) return [];

  const detectedExe = findAntigravityExe();
  const psScript = [
    '$OutputEncoding = [System.Text.Encoding]::UTF8',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$dirsJson = $env:AG_SHORTCUT_DIRS_JSON',
    'if ($dirsJson -and $dirsJson -ne "null") {',
    '  $raw = $dirsJson | ConvertFrom-Json',
    '  $dirs = @($raw)',
    '} else {',
    '  $dirs = @(',
    '    [Environment]::GetFolderPath("Desktop"),',
    '    (Join-Path ([Environment]::GetFolderPath("StartMenu")) "Programs"),',
    '    (Join-Path $env:APPDATA "Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar")',
    '  )',
    '}',
    '$shell = New-Object -ComObject WScript.Shell',
    '$seen = @{}',
    '$items = New-Object System.Collections.Generic.List[object]',
    'foreach ($dir in $dirs) {',
    '  if ([string]::IsNullOrWhiteSpace($dir)) { continue }',
    '  if (-not (Test-Path -LiteralPath $dir)) { continue }',
    '  $files = @(Get-ChildItem -LiteralPath $dir -Recurse -Filter "*Antigravity*.lnk" -File -ErrorAction SilentlyContinue)',
    '  foreach ($file in $files) {',
    '    $full = $file.FullName',
    '    $key = $full.ToLowerInvariant()',
    '    if ($seen.ContainsKey($key)) { continue }',
    '    $seen[$key] = $true',
    '    try {',
    '      $sc = $shell.CreateShortcut($full)',
    '      $items.Add([PSCustomObject]@{',
    '        path = $full',
    '        exists = $true',
    '        target = [string]$sc.TargetPath',
    '        arguments = [string]$sc.Arguments',
    '      })',
    '    } catch {',
    '      $items.Add([PSCustomObject]@{',
    '        path = $full',
    '        exists = $true',
    '        target = ""',
    '        arguments = ""',
    '      })',
    '    }',
    '  }',
    '}',
    'if ($items.Count -eq 0) { "[]" } else { $items.ToArray() | ConvertTo-Json -Compress -Depth 3 }',
  ].join('\n');

  try {
    const stdout = await runPowerShellEncoded(psScript, {
      AG_SHORTCUT_DIRS_JSON: JSON.stringify(customDirs),
    });
    const rows = parsePsJsonArray(stdout);
    return rows.map((row) => {
      const target = String(row?.target || '');
      const args = String(row?.arguments || '');
      const managed = isManagedShortcutTarget(target, detectedExe);
      const hasCdpFlag = CDP_ARG_PRESENT_RE.test(args);
      return {
        path: String(row?.path || ''),
        exists: Boolean(row?.exists),
        target,
        arguments: args,
        managed,
        hasCdpFlag,
      };
    });
  } catch {
    return [];
  }
}

async function ensureShortcutsCdp({ dryRun = false, shortcutDirs } = {}) {
  const isDryRun = Boolean(dryRun);
  const initialShortcuts = await listAntigravityShortcuts(shortcutDirs);
  const candidates = initialShortcuts.filter((item) => item.managed && !item.hasCdpFlag);
  const candidatePaths = candidates.map((item) => item.path);

  if (candidatePaths.length === 0) {
    return {
      ok: true,
      dryRun: isDryRun,
      repairedCount: 0,
      repairedPaths: [],
      shortcuts: initialShortcuts,
      message: `快捷方式均已配置 ${CDP_FLAG}，无需修复`,
    };
  }

  if (isDryRun) {
    return {
      ok: true,
      dryRun: true,
      repairedCount: candidatePaths.length,
      repairedPaths: candidatePaths,
      shortcuts: initialShortcuts,
      message: `Dry-run: 发现 ${candidatePaths.length} 个快捷方式待补充 ${CDP_FLAG}`,
    };
  }

  const psRepair = [
    '$OutputEncoding = [System.Text.Encoding]::UTF8',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$pathsRaw = $env:AG_REPAIR_PATHS_JSON | ConvertFrom-Json',
    '$paths = @($pathsRaw)',
    '$flag = [string]$env:AG_CDP_FLAG',
    '$shell = New-Object -ComObject WScript.Shell',
    '$repaired = New-Object System.Collections.Generic.List[string]',
    '$errors = New-Object System.Collections.Generic.List[string]',
    'foreach ($lnkPath in $paths) {',
    '  if (-not (Test-Path -LiteralPath $lnkPath)) { continue }',
    '  try {',
    '    $sc = $shell.CreateShortcut($lnkPath)',
    '    $cur = [string]$sc.Arguments',
    '    if ($cur -match "--remote-debugging-port\\b") { continue }',
    '    $next = if ([string]::IsNullOrWhiteSpace($cur)) { $flag } else { $cur.Trim() + " " + $flag }',
    '    $sc.Arguments = $next',
    '    $sc.Save()',
    '    $repaired.Add($lnkPath)',
    '  } catch {',
    '    $errors.Add(($lnkPath + ": " + $_.Exception.Message))',
    '  }',
    '}',
    '[PSCustomObject]@{ repaired = $repaired.ToArray(); errors = $errors.ToArray() } | ConvertTo-Json -Compress -Depth 3',
  ].join('\n');

  let repairedPaths = [];
  let errors = [];
  try {
    const stdout = await runPowerShellEncoded(psRepair, {
      AG_REPAIR_PATHS_JSON: JSON.stringify(candidatePaths),
      AG_CDP_FLAG: CDP_FLAG,
    });
    const parsed = JSON.parse(String(stdout || '').replace(/^\uFEFF/, '').trim() || '{}');
    repairedPaths = Array.isArray(parsed.repaired) ? parsed.repaired : (parsed.repaired ? [parsed.repaired] : []);
    errors = Array.isArray(parsed.errors) ? parsed.errors : (parsed.errors ? [parsed.errors] : []);
  } catch (error) {
    errors = [error?.message || String(error)];
  }

  const refreshedShortcuts = await listAntigravityShortcuts(shortcutDirs);
  const ok = errors.length === 0;
  return {
    ok,
    dryRun: false,
    repairedCount: repairedPaths.length,
    repairedPaths,
    shortcuts: refreshedShortcuts,
    ...(errors.length ? { errors, error: errors.join('; ') } : {}),
    message: ok
      ? `已修复 ${repairedPaths.length} 个 Antigravity 快捷方式（${CDP_FLAG}）`
      : `部分快捷方式修复失败：${errors.join('; ')}`,
  };
}

function fetchTargetsJson(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      resolve(value);
    };
    const req = http.get(`http://127.0.0.1:${port}/json`, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 400) {
          finish(null);
          return;
        }
        try {
          const parsed = JSON.parse(body);
          finish(Array.isArray(parsed) ? parsed : null);
        } catch {
          finish(null);
        }
      });
    });
    const hardTimer = setTimeout(() => {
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

function isIdeWorkbenchPage(target) {
  if (!target || target.type !== 'page') return false;
  const url = String(target.url || '');
  if (!/^https?:\/\/(?:127\.0\.0\.1|localhost):\d+\//i.test(url)) return false;
  if (/sidecar|devtools|chrome-extension:|plugin:/i.test(url)) return false;
  return true;
}

async function probeCdp(portFile) {
  const port = getDevToolsPort(portFile);
  const [targets, proc, shortcuts] = await Promise.all([
    port ? fetchTargetsJson(port, 800) : Promise.resolve(null),
    inspectAntigravityProcess(),
    listAntigravityShortcuts(),
  ]);

  const shortcutsNeedRepair = shortcuts.some((s) => s.managed && !s.hasCdpFlag);
  const exePath = proc.exePath || findAntigravityExe();
  const targetList = Array.isArray(targets) ? targets : null;
  const targetCount = targetList ? targetList.length : 0;
  const hasIdePage = Boolean(targetList && targetList.some(isIdeWorkbenchPage));

  let ok = false;
  let state;
  let message;

  if (targetList && hasIdePage) {
    ok = true;
    state = 'ready';
    message = `CDP 调试通道已就绪（端口 ${port}）`;
  } else if (targetList && !hasIdePage) {
    ok = false;
    state = 'no-page';
    message = `CDP 端口 ${port} 已响应，但尚未发现 Antigravity 工作台页面（窗口可能正在初始化）`;
  } else if (!proc.running && port) {
    ok = false;
    state = 'stale-port';
    message = `DevToolsActivePort 中的端口 ${port} 无响应，且 Antigravity 主进程未运行（旧端口文件残留）`;
  } else if (!proc.running && !port) {
    ok = false;
    state = 'not-running';
    message = 'Antigravity 未运行，且未检测到 DevToolsActivePort';
  } else if (proc.running && !proc.hasCdpSwitch) {
    ok = false;
    state = 'cdp-disabled-by-host';
    message = `检测到 Antigravity 正在运行但未携带 ${CDP_FLAG}（v2.33+ 默认关闭 CDP 调试端口）`;
  } else {
    ok = false;
    state = 'stale-port';
    message = port
      ? `Antigravity 正在运行且带调试参数，但端口 ${port} 暂无响应`
      : 'Antigravity 正在运行且带调试参数，但尚未写入 DevToolsActivePort';
  }

  return {
    ok,
    state,
    port,
    targetCount,
    hasIdePage,
    antigravityRunning: proc.running,
    hasCdpSwitch: proc.hasCdpSwitch,
    exePath,
    shortcuts,
    shortcutsNeedRepair,
    message,
  };
}

function resolveNodeForWorker() {
  const currentBase = path.basename(process.execPath || '').toLowerCase();
  if (currentBase && currentBase !== 'antigravity.exe') {
    return { exec: process.execPath, keepRunAsNode: false };
  }
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'nodejs', 'node.exe'),
  ];
  for (const item of candidates) {
    try {
      if (fs.statSync(item).isFile()) return { exec: item, keepRunAsNode: false };
    } catch {
      /* continue */
    }
  }
  return { exec: process.execPath, keepRunAsNode: true };
}

function buildCleanEnv(stripRunAsNode = true) {
  const env = { ...process.env };
  if (stripRunAsNode) {
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') delete env[key];
    }
  }
  return env;
}

function parseDelayMs(value) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 800;
}

async function relaunchWithCdp({ delayMs = 800, dryRun = false } = {}) {
  const safeDelayMs = parseDelayMs(delayMs);
  const isDryRun = Boolean(dryRun);
  const repair = await ensureShortcutsCdp({ dryRun: isDryRun });
  const exePath = findAntigravityExe();

  if (!exePath) {
    return {
      ok: false,
      error: 'exe-not-found',
      scheduled: false,
      dryRun: isDryRun,
      exePath: '',
      args: [CDP_FLAG],
      repairedCount: repair.repairedCount,
      repairedPaths: repair.repairedPaths,
      message: '未找到 Antigravity.exe，无法执行重启',
    };
  }

  if (isDryRun) {
    return {
      ok: true,
      scheduled: false,
      dryRun: true,
      exePath,
      args: [CDP_FLAG],
      repairedCount: repair.repairedCount,
      repairedPaths: repair.repairedPaths,
      message: `Dry-run: 将在 ${safeDelayMs}ms 后关闭现有 Antigravity 并以 ${CDP_FLAG} 重启`,
    };
  }

  const workerExec = resolveNodeForWorker();
  const workerEnv = buildCleanEnv(!workerExec.keepRunAsNode);

  const child = spawn(
    workerExec.exec,
    [__filename, '--relaunch-worker', String(safeDelayMs), exePath],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: workerEnv,
    },
  );
  child.unref();

  return {
    ok: true,
    scheduled: true,
    dryRun: false,
    exePath,
    args: [CDP_FLAG],
    repairedCount: repair.repairedCount,
    repairedPaths: repair.repairedPaths,
    message: `已触发带 CDP 参数重启 Antigravity（${CDP_FLAG}）`,
  };
}

function runTaskkill(force = false) {
  return new Promise((resolve) => {
    const args = ['/IM', 'Antigravity.exe'];
    if (force) args.push('/F');
    execFile('taskkill', args, { windowsHide: true, timeout: 6000 }, (error) => {
      resolve(!error);
    });
  });
}

async function runRelaunchWorker(delayArg, exeArg) {
  const delayMs = parseDelayMs(delayArg);
  const exePath = exeArg ? path.resolve(String(exeArg)) : findAntigravityExe();
  if (!exePath || !fs.existsSync(exePath)) return;

  await sleep(delayMs);

  const initial = await inspectAntigravityProcess();
  if (initial.running) {
    await runTaskkill(false);
    const deadline = Date.now() + 10000;
    let stillRunning = true;
    while (Date.now() < deadline) {
      await sleep(350);
      const state = await inspectAntigravityProcess();
      if (!state.running) {
        stillRunning = false;
        break;
      }
    }
    if (stillRunning) {
      await runTaskkill(true);
      await sleep(500);
    } else {
      // Allow brief grace period for Electron singleton lock release
      await sleep(350);
    }
  }

  const cleanEnv = buildCleanEnv(true);

  const child = spawn(exePath, [CDP_FLAG], {
    detached: true,
    stdio: 'ignore',
    cwd: path.dirname(exePath),
    env: cleanEnv,
  });
  child.unref();
  await sleep(200);
}

async function runCli(argv) {
  const cmd = argv[0] || 'status';
  if (cmd === '--relaunch-worker') {
    await runRelaunchWorker(argv[1], argv[2]);
    return;
  }

  const dryRun = argv.includes('--dry-run');
  let output;
  if (cmd === 'status') {
    output = await probeCdp();
  } else if (cmd === 'repair-shortcuts') {
    output = await ensureShortcutsCdp({ dryRun });
  } else if (cmd === 'relaunch') {
    output = await relaunchWithCdp({ dryRun });
  } else {
    output = { ok: false, error: 'unknown-command', command: cmd };
  }
  process.stdout.write(JSON.stringify(output) + '\n');
}

if (require.main === module) {
  runCli(process.argv.slice(2))
    .then(() => process.exit(0))
    .catch((error) => {
      try {
        process.stdout.write(JSON.stringify({ ok: false, error: error?.message || String(error) }) + '\n');
      } catch {
        /* ignore */
      }
      process.exit(0);
    });
}

module.exports = {
  CDP_FLAG,
  getDevToolsPort,
  findAntigravityExe,
  inspectAntigravityProcess,
  listAntigravityShortcuts,
  ensureShortcutsCdp,
  probeCdp,
  relaunchWithCdp,
};
