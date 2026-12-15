"""Fetch the pinned agent-desktop for the Windows installer (docs/pc-control.md).

Reads the pin from src/lib.rs (TARBALL_URL, TARBALL_SHA512, EXE_SHA256), downloads the npm
tarball, checks its SHA-512, takes only bin/agent-desktop-win32-x64.exe out of it, checks
that file's SHA-256 and writes it to the given path. It never runs anything it downloaded.
Usage: python -I fetch_agent_desktop.py <out .exe path>
"""
import base64
import hashlib
import io
import os
import re
import sys
import tarfile
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
MEMBER = "package/bin/agent-desktop-win32-x64.exe"


def pin(name, src):
    m = re.search(r'pub const %s: &str = "([^"]+)";' % name, src)
    if not m:
        sys.exit(f"{name} not found in src/lib.rs")
    return m.group(1)


def main():
    out = sys.argv[1]
    src = open(os.path.join(HERE, "src", "lib.rs"), encoding="utf-8").read()
    url, sha512, exe_sha = pin("TARBALL_URL", src), pin("TARBALL_SHA512", src), pin("EXE_SHA256", src)
    if not url.startswith("https://registry.npmjs.org/"):
        sys.exit("the tarball must come from the npm registry")
    with urllib.request.urlopen(url, timeout=120) as r:
        data = r.read()
    got = base64.b64encode(hashlib.sha512(data).digest()).decode()
    if got != sha512:
        sys.exit(f"tarball SHA-512 is {got}, not the pinned {sha512}")
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tar:
        exe = tar.extractfile(tar.getmember(MEMBER)).read()
    got = hashlib.sha256(exe).hexdigest()
    if got != exe_sha:
        sys.exit(f"agent-desktop.exe SHA-256 is {got}, not the pinned {exe_sha}")
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    with open(out, "wb") as f:
        f.write(exe)
    print(f"agent-desktop {len(exe)} bytes, SHA-256 {got} -> {out}")


if __name__ == "__main__":
    main()
