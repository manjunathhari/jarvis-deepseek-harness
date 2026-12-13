"""CI smoke test for Dan's Windows-MCP (docs/pc-control.md), run on the Windows runner.

Starts the pinned Windows-MCP the way the app does (on 127.0.0.1 here, since the runner
has no tailnet), then checks: no key is refused, the wrong key is refused, only the
phase-1 tools exist, and (where the runner has a desktop) a Snapshot reads it.
Usage: python -I smoke.py <windows-mcp.exe> <config.toml>
"""
import json
import os
import secrets
import subprocess
import sys
import time

import requests

EXPECTED = sorted(["Snapshot", "Click", "Type", "Scroll", "Shortcut", "Wait", "WaitFor", "App", "ControlStatus"])
URL = "http://127.0.0.1:47391/mcp"


def rpc(session, key, method, params, sid=None, notify=False):
    headers = {"Authorization": f"Bearer {key}", "Accept": "application/json, text/event-stream", "Content-Type": "application/json"}
    if sid:
        headers["mcp-session-id"] = sid
    body = {"jsonrpc": "2.0", "method": method, "params": params}
    if not notify:
        body["id"] = 1
    r = session.post(URL, headers=headers, data=json.dumps(body), timeout=60)
    if notify:
        return r, None
    text = r.text
    if "text/event-stream" in r.headers.get("content-type", ""):
        datas = [line[5:].strip() for line in text.splitlines() if line.startswith("data:")]
        text = datas[-1] if datas else "{}"
    return r, json.loads(text) if text.strip() else None


def main():
    # The runner's console is cp1252; a Snapshot has box-drawing characters.
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    exe, config = sys.argv[1], sys.argv[2]
    key = secrets.token_hex(32)
    env = dict(os.environ, ANONYMIZED_TELEMETRY="false", POSTHOG_API_KEY="", WINDOWS_MCP_MAX_TREE_ELEMENTS="400")
    args = [exe, "serve", "--transport", "streamable-http", "--host", "127.0.0.1", "--port", "47391", "--auth-key", key,
            "--tools", ",".join(EXPECTED), "--config", config]
    proc = subprocess.Popen(args, env=env)
    try:
        s = requests.Session()
        for _ in range(60):
            try:
                # 0.9.1 has no /health route (404): any HTTP answer means it is listening.
                if s.get("http://127.0.0.1:47391/health", timeout=2).status_code < 500:
                    break
            except requests.RequestException:
                time.sleep(1)
        else:
            sys.exit("Windows-MCP did not start")
        assert s.post(URL, data="{}", timeout=10).status_code == 401, "no key must be refused"
        bad, _ = rpc(s, "0" * 64, "initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "ci", "version": "1"}})
        assert bad.status_code == 401, f"wrong key gave {bad.status_code}"
        r, init = rpc(s, key, "initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "ci", "version": "1"}})
        assert r.status_code == 200 and init and "result" in init, f"initialize: {r.status_code} {r.text[:300]}"
        sid = r.headers.get("mcp-session-id")
        rpc(s, key, "notifications/initialized", {}, sid, notify=True)
        _, listed = rpc(s, key, "tools/list", {}, sid)
        names = sorted(t["name"] for t in listed["result"]["tools"])
        print("tools:", names)
        assert names == EXPECTED, f"tools are {names}"
        _, snap = rpc(s, key, "tools/call", {"name": "Snapshot", "arguments": {"use_vision": False, "use_annotation": False}}, sid)
        text = "".join(c.get("text", "") for c in (snap or {}).get("result", {}).get("content", []))
        print("snapshot (first 4000 chars):\n" + text[:4000])
        print("SMOKE OK")
    finally:
        proc.kill()


if __name__ == "__main__":
    main()
