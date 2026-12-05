#!/usr/bin/env python3
"""Unit & integration tests for server.py /api/telemetry/trajectories and /api/telemetry/compact."""

import datetime
import http.client
import importlib.util
import json
import os
import sys
import tempfile
import threading
import time
from http.server import ThreadingHTTPServer
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")

HERE = Path(__file__).resolve().parent
PLUGIN_ROOT = HERE.parent
SERVER_PY = PLUGIN_ROOT / "sidecars" / "wallpaper_panel" / "server.py"

results = []


def check(name, ok, detail=""):
    results.append({"name": name, "ok": bool(ok), "detail": str(detail)[:320]})
    print(("PASS  " if ok else "FAIL  ") + name + (("  -> " + str(detail)[:240]) if detail and not ok else ""))


def load_server_module():
    spec = importlib.util.spec_from_file_location("starlight_sidecar_server_telemetry", str(SERVER_PY))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def http_req(port, method, path, headers=None, body=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
    try:
        hdrs = dict(headers or {})
        raw_body = None
        if body is not None:
            raw_body = json.dumps(body).encode("utf-8") if isinstance(body, (dict, list)) else body
            if "Content-Type" not in hdrs and isinstance(body, (dict, list)):
                hdrs["Content-Type"] = "application/json"
            hdrs["Content-Length"] = str(len(raw_body))
        conn.request(method, path, body=raw_body, headers=hdrs)
        resp = conn.getresponse()
        data = resp.read()
        return resp.status, {k.lower(): v for k, v in resp.getheaders()}, data
    finally:
        conn.close()


def utc_iso(ts):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts))


def write_jsonl(path, rows, trailing_bytes=b""):
    path.parent.mkdir(parents=True, exist_ok=True)
    chunks = [(json.dumps(r, ensure_ascii=False) + "\n").encode("utf-8") for r in rows]
    if trailing_bytes:
        chunks.append(trailing_bytes)
    path.write_bytes(b"".join(chunks))


