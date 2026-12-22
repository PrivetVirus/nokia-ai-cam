"""List all system & user apps on KaiOS 2.5.4 (non-root) via a temporary certified helper."""
import argparse
import io
import json
import socket
import subprocess
import sys
import time
import zipfile

APP_ID = "nokia-app-inspector-tmp.local"
MANIFEST_URL = f"app://{APP_ID}/manifest.webapp"

MANIFEST = {
    "version": "1.0.0",
    "name": "App Inspector",
    "description": "Temporary non-root app list inspector",
    "launch_path": "/index.html",
    "type": "certified",
    "origin": f"app://{APP_ID}",
    "permissions": {
        "webapps-manage": {"description": "Read installed apps list"}
    },
    "icons": {"56": "/icon.png"},
}

PNG_1X1 = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x1f\x15c4\x00\x00\x00\rIDATx\x9cc`\x00\x02\x00"
    b"\x00\x05\x00\x01\x0d\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
)


class RdpClient:
    def __init__(self, port=6000, timeout=12.0):
        self.sock = socket.create_connection(("127.0.0.1", port), timeout=timeout)
        self.buf = bytearray()

    def close(self):
        self.sock.close()

    def recv(self):
        while True:
            c = self.buf.find(b":")
            if c != -1:
                n = int(self.buf[:c].decode("ascii"))
                del self.buf[: c + 1]
                while len(self.buf) < n:
                    chunk = self.sock.recv(65536)
                    if not chunk:
                        raise RuntimeError("EOF")
                    self.buf.extend(chunk)
                out = bytes(self.buf[:n])
                del self.buf[:n]
                return json.loads(out.decode("utf-8"))
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError("EOF")
            self.buf.extend(chunk)

    def req(self, obj):
        raw = json.dumps(obj, ensure_ascii=True, separators=(",", ":")).encode("utf-8")
        self.sock.sendall(str(len(raw)).encode("ascii") + b":" + raw)
        return self.recv()

    def read_long(self, res):
        val = res.get("result")
        if isinstance(val, dict) and val.get("type") == "longString":
            return self.req({"to": val["actor"], "type": "substring", "start": 0, "end": val["length"]}).get("substring", "")
        return val


def build_helper_zip():
    bio = io.BytesIO()
    with zipfile.ZipFile(bio, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("manifest.webapp", json.dumps(MANIFEST))
        zf.writestr("index.html", "<!DOCTYPE html><html><body>Inspector</body></html>")
        zf.writestr("icon.png", PNG_1X1)
    return bio.getvalue()


def main():
    parser = argparse.ArgumentParser(description="List all apps on KaiOS 2.5.4 without root.")
    parser.add_argument("--serial", default=None, help="ADB device serial")
    parser.add_argument("--port", type=int, default=6000, help="Local RDP forward port")
    args = parser.parse_args()

    cmd = ["adb"]
    if args.serial:
        cmd.extend(["-s", args.serial])
    cmd.extend(["forward", f"tcp:{args.port}", "localfilesystem:/data/local/debugger-socket"])
    subprocess.run(cmd, check=True)

    client = RdpClient(port=args.port)
    try:
        client.recv()
        wa = client.req({"to": "root", "type": "listTabs"})["webappsActor"]
        data = build_helper_zip()
        ua = client.req({"to": wa, "type": "uploadPackage"})["actor"]
        client.req({"to": ua, "type": "chunk", "chunk": data.decode("latin-1")})
        client.req({"to": ua, "type": "done"})
        res = client.req({"to": wa, "type": "install", "appId": APP_ID, "upload": ua})
        if res.get("error"):
            raise RuntimeError(f"Install failed: {res}")

        client.req({"to": wa, "type": "launch", "manifestURL": MANIFEST_URL})
        time.sleep(1.0)
        ca = client.req({"to": wa, "type": "getAppActor", "manifestURL": MANIFEST_URL})["actor"]["consoleActor"]

        js = """
        (function() {
          window._appsDump = 'pending';
          var r = navigator.mozApps.mgmt.getAll();
          r.onsuccess = function() {
            window._appsDump = JSON.stringify(r.result.map(function(a) {
              return {
                name: a.manifest && a.manifest.name,
                type: a.manifest && a.manifest.type,
                role: (a.manifest && a.manifest.role) || '',
                enabled: a.enabled,
                removable: a.removable,
                manifestURL: a.manifestURL
              };
            }));
          };
          r.onerror = function() { window._appsDump = 'ERR:' + (r.error && r.error.name); };
          return 'started';
        })()
        """
        client.req({"to": ca, "type": "evaluateJS", "text": js})
        raw = "pending"
        for _ in range(30):
            time.sleep(0.25)
            raw = client.read_long(client.req({"to": ca, "type": "evaluateJS", "text": "window._appsDump"}))
            if isinstance(raw, str) and raw != "pending":
                break

        if not (isinstance(raw, str) and raw.startswith("[")):
            print("Unexpected result:", raw, file=sys.stderr)
            return

        apps = json.loads(raw)
        print(f"Total apps: {len(apps)}")
        for a in sorted(apps, key=lambda x: (not x["enabled"], x["manifestURL"])):
            print(
                f"  en={str(a['enabled']):<5} rem={str(a['removable']):<5} "
                f"type={str(a['type']):<10} role={a['role']:<11} "
                f"name={str(a['name'])!r:<24} {a['manifestURL']}"
            )
    finally:
        try:
            wa = client.req({"to": "root", "type": "listTabs"})["webappsActor"]
            client.req({"to": wa, "type": "uninstall", "manifestURL": MANIFEST_URL})
        except Exception:
            pass
        client.close()


if __name__ == "__main__":
    main()
