#!/usr/bin/env node
/* Startup injector for Antigravity updates/restarts. */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

const PLUGIN_ROOT = path.resolve(__dirname, '..');
const APPLY_JS = path.join(__dirname, 'apply.js');
const PORT_FILE = path.join(process.env.APPDATA || '', 'Antigravity', 'DevToolsActivePort');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readPort() {
  try {
    return fs.readFileSync(PORT_FILE, 'utf8').split(/\r?\n/)[0].trim();
  } catch (error) {
    return '';
  }
}

function isEnabled() {
  try {
    const configPath = path.join(PLUGIN_ROOT, 'config', 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return config.enabled !== false;
  } catch (error) {
    return true;
  }
}

function fetchTargets(port) {
  return new Promise((resolve) => {
    const request = http.get('http://127.0.0.1:' + port + '/json', (response) => {
      let body = '';
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (error) {
          resolve([]);
        }
      });
    });
    request.on('error', () => resolve([]));
    request.setTimeout(350, () => {
      request.destroy();
      resolve([]);
    });
  });
}

function evaluate(wsUrl, expression) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let socket;
    try {
      socket = new WebSocket(wsUrl);
    } catch (error) {
      finish(null);
      return;
    }
    const timer = setTimeout(() => {
      try { socket.close(); } catch (error) {}
      finish(null);
    }, 4000);
    socket.onopen = () => {
      socket.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: { expression, returnByValue: true }
      }));
    };
    socket.onmessage = (event) => {
      clearTimeout(timer);
      try {
        const message = JSON.parse(event.data);
        const value = message?.result?.result?.value;
        socket.close();
        finish(value === undefined ? null : value);
      } catch (error) {
        socket.close();
        finish(null);
      }
    };
    socket.onerror = () => {
      clearTimeout(timer);
      finish(null);
    };
  });
}

function isMainIdePage(target) {
  if (!target || target.type !== 'page') return false;
  const u = String(target.url || '');
  if (!/^https?:\/\/(?:127\.0\.0\.1|localhost):\d+\//i.test(u)) return false;
  if (/sidecar|devtools|chrome-extension:|plugin:/i.test(u)) return false;
  return true;
}

async function inspectPage() {
  const port = readPort();
  if (!port) return null;
  const targets = await fetchTargets(port);
  const page = (Array.isArray(targets) ? targets : []).find(isMainIdePage);
  if (!page || !page.webSocketDebuggerUrl) return null;
  const state = await evaluate(page.webSocketDebuggerUrl, `(() => ({
    ready: !!document.querySelector('.agy-shell') && !!document.querySelector('[data-testid="settings-button"]'),
    ui: !!window.__agExtendedUiInstalled,
    style: !!document.getElementById('antigravity-custom-bg-style')
  }))()`);
  return state;
}

async function main() {
  if (!isEnabled()) {
    process.stdout.write('{}\n');
    process.exit(0);
  }
  const port = readPort();
  if (!port) {
    process.stderr.write('[Wallpaper] DevToolsActivePort not found. Antigravity v2.33+ may have started without --remote-debugging-port=0; use the Starlight Console to repair shortcuts or relaunch with CDP.\n');
    process.stdout.write('{}\n');
    process.exit(0);
  }
  const initialTargets = await fetchTargets(port);
  const hasIdeTarget = Array.isArray(initialTargets) && initialTargets.some(isMainIdePage);
  if (!hasIdeTarget) {
    process.stdout.write('{}\n');
    process.exit(0);
  }
  let appliedOnce = false;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const state = await inspectPage();
    if (state && state.ready) {
      if (state.ui && state.style) {
        process.stdout.write('{}\n');
        process.exit(0);
      }
      if (!appliedOnce) {
        appliedOnce = true;
        spawnSync(process.execPath, [APPLY_JS], {
          cwd: PLUGIN_ROOT,
          stdio: 'ignore',
          timeout: 15000
        });
        await sleep(600);
        const after = await inspectPage();
        if (after && after.ui && after.style) {
          process.stdout.write('{}\n');
          process.exit(0);
        }
      }
      break;
    }
    await sleep(500);
  }
  process.stdout.write('{}\n');
  process.exit(0);
}

main().catch(() => {
  try { process.stdout.write('{}\n'); } catch {}
  process.exit(0);
});
