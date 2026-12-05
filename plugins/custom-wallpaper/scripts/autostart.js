#!/usr/bin/env node
/* Startup & watchdog injector for Antigravity launches, updates, and post-edit reloads. */
const fs = require('fs');
const path = require('path');
const http = require('http');

const PLUGIN_ROOT = path.resolve(__dirname, '..');
const PORT_FILE = path.join(process.env.APPDATA || '', 'Antigravity', 'DevToolsActivePort');
const applyMod = require('./apply');

const IS_WATCH_MODE = process.argv.includes('--watch');
const IS_BOOT_MODE = process.argv.includes('--boot') || !IS_WATCH_MODE;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readExpectedUiVersion() {
  try {
    const uiSrc = fs.readFileSync(path.join(__dirname, 'ui-enhance.js'), 'utf8');
    const match = uiSrc.match(/const\s+UI_VERSION\s*=\s*['"]([^'"]+)['"]/);
    return match ? match[1] : '';
  } catch (error) {
    return '';
  }
}

function readPort() {
  try {
    const raw = fs.readFileSync(PORT_FILE, 'utf8').split(/\r?\n/)[0].trim();
    const num = Number.parseInt(raw, 10);
    return Number.isInteger(num) && num > 0 && num <= 65535 ? num : null;
  } catch (error) {
    return null;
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
          const parsed = JSON.parse(body);
          resolve(Array.isArray(parsed) ? parsed : []);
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

function evaluate(wsUrl, expression, timeoutMs = 2500) {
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
    }, timeoutMs);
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
  const base = u.split(/[?#]/, 1)[0];
  if (!/^https?:\/\/(?:127\.0\.0\.1|localhost):\d+\//i.test(base)) return false;
  if (/sidecar|devtools|chrome-extension:|plugin:/i.test(base)) return false;
  return true;
}

async function inspectAllPages(port) {
  const targets = await fetchTargets(port);
  const pages = targets.filter((t) => isMainIdePage(t) && t.webSocketDebuggerUrl);
  if (!pages.length) return [];
  const service = applyMod.readSidecarConnection();
  return Promise.all(pages.map(async (page) => {
    const state = await evaluate(page.webSocketDebuggerUrl, `(() => ({
      ready: Boolean(document.body),
      complete: document.readyState === 'complete',
      shell: Boolean(document.querySelector('.agy-shell') || document.getElementById('antigravity.agentSidePanelInputBox')),
      serviceCurrent: ${service
        ? `window.__AG_SIDECAR_PORT === ${service.port} && window.__AG_STARLIGHT_TOKEN__ === ${JSON.stringify(service.token)}`
        : 'true'},
      ui: Boolean(window.__agExtendedUiInstalled),
      uiVer: String(window.__agExtendedUiVersion || ''),
      style: Boolean(document.getElementById('antigravity-custom-bg-style')),
      veil: Boolean(window.__agBootVeilActive)
    }))()`, 1800);
    return {
      id: page.id,
      title: page.title || '',
      wsUrl: page.webSocketDebuggerUrl,
      state
    };
  }));
}

function isPageFullyUpToDate(entry, expectedUiVer) {
  const s = entry && entry.state;
  if (!s || !s.style || !s.ui || !s.serviceCurrent) return false;
  if (expectedUiVer && s.uiVer !== expectedUiVer) return false;
  return true;
}

async function main() {
  if (!isEnabled()) {
    process.stdout.write('{}\n');
    return;
  }

  const expectedUiVer = readExpectedUiVersion();
  const totalBudgetMs = IS_BOOT_MODE ? 18000 : 5000;
  const noPortBudgetMs = IS_BOOT_MODE ? 10000 : 800;
  const startedAt = Date.now();
  let applyAttempts = 0;
  const maxApplyAttempts = 3;

  while (Date.now() - startedAt < totalBudgetMs) {
    const elapsed = Date.now() - startedAt;
    const port = readPort();
    if (!port) {
      if (elapsed >= noPortBudgetMs) {
        process.stderr.write('[Wallpaper] DevToolsActivePort not found. Antigravity v2.33+ may have started without --remote-debugging-port=0; use the Starlight Console to repair shortcuts or relaunch with CDP.\n');
        break;
      }
      await sleep(100);
      continue;
    }

    const pages = await inspectAllPages(port);
    if (!pages.length) {
      if (IS_WATCH_MODE && elapsed > 1200) break;
      await sleep(elapsed < 3000 ? 80 : 250);
      continue;
    }

    if (pages.every((p) => isPageFullyUpToDate(p, expectedUiVer))) {
      break;
    }

    const hasUnskinned = pages.some((p) => p.state && !p.state.style && !p.state.veil);
    if (hasUnskinned) {
      await applyMod.preVeilUnskinnedPages(port).catch(() => 0);
    }

    const anyBodyReady = pages.some((p) => p.state && p.state.ready);
    if (anyBodyReady && applyAttempts < maxApplyAttempts) {
      applyAttempts += 1;
      try {
        await applyMod.applyWallpaper({ reloadLegacy: false, preVeil: false });
      } catch (error) {
        process.stderr.write('[Wallpaper] Autostart apply attempt failed: ' + (error?.message || error) + '\n');
      }
      await sleep(250);
      const afterPages = await inspectAllPages(port);
      if (afterPages.length && afterPages.every((p) => isPageFullyUpToDate(p, expectedUiVer))) {
        break;
      }
    }

    await sleep(elapsed < 3000 ? 100 : 300);
  }

  process.stdout.write('{}\n');
}

main().catch((error) => {
  process.stderr.write('[Wallpaper] Autostart failed: ' + error.message + '\n');
  process.exitCode = 1;
});