def main():
    old_app_data = os.environ.get("ANTIGRAVITY_APP_DATA_DIR")
    with tempfile.TemporaryDirectory(prefix="ag_sidecar_telemetry_") as tmp_dir:
        tmp_path = Path(tmp_dir)
        agy_dir = tmp_path / "agy_data"
        agy_dir.mkdir(parents=True, exist_ok=True)
        os.environ["ANTIGRAVITY_APP_DATA_DIR"] = str(agy_dir)

        srv_mod = load_server_module()
        orig_brain = srv_mod.BRAIN_DIR
        orig_plugin_cache = srv_mod.PLUGIN_CACHE_DIR
        orig_sidecar_cache = srv_mod.SIDECAR_CACHE_DIR
        orig_tmp_dirs = srv_mod.STALE_TMP_DIRS
        orig_min_age = srv_mod.STALE_TMP_MIN_AGE_SEC

        httpd = ThreadingHTTPServer(("127.0.0.1", 0), srv_mod.WallpaperHandler)
        httpd.daemon_threads = True
        port = httpd.server_address[1]
        srv_mod.RUNTIME_PORT[0] = port
        token = srv_mod.SIDECAR_TOKEN
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()

        try:
            plugin_origin = "plugin://antigravity-custom-wallpaper--wallpaper_panel-53744"

            # 1. Security, Auth & CORS Checks
            s, _, _ = http_req(port, "GET", "/api/telemetry/trajectories", headers={"Origin": plugin_origin})
            check("GET /api/telemetry/trajectories without token returns 403", s == 403, f"status={s}")

            s, _, _ = http_req(
                port,
                "GET",
                "/api/telemetry/trajectories",
                headers={"Origin": plugin_origin, "X-Starlight-Token": "wrong-token"},
            )
            check("GET /api/telemetry/trajectories with invalid token returns 403", s == 403, f"status={s}")

            s, _, _ = http_req(
                port,
                "GET",
                "/api/telemetry/trajectories",
                headers={"Origin": "https://evil.com", "X-Starlight-Token": token},
            )
            check("GET /api/telemetry/trajectories rejects evil Origin with 403", s == 403, f"status={s}")

            s, _, _ = http_req(
                port,
                "GET",
                "/api/telemetry/trajectories",
                headers={"Host": "evil.com:39290", "X-Starlight-Token": token},
            )
            check("GET /api/telemetry/trajectories rejects non-loopback Host with 403", s == 403, f"status={s}")

            s, _, _ = http_req(port, "POST", "/api/telemetry/compact", headers={"Origin": plugin_origin})
            check("POST /api/telemetry/compact without token returns 403", s == 403, f"status={s}")

            s, _, _ = http_req(
                port,
                "POST",
                "/api/telemetry/compact",
                headers={"Origin": "https://evil.com", "X-Starlight-Token": token},
            )
            check("POST /api/telemetry/compact rejects evil Origin with 403", s == 403, f"status={s}")

            s_opt, h_opt, _ = http_req(port, "OPTIONS", "/api/telemetry/trajectories", headers={"Origin": plugin_origin})
            check(
                "OPTIONS /api/telemetry/trajectories returns 204 with CORS headers",
                s_opt == 204
                and h_opt.get("access-control-allow-origin") == plugin_origin
                and "x-starlight-token" in h_opt.get("access-control-allow-headers", "").lower(),
                f"status={s_opt} hdrs={h_opt}",
            )

            s_opt_c, h_opt_c, _ = http_req(port, "OPTIONS", "/api/telemetry/compact", headers={"Origin": plugin_origin})
            check(
                "OPTIONS /api/telemetry/compact returns 204 with CORS headers",
                s_opt_c == 204 and h_opt_c.get("access-control-allow-origin") == plugin_origin,
                f"status={s_opt_c}",
            )

            # 2. Honest Empty / Unavailable States (Zero Fake Data)
            missing_brain = tmp_path / "missing_brain"
            srv_mod.BRAIN_DIR = str(missing_brain)
            s, h, body = http_req(
                port,
                "GET",
                "/api/telemetry/trajectories",
                headers={"Origin": plugin_origin, "Authorization": f"Bearer {token}"},
            )
            j = json.loads(body.decode("utf-8"))
            check(
                "Missing BRAIN_DIR returns 200 available=False with zeroed summary and Bearer auth + CORS",
                s == 200
                and h.get("access-control-allow-origin") == plugin_origin
                and j.get("ok") is True
                and j.get("available") is False
                and j.get("source") == "brain_dir"
                and j.get("range") == "7d"
                and j.get("trajectories") == []
                and j.get("summary") == {
                    "totalTrajectories": 0,
                    "activeCount": 0,
                    "totalTokens": 0,
                    "totalMessages": 0,
                    "topModel": "",
                    "dailyBuckets": [],
                    "heatmapBuckets": [],
                    "activeStreakDays": 0,
                    "peakHour": None,
                },
                f"status={s} body={j}",
            )

            empty_brain = tmp_path / "empty_brain"
            empty_brain.mkdir()
            (empty_brain / "tempmediaStorage").mkdir()
            media_only = empty_brain / "00000000-0000-4000-8000-000000000000"
            (media_only / ".user_uploaded").mkdir(parents=True)
            (media_only / ".user_uploaded" / "pic.png").write_bytes(b"png")
            srv_mod.BRAIN_DIR = str(empty_brain)
            s, _, body = http_req(
                port,
                "GET",
                "/api/telemetry/trajectories",
                headers={"X-Starlight-Token": token},
            )
            j = json.loads(body.decode("utf-8"))
            check(
                "Empty/media-only BRAIN_DIR returns available=False with zero fake data",
                s == 200
                and j.get("ok") is True
                and j.get("available") is False
                and j.get("trajectories") == []
                and j.get("summary", {}).get("totalTrajectories") == 0,
                f"body={j}",
            )

            # Query validation (400 on bad params)
            s, _, body = http_req(
                port,
                "GET",
                "/api/telemetry/trajectories?range=99d",
                headers={"X-Starlight-Token": token},
            )
            check("Invalid range returns 400", s == 400 and json.loads(body.decode("utf-8")).get("ok") is False, f"s={s}")

            s, _, body = http_req(
                port,
                "GET",
                "/api/telemetry/trajectories?limit=abc",
                headers={"X-Starlight-Token": token},
            )
            check("Non-integer limit returns 400", s == 400 and json.loads(body.decode("utf-8")).get("ok") is False, f"s={s}")

            s, _, body = http_req(
                port,
                "GET",
                "/api/telemetry/trajectories?limit=1.5",
                headers={"X-Starlight-Token": token},
            )
            check("Float limit returns 400", s == 400 and json.loads(body.decode("utf-8")).get("ok") is False, f"s={s}")

            # 3. Populated BRAIN_DIR Tests
            pop_brain = tmp_path / "pop_brain"
            pop_brain.mkdir()
            srv_mod.BRAIN_DIR = str(pop_brain)
            with srv_mod._telemetry_lock:
                srv_mod._telemetry_cache.clear()

            now = time.time()
            local_now = datetime.datetime.now().astimezone()
            # Choose midnight-safe deterministic timestamps:
            # id1: today (at least 1s into today)
            today_floor = local_now.replace(hour=0, minute=0, second=1, microsecond=0).timestamp()
            ts1 = max(today_floor, now - 120)
            # id2: yesterday at 14:00 local time, 3 events -> unique peakHour=14 & 2-day streak
            ts2 = (local_now - datetime.timedelta(days=1)).replace(hour=14, minute=0, second=0, microsecond=0).timestamp()
            # id3: 3 days ago at 10:00 local time
            ts3 = (local_now - datetime.timedelta(days=3)).replace(hour=10, minute=0, second=0, microsecond=0).timestamp()
            # id4: 15 days ago (now - 15*86400s), task.md only
            ts4 = now - 15 * 86400
            # id5: 35 days ago (now - 35*86400s)
            ts5 = now - 35 * 86400

            id1 = "11111111-1111-4111-8111-111111111111"
            d1 = pop_brain / id1
            d1.mkdir()
            (d1 / "task.md").write_text(
                "# 中文任务标题：星夜轨迹测试\n- [x] 已完成步骤\n- [/] 进行中步骤\n- [ ] 待办步骤\n",
                encoding="utf-8",
            )
            tr1 = d1 / ".system_generated" / "logs" / "transcript.jsonl"
            write_jsonl(
                tr1,
                [
                    {"type": "CHECKPOINT", "input_tokens": 999999, "created_at": utc_iso(ts1 - 10)},
                    {
                        "type": "USER_INPUT",
                        "step_index": 0,
                        "content": "<USER_REQUEST>\nIgnorable prompt title\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta",
                        "created_at": utc_iso(ts1 - 5),
                    },
                    {
                        "type": "PLANNER_RESPONSE",
                        "step_index": 1,
                        "model": "gemini-4-hydrogen-xhigh",
                        "status": "RUNNING",
                        "input_tokens": 1000,
                        "cache_read_tokens": 4000,
                        "output_tokens": 500,
                        "tool_calls": [{"name": "read_file"}],
                        "created_at": utc_iso(ts1),
                    },
                ],
                trailing_bytes=b"{malformed-json-line\n\xff\xfe\xfd\n",
            )
            os.utime(d1 / "task.md", (ts1, ts1))
            os.utime(tr1, (ts1, ts1))

            id2 = "22222222-2222-4222-8222-222222222222"
            d2 = pop_brain / id2
            d2.mkdir()
            tr2 = d2 / ".system_generated" / "logs" / "transcript.jsonl"
            write_jsonl(
                tr2,
                [
                    {
                        "type": "USER_INPUT",
                        "step_index": 0,
                        "content": "<USER_REQUEST>\n  Clean   user   prompt title  \n\nSecond line\n</USER_REQUEST>\n<ADDITIONAL_METADATA>skip",
                        "created_at": utc_iso(ts2),
                    },
                    {
                        "type": "PLANNER_RESPONSE",
                        "step_index": 1,
                        "model": "gemini-flash-worker-agy",
                        "status": "DONE",
                        "input_tokens": 200,
                        "cache_read_tokens": 800,
                        "output_tokens": 100,
                        "created_at": utc_iso(ts2),
                    },
                    {
                        "type": "PLANNER_RESPONSE",
                        "step_index": 2,
                        "model": "gemini-flash-worker-agy",
                        "status": "DONE",
                        "input_tokens": 200,
                        "cache_read_tokens": 800,
                        "output_tokens": 100,
                        "created_at": utc_iso(ts2),
                    },
                ],
            )
            os.utime(tr2, (ts2, ts2))

            id3 = "33333333-3333-4333-8333-333333333333"
            d3 = pop_brain / id3
            d3.mkdir()
            (d3 / "task.md").write_text("- [ ] 待修复问题\n", encoding="utf-8")
            tr3 = d3 / ".system_generated" / "logs" / "transcript.jsonl"
            write_jsonl(
                tr3,
                [
                    {
                        "type": "ERROR_MESSAGE",
                        "step_index": 0,
                        "status": "ERROR",
                        "input_tokens": 50,
                        "created_at": utc_iso(ts3),
                    },
                ],
            )
            os.utime(d3 / "task.md", (ts3, ts3))
            os.utime(tr3, (ts3, ts3))

            id4 = "44444444-4444-4444-8444-444444444444"
            d4 = pop_brain / id4
            d4.mkdir()
            (d4 / "task.md").write_text("# 十五天前任务\n- [ ] Pending item\n", encoding="utf-8")
            os.utime(d4 / "task.md", (ts4, ts4))

            id5 = "55555555-5555-4555-8555-555555555555"
            d5 = pop_brain / id5
            d5.mkdir()
            tr5 = d5 / ".system_generated" / "logs" / "transcript.jsonl"
            write_jsonl(
                tr5,
                [
                    {
                        "type": "PLANNER_RESPONSE",
                        "step_index": 0,
                        "model": "claude-sonnet-4",
                        "status": "DONE",
                        "input_tokens": 999,
                        "created_at": utc_iso(ts5),
                    },
                ],
            )
            os.utime(tr5, (ts5, ts5))

            # Non-UUID & media-only distractors
            bad_dir = pop_brain / "tempmediaStorage"
            bad_dir.mkdir()
            (bad_dir / "task.md").write_text("# Should Be Ignored\n- [ ] nope\n", encoding="utf-8")
            media_dir2 = pop_brain / "66666666-6666-4666-8666-666666666666"
            (media_dir2 / ".user_uploaded").mkdir(parents=True)
            (media_dir2 / ".user_uploaded" / "a.jpg").write_bytes(b"jpg")

            # Test range=7d
            s, _, body = http_req(port, "GET", "/api/telemetry/trajectories?range=7d", headers={"X-Starlight-Token": token})
            j7 = json.loads(body.decode("utf-8"))
            sum7 = j7.get("summary", {})
            items7 = j7.get("trajectories", [])
            expected_peak_hour = datetime.datetime.fromtimestamp(ts2).astimezone().hour
            expected_dates_7d = sorted({
                datetime.datetime.fromtimestamp(ts1).astimezone().strftime("%Y-%m-%d"),
                datetime.datetime.fromtimestamp(ts2).astimezone().strftime("%Y-%m-%d"),
                datetime.datetime.fromtimestamp(ts3).astimezone().strftime("%Y-%m-%d"),
            })
            check(
                "range=7d returns exact 3 trajectories & rollups",
                s == 200
                and j7.get("ok") is True
                and j7.get("available") is True
                and j7.get("range") == "7d"
                and sum7.get("totalTrajectories") == 3
                and sum7.get("activeCount") == 1
                and sum7.get("totalTokens") == 7750
                and sum7.get("totalMessages") == 5
                and sum7.get("topModel") == "gemini-flash-worker-agy"
                and sum7.get("activeStreakDays") == 2
                and sum7.get("peakHour") == expected_peak_hour
                and [b.get("date") for b in sum7.get("dailyBuckets", [])] == expected_dates_7d
                and [it.get("id") for it in items7] == [id1, id2, id3],
                f"sum7={sum7} ids={[it.get('id') for it in items7]}",
            )

            check(
                "Trajectory item fields match schema (Chinese task.md, user title cleanup, statuses)",
                len(items7) == 3
                and items7[0]["title"] == "中文任务标题：星夜轨迹测试"
                and items7[0]["status"] == "active"
                and items7[0]["tokens"] == 5500
                and items7[0]["model"] == "gemini-4-hydrogen-xhigh"
                and items7[0]["hasTask"] is True
                and items7[0]["stepCount"] == 2
                and items7[0]["updatedAt"] == utc_iso(ts1)
                and items7[1]["title"] == "Clean user prompt title"
                and items7[1]["status"] == "completed"
                and items7[1]["tokens"] == 2200
                and items7[1]["model"] == "gemini-flash-worker-agy"
                and items7[1]["hasTask"] is False
                and items7[2]["title"] == "待修复问题"
                and items7[2]["status"] == "error"
                and items7[2]["hasTask"] is True,
                f"items7={items7}",
            )

            # Test limit slicing preserves full summary
            s, _, body = http_req(
                port,
                "GET",
                "/api/telemetry/trajectories?range=7d&limit=1",
                headers={"X-Starlight-Token": token},
            )
            j_lim = json.loads(body.decode("utf-8"))
            check(
                "limit=1 slices trajectories to 1 while preserving summary totalTrajectories=3",
                s == 200
                and len(j_lim.get("trajectories", [])) == 1
                and j_lim["trajectories"][0]["id"] == id1
                and j_lim["summary"]["totalTrajectories"] == 3,
                f"j_lim={j_lim}",
            )

            # Test limit clamping (0 -> 1, 999 -> <=200) and empty query defaults
            s0, _, b0 = http_req(port, "GET", "/api/telemetry/trajectories?range=&limit=0", headers={"X-Starlight-Token": token})
            j0 = json.loads(b0.decode("utf-8"))
            check("limit=0 clamps to 1 and empty range defaults to 7d", s0 == 200 and j0.get("range") == "7d" and len(j0.get("trajectories", [])) == 1)

            # Test range=30d
            s, _, body = http_req(port, "GET", "/api/telemetry/trajectories?range=30d", headers={"X-Starlight-Token": token})
            j30 = json.loads(body.decode("utf-8"))
            check(
                "range=30d includes 15d pending task.md-only trajectory and excludes 35d",
                s == 200
                and j30["summary"]["totalTrajectories"] == 4
                and [it["id"] for it in j30["trajectories"]] == [id1, id2, id3, id4]
                and j30["trajectories"][3]["title"] == "十五天前任务"
                and j30["trajectories"][3]["status"] == "pending"
                and j30["trajectories"][3]["tokens"] == 0,
                f"j30={j30}",
            )

            # Test range=all
            s, _, body = http_req(port, "GET", "/api/telemetry/trajectories?range=all&limit=999", headers={"X-Starlight-Token": token})
            jall = json.loads(body.decode("utf-8"))
            check(
                "range=all&limit=999 includes all 5 valid trajectories",
                s == 200
                and jall["summary"]["totalTrajectories"] == 5
                and [it["id"] for it in jall["trajectories"]] == [id1, id2, id3, id4, id5],
                f"ids={[it['id'] for it in jall.get('trajectories', [])]}",
            )

            # Test available=True when valid dirs exist on disk but 0 match 7d
            only_old_brain = tmp_path / "only_old_brain"
            only_old_brain.mkdir()
            d_old = only_old_brain / id5
            d_old.mkdir()
            (d_old / "task.md").write_text("# Old\n- [x] done\n", encoding="utf-8")
            os.utime(d_old / "task.md", (ts5, ts5))
            srv_mod.BRAIN_DIR = str(only_old_brain)
            s, _, body = http_req(port, "GET", "/api/telemetry/trajectories?range=7d", headers={"X-Starlight-Token": token})
            j_old = json.loads(body.decode("utf-8"))
            check(
                "Valid dirs outside 7d returns available=True, empty trajectories, and preserves 140d heatmapBuckets",
                s == 200
                and j_old.get("available") is True
                and j_old["summary"]["totalTrajectories"] == 0
                and j_old["trajectories"] == []
                and len(j_old["summary"].get("heatmapBuckets", [])) == 1,
                f"j_old={j_old}",
            )

            # Test 20s TTL cache hit & force=1 cache bypass
            s_hm, _, b_hm = http_req(port, "GET", "/api/telemetry/trajectories?range=7d", headers={"X-Starlight-Token": token})
            j_cached = json.loads(b_hm.decode("utf-8"))
            # Add a fresh trajectory while cache is warm
            id_fresh = "77777777-7777-4777-8777-777777777777"
            d_fresh = only_old_brain / id_fresh
            d_fresh.mkdir()
            (d_fresh / "task.md").write_text("# Fresh Cache Bypass\n- [/] Active\n", encoding="utf-8")
            os.utime(d_fresh / "task.md", (ts1, ts1))
            s_c1, _, b_c1 = http_req(port, "GET", "/api/telemetry/trajectories?range=7d", headers={"X-Starlight-Token": token})
            j_c1 = json.loads(b_c1.decode("utf-8"))
            s_c2, _, b_c2 = http_req(port, "GET", "/api/telemetry/trajectories?range=7d&force=1", headers={"X-Starlight-Token": token})
            j_c2 = json.loads(b_c2.decode("utf-8"))
            check(
                "20s trajectory cache serves warm result and ?force=1 bypasses cache immediately",
                s_hm == 200
                and s_c1 == 200
                and s_c2 == 200
                and j_cached["summary"]["totalTrajectories"] == 0
                and j_c1["summary"]["totalTrajectories"] == 0
                and j_c2["summary"]["totalTrajectories"] == 1
                and j_c2["trajectories"][0]["id"] == id_fresh,
                f"c1={j_c1['summary']['totalTrajectories']} c2={j_c2['summary']['totalTrajectories']}",
            )

            # 4. Regression check on /api/telemetry/session
            srv_mod.BRAIN_DIR = str(pop_brain)
            s, _, body = http_req(
                port,
                "GET",
                f"/api/telemetry/session?id={id1}",
                headers={"X-Starlight-Token": token},
            )
            jsess = json.loads(body.decode("utf-8"))
            check(
                "GET /api/telemetry/session regression passes with updated telemetry_transcript_stats",
                s == 200
                and jsess.get("ok") is True
                and jsess.get("source") == "transcript"
                and jsess.get("turns") == 1
                and jsess.get("steps") == 2
                and jsess.get("tokens", {}).get("total") == 5500
                and jsess.get("context", {}).get("used") == 5000
                and jsess.get("tasks", {}).get("doing") == 1
                and jsess.get("toolCalls") == 1,
                f"jsess={jsess}",
            )

            s_bad_id, _, _ = http_req(
                port,
                "GET",
                "/api/telemetry/session?id=invalid_id",
                headers={"X-Starlight-Token": token},
            )
            check("GET /api/telemetry/session rejects invalid cascade id with 400", s_bad_id == 400, f"s={s_bad_id}")

            # 5. Cache Compaction (POST /api/telemetry/compact) & R5 Safety
            with srv_mod._telemetry_lock:
                cache_count_before = len(srv_mod._telemetry_cache)
            with srv_mod._cdp_lock:
                srv_mod._cdp_cache["at"] = time.time()
                srv_mod._cdp_cache["data"] = {"ok": True, "state": "ready"}
            with srv_mod._legacy_lock:
                srv_mod._legacy_cache["at"] = time.time()
                srv_mod._legacy_cache["data"] = [{"pid": 4242, "name": "legacy.exe"}]
            with srv_mod._media_lock:
                srv_mod._media_registry["sentinel_media_id_123456"] = {"path": "C:/sentinel.mp4"}

            plugin_cache = tmp_path / "plugin_cache"
            sidecar_cache = tmp_path / "sidecar_cache"
            nested_cache = plugin_cache / "nested"
            nested_cache.mkdir(parents=True)
            sidecar_cache.mkdir(parents=True)
            c_file1 = nested_cache / "blob.cache"
            c_file1.write_bytes(b"cached-telemetry-bytes")
            c_file2 = sidecar_cache / "zero.bin"
            c_file2.write_bytes(b"")

            tmp_cfg_dir = tmp_path / "mock_config"
            tmp_scripts_dir = tmp_path / "mock_scripts"
            tmp_cfg_dir.mkdir()
            tmp_scripts_dir.mkdir()
            stale_tmp1 = tmp_cfg_dir / "config.json.tmp"
            stale_tmp1.write_bytes(b"stale-config-tmp")
            os.utime(stale_tmp1, (now - 120, now - 120))
            stale_tmp2 = tmp_scripts_dir / "prompts-custom.json.tmp-9876"
            stale_tmp2.write_bytes(b"stale-prompts-tmp")
            os.utime(stale_tmp2, (now - 120, now - 120))
            fresh_tmp = tmp_cfg_dir / "fresh.tmp"
            fresh_tmp.write_bytes(b"in-flight-write")

            protected_files = {
                tmp_cfg_dir / "config.json": b'{"enabled": true}',
                tmp_cfg_dir / "runtime.json": b'{"port": 39290}',
                tmp_cfg_dir / ".sidecar-token": b"secret-token",
                tmp_cfg_dir / ".sidecar-lock.json": b'{"pid": 1}',
                tmp_scripts_dir / "prompts-custom.json": b"[]",
                tmp_cfg_dir / "test.db": b"SQLite format 3",
                tmp_cfg_dir / "app.asar": b"ASAR",
                tmp_cfg_dir / "sidecar.log": b"log line",
                plugin_cache / "keep.json": b'{"keep": true}',
            }
            for p_path, p_bytes in protected_files.items():
                p_path.write_bytes(p_bytes)

            outside_file = tmp_path / "outside.tmp"
            outside_file.write_bytes(b"must-not-delete")

            srv_mod.PLUGIN_CACHE_DIR = str(plugin_cache)
            srv_mod.SIDECAR_CACHE_DIR = str(sidecar_cache)
            srv_mod.STALE_TMP_DIRS = (str(tmp_cfg_dir), str(tmp_scripts_dir))
            srv_mod.STALE_TMP_MIN_AGE_SEC = 60.0

            # Non-dict JSON body -> 400
            s_bad_post, _, _ = http_req(
                port,
                "POST",
                "/api/telemetry/compact",
                headers={"X-Starlight-Token": token},
                body=["not", "a", "dict"],
            )
            check("POST /api/telemetry/compact rejects non-dict JSON payload with 400", s_bad_post == 400, f"s={s_bad_post}")

            # Escape & symlink rejection checks
            escaped_ok, _ = srv_mod._safe_unlink_if_allowed(str(outside_file), str(tmp_cfg_dir), require_tmp_pattern=True)
            check("_safe_unlink_if_allowed rejects path outside root_dir", not escaped_ok and outside_file.exists())

            symlink_target = tmp_path / "symlink_target.cache"
            symlink_target.write_bytes(b"do-not-unlink")
            symlink_link = plugin_cache / "escape.cache"
            symlink_tested = False
            try:
                os.symlink(str(symlink_target), str(symlink_link))
                sym_ok, _ = srv_mod._safe_unlink_if_allowed(str(symlink_link), str(plugin_cache))
                check("_safe_unlink_if_allowed rejects symlink escape", not sym_ok and symlink_target.exists())
                symlink_tested = True
            except OSError:
                pass
            if not symlink_tested:
                orig_islink = srv_mod.os.path.islink
                try:
                    srv_mod.os.path.islink = lambda p: True
                    sym_ok, _ = srv_mod._safe_unlink_if_allowed(str(c_file1), str(plugin_cache))
                    check("_safe_unlink_if_allowed rejects symlink (mocked islink)", not sym_ok and c_file1.exists())
                finally:
                    srv_mod.os.path.islink = orig_islink

            # Oversized transcript cap check
            orig_max_tr = srv_mod.MAX_TRANSCRIPT_BYTES
            try:
                srv_mod.MAX_TRANSCRIPT_BYTES = 10
                with srv_mod._telemetry_lock:
                    srv_mod._telemetry_cache.clear()
                ov_stats = srv_mod.telemetry_transcript_stats(id1)
                check(
                    "telemetry_transcript_stats caps oversized transcript safely",
                    isinstance(ov_stats, dict) and ov_stats.get("oversized") is True and ov_stats.get("steps") == 0,
                    f"ov_stats={ov_stats}",
                )
            finally:
                srv_mod.MAX_TRANSCRIPT_BYTES = orig_max_tr
                with srv_mod._telemetry_lock:
                    srv_mod._telemetry_cache.clear()
                # Re-warm _telemetry_cache before compact check
                srv_mod.telemetry_transcript_stats(id1)
                with srv_mod._telemetry_lock:
                    cache_count_before = len(srv_mod._telemetry_cache)

            # Compact execution with empty body and Bearer + plugin Origin
            s_comp, h_comp, b_comp = http_req(
                port,
                "POST",
                "/api/telemetry/compact",
                headers={"Origin": plugin_origin, "Authorization": f"Bearer {token}"},
            )
            j_comp = json.loads(b_comp.decode("utf-8"))
            cleared = j_comp.get("cleared", {})
            with srv_mod._telemetry_lock:
                tel_after = len(srv_mod._telemetry_cache)
            with srv_mod._cdp_lock:
                cdp_after = srv_mod._cdp_cache.get("data")
            with srv_mod._legacy_lock:
                leg_after = list(srv_mod._legacy_cache.get("data") or [])
            with srv_mod._media_lock:
                media_intact = "sentinel_media_id_123456" in srv_mod._media_registry
                srv_mod._media_registry.pop("sentinel_media_id_123456", None)

            expected_disk_bytes = len(b"cached-telemetry-bytes") + len(b"stale-config-tmp") + len(b"stale-prompts-tmp")
            check(
                "POST /api/telemetry/compact clears caches & allowlisted cache/stale tmp files only",
                s_comp == 200
                and h_comp.get("access-control-allow-origin") == plugin_origin
                and j_comp.get("ok") is True
                and cleared.get("telemetryCacheEntries") == cache_count_before
                and cache_count_before >= 1
                and cleared.get("otherCacheEntries") == 2
                and cleared.get("cacheFilesRemoved") == 4
                and cleared.get("bytesFreed", 0) > expected_disk_bytes
                and isinstance(j_comp.get("timestamp"), str)
                and j_comp["timestamp"].endswith("Z")
                and tel_after == 0
                and cdp_after is None
                and leg_after == []
                and media_intact
                and not c_file1.exists()
                and not c_file2.exists()
                and not stale_tmp1.exists()
                and not stale_tmp2.exists()
                and fresh_tmp.exists(),
                f"j_comp={j_comp} tel_after={tel_after}",
            )

            protected_intact = all(p_path.exists() and p_path.read_bytes() == p_bytes for p_path, p_bytes in protected_files.items())
            check("Protected sentinel files (config.json, .db, .asar, .log, etc.) remain untouched", protected_intact)

            # Idempotency check
            s_idem, _, b_idem = http_req(
                port,
                "POST",
                "/api/telemetry/compact",
                headers={"X-Starlight-Token": token},
                body={},
            )
            j_idem = json.loads(b_idem.decode("utf-8"))
            check(
                "Second POST /api/telemetry/compact is idempotent (all cleared counts 0)",
                s_idem == 200
                and j_idem.get("ok") is True
                and j_idem.get("cleared") == {
                    "telemetryCacheEntries": 0,
                    "otherCacheEntries": 0,
                    "cacheFilesRemoved": 0,
                    "bytesFreed": 0,
                },
                f"j_idem={j_idem}",
            )
        finally:
            srv_mod.BRAIN_DIR = orig_brain
            srv_mod.PLUGIN_CACHE_DIR = orig_plugin_cache
            srv_mod.SIDECAR_CACHE_DIR = orig_sidecar_cache
            srv_mod.STALE_TMP_DIRS = orig_tmp_dirs
            srv_mod.STALE_TMP_MIN_AGE_SEC = orig_min_age
            httpd.shutdown()
            httpd.server_close()
            if old_app_data is None:
                os.environ.pop("ANTIGRAVITY_APP_DATA_DIR", None)
            else:
                os.environ["ANTIGRAVITY_APP_DATA_DIR"] = old_app_data

    passed = sum(1 for r in results if r["ok"])
    failed = [r for r in results if not r["ok"]]
    print(json.dumps({"suite": "sidecar-telemetry", "total": len(results), "passed": passed, "failed": len(failed), "failures": failed}, ensure_ascii=False))
    sys.exit(0 if not failed else 1)


if __name__ == "__main__":
    main()
