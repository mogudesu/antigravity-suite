#!/usr/bin/env node
'use strict';

/**
 * Runtime template-evaluation & vm.Script compile regression test for apply.js.
 * Catches escaped-backslash / regex truncation SyntaxErrors inside injected payloads
 * that `node --check scripts/apply.js` alone cannot detect.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const HERE = __dirname;
const ROOT = path.resolve(HERE, '..');
const applyMod = require(path.join(HERE, 'apply.js'));

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail).slice(0, 320) });
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (!ok && detail ? '  -> ' + String(detail).slice(0, 240) : ''));
}

function tryCompile(label, source) {
  try {
    new vm.Script(source, { filename: label });
    return { ok: true, error: '' };
  } catch (err) {
    return { ok: false, error: err && err.stack ? err.stack : String(err) };
  }
}

// 1. Version check
const pluginMeta = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
check('plugin.json version is 1.2.2', pluginMeta.version === '1.2.2', pluginMeta.version);

// 2. Individual evaluated script templates compile cleanly under vm.Script
const bootBytes = Buffer.byteLength(applyMod.BOOT_VEIL_PRELOAD_SCRIPT, 'utf8');
const bootCompile = tryCompile('BOOT_VEIL_PRELOAD_SCRIPT.js', applyMod.BOOT_VEIL_PRELOAD_SCRIPT);
check(`BOOT_VEIL_PRELOAD_SCRIPT compiles via vm.Script (${bootBytes} bytes < 1024)`,
  bootCompile.ok && bootBytes > 100 && bootBytes < 1024, bootCompile.error || bootBytes);

const busCompile = tryCompile('STARLIGHT_BUS_SOURCE.js', applyMod.STARLIGHT_BUS_SOURCE);
check('STARLIGHT_BUS_SOURCE compiles cleanly via vm.Script', busCompile.ok, busCompile.error);

const cfgCompile = tryCompile('APPLY_CONFIG_SOURCE.js', applyMod.APPLY_CONFIG_SOURCE);
check('APPLY_CONFIG_SOURCE compiles cleanly via vm.Script (preserves regex backslashes)', cfgCompile.ok, cfgCompile.error);

// 3. Execute APPLY_CONFIG_SOURCE inside a real VM context to verify regexes & hot-apply behavior
let cfgExecErr = '';
let cfgExecOk = false;
try {
  const props = {};
  const classes = new Set();
  const bgLayer = { style: { display: '' } };
  const events = [];
  const sandbox = {
    window: { __AG_SIDECAR_PORT: 39290, __AG_CONFIG: {} },
    document: {
      documentElement: {
        dataset: {},
        lang: 'zh-CN',
        style: { setProperty(k, v) { props[k] = v; } },
        classList: {
          toggle(cls, force) {
            if (force === undefined) {
              if (classes.has(cls)) classes.delete(cls); else classes.add(cls);
            } else if (force) classes.add(cls);
            else classes.delete(cls);
          }
        }
      },
      getElementById(id) { return id === 'antigravity-custom-bg-layer' ? bgLayer : null; },
      dispatchEvent(ev) { events.push(ev); }
    },
    CustomEvent: function CustomEvent(type, init) { this.type = type; this.detail = init && init.detail; }
  };
  sandbox.window.window = sandbox.window;
  vm.runInNewContext(applyMod.APPLY_CONFIG_SOURCE, sandbox, { filename: 'APPLY_CONFIG_SOURCE.exec.js' });

  sandbox.window.__agApplyConfig({
    opacity: 0.82,
    darkTint: 0.45,
    blur: 18,
    focusX: 48,
    focusY: 32,
    palette: { dark: '#101428', highlight: '#e9d5ff', accent: '#7dd3fc', cool: '#38bdf8' },
    wallpaperUrl: '/wallpaper?v=12345"quoted\\slash',
    fontPreset: 'modern-silk',
    fontScale: 1.05
  });
  const okValid =
    props['--ag-wp-opacity'] === '0.82' &&
    props['--ag-wp-tint'] === '0.45' &&
    props['--ag-glass-blur'] === '12px' &&
    props['--ag-cool'] === '#38bdf8' &&
    props['--ag-palette-dark'] === '#101428' &&
    props['--ag-wp-image'] === 'url("http://127.0.0.1:39290/wallpaper?v=12345quotedslash")' &&
    sandbox.document.documentElement.dataset.agFont === 'modern-silk' &&
    props['--ag-font-scale'] === '1.05';

  // Ensure external untrusted wallpaperUrl is rejected by the URL allowlist regex
  const prevWp = props['--ag-wp-image'];
  sandbox.window.__agApplyConfig({ wallpaperUrl: 'https://evil.example/a.png', enabled: false });
  const okSecurity =
    props['--ag-wp-image'] === prevWp &&
    bgLayer.style.display === 'none' &&
    classes.has('ag-theme-disabled') &&
    events.length === 2;

  cfgExecOk = okValid && okSecurity;
  if (!cfgExecOk) cfgExecErr = JSON.stringify({ props, bgLayer, classes: Array.from(classes), events: events.length });
} catch (err) {
  cfgExecErr = err && err.stack ? err.stack : String(err);
}
check('APPLY_CONFIG_SOURCE executes in VM: wallpaperUrl regex, quote strip, blur<=12, evil URL reject, enabled toggle',
  cfgExecOk, cfgExecErr);

// 4. Full assembled buildUiPayloadExpression() with ALL real scripts compiles via vm.Script
const enhanceScript = fs.readFileSync(path.join(HERE, 'ui-enhance.js'), 'utf8');
const memoryScript = fs.readFileSync(path.join(HERE, 'memory-page.js'), 'utf8');
let extraScripts = '';
const loadedExtras = [];
for (const name of applyMod.EXTRA_SCRIPT_NAMES) {
  const fullPath = path.join(HERE, name);
  if (fs.existsSync(fullPath)) {
    extraScripts += '\n;\n' + fs.readFileSync(fullPath, 'utf8');
    loadedExtras.push(name);
  }
}
check('All 7 extra scripts present for full payload assembly',
  loadedExtras.length === applyMod.EXTRA_SCRIPT_NAMES.length, loadedExtras);

const fullPayload = applyMod.buildUiPayloadExpression({
  cfg: {
    enabled: true,
    language: 'zh-CN',
    opacity: 0.72,
    blur: 12,
    darkTint: 0.42,
    focusX: 50,
    focusY: 26,
    fontPreset: 'editorial-luxe',
    fontScale: 1,
    rightReadingEnabled: true,
    rightReadingBg: '#140f29',
    rightReadingOpacity: 0.94,
    rightReadingFontSize: 14,
    videoPreviewEnabled: true,
    starEffectMode: 'orbit-meteor',
    starIntensity: 0.85,
    meteorFrequency: 0.6,
    palette: { dark: '#120F26', highlight: '#C4B5FD', accent: '#7DD3FC', cool: '#A78BFA' }
  },
  pluginCatalog: [{ id: 'test-plugin', name: 'Test', displayName: 'Test' }],
  usageEndpoints: [],
  skillPathMap: {},
  skillCatalog: [],
  defaultPrompts: [],
  sidecarPort: 39290,
  sidecarToken: 'test-token',
  enhanceScript,
  memoryScript,
  extraScripts
});
const fullCompile = tryCompile('fullUiPayload.js', fullPayload);
check(`Full buildUiPayloadExpression() (${fullPayload.length} chars, all 9 injected scripts) compiles via vm.Script`,
  fullCompile.ok, fullCompile.error);

// 5. Verify inline theme injection script inside apply.js also compiles cleanly
const applySourceRaw = fs.readFileSync(path.join(HERE, 'apply.js'), 'utf8').replace(/\r\n/g, '\n');
const themeCodeMatch = applySourceRaw.match(/const code = `([\s\S]*?)`;\n\n          const buildPageUiPayload/);
let themeCompile = { ok: false, error: 'theme code block not found' };
if (themeCodeMatch) {
  const sampleCss = applyMod.generateThemeCss('data:image/png;base64,iVBORw0KGgo=', { opacity: 0.58, blur: 12 });
  // Evaluate the exact template literal with JSON.stringify(sampleCss)
  const themeEvaluated = vm.runInNewContext('`' + themeCodeMatch[1] + '`', { css: sampleCss, JSON });
  themeCompile = tryCompile('themeInjectionCode.js', themeEvaluated);
}
check('Evaluated theme injection script (`const code = ...`) compiles cleanly via vm.Script',
  themeCompile.ok, themeCompile.error);

// 6. formatCdpException extracts full exceptionDetails.exception.description for both CDP response shapes
const errTop = applyMod.formatCdpException({
  exceptionDetails: {
    text: 'Uncaught',
    lineNumber: 41,
    columnNumber: 8,
    exception: { description: 'SyntaxError: Invalid regular expression' }
  }
});
const errNested = applyMod.formatCdpException({
  result: {
    exceptionDetails: {
      text: 'Uncaught',
      exception: { description: 'ReferenceError: x is not defined' }
    }
  }
});
const errNone = applyMod.formatCdpException({ result: { type: 'string', value: 'ok' } });
check('formatCdpException reports full exception.description + line/col for both top-level and nested CDP results',
  Boolean(errTop && errTop.includes('SyntaxError: Invalid regular expression') && errTop.includes('line 42:9')) &&
  Boolean(errNested && errNested.includes('ReferenceError: x is not defined')) &&
  errNone === null,
  { errTop, errNested, errNone });

// 7. ui.html Starlight violet checkbox CSS verification
const uiHtml = fs.readFileSync(path.join(ROOT, 'sidecars', 'wallpaper_panel', 'ui.html'), 'utf8');
check('ui.html includes custom Starlight violet checkbox CSS (appearance: none, 16px, #6D28D9 -> #C4B5FD, ::after tick)',
  uiHtml.includes('appearance: none;') &&
  uiHtml.includes('width: 16px;') &&
  uiHtml.includes('height: 16px;') &&
  uiHtml.includes('#6D28D9 0%, #8B5CF6 55%, #C4B5FD 100%') &&
  uiHtml.includes('transform: scale(0.92);') &&
  uiHtml.includes('.toggle-row input[type="checkbox"]:checked::after'));

// 8. running-radar.js anchors outside [data-testid="sidebar-navigation-items"] with versioned hot-upgrade
const radarSource = fs.readFileSync(path.join(HERE, 'running-radar.js'), 'utf8');
check('running-radar.js anchors #ag-running-radar outside sidebar-navigation-items and supports versioned hot-reload',
  radarSource.includes('const RADAR_VERSION = "3.1.0";') &&
  radarSource.includes('window.__agRunningRadarDispose()') &&
  radarSource.includes('navLink.closest(\'[data-testid="sidebar-navigation-items"]\')') &&
  radarSource.includes('new AbortController()'));

// 9. Main conversation viewport has zero top feathering mask (top edge stays 100% opaque & crisp)
const generatedCss = applyMod.generateThemeCss('data:image/png;base64,iVBORw0KGgo=', { opacity: 0.72, blur: 12 });
check('Main conversation viewport removes top feathering mask and preserves user-input-step top spacing',
  !generatedCss.includes('transparent 0px, #000 36px') &&
  generatedCss.includes('[data-testid="conversation-view"]') &&
  generatedCss.includes('linear-gradient(to bottom, #000 0px, #000 calc(100% - 16px), transparent 100%)') &&
  generatedCss.includes('padding: 14px 0 0 0 !important;'));

const failed = results.filter((r) => !r.ok);
console.log(JSON.stringify({
  suite: 'payload-compile',
  total: results.length,
  passed: results.length - failed.length,
  failed: failed.length,
  failures: failed
}));
process.exit(failed.length ? 1 : 0);
