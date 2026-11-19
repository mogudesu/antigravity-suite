#!/usr/bin/env python3
"""默认 isolated 无头轨 + 工具注册回归 —— browser-bridge。

验证三件事：
  1. 不传 mode 的普通任务落在 isolated + headless:true，全程不新开可见窗口。
  2. browser_status 等结果带 modeSource（default / explicit-argument / session / tool-forced）
     与 defaultMode，能直接看出这次调用为什么走了某条轨。
  3. tools/list 的每个工具都有完整的 inputSchema（不是 null），
     mode / headless / sessionId 参数真的到得了模型手里。

隔离：临时 AG_BRIDGE_PORT + 临时 AG_BRIDGE_PROFILE_DIR，绝不碰用户的 8767 桥接
和 ~/.gemini/memory/browser-bridge/isolated-profile。

用法：python scripts/isolated-mode-e2e.py
"""
import ctypes
import json
import os
import pathlib
import shutil
import socket
import subprocess
import sys
import tempfile
import time

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = pathlib.Path(__file__).resolve().parent.parent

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


def free_port():
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def visible_windows():
    """当前可见且有标题的顶层窗口列表（仅 Windows）。"""
    if sys.platform != "win32":
        return []
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    titles = []

    @ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)
    def enum_proc(hwnd, lparam):
        if user32.IsWindowVisible(hwnd):
            n = user32.GetWindowTextLengthW(hwnd)
            if n:
                buf = ctypes.create_unicode_buffer(n + 1)
                user32.GetWindowTextW(hwnd, buf, n + 1)
                if buf.value.strip():
                    titles.append(buf.value.strip())
        return True

    user32.EnumWindows(enum_proc, 0)
    return titles


class Mcp:
    def __init__(self, port, env):
        self.proc = subprocess.Popen(
            ["node", "mcp-server/server.js"],
            cwd=str(ROOT),
            env=env,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, bufsize=1, encoding="utf-8", errors="replace",
        )
        self.id = 0

    def _send(self, obj):
        self.proc.stdin.write(json.dumps(obj) + "\n")
        self.proc.stdin.flush()

    def call(self, method, params=None, timeout=60):
        self.id += 1
        self._send({"jsonrpc": "2.0", "id": self.id, "method": method, "params": params or {}})
        started = time.time()
        while time.time() - started < timeout:
            line = self.proc.stdout.readline()
            if not line:
                break
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except Exception:
                continue
            if msg.get("id") == self.id:
                return msg
        raise TimeoutError(method + " 超时")

    def notify(self, method, params=None):
        self._send({"jsonrpc": "2.0", "method": method, "params": params or {}})


def text_of(res):
    r = (res or {}).get("result") or {}
    return "\n".join(c.get("text", "") for c in r.get("content", []) if c.get("type") == "text")


def data_of(res):
    try:
        return json.loads(text_of(res))
    except Exception:
        return {}


