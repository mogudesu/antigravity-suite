import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startSidecarProxy } from '../sidecars/remote_hub/server.mjs';
import {
  CDP_FLAG,
  findAntigravityExe,
  inspectAntigravityProcess,
  ensureShortcutsCdp,
  relaunchAntigravityWithCdp,
} from '../src/bridge/launcher.mjs';

async function getFreePort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

function createShortcut(lnkPath, targetPath, args = '') {
  const script = [
    "$ProgressPreference = 'SilentlyContinue'",
    '$shell = New-Object -ComObject WScript.Shell',
    '$sc = $shell.CreateShortcut($env:TEST_LNK)',
    '$sc.TargetPath = $env:TEST_TARGET',
    '$sc.Arguments = $env:TEST_ARGS',
    '$sc.Save()',
  ].join('\n');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  execFileSync(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded],
    {
      windowsHide: true,
      env: {
        ...process.env,
        TEST_LNK: lnkPath,
        TEST_TARGET: targetPath,
        TEST_ARGS: args,
      },
    },
  );
}

function readShortcutArgs(lnkPath) {
  const script = [
    "$ProgressPreference = 'SilentlyContinue'",
    '$shell = New-Object -ComObject WScript.Shell',
    '$sc = $shell.CreateShortcut($env:TEST_LNK)',
    '[Console]::Out.Write([string]$sc.Arguments)',
  ].join('\n');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return execFileSync(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded],
    {
      windowsHide: true,
      encoding: 'utf8',
      env: { ...process.env, TEST_LNK: lnkPath },
    },
  );
}

test('startSidecarProxy 正确转发 GET/POST 并重写 Host 头', async (t) => {
  const seen = [];
  const hub = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    seen.push({
      method: req.method,
      url: req.url,
      host: req.headers.host,
      body: bodyText,
    });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, method: req.method, url: req.url, host: req.headers.host, body: bodyText }));
  });
  await new Promise((resolve) => hub.listen(0, '127.0.0.1', resolve));
  const hubPort = hub.address().port;

  const proxy = await startSidecarProxy({
    sidecarPort: 0,
    hubPort,
    logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => {
    await proxy.close();
    await new Promise((resolve) => hub.close(resolve));
  });

  const getRes = await fetch(`http://127.0.0.1:${proxy.port}/api/health?probe=1`);
  assert.equal(getRes.status, 200);
  const getJson = await getRes.json();
  assert.equal(getJson.method, 'GET');
  assert.equal(getJson.url, '/api/health?probe=1');
  assert.equal(getJson.host, `127.0.0.1:${hubPort}`);
  assert.equal(getJson.headers?.['content-security-policy'], undefined);

  const postPayload = JSON.stringify({ botId: 'wx-1', text: 'hello' });
  const postRes = await fetch(`http://127.0.0.1:${proxy.port}/api/test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: postPayload,
  });
  assert.equal(postRes.status, 200);
  const postJson = await postRes.json();
  assert.equal(postJson.method, 'POST');
  assert.equal(postJson.host, `127.0.0.1:${hubPort}`);
  assert.equal(postJson.body, postPayload);
  assert.equal(seen.length, 2);
});

test('startSidecarProxy 为 HTML 响应注入或补全 CSP frame-ancestors plugin://*', async (t) => {
  const hub = http.createServer((req, res) => {
    if (req.url === '/no-csp') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<h1>no-csp</h1>');
      return;
    }
    if (req.url === '/no-fa') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'self'",
      });
      res.end('<h1>no-fa</h1>');
      return;
    }
    if (req.url === '/restrictive-fa') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'self'; frame-ancestors 'none'; script-src 'self'",
      });
      res.end('<h1>restrictive</h1>');
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "frame-ancestors 'self' plugin://*",
    });
    res.end('<h1>already-ok</h1>');
  });
  await new Promise((resolve) => hub.listen(0, '127.0.0.1', resolve));
  const hubPort = hub.address().port;

  const proxy = await startSidecarProxy({
    sidecarPort: 0,
    hubPort,
    logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => {
    await proxy.close();
    await new Promise((resolve) => hub.close(resolve));
  });

  const r1 = await fetch(`http://127.0.0.1:${proxy.port}/no-csp`);
  const csp1 = r1.headers.get('content-security-policy') || '';
  assert.match(csp1, /frame-ancestors/i);
  assert.match(csp1, /plugin:\/\/\*/i);

  const r2 = await fetch(`http://127.0.0.1:${proxy.port}/no-fa`);
  const csp2 = r2.headers.get('content-security-policy') || '';
  assert.match(csp2, /default-src 'self'/i);
  assert.match(csp2, /frame-ancestors/i);
  assert.match(csp2, /plugin:\/\/\*/i);

  const r3 = await fetch(`http://127.0.0.1:${proxy.port}/restrictive-fa`);
  const csp3 = r3.headers.get('content-security-policy') || '';
  assert.ok(!/frame-ancestors\s+'none'/i.test(csp3), `应替换掉 frame-ancestors 'none'，实际为：${csp3}`);
  assert.match(csp3, /plugin:\/\/\*/i);
  assert.match(csp3, /script-src 'self'/i);

  const r4 = await fetch(`http://127.0.0.1:${proxy.port}/already-ok`);
  assert.equal(r4.headers.get('content-security-policy'), "frame-ancestors 'self' plugin://*");
});

