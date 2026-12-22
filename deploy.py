"""Package and deploy AI Camera to KaiOS 2.5.4 (Nokia 6300 4G) over ADB + RDP."""
import argparse
import json
import os
import re
import socket
import subprocess
import sys
import time
import zipfile

ROOT = os.path.dirname(os.path.abspath(__file__))
DIST_DIR = os.path.join(ROOT, "dist")
ZIP_PATH = os.path.join(DIST_DIR, "nokia-ai-cam.zip")
APP_ID = "nokia-ai-cam.local"
MANIFEST_URL = f"app://{APP_ID}/manifest.webapp"

INCLUDE_FILES = [
    "manifest.webapp",
    "index.html",
    "config.json",
    "css/app.css",
    "js/app.js",
    "icons/icon-56.png",
    "icons/icon-112.png",
]


def validate_project():
    errors = []

    manifest_path = os.path.join(ROOT, "manifest.webapp")
    try:
        with open(manifest_path, "r", encoding="utf-8") as f:
            manifest = json.load(f)
    except Exception as exc:
        return [f"manifest.webapp invalid JSON: {exc}"]

    for field in ("name", "launch_path", "type", "permissions", "icons"):
        if field not in manifest:
            errors.append(f"manifest.webapp missing field: {field}")

    for rel in INCLUDE_FILES:
        full = os.path.join(ROOT, rel.replace("/", os.sep))
        if not os.path.isfile(full):
            if rel == "config.json":
                errors.append("Missing config.json (copy config.example.json to config.json and set apiKey)")
            else:
                errors.append(f"Missing required file: {rel}")

    cfg_path = os.path.join(ROOT, "config.json")
    if os.path.isfile(cfg_path):
        try:
            with open(cfg_path, "r", encoding="utf-8") as f:
                json.load(f)
        except Exception as exc:
            errors.append(f"config.json invalid JSON: {exc}")

    # Check Gecko 48 / ES5 compatibility in js/app.js
    js_path = os.path.join(ROOT, "js", "app.js")
    if os.path.isfile(js_path):
        with open(js_path, "r", encoding="utf-8") as f:
            js_src = f.read()
        # Strip block and line comments for cleaner heuristic checks
        no_comments = re.sub(r"/\*.*?\*/", "", js_src, flags=re.S)
        no_comments = re.sub(r"//.*", "", no_comments)
        # Strip string literals
        no_strings = re.sub(r"'(?:\\.|[^'\\])*'|\"(?:\\.|[^\"\\])*\"", "''", no_comments)
        checks = [
            (r"\blet\s+[A-Za-z_$]", "ES6 `let` declaration"),
            (r"\bconst\s+[A-Za-z_$]", "ES6 `const` declaration"),
            (r"=>", "ES6 arrow function"),
            (r"\basync\s+function\b|\bawait\s+", "ES2017 async/await"),
            (r"\?\.", "ES2020 optional chaining `?.`"),
            (r"\?\?", "ES2020 nullish coalescing `??`"),
            (r"`", "ES6 template literal"),
        ]
        for pattern, label in checks:
            if re.search(pattern, no_strings):
                errors.append(f"js/app.js contains {label} (unsafe for Gecko 48)")

    # Check CSS compatibility in css/app.css
    css_path = os.path.join(ROOT, "css", "app.css")
    if os.path.isfile(css_path):
        with open(css_path, "r", encoding="utf-8") as f:
            css_src = f.read()
        css_no_comments = re.sub(r"/\*.*?\*/", "", css_src, flags=re.S)
        for pattern, label in [
            (r"display\s*:\s*grid", "CSS Grid"),
            (r"\bvar\s*\(", "CSS custom properties var()"),
            (r"(?:^|[;\s{])gap\s*:", "flexbox gap"),
        ]:
            if re.search(pattern, css_no_comments, flags=re.I):
                errors.append(f"css/app.css contains {label} (unsafe for Gecko 48)")

    return errors


