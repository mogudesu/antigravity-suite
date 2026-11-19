#!/usr/bin/env python3
"""受控指针回归 —— 覆盖「取标签即居中 / 常驻 / 读取改指针」三类回归。

不加载扩展、不碰用户浏览器：把 cursor-page.js / page-actions.js 注入临时
Chromium 页面，按真实调用顺序验证指针行为，并做一遍 background.js 的源码级断言
（取标签函数里不能再有居中/常驻调用）。

用法：python scripts/pointer-regression.py
"""
import pathlib
import re
import sys
import time

from playwright.sync_api import sync_playwright

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = pathlib.Path(__file__).resolve().parent.parent
CURSOR_SRC = (ROOT / "extension" / "cursor-page.js").read_text(encoding="utf-8")
PA_SRC = (ROOT / "extension" / "page-actions.js").read_text(encoding="utf-8")
BG_SRC = (ROOT / "extension" / "background.js").read_text(encoding="utf-8")
FIXTURE = (ROOT / "scripts" / "fixture.html").resolve()

passed = 0
failed = 0


def check(name, cond, detail=""):
    global passed, failed
    if cond:
        passed += 1
        print("  OK   " + name)
    else:
        failed += 1
        print("  FAIL " + name + (("  -- " + str(detail)) if detail else ""))


def section(title):
    print("\n" + title)


def state(page):
    return page.evaluate("__AGBB_CURSOR.state()")


def host_count(page):
    return page.evaluate("document.querySelectorAll('#agbb-control-cursor-host').length")


def inject(page):
    page.add_script_tag(content=CURSOR_SRC)
    page.add_script_tag(content=PA_SRC)


def source_checks():
    section("source: 取标签不再重置指针，也不再常驻")
    check("background.js 不再调用 cursorCenter", "cursorCenter" not in BG_SRC)
    check("background.js 不再有 showCursorCenter", "showCursorCenter" not in BG_SRC)
    check("page-actions.js 不再导出 cursorCenter", "cursorCenter" not in PA_SRC)
    check(
        "getControlTab 不移动指针",
        not re.search(r"async function getControlTab[\s\S]{0,200}showCursor", BG_SRC),
        re.search(r"async function getControlTab[\s\S]{0,200}", BG_SRC).group(0) if re.search(r"async function getControlTab[\s\S]{0,200}", BG_SRC) else "",
    )
    check(
        "showCursor 不再强制 persistent",
        not re.search(r"cursorPoint\",\s*Object\.assign\(\{\},\s*args,\s*\{\s*persistent:\s*true\s*\}", BG_SRC),
    )
    check("指针默认 3 秒淡出", "var HIDE_MS = 3000;" in CURSOR_SRC)
    check("租约归属校验存在", "window-moved" in BG_SRC and "missing-window-record" in BG_SRC)


def main():
    source_checks()

    with sync_playwright() as p:
        browser = p.chromium.launch(args=["--no-sandbox"])
        ctx = browser.new_context(viewport={"width": 1000, "height": 640})

        section("read-only 动作不改指针位置")
        page = ctx.new_page()
        page.goto(FIXTURE.as_uri())
        inject(page)
        click_point = {"x": 861, "y": 486}
        page.evaluate(f"__AGBB_CURSOR.show({click_point['x']}, {click_point['y']}, 'click')")
        time.sleep(0.2)
        moved = state(page)
        check("点击落在非中央动作点", moved.get("x") == click_point["x"] and moved.get("y") == click_point["y"], moved)

        # 真实流程：点击 → 截图 → 快照 → 读取 → 等待，都不应该把指针拉回中央
        page.screenshot(path=str(ROOT / "scripts" / "pointer-regression.png"))
        page.evaluate("__AG_PA.snapshot({compact: true})")
        page.evaluate("__AG_PA.getText({selector: '#username'})")
        page.evaluate("__AG_PA.extractData({selector: '#username'})")
        page.evaluate("__AG_PA.waitFor({text: '用户名', timeoutMs: 400})")
        page.evaluate("__AG_PA.info()")
        after_reads = state(page)
        check(
            "截图/快照/读取/等待后指针仍在动作点",
            after_reads.get("x") == click_point["x"] and after_reads.get("y") == click_point["y"],
            after_reads,
        )
        check("指针没被拉到视口中央", abs(after_reads.get("x") or 0 - 500) > 100 or abs(after_reads.get("y") or 0 - 290) > 60, after_reads)

        section("动作反馈默认 3 秒淡出")
        time.sleep(3.1)
        faded = state(page)
        check("3 秒后指针已隐藏", faded.get("visible") is False or faded.get("x") is None, faded)
        check("淡出后宿主被移除", host_count(page) == 0, host_count(page))
        page.evaluate("__AG_PA.snapshot({compact: true})")
        check("淡出后读取不会重建指针", host_count(page) == 0, host_count(page))

        section("无明确坐标：沿用上次位置；无历史则隐藏")
        page.evaluate("__AG_PA.cursorPoint({x: 300, y: 200, action: 'click'})")
        time.sleep(0.1)
        keep = page.evaluate("__AG_PA.cursorPoint({action: 'scroll'})")
        stay = state(page)
        check("无坐标动作沿用上次位置", keep.get("visible") is True and stay.get("x") == 300 and stay.get("y") == 200, (keep, stay))
        page.evaluate("__AG_PA.scrollJs({deltaY: 400})")
        scroll_state = state(page)
        check("整页滚动继承上次位置（不画中央）", scroll_state.get("x") == 300 and scroll_state.get("y") == 200, scroll_state)
        page.evaluate("__AGBB_CURSOR.hide()")
        fresh = page.evaluate("__AG_PA.cursorPoint({action: 'scroll'})")
        check("没有历史位置时保持隐藏", fresh.get("visible") is False and host_count(page) == 0, fresh)

        section("导航后不显示中央占位指针")
        page.reload()
        inject(page)
        check("导航后页面无指针", host_count(page) == 0, host_count(page))
        nav_read = page.evaluate("__AG_PA.info()")
        check("导航后读取仍无指针", host_count(page) == 0, nav_read)

        section("重复注入只保留一个实例")
        inject(page)
        page.evaluate("__AG_PA.cursorPoint({x: 120, y: 90, action: 'click'})")
        time.sleep(0.1)
        check("重复注入后只有一个指针宿主", host_count(page) == 1, host_count(page))

        section("页面缩放后定位仍跟随目标")
        page.set_viewport_size({"width": 520, "height": 360})
        page.goto(FIXTURE.as_uri())
        inject(page)
        located = page.evaluate("__AG_PA.locate({selector: '#submit'})")
        time.sleep(0.2)
        zoom_state = state(page)
        check("缩放后能定位目标", located.get("ok") is True, located)
        check(
            "缩放后指针等于目标坐标",
            zoom_state.get("x") is not None and abs(zoom_state["x"] - located["x"]) < 2 and abs(zoom_state["y"] - located["y"]) < 2,
            (zoom_state, located),
        )

        section("断开清理")
        page.evaluate("__AG_PA.cursorHide()")
        time.sleep(0.1)
        check("cursorHide 清掉宿主", host_count(page) == 0, host_count(page))
        check("cursorHide 后状态为不可见", state(page).get("visible") is False, state(page))

        browser.close()

    print(f"\nRESULT: {passed} passed / {failed} failed")
    raise SystemExit(1 if failed else 0)


if __name__ == "__main__":
    main()