test('startSidecarProxy 实时透传 SSE 并在客户端断开后立即销毁上游连接', async (t) => {
  let upstreamClosed = false;
  let upstreamResRef = null;
  let closedResolve;
  const upstreamClosedPromise = new Promise((resolve) => {
    closedResolve = resolve;
  });

  const hub = http.createServer((req, res) => {
    if (req.url === '/api/events') {
      upstreamResRef = res;
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      res.write('event: ping\ndata: {"n":1}\n\n');
      const markClosed = () => {
        if (!upstreamClosed) {
          upstreamClosed = true;
          closedResolve();
        }
      };
      req.on('close', markClosed);
      res.on('close', markClosed);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => hub.listen(0, '127.0.0.1', resolve));
  const hubPort = hub.address().port;

  const proxy = await startSidecarProxy({
    sidecarPort: 0,
    hubPort,
    logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => {
    try {
      upstreamResRef?.end();
    } catch {}
    await proxy.close();
    await new Promise((resolve) => hub.close(resolve));
  });

  const controller = new AbortController();
  const sseRes = await fetch(`http://127.0.0.1:${proxy.port}/api/events`, {
    signal: controller.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const firstChunk = await reader.read();
  const text = new TextDecoder().decode(firstChunk.value || new Uint8Array());
  assert.match(text, /: connected/);
  assert.equal(upstreamClosed, false, '刚连上时上游 SSE 不得被提前断开');

  controller.abort();
  await reader.cancel().catch(() => {});

  const timer = new Promise((_, reject) => setTimeout(() => reject(new Error('上游 SSE 未在 1500ms 内关闭')), 1500));
  await Promise.race([upstreamClosedPromise, timer]);
  assert.equal(upstreamClosed, true);
});

test('startSidecarProxy 在上游 ECONNREFUSED 重试耗尽后返回 503，上游恢复时可重试成功', async (t) => {
  const deadPort = await getFreePort();
  const proxy = await startSidecarProxy({
    sidecarPort: 0,
    hubPort: deadPort,
    maxRetries: 2,
    retryDelayMs: 30,
    logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => {
    await proxy.close();
  });

  const res503 = await fetch(`http://127.0.0.1:${proxy.port}/api/health`, {
    headers: { Origin: 'plugin://antigravity-remote-mogu--remote_hub-12345' },
  });
  assert.equal(res503.status, 503);
  assert.equal(res503.headers.get('access-control-allow-origin'), 'plugin://antigravity-remote-mogu--remote_hub-12345');
  assert.deepEqual(await res503.json(), { ok: false, error: 'remote hub starting' });

  // 确认非白名单 Origin 不会拿到 ACAO 头
  const resEvil = await fetch(`http://127.0.0.1:${proxy.port}/api/health`, {
    headers: { Origin: 'https://evil.example.com' },
  });
  assert.equal(resEvil.status, 503);
  assert.equal(resEvil.headers.get('access-control-allow-origin'), null);

  // 测试在重试窗口内上游启动，代理应自动重试并成功返回 200
  const retryPort = await getFreePort();
  const retryProxy = await startSidecarProxy({
    sidecarPort: 0,
    hubPort: retryPort,
    maxRetries: 15,
    retryDelayMs: 40,
    logger: { info() {}, warn() {}, error() {} },
  });
  let delayedHub = null;
  t.after(async () => {
    await retryProxy.close();
    if (delayedHub) await new Promise((resolve) => delayedHub.close(resolve));
  });

  setTimeout(() => {
    delayedHub = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, recovered: true }));
    });
    delayedHub.listen(retryPort, '127.0.0.1');
  }, 80);

  const recovered = await fetch(`http://127.0.0.1:${retryProxy.port}/api/health`);
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), { ok: true, recovered: true });
});

