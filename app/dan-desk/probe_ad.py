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
    def text(r):
        try:
            return r["result"]["content"][0]["text"]
        except Exception:
            return json.dumps(r)

    def data(r):
        try:
            return json.loads(text(r))
        except Exception:
            return {}

    def show(label, r, n=6000):
        results[label] = r
        print("STEP", label, text(r)[:n])

    def refs(node, out):
        if isinstance(node, dict):
            if node.get("ref_id"):
                out.append((node.get("role"), node.get("name"), node["ref_id"], node.get("available_actions"), node.get("states")))
            for c in node.get("children", []) or []:
                refs(c, out)
        return out

    results = {}
    show("skill", m.tool("desktop_skills_get", {"name": "desktop"}), 20000)
    show("launch", m.tool("desktop_launch", {"app": "notepad"}))
    time.sleep(2)
    s1 = m.tool("desktop_snapshot", {"app": "notepad.exe", "interactive_only": True, "compact": True})
    show("snap1", s1, 8000)
    tree = (data(s1).get("data") or {}).get("tree")
    r1 = refs(tree, [])
    print("REFS1", r1[:60])
    edit = next((r for r in r1 if r[0] in ("textfield", "document", "textarea", "edit", "text")), None)
    print("EDIT", edit)
    if edit:
        show("type", m.tool("desktop_type", {"ref_id": edit[2], "text": "hello from Dan"}))
        s2 = m.tool("desktop_snapshot", {"app": "notepad.exe", "interactive_only": True, "compact": True})
        show("snap2", s2, 8000)
        show("stale", m.tool("desktop_click", {"ref_id": edit[2]}))
        show("press", m.tool("desktop_press", {"app": "notepad.exe", "combo": "ctrl+a"}))
        show("press_win", m.tool("desktop_press", {"combo": "win+r"}))
        show("press_altf4", m.tool("desktop_press", {"app": "notepad.exe", "combo": "alt+f4"}))
    show("full", m.tool("desktop_snapshot", {"app": "notepad.exe", "compact": True}), 8000)
    show("close", m.tool("desktop_close_app", {"app": "notepad.exe"}))
    time.sleep(2)
    show("windows", m.tool("desktop_list_windows", {}))
    show("dialog_snap", m.tool("desktop_snapshot", {"app": "notepad.exe", "interactive_only": True, "compact": True}), 8000)
    show("dialog_focused", m.tool("desktop_snapshot", {"app": "notepad.exe", "surface": "focused", "interactive_only": True}), 8000)
    show("settings", m.tool("desktop_launch", {"app": "ms-settings:sound"}))
    time.sleep(3)
    show("windows2", m.tool("desktop_list_windows", {}))
    show("calc", m.tool("desktop_launch", {"app": "calc"}))
    time.sleep(3)
    show("windows3", m.tool("desktop_list_windows", {}))
    show("headed", m.call("tools/call", {"name": "desktop_snapshot", "arguments": {"app": "notepad.exe", "headed": True}}))
    with open(os.path.join(out, "results.json"), "w", encoding="utf-8") as f:
        json.dump(results, f, indent=1)
    m.p.stdin.close()
    m.p.wait(timeout=10)


if __name__ == "__main__":
    main()