def main():
    tmp = pathlib.Path(tempfile.mkdtemp(prefix="ag-isolated-"))
    port = free_port()
    env = dict(os.environ)
    env.update({
        "AG_BRIDGE_PORT": str(port),
        "AG_BRIDGE_PROFILE_DIR": str(tmp / "isolated-profile"),
        "AG_BRIDGE_AUDIT_DIR": str(tmp / "memory"),
    })
    env.pop("ANTIGRAVITY_BROWSER_MODE", None)
    env.pop("AG_BRIDGE_MODE", None)

    print(f"  · tmp={tmp} port={port}")
    mcp = Mcp(port, env)
    init = mcp.call("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                   "clientInfo": {"name": "isolated-verify", "version": "1"}})
    check("MCP handshake", (init.get("result") or {}).get("serverInfo", {}).get("name") == "antigravity-browser-bridge")
    mcp.notify("notifications/initialized", {})

    section("工具注册：inputSchema 必须完整")
    tools = (mcp.call("tools/list") or {}).get("result", {}).get("tools", [])
    check("tools/list 返回全部工具", len(tools) >= 23, len(tools))
    bad = [t["name"] for t in tools if not isinstance(t.get("inputSchema"), dict)
           or t["inputSchema"].get("type") != "object" or not isinstance(t["inputSchema"].get("properties"), dict)]
    check("没有 parameters/inputSchema 为空的工具", not bad, bad)
    prop = {t["name"]: set((t.get("inputSchema") or {}).get("properties", {}).keys()) for t in tools}
    check("browser_launch 暴露 mode/headless/sessionId", {"mode", "headless", "sessionId"} <= prop.get("browser_launch", set()), prop.get("browser_launch"))
    check("browser_status 暴露 mode/sessionId", {"mode", "sessionId"} <= prop.get("browser_status", set()), prop.get("browser_status"))
    check("browser_open 暴露 mode/sessionId", {"mode", "sessionId"} <= prop.get("browser_open", set()), prop.get("browser_open"))

    section("默认任务 = isolated 无头，不新开可见窗口")
    before_windows = visible_windows()
    launch = data_of(mcp.call("tools/call", {"name": "browser_launch",
                                             "arguments": {"dryRun": True, "headless": True}}))
    check("dryRun 默认 headless=true", launch.get("headless") is True, json.dumps(launch, ensure_ascii=False)[:200])
    check("dryRun 不改会话模式", launch.get("mode") == "isolated", json.dumps(launch, ensure_ascii=False)[:200])

    st0 = data_of(mcp.call("tools/call", {"name": "browser_status", "arguments": {}}))
    check("browser_status 默认 isolated", st0.get("mode") == "isolated", json.dumps(st0, ensure_ascii=False)[:240])
    check("browser_status 默认 headless=true", st0.get("headless") is True, st0.get("headless"))
    check("modeSource == default", st0.get("modeSource") == "default", st0.get("modeSource"))
    check("defaultMode == isolated", st0.get("defaultMode") == "isolated", st0.get("defaultMode"))

    opened = data_of(mcp.call("tools/call", {"name": "browser_open", "arguments": {"url": "about:blank"}}))
    check("browser_open 走 isolated", opened.get("ok") is True and opened.get("mode") == "isolated", json.dumps(opened, ensure_ascii=False)[:240])
    check("browser_open 结果带 modeSource=default", opened.get("modeSource") == "default", opened.get("modeSource"))

    shot = mcp.call("tools/call", {"name": "browser_screenshot", "arguments": {"format": "png"}}, timeout=90)
    content = (shot.get("result") or {}).get("content", [])
    img = next((c for c in content if c.get("type") == "image"), None)
    check("无头截图返回图片", img is not None and img.get("mimeType") == "image/png", json.dumps(content)[:120])
    if img:
        import base64
        raw = base64.b64decode(img["data"])
        check("截图是合法 PNG", raw[:8] == b"\x89PNG\r\n\x1a\n", raw[:8].hex())

    time.sleep(0.6)
    after_windows = visible_windows()
    new_windows = [w for w in after_windows if w not in before_windows]
    check("全程没有新开可见窗口", not new_windows, new_windows)

    section("显式 mode=isolated 记录为 explicit-argument")
    st1 = data_of(mcp.call("tools/call", {"name": "browser_status", "arguments": {"mode": "isolated"}}))
    check("显式 mode 仍走 isolated", st1.get("mode") == "isolated", st1.get("mode"))
    check("modeSource == explicit-argument", st1.get("modeSource") == "explicit-argument", st1.get("modeSource"))

    section("录制类工具固定 extension 轨")
    rl = data_of(mcp.call("tools/call", {"name": "browser_record_list", "arguments": {}}))
    check("browser_record_list 标为 extension", rl.get("mode") == "extension", rl.get("mode"))
    check("modeSource == tool-forced", rl.get("modeSource") == "tool-forced", rl.get("modeSource"))

    mcp.proc.stdin.close()
    try:
        mcp.proc.wait(timeout=20)
    except Exception:
        mcp.proc.kill()
    time.sleep(0.5)
    shutil.rmtree(tmp, ignore_errors=True)

    print(f"\nRESULT: {passed} passed / {failed} failed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
