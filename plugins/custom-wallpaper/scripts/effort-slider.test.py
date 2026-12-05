#!/usr/bin/env python3
"""Playwright regression & UI geometry test for adaptive Starlight Flowing Effort Slider (v5.2.0)."""

import json
import os
import re
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

sys.stdout.reconfigure(encoding="utf-8")

HERE = Path(__file__).resolve().parent
APPLY_JS = HERE / "apply.js"
UI_ENHANCE_JS = HERE / "ui-enhance.js"

results = []


def browser_launch_options():
    """Use an already-installed host Chromium when Playwright's default is absent."""
    explicit = os.environ.get("AG_TEST_CHROMIUM")
    candidates = [explicit] if explicit else []
    browsers_root = Path(os.environ.get("USERPROFILE", "")) / ".office-raccoon" / "agent" / "browsers"
    candidates.extend(str(path) for path in sorted(browsers_root.glob("chromium_headless_shell-*/chrome-headless-shell-win64/chrome-headless-shell.exe"), reverse=True))
    executable = next((path for path in candidates if path and Path(path).is_file()), None)
    return {"headless": True, **({"executable_path": executable} if executable else {})}


def check(name, ok, detail=""):
    results.append({"name": name, "ok": bool(ok), "detail": str(detail)[:4000]})
    print(("PASS  " if ok else "FAIL  ") + name + (("  -> " + str(detail)[:220]) if detail and not ok else ""))


def extract_effort_css(apply_source: str) -> str:
    m_panel = re.search(r"/\* 18\. 模型选择面板.*?(?=/\* 19\.)", apply_source, re.S)
    m_pill = re.search(r"/\* 底栏思考强度：自适应流动星光条 \*/.*?(?=/\* Quest Complete)", apply_source, re.S)
    if not m_panel or not m_pill:
        raise RuntimeError("Could not locate starlight effort CSS blocks inside apply.js")
    return m_panel.group(0) + "\n" + m_pill.group(0)


HTML_FIXTURE = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  body {
    margin: 0;
    padding: 32px;
    background: #0d1024;
    color: #e5e7eb;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }
  .composer-bar {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    background: rgba(18, 20, 42, 0.72);
    border-radius: 12px;
  }
  .no-focus-agent-input {
    display: inline-flex;
    align-items: center;
  }
  [data-testid="model-selector-trigger"] {
    padding: 4px 10px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.06);
    color: #e5e7eb;
    border: 1px solid rgba(255, 255, 255, 0.14);
    font-size: 12px;
  }
  .menu-host {
    margin-top: 24px;
  }
  [role="menu"] {
    display: none;
    background: #141836;
    border-radius: 12px;
    border: 1px solid rgba(165, 180, 252, 0.22);
  }
  [role="menu"].is-open {
    display: block;
  }
</style>
</head>
<body>
  <div id="antigravity.agentSidePanelInputBox">
    <div contenteditable="true" aria-label="Message input"></div>
    <div class="composer-bar">
      <div class="no-focus-agent-input">
        <button data-testid="model-selector-trigger" type="button" aria-label="Select model, current: Gemini 4 Hydrogen Extra">
          Gemini 4 Hydrogen Extra
        </button>
      </div>
    </div>
  </div>
  <div class="menu-host">
    <div id="mock-menu" role="menu">
      <div data-testid="model-selector-panel">
        <div role="menuitem" aria-haspopup="menu">
          <div data-testid="model-selector-effort-group" data-model-base="Gemini 4 Hydrogen">Gemini 4 Hydrogen</div>
        </div>
      </div>
    </div>
  </div>
