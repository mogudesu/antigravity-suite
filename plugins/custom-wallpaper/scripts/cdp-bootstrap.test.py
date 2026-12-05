#!/usr/bin/env python3
"""Tests for Starlight Wallpaper cdp-bootstrap.js and server.py Origin/CSP & CDP routes."""

import base64
import http.client
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
from http.server import ThreadingHTTPServer
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")

HERE = Path(__file__).resolve().parent
PLUGIN_ROOT = HERE.parent
SERVER_PY = PLUGIN_ROOT / "sidecars" / "wallpaper_panel" / "server.py"
BOOTSTRAP_JS = HERE / "cdp-bootstrap.js"

ALLOWED_STATES = {"ready", "no-page", "stale-port", "not-running", "cdp-disabled-by-host"}
results = []


def check(name, ok, detail=""):
    results.append({"name": name, "ok": bool(ok), "detail": str(detail)[:320]})
    print(("PASS  " if ok else "FAIL  ") + name + (("  -> " + str(detail)[:240]) if detail and not ok else ""))


def load_server_module():
    spec = importlib.util.spec_from_file_location("starlight_sidecar_server_cdp", str(SERVER_PY))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def node_exe():
    candidate = Path(r"C:\Program Files\nodejs\node.exe")
    if candidate.is_file():
        return str(candidate)
    return shutil.which("node") or "node"