test('launcher.mjs 导出常量、进程探测与临时目录快捷方式修复幂等且跳过非受管快捷方式', async (t) => {
  assert.equal(CDP_FLAG, '--remote-debugging-port=0');
  assert.equal(typeof findAntigravityExe(), 'string');

  const proc = await inspectAntigravityProcess();
  assert.equal(typeof proc.running, 'boolean');
  assert.equal(typeof proc.hasCdpSwitch, 'boolean');
  assert.ok(Array.isArray(proc.pids));
  assert.equal(typeof proc.exePath, 'string');
  assert.ok(Array.isArray(proc.commandLines));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-remote-lnk-'));
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const managedExeDir = path.join(tmpDir, 'AppData', 'Local', 'Programs', 'Antigravity');
  const unmanagedExeDir = path.join(tmpDir, 'legacy');
  fs.mkdirSync(managedExeDir, { recursive: true });
  fs.mkdirSync(unmanagedExeDir, { recursive: true });
  const managedExe = path.join(managedExeDir, 'Antigravity.exe');
  const unmanagedExe = path.join(unmanagedExeDir, 'Antigravity.exe');
  fs.writeFileSync(managedExe, '');
  fs.writeFileSync(unmanagedExe, '');

  const managedLnk = path.join(tmpDir, 'Antigravity.lnk');
  const unmanagedLnk = path.join(tmpDir, 'Antigravity Legacy.lnk');
  createShortcut(managedLnk, managedExe, '');
  createShortcut(unmanagedLnk, unmanagedExe, '');

  const dry = await ensureShortcutsCdp({ dryRun: true, shortcutDirs: [tmpDir] });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.repairedCount, 1);
  assert.deepEqual(dry.repairedPaths.map((p) => p.toLowerCase()), [managedLnk.toLowerCase()]);
  assert.equal(readShortcutArgs(managedLnk).trim(), '', 'dry-run 不得修改磁盘上的快捷方式');
  assert.equal(readShortcutArgs(unmanagedLnk).trim(), '');

  const firstRepair = await ensureShortcutsCdp({ dryRun: false, shortcutDirs: [tmpDir] });
  assert.equal(firstRepair.ok, true);
  assert.equal(firstRepair.dryRun, false);
  assert.equal(firstRepair.repairedCount, 1);
  assert.deepEqual(firstRepair.repairedPaths.map((p) => p.toLowerCase()), [managedLnk.toLowerCase()]);
  assert.equal(readShortcutArgs(managedLnk).trim(), CDP_FLAG);
  assert.equal(readShortcutArgs(unmanagedLnk).trim(), '', '非受管快捷方式不得被修改');

  const managedItem = firstRepair.shortcuts.find((s) => s.path.toLowerCase() === managedLnk.toLowerCase());
  const unmanagedItem = firstRepair.shortcuts.find((s) => s.path.toLowerCase() === unmanagedLnk.toLowerCase());
  assert.equal(managedItem?.managed, true);
  assert.equal(managedItem?.hasCdpFlag, true);
  assert.equal(unmanagedItem?.managed, false);
  assert.equal(unmanagedItem?.hasCdpFlag, false);

  const secondRepair = await ensureShortcutsCdp({ dryRun: false, shortcutDirs: [tmpDir] });
  assert.equal(secondRepair.ok, true);
  assert.equal(secondRepair.repairedCount, 0);
  assert.deepEqual(secondRepair.repairedPaths, []);
  assert.equal(readShortcutArgs(managedLnk).trim(), CDP_FLAG, '二次修复必须保持幂等，不重复追加参数');

  const relaunchDry = await relaunchAntigravityWithCdp({ dryRun: true });
  assert.equal(relaunchDry.dryRun, true);
  assert.equal(relaunchDry.scheduled, false);
  assert.deepEqual(relaunchDry.args, [CDP_FLAG]);
  assert.equal(typeof relaunchDry.repairedCount, 'number');
  assert.ok(Array.isArray(relaunchDry.repairedPaths));
  assert.equal(typeof relaunchDry.message, 'string');

  const relaunchZero = await relaunchAntigravityWithCdp({ delayMs: 0, dryRun: true });
  assert.equal(relaunchZero.dryRun, true);
  assert.match(relaunchZero.message, /0ms/, 'delayMs=0 不得被回退为 800ms');
});

test('startSidecarProxy 流式透传超过 4MB 的 chunked POST 请求体且不丢字节', async (t) => {
  let receivedLen = 0;
  let receivedHash = '';
  const hub = http.createServer((req, res) => {
    let len = 0;
    const hash = crypto.createHash('sha256');
    req.on('data', (chunk) => {
      len += chunk.length;
      hash.update(chunk);
    });
    req.on('end', () => {
      receivedLen = len;
      receivedHash = hash.digest('hex');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, len, hash: receivedHash }));
    });
  });
  await new Promise((resolve) => hub.listen(0, '127.0.0.1', resolve));
  const hubPort = hub.address().port;

  const proxy = await startSidecarProxy({
    sidecarPort: 0,
    hubPort,
    logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => {
    await proxy.close();
    await new Promise((resolve) => hub.close(resolve));
  });

  const payloadSize = 4 * 1024 * 1024 + 128 * 1024;
  const payload = Buffer.alloc(payloadSize);
  for (let i = 0; i < payloadSize; i += 1024) payload[i] = (i >> 10) & 0xff;
  const expectedHash = crypto.createHash('sha256').update(payload).digest('hex');

  const result = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxy.port,
        path: '/api/upload-chunked',
        method: 'POST',
        headers: { 'transfer-encoding': 'chunked' },
      },
      (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(body) }));
      },
    );
    req.on('error', reject);
    const step = 512 * 1024;
    for (let off = 0; off < payloadSize; off += step) {
      req.write(payload.subarray(off, Math.min(off + step, payloadSize)));
    }
    req.end();
  });

  assert.equal(result.status, 200);
  assert.equal(result.data.len, payloadSize);
  assert.equal(result.data.hash, expectedHash);
  assert.equal(receivedLen, payloadSize);
  assert.equal(receivedHash, expectedHash);
});
