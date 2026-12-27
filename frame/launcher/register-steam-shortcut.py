#!/usr/bin/env python3
"""Register or update VR Lobby as a non-Steam VR shortcut via Steam's CEF debug port.

Uses Python stdlib only. Connects to http://127.0.0.1:8080/json (SharedJSContext),
idempotently adds/updates the VR Lobby shortcut, icon, custom artwork (types 0..3),
and registers vr-lobby.vrmanifest in ~/.config/openvr/config/appconfig.json.
"""

from __future__ import annotations

import base64
import json
import os
import socket
import struct
import sys
import tempfile
import urllib.request
from pathlib import Path

DEVTOOLS = "http://127.0.0.1:8080/json"
APP_NAME = "VR Lobby"
APP_DIR = Path.home() / "Applications" / "vr-lobby"
EXE_PATH = APP_DIR / "vr-lobby.sh"
ART_DIR = APP_DIR / "art"
ICON_PATH = ART_DIR / "icon.png"
VRMANIFEST_PATH = APP_DIR / "vr-lobby.vrmanifest"
APPCONFIG_PATH = Path.home() / ".config" / "openvr" / "config" / "appconfig.json"

# Steam's ELibraryAssetType on Frame: 0=grid(600x900), 1=hero(1920x620),
# 2=logo(1280x480), 3=wide(920x430). Do NOT use 4 here (Frame maps 4 to Header);
# icons are set via SteamClient.Apps.SetShortcutIcon.
ART_SLOTS = {
    0: ART_DIR / "grid.png",
    1: ART_DIR / "hero.png",
    2: ART_DIR / "logo.png",
    3: ART_DIR / "wide.png",
}


def target_ws() -> str:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(DEVTOOLS, timeout=5) as resp:
        targets = json.load(resp)
    if isinstance(targets, list):
        for t in targets:
            if isinstance(t, dict) and t.get("title") == "SharedJSContext":
                url = t.get("webSocketDebuggerUrl")
                if isinstance(url, str) and url.startswith("ws://"):
                    return url
    raise RuntimeError("SharedJSContext not found on http://127.0.0.1:8080/json; is Steam running?")


class WS:
    """Minimal RFC 6455 loopback client for CDP Runtime.evaluate."""

    def __init__(self, url: str, timeout: float = 30.0) -> None:
        host_port, path = url[len("ws://") :].split("/", 1)
        host, port = host_port.split(":", 1)
        self.s = socket.create_connection((host, int(port)), timeout=timeout)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        self.s.sendall(
            (
                f"GET /{path} HTTP/1.1\r\n"
                f"Host: {host_port}\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                f"Sec-WebSocket-Key: {key}\r\n"
                "Sec-WebSocket-Version: 13\r\n\r\n"
            ).encode("ascii")
        )
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.s.recv(4096)
            if not chunk:
                self.s.close()
                raise EOFError("WebSocket handshake closed early")
            buf += chunk
        if b" 101 " not in buf.split(b"\r\n", 1)[0]:
            self.s.close()
            raise RuntimeError("WebSocket handshake failed")
        self.rest = buf.split(b"\r\n\r\n", 1)[1]

    def close(self) -> None:
        try:
            self.s.close()
        except OSError:
            pass

    def _read(self, n: int) -> bytes:
        while len(self.rest) < n:
            chunk = self.s.recv(65536)
            if not chunk:
                raise EOFError("WebSocket closed")
            self.rest += chunk
        out, self.rest = self.rest[:n], self.rest[n:]
        return out

    def _send_frame(self, opcode: int, data: bytes) -> None:
        mask = os.urandom(4)
        n = len(data)
        if n < 126:
            head = bytes([0x80 | opcode, 0x80 | n])
        elif n < 65536:
            head = bytes([0x80 | opcode, 0x80 | 126]) + struct.pack(">H", n)
        else:
            head = bytes([0x80 | opcode, 0x80 | 127]) + struct.pack(">Q", n)
        self.s.sendall(head + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def send(self, text: str) -> None:
        self._send_frame(0x1, text.encode("utf-8"))

    def recv(self) -> str:
        msg = b""
        while True:
            b0, b1 = self._read(2)
            opcode = b0 & 0x0F
            masked = bool(b1 & 0x80)
            n = b1 & 0x7F
            if n == 126:
                n = struct.unpack(">H", self._read(2))[0]
            elif n == 127:
                n = struct.unpack(">Q", self._read(8))[0]
            mask = self._read(4) if masked else None
            payload = self._read(n)
            if mask is not None:
                payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
            if opcode == 0x8:
                raise EOFError("WebSocket closed by peer")
            if opcode == 0x9:
                self._send_frame(0xA, payload)
                continue
            if opcode == 0xA:
                continue
            msg += payload
            if b0 & 0x80:
                return msg.decode("utf-8")


def evaluate(js: str, timeout: float = 60.0):
    ws = WS(target_ws(), timeout=timeout)
    try:
        ws.send(
            json.dumps(
                {
                    "id": 1,
                    "method": "Runtime.evaluate",
                    "params": {
                        "expression": js,
                        "awaitPromise": True,
                        "returnByValue": True,
                    },
                }
            )
        )
        while True:
            msg = json.loads(ws.recv())
            if isinstance(msg, dict) and msg.get("id") == 1:
                break
    finally:
        ws.close()
    res = msg.get("result", {})
    if "exceptionDetails" in res:
        raise RuntimeError("JS error: " + json.dumps(res["exceptionDetails"])[:800])
    return res.get("result", {}).get("value")


def write_vrmanifest(appid: int) -> None:
    manifest = {
        "source": "builtin",
        "applications": [
            {
                "app_key": f"steam.app.{appid}",
                "launch_type": "binary",
                "binary_path_linux": str(EXE_PATH),
                "binary_path_linux_arm": str(EXE_PATH),
                "working_directory": str(APP_DIR),
                "image_path": str(ICON_PATH),
                "image_path_capsule": str(ART_SLOTS[0]),
                "is_internal": True,
                "strings": {
                    "en_us": {
                        "name": APP_NAME,
                    }
                },
            }
        ],
    }
    VRMANIFEST_PATH.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
        "w", encoding="utf-8", dir=str(VRMANIFEST_PATH.parent), delete=False
    ) as tmp:
        json.dump(manifest, tmp, indent=2)
        tmp.write("\n")
        tmp_path = Path(tmp.name)
    os.replace(tmp_path, VRMANIFEST_PATH)

    APPCONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    if APPCONFIG_PATH.exists():
        with APPCONFIG_PATH.open("r", encoding="utf-8") as f:
            cfg = json.load(f)
        if not isinstance(cfg, dict):
            cfg = {}
    else:
        cfg = {}
    paths = cfg.get("manifest_paths")
    if not isinstance(paths, list):
        paths = []
    manifest_str = str(VRMANIFEST_PATH)
    if manifest_str not in paths:
        paths.append(manifest_str)
        cfg["manifest_paths"] = paths
        with tempfile.NamedTemporaryFile(
            "w", encoding="utf-8", dir=str(APPCONFIG_PATH.parent), delete=False
        ) as tmp:
            json.dump(cfg, tmp, indent=2)
            tmp.write("\n")
            tmp_path = Path(tmp.name)
        os.replace(tmp_path, APPCONFIG_PATH)