def run_node_json(args, timeout=20):
    proc = subprocess.run(
        [node_exe(), *args],
        cwd=str(PLUGIN_ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    stdout = (proc.stdout or "").strip()
    return proc.returncode, json.loads(stdout) if stdout else {}, proc.stderr


def http_req(port, method, path, headers=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
    try:
        conn.request(method, path, headers=dict(headers or {}))
        resp = conn.getresponse()
        data = resp.read()
        return resp.status, {k.lower(): v for k, v in resp.getheaders()}, data
    finally:
        conn.close()


def create_shortcut(lnk_path, target_path, args=""):
    ps = "\n".join([
        "$ProgressPreference = 'SilentlyContinue'",
        "$shell = New-Object -ComObject WScript.Shell",
        "$sc = $shell.CreateShortcut($env:TEST_LNK)",
        "$sc.TargetPath = $env:TEST_TARGET",
        "$sc.Arguments = $env:TEST_ARGS",
        "$sc.Save()",
    ])
    encoded = base64.b64encode(ps.encode("utf-16le")).decode("ascii")
    env = dict(os.environ)
    env["TEST_LNK"] = str(lnk_path)
    env["TEST_TARGET"] = str(target_path)
    env["TEST_ARGS"] = str(args)
    subprocess.run(
        ["powershell", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", encoded],
        check=True,
        capture_output=True,
        env=env,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )


def read_shortcut_args(lnk_path):
    ps = "\n".join([
        "$ProgressPreference = 'SilentlyContinue'",
        "$shell = New-Object -ComObject WScript.Shell",
        "$sc = $shell.CreateShortcut($env:TEST_LNK)",
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
        "[Console]::Out.Write([string]$sc.Arguments)",
    ])
    encoded = base64.b64encode(ps.encode("utf-16le")).decode("ascii")
    env = dict(os.environ)
    env["TEST_LNK"] = str(lnk_path)
    proc = subprocess.run(
        ["powershell", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", encoded],
        check=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    return proc.stdout.strip()


def validate_shortcut_item(item):
    return (
        isinstance(item, dict)
        and isinstance(item.get("path"), str)
        and isinstance(item.get("exists"), bool)
        and isinstance(item.get("target"), str)
        and isinstance(item.get("arguments"), str)
        and isinstance(item.get("managed"), bool)
        and isinstance(item.get("hasCdpFlag"), bool)
    )


def main():
    srv_mod = load_server_module()

    # 1. Static regex tests on LOOPBACK_ORIGIN_RE
    allowed_origins = [
        "plugin://antigravity-custom-wallpaper--wallpaper_panel-53744",
        "plugin://my_plugin.v1-abc",
        "https://127.0.0.1:52252",
        "http://127.0.0.1:39290",
        "https://localhost:8443",
        "http://localhost",
    ]
    rejected_origins = [
        "https://evil.com",
        "http://evil.com:39290",
        "http://127.0.0.1.evil.com",
        "plugin://evil/path",
        "plugin://evil:123",
        "plugin://",
        "javascript:alert(1)",
        "file:///C:/test.html",
    ]
    for origin in allowed_origins:
        check(
            f"LOOPBACK_ORIGIN_RE allows {origin}",
            bool(srv_mod.LOOPBACK_ORIGIN_RE.match(origin)),
        )
    for origin in rejected_origins:
        check(
            f"LOOPBACK_ORIGIN_RE rejects {origin}",
            not bool(srv_mod.LOOPBACK_ORIGIN_RE.match(origin)),
        )

    # 2. Live ephemeral HTTP handler verification for Origin / CSP / X-Starlight-Token / /api/cdp/status
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), srv_mod.WallpaperHandler)
    httpd.daemon_threads = True
    port = httpd.server_address[1]
    srv_mod.RUNTIME_PORT[0] = port
    token = srv_mod.SIDECAR_TOKEN
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()

    try:
        plugin_origin = "plugin://antigravity-custom-wallpaper--wallpaper_panel-53744"
        s_ui, h_ui, body_ui = http_req(port, "GET", "/ui.html", headers={"Origin": plugin_origin})
        csp_ui = h_ui.get("content-security-policy", "")
        check(
            "GET /ui.html allows plugin:// Origin, injects token, and sets frame-ancestors plugin://*",
            s_ui == 200
            and h_ui.get("access-control-allow-origin") == plugin_origin
            and "frame-ancestors" in csp_ui
            and "plugin://*" in csp_ui
            and b"__AG_STARLIGHT_TOKEN__" in body_ui,
            f"status={s_ui} acao={h_ui.get('access-control-allow-origin')} csp={csp_ui}",
        )

        s_health_ok, h_health_ok, _ = http_req(port, "GET", "/api/health", headers={"Origin": "https://127.0.0.1:52252"})
        check(
            "GET /api/health echoes https://127.0.0.1:52252 Origin",
            s_health_ok == 200 and h_health_ok.get("access-control-allow-origin") == "https://127.0.0.1:52252",
            f"status={s_health_ok}",
        )

        s_evil_https, _, _ = http_req(port, "GET", "/api/health", headers={"Origin": "https://evil.com"})
        check("GET /api/health rejects https://evil.com with 403", s_evil_https == 403, f"status={s_evil_https}")

        s_evil_plugin, _, _ = http_req(port, "GET", "/api/health", headers={"Origin": "plugin://evil/path"})
        check("GET /api/health rejects plugin://evil/path with 403", s_evil_plugin == 403, f"status={s_evil_plugin}")

        s_opt, h_opt, _ = http_req(port, "OPTIONS", "/api/cdp/status", headers={"Origin": plugin_origin})
        check(
            "OPTIONS /api/cdp/status allows X-Starlight-Token in CORS headers",
            s_opt == 204
            and h_opt.get("access-control-allow-origin") == plugin_origin
            and "x-starlight-token" in h_opt.get("access-control-allow-headers", "").lower(),
            f"status={s_opt} allow-headers={h_opt.get('access-control-allow-headers')}",
        )

        s_unauth, _, _ = http_req(port, "GET", "/api/cdp/status", headers={"Origin": plugin_origin})
        check("GET /api/cdp/status without X-Starlight-Token returns 403", s_unauth == 403, f"status={s_unauth}")

        s_cdp, _, body_cdp = http_req(
            port,
            "GET",
            "/api/cdp/status",
            headers={"Origin": plugin_origin, "X-Starlight-Token": token},
        )
        cdp_json = json.loads(body_cdp.decode("utf-8"))
        check(
            "GET /api/cdp/status with X-Starlight-Token returns valid CDP status schema",
            s_cdp == 200
            and isinstance(cdp_json.get("ok"), bool)
            and cdp_json.get("state") in ALLOWED_STATES
            and isinstance(cdp_json.get("watch"), dict),
            f"status={s_cdp} keys={list(cdp_json.keys())}",
        )
    finally:
        httpd.shutdown()
        httpd.server_close()

    # 3. Subprocess CLI tests for cdp-bootstrap.js
    rc_status, st, err_st = run_node_json([str(BOOTSTRAP_JS), "status"])
    check(
        "cdp-bootstrap.js status exits 0 with valid JSON schema and allowed state enum",
        rc_status == 0
        and isinstance(st.get("ok"), bool)
        and st.get("state") in ALLOWED_STATES
        and (st.get("port") is None or isinstance(st.get("port"), int))
        and isinstance(st.get("targetCount"), int)
        and isinstance(st.get("hasIdePage"), bool)
        and isinstance(st.get("antigravityRunning"), bool)
        and isinstance(st.get("hasCdpSwitch"), bool)
        and isinstance(st.get("exePath"), str)
        and isinstance(st.get("shortcuts"), list)
        and all(validate_shortcut_item(item) for item in st.get("shortcuts", []))
        and isinstance(st.get("shortcutsNeedRepair"), bool)
        and isinstance(st.get("message"), str) and len(st.get("message", "")) > 0,
        f"rc={rc_status} stderr={err_st} state={st.get('state')}",
    )

    rc_rep_dry, rep_dry, err_rep = run_node_json([str(BOOTSTRAP_JS), "repair-shortcuts", "--dry-run"])
    check(
        "cdp-bootstrap.js repair-shortcuts --dry-run exits 0 with valid schema",
        rc_rep_dry == 0
        and rep_dry.get("ok") is True
        and rep_dry.get("dryRun") is True
        and isinstance(rep_dry.get("repairedCount"), int)
        and isinstance(rep_dry.get("repairedPaths"), list)
        and isinstance(rep_dry.get("shortcuts"), list)
        and isinstance(rep_dry.get("message"), str) and len(rep_dry.get("message", "")) > 0,
        f"rc={rc_rep_dry} stderr={err_rep}",
    )

    rc_rel_dry, rel_dry, err_rel = run_node_json([str(BOOTSTRAP_JS), "relaunch", "--dry-run"])
    check(
        "cdp-bootstrap.js relaunch --dry-run exits 0 with dryRun=true, scheduled=false",
        rc_rel_dry == 0
        and rel_dry.get("dryRun") is True
        and rel_dry.get("scheduled") is False
        and rel_dry.get("args") == ["--remote-debugging-port=0"]
        and isinstance(rel_dry.get("repairedCount"), int)
        and isinstance(rel_dry.get("repairedPaths"), list)
        and isinstance(rel_dry.get("message"), str) and len(rel_dry.get("message", "")) > 0,
        f"rc={rc_rel_dry} stderr={err_rel}",
    )

    # 4. Isolated temp-directory .lnk real write, unmanaged exclusion & idempotency check
    with tempfile.TemporaryDirectory(prefix="ag_starlight_lnk_") as tmp_dir:
        tmp_path = Path(tmp_dir)
        managed_dir = tmp_path / "AppData" / "Local" / "Programs" / "Antigravity"
        legacy_dir = tmp_path / "legacy"
        managed_dir.mkdir(parents=True, exist_ok=True)
        legacy_dir.mkdir(parents=True, exist_ok=True)
        managed_exe = managed_dir / "Antigravity.exe"
        legacy_exe = legacy_dir / "Antigravity.exe"
        managed_exe.write_bytes(b"")
        legacy_exe.write_bytes(b"")

        managed_lnk = tmp_path / "Antigravity.lnk"
        legacy_lnk = tmp_path / "Antigravity Legacy.lnk"
        create_shortcut(managed_lnk, managed_exe, "--remote-debugging-port=0")
        create_shortcut(legacy_lnk, legacy_exe, "")

        inline_js = (
            "const b = require(process.argv[1]);"
            "(async () => {"
            "  const dir = process.argv[2];"
            "  const dry = await b.ensureShortcutsCdp({ dryRun: true, shortcutDirs: [dir] });"
            "  const first = await b.ensureShortcutsCdp({ dryRun: false, shortcutDirs: [dir] });"
            "  const second = await b.ensureShortcutsCdp({ dryRun: false, shortcutDirs: [dir] });"
            "  process.stdout.write(JSON.stringify({ dry, first, second }));"
            "})().catch((e) => { console.error(e); process.exit(1); });"
        )
        rc_lnk, lnk_res, err_lnk = run_node_json(["-e", inline_js, str(BOOTSTRAP_JS), str(tmp_path)])
        dry_obj = lnk_res.get("dry", {})
        first_obj = lnk_res.get("first", {})
        second_obj = lnk_res.get("second", {})
        check(
            "ensureShortcutsCdp temp-dir dry-run detects 1 managed shortcut and ignores unmanaged",
            rc_lnk == 0
            and dry_obj.get("ok") is True
            and dry_obj.get("dryRun") is True
            and dry_obj.get("repairedCount") == 1
            and [p.lower() for p in dry_obj.get("repairedPaths", [])] == [str(managed_lnk).lower()],
            f"rc={rc_lnk} stderr={err_lnk} dry={dry_obj}",
        )
        check(
            "ensureShortcutsCdp real write patches only managed .lnk and leaves unmanaged .lnk untouched",
            first_obj.get("ok") is True
            and first_obj.get("dryRun") is False
            and first_obj.get("repairedCount") == 1
            and read_shortcut_args(managed_lnk) == f'//B //Nologo "{HERE / "starlight-launch.vbs"}"'
            and read_shortcut_args(legacy_lnk) == "",
            f"managed={read_shortcut_args(managed_lnk)!r} legacy={read_shortcut_args(legacy_lnk)!r}",
        )
        check(
            "ensureShortcutsCdp second run is idempotent (repairedCount=0, no duplicate flags)",
            second_obj.get("ok") is True
            and second_obj.get("repairedCount") == 0
            and second_obj.get("repairedPaths") == []
            and read_shortcut_args(managed_lnk) == f'//B //Nologo "{HERE / "starlight-launch.vbs"}"',
            f"second={second_obj}",
        )

    # 5. Verify server.py _is_ide_workbench_page, cdp-bootstrap delayMs=0, and ui.html formatCdpBannerMessage
    check(
        "server.py _is_ide_workbench_page accepts workbench URLs (incl. ?tab=sidecar__ query) and excludes sidecar/plugin/devtools paths",
        srv_mod._is_ide_workbench_page({"type": "page", "url": "https://127.0.0.1:60829/"})
        and srv_mod._is_ide_workbench_page({"type": "page", "url": "http://localhost:5173/workbench"})
        and srv_mod._is_ide_workbench_page({"type": "page", "url": "https://127.0.0.1:51833/c/4e85dd7f?project=abc&tab=sidecar__antigravity-custom-wallpaper"})
        and not srv_mod._is_ide_workbench_page({"type": "page", "url": "https://127.0.0.1:39290/sidecar"})
        and not srv_mod._is_ide_workbench_page({"type": "page", "url": "plugin://antigravity-custom-wallpaper"})
        and not srv_mod._is_ide_workbench_page({"type": "iframe", "url": "https://127.0.0.1:60829/"}),
    )

    delay_zero_js = (
        "const b = require(process.argv[1]);"
        "(async () => {"
        "  const res = await b.relaunchWithCdp({ delayMs: 0, dryRun: true });"
        "  process.stdout.write(JSON.stringify(res));"
        "})().catch((e) => { console.error(e); process.exit(1); });"
    )
    rc_zero, zero_obj, err_zero = run_node_json(["-e", delay_zero_js, str(BOOTSTRAP_JS)])
    check(
        "relaunchWithCdp({ delayMs: 0, dryRun: true }) preserves 0ms instead of falling back to 800ms",
        rc_zero == 0 and zero_obj.get("dryRun") is True and "0ms" in str(zero_obj.get("message", "")),
        f"rc={rc_zero} stderr={err_zero} msg={zero_obj.get('message')}",
    )

    ui_html_path = PLUGIN_ROOT / "sidecars" / "wallpaper_panel" / "ui.html"
    ui_check_js = (
        "const fs = require('fs'); const vm = require('vm');"
        "const html = fs.readFileSync(process.argv[1], 'utf8');"
        "const m = html.match(/function formatCdpBannerMessage\\(data\\)[\\s\\S]*?\\n    \\}/);"
        "if (!m) throw new Error('formatCdpBannerMessage not found');"
        "const ctx = {}; vm.runInNewContext(m[0], ctx);"
        "const unpatched = ctx.formatCdpBannerMessage({ message: '未开启', shortcutsNeedRepair: true, shortcuts: [{ managed: true, hasCdpFlag: false }] });"
        "const onlyLegacy = ctx.formatCdpBannerMessage({ message: '未开启', shortcutsNeedRepair: false, shortcuts: [{ managed: false, hasCdpFlag: false }] });"
        "const allPatched = ctx.formatCdpBannerMessage({ message: '未开启', shortcutsNeedRepair: false, shortcuts: [{ managed: true, hasCdpFlag: true }, { managed: false, hasCdpFlag: false }] });"
        "process.stdout.write(JSON.stringify({ unpatched, onlyLegacy, allPatched }));"
    )
    rc_ui, ui_msgs, err_ui = run_node_json(["-e", ui_check_js, str(ui_html_path)])
    check(
        "ui.html formatCdpBannerMessage matches cdp-bootstrap schema (unpatched vs legacy-only vs patched)",
        rc_ui == 0
        and "缺少调试参数" in ui_msgs.get("unpatched", "")
        and "已含调试参数" not in ui_msgs.get("unpatched", "")
        and "已含调试参数" not in ui_msgs.get("onlyLegacy", "")
        and "已含调试参数" in ui_msgs.get("allPatched", ""),
        f"rc={rc_ui} stderr={err_ui} msgs={ui_msgs}",
    )

    passed = sum(1 for r in results if r["ok"])
    failed = [r for r in results if not r["ok"]]
    print(json.dumps({"suite": "cdp-bootstrap", "total": len(results), "passed": passed, "failed": len(failed), "failures": failed}, ensure_ascii=False))
    sys.exit(0 if not failed else 1)


if __name__ == "__main__":
    main()
