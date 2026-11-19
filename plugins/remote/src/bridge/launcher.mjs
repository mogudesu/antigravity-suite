/**
 * Antigravity 客户端进程探测、CDP 快捷方式修复、启动与安全重启。
 *
 * 注意：Antigravity v2.33+ 默认关闭调试端口，必须传入 --remote-debugging-port=0，
 * 且启动 Antigravity.exe 时必须清除 ELECTRON_RUN_AS_NODE 并设置 cwd 为 exe 所在目录。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { homeDir } from '../store/paths.mjs';

export const CDP_FLAG = '--remote-debugging-port=0';

const CDP_SWITCH_RE = /--remote-debugging-port(?:=\d+|\s+\d+|=0)?(?:\s|$)/i;
const CDP_ARG_PRESENT_RE = /--remote-debugging-port\b/i;
const THIS_FILE = fileURLToPath(import.meta.url);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function antigravityExeCandidates() {
  const local = process.env.LOCALAPPDATA || path.join(homeDir(), 'AppData', 'Local');
  const candidates = [
    process.env.AG_EXE || '',
    path.join(local, 'Programs', 'antigravity', 'Antigravity.exe'),
    path.join(local, 'Programs', 'Antigravity', 'Antigravity.exe'),
    path.join(local, 'Programs', 'Antigravity IDE', 'Antigravity.exe'),
    path.join(local, 'Programs', 'antigravity-ide', 'Antigravity.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Antigravity', 'Antigravity.exe'),
  ].filter(Boolean);
  return Array.from(new Set(candidates.map((item) => path.resolve(item))));
}

export function findAntigravityExe() {
  for (const candidate of antigravityExeCandidates()) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* 继续找下一个 */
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

export async function inspectAntigravityProcess() {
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

export async function isAntigravityRunning() {
  if (process.platform !== 'win32') return false;
  const info = await inspectAntigravityProcess();
  return info.running;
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
      return {
        path: String(row?.path || ''),
        exists: Boolean(row?.exists),
        target,
        arguments: args,
        managed: isManagedShortcutTarget(target, detectedExe),
        hasCdpFlag: CDP_ARG_PRESENT_RE.test(args),
      };
    });
  } catch {
    return [];
  }
}

export async function ensureShortcutsCdp({ dryRun = false, shortcutDirs } = {}) {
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

/** 返回 { ok, exe, args, reason }；进程拉起是异步的，调用方需要自己等 CDP。 */
export function launchAntigravity({ cdp = true } = {}) {
  if (process.platform !== 'win32') return { ok: false, reason: 'unsupported-platform' };
  const exe = findAntigravityExe();
  if (!exe) return { ok: false, reason: 'exe-not-found' };
  const args = cdp ? [CDP_FLAG] : [];
  try {
    const cleanEnv = buildCleanEnv(true);
    const child = spawn(exe, args, {
      detached: true,
      stdio: 'ignore',
      cwd: path.dirname(exe),
      env: cleanEnv,
    });
    child.unref();
    return { ok: true, exe, args };
  } catch (error) {
    return { ok: false, reason: error?.message || String(error), exe, args };
  }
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

export async function relaunchAntigravityWithCdp({ delayMs = 800, dryRun = false } = {}) {
  if (process.platform !== 'win32') {
    return {
      ok: false,
      error: 'unsupported-platform',
      reason: 'unsupported-platform',
      scheduled: false,
      dryRun: Boolean(dryRun),
      exePath: '',
      args: [CDP_FLAG],
      repairedCount: 0,
      repairedPaths: [],
      message: '仅支持 Windows 平台重启 Antigravity',
    };
  }

  const safeDelayMs = parseDelayMs(delayMs);
  const isDryRun = Boolean(dryRun);
  const repair = await ensureShortcutsCdp({ dryRun: isDryRun });
  const exePath = findAntigravityExe();

  if (!exePath) {
    return {
      ok: false,
      error: 'exe-not-found',
      reason: 'exe-not-found',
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
    [THIS_FILE, '--relaunch-worker', String(safeDelayMs), exePath],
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

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(THIS_FILE).toLowerCase();

if (isMainModule && process.argv[2] === '--relaunch-worker') {
  runRelaunchWorker(process.argv[3], process.argv[4])
    .then(() => process.exit(0))
    .catch(() => process.exit(1));
}
