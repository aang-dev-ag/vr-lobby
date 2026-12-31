#!/usr/bin/env python3
"""Register, update, or remove Frame Communicator as a non-Steam shortcut via Steam's CEF debug port.

Uses Python stdlib only. Connects to http://127.0.0.1:8080/json (SharedJSContext). Because Frame Communicator is
a background SteamVR overlay rather than a scene app, it sets OpenVR=0 and does not write a .vrmanifest.
"""

from __future__ import annotations

import base64
import json
import os
import socket
import struct
import sys
import urllib.request
from pathlib import Path

DEVTOOLS = "http://127.0.0.1:8080/json"
APP_NAME = "Frame Communicator"
APP_DIR = Path(os.environ.get("XDG_DATA_HOME") or (Path.home() / ".local" / "share")) / "frame-communicator"
EXE_PATH = APP_DIR / "launch.sh"
ART_DIR = APP_DIR / "art"
ICON_PATH = ART_DIR / "icon.png"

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


FIND_SHORTCUT_JS = """
      const shortcuts = appStore.allApps.filter(a => a.app_type === 1073741824);
      let existing = null;
      for (const a of shortcuts) {
        let d = typeof appDetailsStore !== "undefined" && appDetailsStore.GetAppDetails(a.appid);
        if (!d && typeof SteamClient.Apps.RegisterForAppDetails === "function") {
          d = await new Promise(ok => {
            let reg;
            const timer = setTimeout(() => { if (reg) reg.unregister(); ok(null); }, 3000);
            reg = SteamClient.Apps.RegisterForAppDetails(a.appid, x => {
              clearTimeout(timer);
              setTimeout(() => reg && reg.unregister());
              ok(x);
            });
          });
        }
        const exe = d && d.strShortcutExe ? String(d.strShortcutExe) : "";
        if (a.display_name === appName || exe.includes("/frame-communicator/")) {
          existing = a.appid;
          break;
        }
      }
"""


def register() -> None:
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
{FIND_SHORTCUT_JS}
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
      if (typeof SteamClient.Apps.SetShortcutLaunchOptions === "function") {{
        SteamClient.Apps.SetShortcutLaunchOptions(id, "");
      }}
      if (typeof SteamClient.Apps.SetShortcutIsVR === "function") {{
        SteamClient.Apps.SetShortcutIsVR(id, false);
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
    rungameid = (appid << 32) | 0x02000000
    print(
        json.dumps(
            {
                "appid": appid,
                "rungameid": rungameid,
                "created": bool(res.get("created")),
                "warnings": res.get("warnings", []),
            },
            indent=2,
        )
    )


def remove() -> None:
    js = f"""(async () => {{
      const appName = {json.dumps(APP_NAME)};
{FIND_SHORTCUT_JS}
      if (existing === null) {{
        return {{ removed: false, appid: null }};
      }}
      if (typeof SteamClient.Apps.ClearCustomArtworkForApp === "function") {{
        for (const type of [0, 1, 2, 3]) {{
          try {{ await SteamClient.Apps.ClearCustomArtworkForApp(existing, type); }} catch (e) {{}}
        }}
      }}
      await SteamClient.Apps.RemoveShortcut(existing);
      return {{ removed: true, appid: existing }};
    }})()"""

    res = evaluate(js, timeout=30.0)
    print(
        json.dumps(
            {
                "removed": bool(res.get("removed")),
                "appid": int(res["appid"]) if res.get("appid") is not None else None,
            },
            indent=2,
        )
    )


def main() -> None:
    args = sys.argv[1:]
    if not args:
        register()
    elif args == ["--remove"]:
        remove()
    elif args in (["-h"], ["--help"]):
        print(f"Usage: {sys.argv[0]} [--remove]")
    else:
        sys.exit(f"Usage: {sys.argv[0]} [--remove]")


if __name__ == "__main__":
    main()