def main() -> None:
    if not EXE_PATH.exists():
        sys.exit(f"Missing launcher script: {EXE_PATH}")
    if not ICON_PATH.exists():
        sys.exit(f"Missing icon: {ICON_PATH}")

    images = []
    for asset_type, path in ART_SLOTS.items():
        if not path.exists():
            sys.exit(f"Missing artwork file: {path}")
        b64 = base64.b64encode(path.read_bytes()).decode("ascii")
        images.append([asset_type, "png", b64])

    js = f"""(async () => {{
      const appName = {json.dumps(APP_NAME)};
      const exePath = {json.dumps(str(EXE_PATH))};
      const startDir = {json.dumps(str(APP_DIR))};
      const iconPath = {json.dumps(str(ICON_PATH))};
      const images = {json.dumps(images)};
      const warnings = [];

      const shortcuts = appStore.allApps.filter(a => a.app_type === 1073741824);
      let existing = null;
      for (const a of shortcuts) {{
        let d = typeof appDetailsStore !== "undefined" && appDetailsStore.GetAppDetails(a.appid);
        if (!d && typeof SteamClient.Apps.RegisterForAppDetails === "function") {{
          d = await new Promise(ok => {{
            let reg;
            const timer = setTimeout(() => {{ if (reg) reg.unregister(); ok(null); }}, 3000);
            reg = SteamClient.Apps.RegisterForAppDetails(a.appid, x => {{
              clearTimeout(timer);
              setTimeout(() => reg && reg.unregister());
              ok(x);
            }});
          }});
        }}
        const exe = d && d.strShortcutExe ? String(d.strShortcutExe) : "";
        if (a.display_name === appName || exe.includes("/vr-lobby/vr-lobby.sh")) {{
          existing = a.appid;
          break;
        }}
      }}

      let created = false;
      let id = existing;
      if (id === null) {{
        id = await SteamClient.Apps.AddShortcut(appName, exePath, "", "");
        created = true;
      }}

      SteamClient.Apps.SetShortcutName(id, appName);
      SteamClient.Apps.SetShortcutExe(id, exePath);
      SteamClient.Apps.SetShortcutStartDir(id, startDir);
      if (typeof SteamClient.Apps.SetShortcutSortAs === "function") {{
        SteamClient.Apps.SetShortcutSortAs(id, appName);
      }}
      SteamClient.Apps.SetShortcutIcon(id, iconPath);
      if (typeof SteamClient.Apps.SetShortcutIsVR === "function") {{
        SteamClient.Apps.SetShortcutIsVR(id, true);
      }} else {{
        warnings.push("SteamClient.Apps.SetShortcutIsVR unavailable");
      }}

      if (typeof SteamClient.Apps.SetCustomArtworkForApp !== "function") {{
        throw new Error("SteamClient.Apps.SetCustomArtworkForApp unavailable");
      }}
      for (const [type, ext, data] of images) {{
        if (typeof SteamClient.Apps.ClearCustomArtworkForApp === "function") {{
          try {{ await SteamClient.Apps.ClearCustomArtworkForApp(id, type); }} catch (e) {{}}
        }}
        await SteamClient.Apps.SetCustomArtworkForApp(id, data, ext, type);
      }}

      return {{ appid: id, created, warnings }};
    }})()"""

    res = evaluate(js, timeout=60.0)
    appid = int(res["appid"])
    write_vrmanifest(appid)
    rungameid = (appid << 32) | 0x02000000
    print(
        json.dumps(
            {
                "appid": appid,
                "rungameid": rungameid,
                "created": bool(res.get("created")),
                "warnings": res.get("warnings", []),
                "vrmanifest": str(VRMANIFEST_PATH),
                "appconfig": str(APPCONFIG_PATH),
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
