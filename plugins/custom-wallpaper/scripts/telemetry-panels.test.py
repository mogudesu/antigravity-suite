#!/usr/bin/env python3
"""Browser integration tests for real trajectory data and context-cache controls."""
import json
import os
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright

sys.stdout.reconfigure(encoding="utf-8")
HERE = Path(__file__).resolve().parent
results = []


def check(name, ok, detail=""):
    results.append({"name": name, "ok": bool(ok), "detail": str(detail)[:1200]})
    print(("PASS  " if ok else "FAIL  ") + name + (("  -> " + str(detail)[:600]) if detail and not ok else ""))


def launch_options():
    root = Path(os.environ.get("USERPROFILE", "")) / ".office-raccoon" / "agent" / "browsers"
    candidates = [os.environ.get("AG_TEST_CHROMIUM", "")]
    candidates += [str(p) for p in sorted(root.glob("chromium_headless_shell-*/chrome-headless-shell-win64/chrome-headless-shell.exe"), reverse=True)]
    executable = next((p for p in candidates if p and Path(p).is_file()), None)
    return {"headless": True, **({"executable_path": executable} if executable else {})}


FIXTURE = """<!doctype html><html><body style="height:100vh;margin:0">
<div id="home-stage" style="height:100%"><div id="welcome-hero">Welcome</div><div id="antigravity.agentSidePanelInputBox"><div contenteditable="true">New conversation</div></div></div>
</body></html>"""
TRAJECTORY = {
    "ok": True, "available": True, "source": "brain_dir", "range": "30d",
    "summary": {"totalTrajectories": 2, "activeCount": 1, "totalTokens": 6200,
                "totalMessages": 8, "topModel": "gemini-4-hydrogen-tiered-high",
                "dailyBuckets": [{"date": "2026-11-22", "count": 4, "tokens": 4200}],
                "heatmapBuckets": [{"date": "2026-11-27", "count": 4, "tokens": 4200}, {"date": "2026-11-20", "count": 3, "tokens": 2000}],
                "activeStreakDays": 3, "peakHour": 14},
    "trajectories": [
        {"id": "11111111-1111-4111-8111-111111111111", "title": "<真实轨迹>", "status": "active",
         "updatedAt": "2026-11-22T10:00:00Z", "stepCount": 4, "tokens": 4200, "model": "gemini-4-hydrogen-tiered-high", "hasTask": True},
        {"id": "22222222-2222-4222-8222-222222222222", "title": "已完成轨迹", "status": "completed",
         "updatedAt": "2026-11-21T10:00:00Z", "stepCount": 3, "tokens": 2000, "model": "claude-opus-5-5", "hasTask": False},
    ],
}
TRAJECTORY_7D = {
    "ok": True, "available": True, "source": "brain_dir", "range": "7d",
    "summary": {"totalTrajectories": 5, "activeCount": 2, "totalTokens": 18400,
                "totalMessages": 21, "topModel": "claude-opus-5-5",
                "dailyBuckets": [{"date": "2026-11-27", "count": 5, "tokens": 18400}],
                "heatmapBuckets": [{"date": "2026-11-27", "count": 5, "tokens": 18400}],
                "activeStreakDays": 5, "peakHour": 19},
    "trajectories": TRAJECTORY["trajectories"],
}


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(**launch_options())
        page = browser.new_page(viewport={"width": 1200, "height": 900})
        errors = []
        native_calls = []
        compact_calls = []
        traj_urls = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.route("**/api/telemetry/trajectories?*", lambda route: (traj_urls.append(route.request.url), route.fulfill(status=200, content_type="application/json", body=json.dumps(TRAJECTORY_7D if "range=7d" in route.request.url else TRAJECTORY)))[1])
        page.route("**/api/telemetry/compact", lambda route: (compact_calls.append(1), route.fulfill(status=200, content_type="application/json", body=json.dumps({"ok": True, "cleared": {"bytesFreed": 2048}, "timestamp": "2026-11-23T00:00:00Z"})))[1])
        page.add_init_script("window.__AG_STARLIGHT_TOKEN__='test-token'; window.__APP_CONFIG__={csrfToken:'test-csrf'}; window.__nativeRequests = []; const nativeFetch = window.fetch.bind(window); window.fetch = async (url, options) => { if (String(url).includes('/CompactCascade')) { window.__nativeRequests.push(String(url)); if (window.__nativeAvailable === false) return new Response('not implemented', {status:404}); const payload = new TextEncoder().encode(JSON.stringify({ok:true})); const frame = new Uint8Array(payload.length + 5); new DataView(frame.buffer).setUint32(1, payload.length); frame.set(payload, 5); return new Response(frame, {status:200, headers:{'Content-Type':'application/grpc-web+json'}}); } return nativeFetch(url, options); }; window.__nativeAvailable = true;")
        page.route("http://starlight.test/**", lambda route: route.fulfill(status=200, content_type="text/html", body=FIXTURE))
        page.goto("http://starlight.test/")
        page.add_script_tag(content=(HERE / "telemetry-panels.js").read_text(encoding="utf-8"))
        page.wait_for_function("window.__agTelemetry?.trajectoryState().loaded === true")
        page.wait_for_timeout(320)
        state = page.evaluate("""() => {
          const panel = document.querySelector('#ag-trajectories-panel');
          const input = document.getElementById('antigravity.agentSidePanelInputBox');
          const stage = document.getElementById('home-stage');
          const topModelEl = panel?.querySelector('[data-traj-top-model]');
          const inactiveRangeBtn = panel?.querySelector('.ag-traj-range button:not(.is-active)');
          const indicator = panel?.querySelector('.ag-traj-range-indicator');
          const tray = panel?.querySelector('.ag-traj-heatmap-tray');
          const monthLabels = [...(panel?.querySelectorAll('.ag-hm-month-label') || [])].map(el => el.textContent.trim()).filter(Boolean);
          const weekdayLabels = [...(panel?.querySelectorAll('.ag-hm-weekdays span') || [])].map(el => el.textContent.trim()).filter(Boolean);
          const todayCell = panel?.querySelector('.ag-hm-cell[data-today="true"]');
          const activeCell = panel?.querySelector('.ag-hm-cell[data-level="4"], .ag-hm-cell[data-level="3"], .ag-hm-cell[data-level="2"], .ag-hm-cell[data-level="1"]');
          return {
            panel: !!panel,
            beforeInput: !!(panel && input && panel.nextElementSibling === input),
            stageActive: !!stage?.classList.contains('ag-home-stage-active'),
            tray: !!tray,
            cells: panel?.querySelectorAll('.ag-hm-cell').length || 0,
            cellWidth: todayCell ? Math.round(todayCell.getBoundingClientRect().width) : 0,
            activeBgImg: activeCell ? getComputedStyle(activeCell).backgroundImage : '',
            todayCells: panel?.querySelectorAll('.ag-hm-cell[data-today="true"]').length || 0,
            todayOutline: todayCell ? getComputedStyle(todayCell).outlineColor : '',
            monthLabels,
            weekdayLabels,
            totalTokens: panel?.querySelector('[data-traj-total-tokens]')?.textContent?.trim(),
            totalCount: panel?.querySelector('[data-traj-total-count]')?.textContent?.trim(),
            totalMessages: panel?.querySelector('[data-traj-total-messages]')?.textContent?.trim(),
            streak: panel?.querySelector('[data-traj-streak]')?.textContent?.trim(),
            topModel: topModelEl?.textContent?.trim(),
            topModelTitle: topModelEl?.getAttribute('title') || '',
            peakHour: panel?.querySelector('[data-traj-peak-hour]')?.textContent?.trim(),
            inactiveRangeColor: inactiveRangeBtn ? getComputedStyle(inactiveRangeBtn).color : '',
            indicatorTransform: indicator ? indicator.style.transform : '',
            indicatorWidth: indicator ? indicator.style.width : '',
            fmtClaude: window.__agTelemetry.formatModelName('claude-opus-5-5'),
            fmtHydro: window.__agTelemetry.formatModelName('gemini-4-hydrogen-tiered-high'),
            panelText: panel?.innerText || '',
            source: window.__agTelemetry.trajectoryState().data.source,
          };
        }""")
        check("default view mounts 210-cell 30-week flat stardust heatmap tray (<=12px tiles, no bevel gradient), rulers, gold today cell & real metrics",
              state["panel"] and state["beforeInput"] and state["stageActive"] and state["tray"]
              and state["cells"] == 210 and 10 <= state["cellWidth"] <= 12
              and state["activeBgImg"] == "none"
              and state["todayCells"] == 1
              and "246, 216, 147" in state["todayOutline"]
              and len(state["monthLabels"]) >= 5 and state["weekdayLabels"] == ["一", "三", "五"]
              and state["totalTokens"] == "6.2K" and state["totalCount"] == "2"
              and state["totalMessages"] == "8" and state["streak"] == "3 天"
              and state["topModel"] == "Gemini 4 Hydrogen (High)"
              and state["topModelTitle"] == "gemini-4-hydrogen-tiered-high"
              and state["fmtClaude"] == "Claude Opus 5.5"
              and state["fmtHydro"] == "Gemini 4 Hydrogen (High)"
              and state["inactiveRangeColor"] == "rgb(196, 191, 224)"
              and ("translate3d(" in state["indicatorTransform"] or "translateX(" in state["indicatorTransform"]) and state["indicatorWidth"] not in ("", "0px")
              and state["peakHour"] == "14:00"
              and "本书" not in state["panelText"] and state["source"] == "brain_dir", state)

        # Switching time range slides pill without rebuilding header, rolls summary numbers smoothly, and never re-triggers home entrance
        page.wait_for_timeout(420)
        head_before = page.evaluate("() => { window.__agTestHeadRef = document.querySelector('#ag-trajectories-panel .ag-traj-head'); return document.querySelector('.ag-traj-range-indicator')?.style.transform || ''; }")
        page.click('#ag-trajectories-panel [data-traj-range="7d"]')
        page.wait_for_timeout(340)
        range_state = page.evaluate("""() => ({
          sameHead: document.querySelector('#ag-trajectories-panel .ag-traj-head') === window.__agTestHeadRef,
          indicatorTransform: document.querySelector('.ag-traj-range-indicator')?.style.transform || '',
          totalTokens: document.querySelector('[data-traj-total-tokens]')?.textContent?.trim(),
          totalCount: document.querySelector('[data-traj-total-count]')?.textContent?.trim(),
          totalMessages: document.querySelector('[data-traj-total-messages]')?.textContent?.trim(),
          topModel: document.querySelector('[data-traj-top-model]')?.textContent?.trim(),
          reEntered: document.getElementById('home-stage')?.classList.contains('ag-home-entering') || false,
        })""")
        check("switching range keeps header DOM, slides range indicator, rolls counters & avoids re-entering home stage",
              range_state["sameHead"]
              and range_state["indicatorTransform"] != head_before
              and range_state["totalTokens"] == "18.4K"
              and range_state["totalCount"] == "5"
              and range_state["totalMessages"] == "21"
              and range_state["topModel"] == "Claude Opus 5.5"
              and not range_state["reEntered"],
              {"before": head_before, **range_state})

        # Toggle to list view and verify real escaped trajectory titles
        page.click("[data-traj-view-toggle]")
        page.wait_for_timeout(60)
        list_state = page.evaluate("""() => ({
          rows: document.querySelectorAll('[data-traj-id]').length,
          title: document.querySelector('.ag-traj-name')?.textContent,
          markup: document.querySelector('.ag-traj-name')?.innerHTML,
        })""")
        check("list view toggle shows real trajectories and escaped markup",
              list_state["rows"] == 2 and list_state["title"] == "<真实轨迹>" and list_state["markup"] == "&lt;真实轨迹&gt;",
              list_state)

        # Refresh button must pass force=1 to bypass backend 20s cache
        page.click("[data-traj-refresh]")
        page.wait_for_timeout(80)
        check("refresh icon passes force=1 query parameter",
              any("force=1" in u for u in traj_urls), traj_urls)

        page.evaluate("history.pushState({}, '', '/c/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')")
        page.wait_for_function("document.querySelector('#ag-telemetry-bar [data-tele-panel=context]') !== null")
        check("conversation view removes default-only trajectory panel and clears home stage class",
              page.locator("#ag-trajectories-panel").count() == 0
              and page.evaluate("document.getElementById('home-stage')?.classList.contains('ag-home-stage-active')") is False)
        page.evaluate("window.__agTelemetry.openPanel('context')")
        page.wait_for_timeout(100)
        check("context popover exposes immediate Compact cache button", page.locator("[data-ag-compact-cache]").count() == 1)
        if page.locator("[data-ag-compact-cache]").count():
            page.locator("[data-ag-compact-cache]").click()
            page.wait_for_function("window.__agTelemetry.compactionState().feedback?.kind === 'success'")
            native_calls = page.evaluate("window.__nativeRequests")
            feedback = page.locator(".ag-compact-feedback").inner_text()
            check("native CompactCascade is preferred and success feedback is visible",
                  len(native_calls) == 1 and not compact_calls and "原生" in feedback, {"native": len(native_calls), "fallback": len(compact_calls), "feedback": feedback})
        page.evaluate("window.__nativeAvailable = false")
        page.evaluate("window.__agTelemetry.compactCache().then(r => window.__testFallback = r)")
        page.wait_for_function("window.__testFallback !== undefined")
        feedback = page.evaluate("window.__agTelemetry.compactionState().feedback")
        check("unavailable native API falls back to local cleanup with explicit non-native feedback",
              len(compact_calls) == 1 and feedback.get("kind") == "success" and "未压缩模型上下文" in feedback.get("message", ""), feedback)
        # Explicit empty/error and retry states must never invent fallback data.
        page.evaluate("history.pushState({}, '', '/')")
        empty = dict(TRAJECTORY, available=False, summary={}, trajectories=[])
        page.unroute("**/api/telemetry/trajectories?*")
        page.route("**/api/telemetry/trajectories?*", lambda route: route.fulfill(status=200, content_type="application/json", body=json.dumps(empty)))
        page.evaluate("window.__agTelemetry.refreshTrajectories()")
        page.wait_for_function("window.__agTelemetry.trajectoryState().data?.available === false")
        unavailable = page.locator("#ag-trajectories-panel .ag-traj-empty").inner_text()
        check("unavailable local data shows honest empty state, no fabricated trajectories",
              page.locator("[data-traj-id]").count() == 0 and "不展示模拟数据" in unavailable, unavailable)
        page.unroute("**/api/telemetry/trajectories?*")
        page.route("**/api/telemetry/trajectories?*", lambda route: route.abort())
        page.evaluate("window.__agTelemetry.refreshTrajectories()")
        page.wait_for_function("window.__agTelemetry.trajectoryState().error.length > 0")
        check("failed trajectory fetch shows retryable error without stale rows",
              page.locator("[data-traj-id]").count() == 0 and "可点击刷新重试" in page.locator("#ag-trajectories-panel .ag-traj-empty").inner_text())
        page.evaluate("window.__agTelemetryDispose()")
        check("dispose removes trajectory panel, home stage class, and permits clean reinstallation",
              page.locator("#ag-trajectories-panel").count() == 0
              and page.evaluate("document.getElementById('home-stage')?.classList.contains('ag-home-stage-active')") is False
              and page.evaluate("typeof window.__agTelemetry") == "undefined"
              and page.evaluate("window.__agTelemetryPanelsInstalled") is None)
        check("no uncaught runtime errors in trajectory and compact-cache flows", not errors, errors)
        browser.close()
    failed = [r for r in results if not r["ok"]]
    print(json.dumps({"suite": "telemetry-panels", "total": len(results), "passed": len(results) - len(failed), "failed": len(failed), "failures": failed}, ensure_ascii=False))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