def build_zip():
    os.makedirs(DIST_DIR, exist_ok=True)
    with zipfile.ZipFile(ZIP_PATH, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for rel in INCLUDE_FILES:
            full = os.path.join(ROOT, rel.replace("/", os.sep))
            zf.write(full, arcname=rel)
    size_kb = os.path.getsize(ZIP_PATH) / 1024.0
    print(f"Built {ZIP_PATH} ({size_kb:.1f} KB, {len(INCLUDE_FILES)} files)")
    return ZIP_PATH


def run_adb(args, check=True, serial=None):
    cmd = ["adb"]
    if serial:
        cmd.extend(["-s", serial])
    cmd.extend(args)
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if check and proc.returncode != 0:
        raise RuntimeError(f"adb {' '.join(args)} failed: {proc.stderr.strip() or proc.stdout.strip()}")
    return proc


class RdpClient:
    """Minimal Firefox OS / KaiOS Remote Debugging Protocol client."""

    def __init__(self, host="127.0.0.1", port=6000, timeout=20.0):
        self.sock = socket.create_connection((host, port), timeout=timeout)
        self.buf = bytearray()

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass

    def _recv_exact(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise RuntimeError("RDP connection closed by phone")
            self.buf.extend(chunk)
        out = bytes(self.buf[:n])
        del self.buf[:n]
        return out

    def recv_json(self):
        while True:
            colon = self.buf.find(b":")
            if colon != -1:
                length = int(self.buf[:colon].decode("ascii"))
                del self.buf[: colon + 1]
                payload = self._recv_exact(length)
                return json.loads(payload.decode("utf-8"))
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError("RDP connection closed while reading header")
            self.buf.extend(chunk)

    def send_json(self, obj):
        # ensure_ascii=True guarantees byte-safe JSON for latin-1 binary chunks
        raw = json.dumps(obj, ensure_ascii=True, separators=(",", ":")).encode("utf-8")
        self.sock.sendall(str(len(raw)).encode("ascii") + b":" + raw)

    def request(self, obj):
        self.send_json(obj)
        resp = self.recv_json()
        if isinstance(resp, dict) and resp.get("error"):
            raise RuntimeError(f"RDP error on {obj.get('type')}: {resp}")
        return resp


def check_phone_ready(serial=None):
    res = run_adb(["devices"], check=True)
    lines = [ln.strip() for ln in res.stdout.splitlines()[1:] if ln.strip()]
    devices = [ln.split()[0] for ln in lines if ln.endswith("\tdevice") or " device" in ln]
    if not devices:
        raise RuntimeError("No ADB device found in 'device' state. Check USB cable.")
    if serial and serial not in devices:
        raise RuntimeError(f"Requested serial {serial} not connected (found: {devices})")
    if not serial:
        serial = devices[0]

    mode = run_adb(["shell", "getprop ro.boot.mode"], check=False, serial=serial).stdout.strip()
    if mode == "charger":
        raise RuntimeError(
            "Phone is currently in charger mode (powered off, charging). "
            "Turn it on into normal KaiOS, wait for boot, then run deploy.py again."
        )

    # Note: non-root shell often gets 'Permission denied' on /data/local/debugger-socket even when it exists;
    # only treat 'No such file' as definitely missing.
    sock_check = run_adb(["shell", "ls /data/local/debugger-socket"], check=False, serial=serial)
    out = (sock_check.stdout + sock_check.stderr).strip()
    if "No such file" in out:
        raise RuntimeError(
            "/data/local/debugger-socket not found. On the phone dial *#*#33284#*#* "
            "or enable ADB & DevTools in Settings -> Device -> Developer."
        )
    return serial


def get_webapps_client(port=6000, serial=None):
    serial = check_phone_ready(serial=serial)
    run_adb(["forward", f"tcp:{port}", "localfilesystem:/data/local/debugger-socket"], serial=serial)
    client = RdpClient("127.0.0.1", port=port)
    greeting = client.recv_json()
    print("RDP connected:", greeting.get("applicationType", "unknown"), f"(serial={serial})")
    tabs = client.request({"to": "root", "type": "listTabs"})
    webapps_actor = tabs.get("webappsActor")
    if not webapps_actor:
        root_info = client.request({"to": "root", "type": "getRoot"})
        webapps_actor = root_info.get("webappsActor")
    if not webapps_actor:
        client.close()
        raise RuntimeError(f"webappsActor not exposed by device: {tabs}")
    return client, webapps_actor


def list_apps_via_rdp(port=6000, serial=None):
    client, webapps_actor = get_webapps_client(port=port, serial=serial)
    try:
        res = client.request({"to": webapps_actor, "type": "getAll"})
        apps = res.get("apps", [])
        print(f"Total apps: {len(apps)}")
        for a in sorted(apps, key=lambda x: (not x.get("removable", False), x.get("name", ""))):
            print(
                f"  removable={str(a.get('removable')):<5} "
                f"type={str(a.get('type')):<10} "
                f"name={a.get('name', '?')!r:<28} "
                f"manifest={a.get('manifestURL', '')}"
            )
    finally:
        client.close()


def uninstall_via_rdp(manifest_urls, port=6000, serial=None):
    client, webapps_actor = get_webapps_client(port=port, serial=serial)
    try:
        for url in manifest_urls:
            try:
                res = client.request({"to": webapps_actor, "type": "uninstall", "manifestURL": url})
                print(f"Uninstalled {url}: {res}")
            except Exception as exc:
                print(f"Failed {url}: {exc}")
    finally:
        client.close()


def install_via_rdp(zip_path, port=6000, launch=True, serial=None):
    with open(zip_path, "rb") as f:
        data = f.read()

    client, webapps_actor = get_webapps_client(port=port, serial=serial)
    try:
        try:
            client.request({"to": webapps_actor, "type": "close", "manifestURL": MANIFEST_URL})
            time.sleep(0.5)
        except Exception:
            pass

        print(f"Uploading package ({len(data)} bytes) via {webapps_actor}...")
        upload = client.request({"to": webapps_actor, "type": "uploadPackage"})
        upload_actor = upload.get("actor")
        if not upload_actor:
            raise RuntimeError(f"Unexpected uploadPackage reply: {upload}")

        chunk_size = 32768
        for offset in range(0, len(data), chunk_size):
            part = data[offset : offset + chunk_size].decode("latin-1")
            client.request({"to": upload_actor, "type": "chunk", "chunk": part})
        client.request({"to": upload_actor, "type": "done"})

        print(f"Installing {APP_ID}...")
        install_res = client.request(
            {
                "to": webapps_actor,
                "type": "install",
                "appId": APP_ID,
                "upload": upload_actor,
            }
        )
        print("Install reply:", install_res)

        if launch:
            try:
                client.request(
                    {
                        "to": webapps_actor,
                        "type": "launch",
                        "manifestURL": MANIFEST_URL,
                    }
                )
                print(f"Launched {MANIFEST_URL}")
            except Exception as exc:
                print(f"Note: installed OK, auto-launch skipped ({exc})")
    finally:
        client.close()


def main():
    parser = argparse.ArgumentParser(description="Build & deploy AI Camera to Nokia 6300 4G (KaiOS).")
    parser.add_argument("--pack-only", action="store_true", help="Only validate and create dist/nokia-ai-cam.zip")
    parser.add_argument("--no-launch", action="store_true", help="Install without launching the app")
    parser.add_argument("--port", type=int, default=6000, help="Local TCP port for ADB forward")
    parser.add_argument("--serial", type=str, default=None, help="ADB device serial (default: first connected device)")
    parser.add_argument("--list", action="store_true", help="List installed apps on phone via RDP")
    parser.add_argument("--uninstall", nargs="+", metavar="MANIFEST_URL", help="Uninstall apps by manifestURL")
    args = parser.parse_args()

    if args.list:
        try:
            list_apps_via_rdp(port=args.port, serial=args.serial)
        except Exception as exc:
            print(f"List failed: {exc}", file=sys.stderr)
            sys.exit(1)
        return

    if args.uninstall:
        try:
            uninstall_via_rdp(args.uninstall, port=args.port, serial=args.serial)
        except Exception as exc:
            print(f"Uninstall failed: {exc}", file=sys.stderr)
            sys.exit(1)
        return

    errors = validate_project()
    if errors:
        print("Validation errors:")
        for err in errors:
            print("  -", err)
        sys.exit(1)

    zip_path = build_zip()
    if args.pack_only:
        print("Pack-only mode complete.")
        return

    try:
        install_via_rdp(zip_path, port=args.port, launch=not args.no_launch, serial=args.serial)
    except Exception as exc:
        print(f"Deploy failed: {exc}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