</body>
</html>
"""


def setup_fiber_models():
    return """() => {
      const trigger = document.querySelector('[data-testid="model-selector-trigger"]');
      const makeOpt = (modelId, label, triggerLabel) => ({
        modelId,
        label,
        triggerLabel: triggerLabel || label,
      });

      const hydroMap = new Map([
        ['high', makeOpt('hydro-high', 'Gemini 4 Hydrogen (High)')],
        ['xhigh', makeOpt('hydro-xhigh', 'Gemini 4 Hydrogen (XHigh)', 'Gemini 4 Hydrogen Extra')],
        ['medium', makeOpt('hydro-med', 'Gemini 4 Hydrogen (Medium)')],
        ['low', makeOpt('hydro-low', 'Gemini 4 Hydrogen (Low)')],
      ]);

      const argonMap = new Map([
        ['high', makeOpt('argon-high', 'Gemini 4 Argon (High)')],
        ['low', makeOpt('argon-low', 'Gemini 4 Argon (Low)')],
        ['medium', makeOpt('argon-med', 'Gemini 4 Argon (Medium)')],
      ]);

      const duoMap = new Map([
        ['max', makeOpt('duo-max', 'Nova Dual (Max)')],
        ['minimal', makeOpt('duo-min', 'Nova Dual (Minimal)')],
      ]);

      const gptOssMap = new Map([
        ['medium', makeOpt('gpt-oss-120b', 'GPT-OSS 120B (Medium)')],
      ]);

      const orchestratorMap = new Map([
        ['low', makeOpt('gemini-pro-orchestrator-low', 'Orchestrator: Gemini 4 Hydrogen (Low)', 'Orchestrator · Hydrogen Low')],
        ['high', makeOpt('gemini-pro-orchestrator-high', 'Orchestrator: Gemini 4 Hydrogen (High)', 'Orchestrator · Hydrogen High')],
      ]);

      const orchestratorFixedMap = new Map([
        ['high', makeOpt('gemini-pro-orchestrator', 'Orchestrator: Gemini 4 Hydrogen (High)', 'Orchestrator · Hydrogen High')],
      ]);

      const effortIndex = new Map([
        ['Gemini 4 Hydrogen', hydroMap],
        ['Gemini 4 Argon', argonMap],
        ['Nova Dual', duoMap],
        ['GPT-OSS 120B', gptOssMap],
      ]);

      const ctx = {
        effortIndex,
        selectedModel: hydroMap.get('xhigh'),
        selectionLog: [],
        setSelectedModel(opt) {
          ctx.selectedModel = opt;
          ctx.selectionLog.push(opt.modelId);
          trigger.setAttribute('aria-label', 'Select model, current: ' + opt.triggerLabel);
          trigger.textContent = opt.triggerLabel;
          window.__agExtendedUiRefresh?.();
        },
      };

      trigger.__reactFiber$mock = {
        return: {
          memoizedProps: { value: ctx },
          return: null,
        },
      };
      window.__MOCK_CTX__ = ctx;
      window.__MOCK_MODELS__ = { hydroMap, argonMap, duoMap, gptOssMap, orchestratorMap, orchestratorFixedMap };
      return true;
    }"""


def main():
    apply_src = APPLY_JS.read_text(encoding="utf-8")
    css_src = extract_effort_css(apply_src)
    ui_src = UI_ENHANCE_JS.read_text(encoding="utf-8")

    check("extracted v5.6 purple gradient slider CSS from apply.js contains pill & model panel",
          "#ag-effort-pill" in css_src and ".ag-model-effort" in css_src and "#7C3AED" in css_src)

    with sync_playwright() as p:
        browser = p.chromium.launch(**browser_launch_options())
        page = browser.new_page(viewport={"width": 1280, "height": 800})
        page_errors = []
        page.on("pageerror", lambda err: page_errors.append(str(err)))
        page.on("console", lambda msg: page_errors.append(f"[{msg.type}] {msg.text}") if msg.type == "error" else None)
        page.set_content(HTML_FIXTURE, wait_until="load")
        page.add_style_tag(content=css_src)
        page.evaluate(setup_fiber_models())
        page.add_script_tag(content=ui_src)
        page.wait_for_timeout(150)
        if page_errors:
            print("PAGE_ERRORS:", page_errors)

        # 1. Version & initial 4-tier Hydrogen Extra state
        state = page.evaluate("""() => {
          const pill = document.getElementById('ag-effort-pill');
          const track = pill?.querySelector('.ag-effort-track');
          const fill = pill?.querySelector('.ag-effort-fill');
          const thumb = pill?.querySelector('.ag-effort-thumb');
          const value = pill?.querySelector('.ag-effort-value');
          const ticks = Array.from(pill?.querySelectorAll('.ag-effort-ticks i') || []);
          const pillStyle = pill ? getComputedStyle(pill) : null;
          const fillStyle = fill ? getComputedStyle(fill) : null;
          const fillAfterStyle = fill ? getComputedStyle(fill, '::after') : null;
          const thumbStyle = thumb ? getComputedStyle(thumb) : null;
          const pillRect = pill ? pill.getBoundingClientRect() : null;
          const valRect = value ? value.getBoundingClientRect() : null;
          return {
            version: window.__agExtendedUiVersion,
            hasPill: !!pill,
            fixed: pill?.getAttribute('data-fixed'),
            role: track?.getAttribute('role'),
            min: track?.getAttribute('aria-valuemin'),
            max: track?.getAttribute('aria-valuemax'),
            now: track?.getAttribute('aria-valuenow'),
            valueText: value?.textContent?.trim(),
            tickCount: ticks.length,
            activeTicks: ticks.filter((n) => n.getAttribute('data-active') === 'true').map((n) => n.dataset.index),
            reachedTicks: ticks.filter((n) => n.getAttribute('data-reached') === 'true').map((n) => n.dataset.index),
            trackTravel: track?.style.getPropertyValue('--track-travel'),
            pillHeight: pillStyle?.height,
            fillHeight: fillStyle?.height,
            fillAnim: fillStyle?.animationName,
            fillAfterContent: fillAfterStyle?.content,
            thumbAnim: thumbStyle?.animationName,
            thumbWidth: thumbStyle?.width,
            thumbHeight: thumbStyle?.height,
            fillBackground: fillStyle?.backgroundImage,
            starCount: fill?.querySelectorAll('.ag-effort-star').length,
            orbitCount: thumb?.querySelectorAll('.ag-effort-orbit__satellite').length,
            pillOverflow: pillStyle?.overflow,
            valScrollW: value?.scrollWidth,
            valClientW: value?.clientWidth,
            valInsidePill: !!(pillRect && valRect && valRect.right <= pillRect.right + 0.5 && valRect.left >= pillRect.left - 0.5),
          };
        }""")

        check("UI_VERSION is 6.0.4 and #ag-effort-pill mounted", state["version"] == "6.0.4" and state["hasPill"], state)
        check("4-tier Hydrogen Extra: unsorted Map sorted to 4 ticks at index 3 (极高)",
              state["fixed"] is None and state["role"] == "slider" and state["min"] == "0" and state["max"] == "3"
              and state["now"] == "3" and state["valueText"] == "极高" and state["tickCount"] == 4
              and state["activeTicks"] == ["3"] and state["reachedTicks"] == ["0", "1", "2", "3"],
              state)
        check("v5.6 purple gradient 5px thin track, 12px knob, zero stars/satellites/infinite animations",
              state["pillHeight"] == "27px"
              and state["fillHeight"] == "5px"
              and state["thumbWidth"] == "12px"
              and state["thumbHeight"] == "12px"
              and state["fillAnim"] == "none"
              and state["thumbAnim"] == "none"
              and state["starCount"] == 0
              and state["orbitCount"] == 0
              and "rgb(91, 33, 182)" in (state["fillBackground"] or "")
              and "rgb(124, 58, 237)" in (state["fillBackground"] or "")
              and "rgb(167, 139, 250)" in (state["fillBackground"] or "")
              and "rgb(246, 216, 147)" not in (state["fillBackground"] or ""),
              state)
        check("geometry: --track-travel > 0 and value label not clipped inside pill",
              float((state["trackTravel"] or "0").replace("px", "") or 0) > 0
              and state["valInsidePill"] is True
              and (state["valScrollW"] or 0) <= (state["valClientW"] or 0) + 1,
              state)

        # 2. Pointer drag from XHigh (right) -> Low (left)
        box = page.locator("#ag-effort-pill .ag-effort-track").bounding_box()
        assert box is not None
        page.mouse.move(box["x"] + box["width"] - 8, box["y"] + box["height"] / 2)
        page.mouse.down()
        page.mouse.move(box["x"] + 6, box["y"] + box["height"] / 2, steps=6)
        page.mouse.up()
        page.wait_for_timeout(120)

        after_drag = page.evaluate("""() => ({
          selectedId: window.__MOCK_CTX__.selectedModel.modelId,
          now: document.querySelector('#ag-effort-pill .ag-effort-track')?.getAttribute('aria-valuenow'),
          val: document.querySelector('#ag-effort-pill .ag-effort-value')?.textContent?.trim(),
        })""")
        check("pointer drag to left edge switches Hydrogen to low (index 0 / 低)",
              after_drag["selectedId"] == "hydro-low" and after_drag["now"] == "0" and after_drag["val"] == "低",
              after_drag)

        # 3. Keyboard ArrowRight / End / Alt+3 interaction
        page.locator("#ag-effort-pill .ag-effort-track").focus()
        page.keyboard.press("ArrowRight")
        page.wait_for_timeout(100)
        after_arrow = page.evaluate("() => window.__MOCK_CTX__.selectedModel.modelId")
        page.keyboard.press("End")
        page.wait_for_timeout(100)
        after_end = page.evaluate("() => window.__MOCK_CTX__.selectedModel.modelId")
        page.keyboard.press("Alt+3")
        page.wait_for_timeout(100)
        after_alt3 = page.evaluate("""() => ({
          selectedId: window.__MOCK_CTX__.selectedModel.modelId,
          val: document.querySelector('#ag-effort-pill .ag-effort-value')?.textContent?.trim(),
        })""")
        check("keyboard ArrowRight -> medium, End -> xhigh, Alt+3 -> high (高)",
              after_arrow == "hydro-med" and after_end == "hydro-xhigh"
              and after_alt3["selectedId"] == "hydro-high" and after_alt3["val"] == "高",
              {"arrow": after_arrow, "end": after_end, "alt3": after_alt3})

        # 3b. Alt+1~9 inside contenteditable editor must be ignored (no accidental effort switch)
        page.locator('[contenteditable="true"]').focus()
        page.keyboard.press("Alt+1")
        page.wait_for_timeout(80)
        after_editor_alt1 = page.evaluate("() => window.__MOCK_CTX__.selectedModel.modelId")
        check("Alt+1 inside [contenteditable=true] is ignored without switching effort",
              after_editor_alt1 == "hydro-high",
              after_editor_alt1)

        # 4. Auto-adapt when switching to 3-tier Argon model
        page.evaluate("() => window.__MOCK_CTX__.setSelectedModel(window.__MOCK_MODELS__.argonMap.get('medium'))")
        page.wait_for_timeout(100)
        argon_state = page.evaluate("""() => ({
          max: document.querySelector('#ag-effort-pill .ag-effort-track')?.getAttribute('aria-valuemax'),
          now: document.querySelector('#ag-effort-pill .ag-effort-track')?.getAttribute('aria-valuenow'),
          ticks: document.querySelectorAll('#ag-effort-pill .ag-effort-ticks i').length,
          val: document.querySelector('#ag-effort-pill .ag-effort-value')?.textContent?.trim(),
        })""")
        check("3-tier Argon auto-adapts to 3 ticks, max=2, now=1 (中)",
              argon_state["max"] == "2" and argon_state["now"] == "1" and argon_state["ticks"] == 3 and argon_state["val"] == "中",
              argon_state)

        # 5. Auto-adapt when switching to 2-tier model (minimal / max)
        page.evaluate("() => window.__MOCK_CTX__.setSelectedModel(window.__MOCK_MODELS__.duoMap.get('max'))")
        page.wait_for_timeout(100)
        duo_state = page.evaluate("""() => {
          const pill = document.getElementById('ag-effort-pill');
          const val = pill?.querySelector('.ag-effort-value');
          const pillRect = pill?.getBoundingClientRect();
          const valRect = val?.getBoundingClientRect();
          return {
            max: pill?.querySelector('.ag-effort-track')?.getAttribute('aria-valuemax'),
            now: pill?.querySelector('.ag-effort-track')?.getAttribute('aria-valuenow'),
            ticks: pill?.querySelectorAll('.ag-effort-ticks i').length,
            label: val?.textContent?.trim(),
            clipped: !pillRect || !valRect || valRect.right > pillRect.right + 0.5,
          };
        }""")
        check("2-tier Nova Dual auto-adapts to 2 ticks, max=1, now=1 (极限) without clipping",
              duo_state["max"] == "1" and duo_state["now"] == "1" and duo_state["ticks"] == 2
              and duo_state["label"] == "极限" and duo_state["clipped"] is False,
              duo_state)

        # 6. Auto-adapt when switching to 1-tier fixed GPT-OSS 120B (Medium)
        page.evaluate("() => window.__MOCK_CTX__.setSelectedModel(window.__MOCK_MODELS__.gptOssMap.get('medium'))")
        page.wait_for_timeout(100)
        before_fixed_log_len = page.evaluate("() => window.__MOCK_CTX__.selectionLog.length")
        page.keyboard.press("Alt+1")
        page.wait_for_timeout(80)
        fixed_state = page.evaluate("""() => ({
          fixed: document.getElementById('ag-effort-pill')?.getAttribute('data-fixed'),
          role: document.querySelector('#ag-effort-pill .ag-effort-track')?.getAttribute('role'),
          ticks: document.querySelectorAll('#ag-effort-pill .ag-effort-ticks i').length,
          val: document.querySelector('#ag-effort-pill .ag-effort-value')?.textContent?.trim(),
          logLen: window.__MOCK_CTX__.selectionLog.length,
        })""")
        check("1-tier fixed GPT-OSS 120B shows data-fixed=true, role=status, 1 tick, Alt+1 ignored",
              fixed_state["fixed"] == "true" and fixed_state["role"] == "status"
              and fixed_state["ticks"] == 1 and fixed_state["val"] == "中"
              and fixed_state["logLen"] == before_fixed_log_len,
              fixed_state)

        # 7. Dropdown .ag-model-effort adaptive panel card (4-tier vs fixed)
        page.evaluate("""() => {
          window.__MOCK_CTX__.setSelectedModel(window.__MOCK_MODELS__.hydroMap.get('xhigh'));
          document.getElementById('mock-menu').classList.add('is-open');
          window.__agExtendedUiRefresh?.();
        }""")
        page.wait_for_timeout(120)
        menu_state = page.evaluate("""() => {
          const card = document.querySelector('.ag-model-effort');
          const fill = card?.querySelector('.ag-effort-prism-fill');
          const knob = card?.querySelector('.ag-effort-prism-knob');
          return {
            exists: !!card,
            badge: card?.querySelector('.ag-effort-tier-badge')?.textContent?.trim(),
            val: card?.querySelector('.ag-effort-value')?.textContent?.trim(),
            ticks: card?.querySelectorAll('.ag-effort-ticks i').length,
            scale: Array.from(card?.querySelectorAll('.ag-effort-scale span') || []).map((s) => s.textContent.trim()),
            rangeMax: card?.querySelector('input[type="range"]')?.max,
            fillHeight: fill ? getComputedStyle(fill).height : '',
            knobWidth: knob ? getComputedStyle(knob).width : '',
            starCount: card?.querySelectorAll('.ag-effort-star').length,
            orbitCount: card?.querySelectorAll('.ag-effort-orbit__satellite').length,
          };
        }""")
        check("dropdown .ag-model-effort renders dynamic 4-tier adaptive purple 5px slider without stars/satellites",
              menu_state["exists"] and menu_state["badge"] == "4 档自适应"
              and menu_state["val"] == "极高" and menu_state["ticks"] == 4
              and menu_state["scale"] == ["低", "中", "高", "极高"] and menu_state["rangeMax"] == "3"
              and menu_state["fillHeight"] == "5px" and menu_state["knobWidth"] == "12px"
              and menu_state["starCount"] == 0 and menu_state["orbitCount"] == 0,
              menu_state)

        # 7b. Interactive range change inside dropdown .ag-model-effort
        page.evaluate("""() => {
          const range = document.querySelector('.ag-model-effort input[type="range"]');
          range.value = '1';
          range.dispatchEvent(new Event('input', { bubbles: true }));
          range.dispatchEvent(new Event('change', { bubbles: true }));
        }""")
        page.wait_for_timeout(120)
        after_menu_drag = page.evaluate("""() => ({
          selectedId: window.__MOCK_CTX__.selectedModel.modelId,
          cardVal: document.querySelector('.ag-model-effort .ag-effort-value')?.textContent?.trim(),
        })""")
        check("dropdown .ag-model-effort range change switches Hydrogen to medium (中)",
              after_menu_drag["selectedId"] == "hydro-med" and after_menu_drag["cardVal"] == "中",
              after_menu_drag)

        # 7c. Orchestrator auto-adapts to the two tiers actually exposed by the model.
        page.evaluate("""() => {
          window.__MOCK_CTX__.effortIndex.set('Orchestrator', window.__MOCK_MODELS__.orchestratorMap);
          window.__MOCK_CTX__.setSelectedModel(window.__MOCK_MODELS__.orchestratorMap.get('high'));
        }""")
        page.wait_for_timeout(140)
        orch_state = page.evaluate("""() => ({
          pillOrch: document.getElementById('ag-effort-pill')?.dataset.orchestrator,
          tunable: document.getElementById('ag-effort-pill')?.dataset.orchTunable,
          max: document.querySelector('#ag-effort-pill .ag-effort-track')?.getAttribute('aria-valuemax'),
          now: document.querySelector('#ag-effort-pill .ag-effort-track')?.getAttribute('aria-valuenow'),
          ticks: document.querySelectorAll('#ag-effort-pill .ag-effort-ticks i').length,
          cardOrch: document.querySelector('.ag-model-effort')?.dataset.orchestrator,
          chip: document.querySelector('.ag-model-effort .ag-effort-orch-chip')?.textContent,
          rangeMax: document.querySelector('.ag-model-effort input[type="range"]')?.max,
          opacity: document.querySelector('.ag-model-effort .ag-effort-prism-fill') ? getComputedStyle(document.querySelector('.ag-model-effort .ag-effort-prism-fill')).opacity : '',
        })""")
        check("Orchestrator syncs two real tiers and exposes tunable purple slider in both sliders",
              orch_state["pillOrch"] == "true" and orch_state["tunable"] == "true"
              and orch_state["max"] == "1" and orch_state["now"] == "1" and orch_state["ticks"] == 2
              and orch_state["cardOrch"] == "true" and orch_state["chip"] == "ORCH"
              and orch_state["rangeMax"] == "1" and orch_state["opacity"] == "0.96",
              orch_state)
        page.locator("#ag-effort-pill .ag-effort-track").focus()
        page.keyboard.press("Home")
        page.wait_for_timeout(120)
        orch_low = page.evaluate("() => window.__MOCK_CTX__.selectedModel.modelId")
        check("Orchestrator keyboard Home selects its native low tier", orch_low == "gemini-pro-orchestrator-low", orch_low)

        # 7d. One-tier Orchestrator is a compatible fixed display, never a fake slider.
        page.evaluate("""() => {
          window.__MOCK_CTX__.effortIndex.set('Orchestrator', window.__MOCK_MODELS__.orchestratorFixedMap);
          window.__MOCK_CTX__.setSelectedModel(window.__MOCK_MODELS__.orchestratorFixedMap.get('high'));
        }""")
        page.wait_for_timeout(140)
        orch_fixed = page.evaluate("""() => ({
          fixed: document.getElementById('ag-effort-pill')?.dataset.fixed,
          role: document.querySelector('#ag-effort-pill .ag-effort-track')?.getAttribute('role'),
          orch: document.querySelector('.ag-model-effort')?.dataset.orchestrator,
          cardFixed: document.querySelector('.ag-model-effort')?.dataset.fixed,
          range: !!document.querySelector('.ag-model-effort input[type="range"]'),
          badge: document.querySelector('.ag-model-effort .ag-effort-tier-badge')?.textContent.trim(),
        })""")
        check("Fixed Orchestrator degrades to truthful fixed status instead of unusable range",
              orch_fixed["fixed"] == "true" and orch_fixed["role"] == "status"
              and orch_fixed["orch"] == "true" and orch_fixed["cardFixed"] == "true"
              and orch_fixed["range"] is False and orch_fixed["badge"] == "固定档位",
              orch_fixed)
        page.evaluate("""() => {
          window.__MOCK_CTX__.effortIndex.set('Gemini 4 Hydrogen', window.__MOCK_MODELS__.hydroMap);
          window.__MOCK_CTX__.setSelectedModel(window.__MOCK_MODELS__.hydroMap.get('xhigh'));
          window.__agExtendedUiRefresh?.();
        }""")
        page.wait_for_timeout(140)

        # 8. Pure DOM fallback (without React Fiber context)
        page.evaluate("""() => {
          document.getElementById('mock-menu').classList.remove('is-open');
          const trigger = document.querySelector('[data-testid="model-selector-trigger"]');
          delete trigger.__reactFiber$mock;
          trigger.setAttribute('aria-label', 'Select model, current: Gemini 4 Hydrogen Extra');
          trigger.dataset.agEffortTiers = 'low,medium,high,xhigh';
          window.__agExtendedUiRefresh?.();
        }""")
        page.wait_for_timeout(450)
        dom_fallback = page.evaluate("""() => ({
          max: document.querySelector('#ag-effort-pill .ag-effort-track')?.getAttribute('aria-valuemax'),
          now: document.querySelector('#ag-effort-pill .ag-effort-track')?.getAttribute('aria-valuenow'),
          val: document.querySelector('#ag-effort-pill .ag-effort-value')?.textContent?.trim(),
        })""")
        check("DOM fallback without Fiber reads Hydrogen Extra as 4 tiers at index 3 (极高)",
              dom_fallback["max"] == "3" and dom_fallback["now"] == "3" and dom_fallback["val"] == "极高",
              dom_fallback)

        # 8b. Without Fiber and with menu closed, switching effort MUST NOT click model trigger
        page.evaluate("""() => {
          window.__triggerClickCount = 0;
          const trigger = document.querySelector('[data-testid="model-selector-trigger"]');
          trigger.addEventListener('click', () => { window.__triggerClickCount += 1; });
        }""")
        page.locator("#ag-effort-pill .ag-effort-track").focus()
        page.keyboard.press("ArrowLeft")
        page.wait_for_timeout(150)
        no_popup_state = page.evaluate("""() => ({
          triggerClicks: window.__triggerClickCount,
          toastText: document.getElementById('ag-ui-toast')?.textContent || '',
          cloaked: document.documentElement.classList.contains('ag-cloak-model-menu'),
        })""")
        check("Fiber-unavailable switch never clicks trigger to pop menu and shows manual guidance toast",
              no_popup_state["triggerClicks"] == 0
              and not no_popup_state["cloaked"]
              and "手动" in no_popup_state["toastText"],
              no_popup_state)

        # 9. Hot-upgrade clean disposal
        page.evaluate("() => window.__agUiDispose?.()")
        disposed = page.evaluate("""() => ({
          pillExists: !!document.getElementById('ag-effort-pill'),
          version: window.__agExtendedUiVersion,
        })""")
        check("__agUiDispose cleanly removes #ag-effort-pill and clears version",
              not disposed["pillExists"] and disposed["version"] is None,
              disposed)

        browser.close()

    failed = [r for r in results if not r["ok"]]
    print(json.dumps({
        "suite": "effort-slider",
        "total": len(results),
        "passed": len(results) - len(failed),
        "failed": len(failed),
        "failures": failed,
    }, ensure_ascii=False))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
