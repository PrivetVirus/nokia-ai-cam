"""Inspect live AI Camera DOM, camera capabilities, and console errors over ADB + RDP."""
import argparse
import json
import socket
import subprocess
import time

MANIFEST_URL = "app://nokia-ai-cam.local/manifest.webapp"


class RdpClient:
    def __init__(self, port=6000, timeout=10.0):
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


def main():
    parser = argparse.ArgumentParser(description="Inspect running AI Camera on Nokia 6300 4G.")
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
        app_res = client.req({"to": wa, "type": "getAppActor", "manifestURL": MANIFEST_URL})
        if "actor" not in app_res:
            client.req({"to": wa, "type": "launch", "manifestURL": MANIFEST_URL})
            time.sleep(1.5)
            app_res = client.req({"to": wa, "type": "getAppActor", "manifestURL": MANIFEST_URL})

        ca = app_res["actor"]["consoleActor"]
        js = """
        (function() {
          var cfg = JSON.parse(localStorage.getItem('nokia_ai_cam_config_v1') || '{}');
          var vf = document.getElementById('viewfinder');
          var cam = vf && vf.mozSrcObject;
          var caps = (cam && cam.capabilities) || {};
          var hist = JSON.parse(localStorage.getItem('nokia_ai_cam_history_v1') || '[]');
          return JSON.stringify({
            configVersion: cfg.configVersion,
            mode: cfg.mode,
            url: cfg.url,
            model: cfg.model,
            hasApiKey: !!cfg.apiKey,
            previewRotation: cfg.previewRotation,
            captureRotation: cfg.rotation,
            timeoutMs: cfg.timeoutMs,
            videoWidth: vf ? vf.videoWidth : 0,
            videoHeight: vf ? vf.videoHeight : 0,
            videoPaused: vf ? vf.paused : null,
            sensorAngle: cam ? cam.sensorAngle : null,
            zoom: cam ? cam.zoom : null,
            zoomStepsCount: (caps.zoomRatios || []).length,
            historyCount: hist.length,
            lastStatus: hist[0] ? hist[0].status : null,
            lastInfo: hist[0] ? hist[0].info : null
          });
        })()
        """
        state_json = client.req({"to": ca, "type": "evaluateJS", "text": js}).get("result")
        print("APP STATE:")
        print(json.dumps(json.loads(state_json), ensure_ascii=False, indent=2))
        msgs = client.req({"to": ca, "type": "getCachedMessages", "messageTypes": ["ConsoleAPI", "PageError"]}).get("messages", [])
        print(f"CONSOLE MESSAGES: {len(msgs)}")
        for m in msgs:
            print(" ", m)
    finally:
        client.close()


if __name__ == "__main__":
    main()
