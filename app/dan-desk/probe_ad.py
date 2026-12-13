"""CI probe for agent-desktop on the Windows runner (docs/pc-control.md).

Runs `agent-desktop mcp` over stdio the way the app will, then prints the tool list with
schemas, the status, the app list, and a Notepad snapshot -> type -> snapshot round trip.
Writes everything to probe-out/ so it can be read from the run's artifact.
Usage: python -I probe_ad.py <agent-desktop.exe> <out dir>
"""
import json
import os
import subprocess
import sys
import time


class Mcp:
    def __init__(self, exe):
        self.p = subprocess.Popen([exe, "mcp"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.n = 0

    def send(self, obj):
        self.p.stdin.write((json.dumps(obj) + "\n").encode())
        self.p.stdin.flush()

    def call(self, method, params):
        self.n += 1
        self.send({"jsonrpc": "2.0", "id": self.n, "method": method, "params": params})
        while True:
            line = self.p.stdout.readline()
            if not line:
                raise SystemExit("agent-desktop closed: " + self.p.stderr.read().decode("utf-8", "replace")[-2000:])
            msg = json.loads(line)
            if msg.get("id") == self.n:
                return msg

    def tool(self, name, args):
        return self.call("tools/call", {"name": name, "arguments": args})


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    exe, out = sys.argv[1], sys.argv[2]
    os.makedirs(out, exist_ok=True)
    m = Mcp(exe)
    init = m.call("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "ci", "version": "1"}})
    print("INIT", json.dumps(init)[:600])
    m.send({"jsonrpc": "2.0", "method": "notifications/initialized"})
    tools = m.call("tools/list", {})
    with open(os.path.join(out, "tools.json"), "w", encoding="utf-8") as f:
        json.dump(tools, f, indent=1)
    names = [t["name"] for t in tools["result"]["tools"]]
    print("TOOLS", len(names), names)
    for t in tools["result"]["tools"]:
        if t["name"] in ("desktop_snapshot", "desktop_click", "desktop_type", "desktop_launch", "desktop_press", "desktop_scroll",
                         "desktop_list_apps", "desktop_list_windows", "desktop_set_value", "desktop_close_app", "desktop_find"):
            print("SCHEMA", t["name"], json.dumps(t.get("inputSchema"))[:1500])
    steps = [
        ("status", "desktop_status", {}),
        ("apps0", "desktop_list_apps", {}),
        ("launch", "desktop_launch", {"app": "notepad"}),
        ("wait", None, 3),
        ("apps1", "desktop_list_apps", {}),
        ("windows", "desktop_list_windows", {}),
        ("snap1", "desktop_snapshot", {"app": "notepad", "interactive": True}),
        ("snap1c", "desktop_snapshot", {"app": "Notepad", "interactive": True, "compact": True}),
    ]
    results = {}
    for label, name, args in steps:
        if name is None:
            time.sleep(args)
            continue
        r = m.tool(name, args)
        results[label] = r
        print("STEP", label, json.dumps(r)[:3000])
    with open(os.path.join(out, "results.json"), "w", encoding="utf-8") as f:
        json.dump(results, f, indent=1)
    m.p.stdin.close()
    m.p.wait(timeout=10)


if __name__ == "__main__":
    main()
