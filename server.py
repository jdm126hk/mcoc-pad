#!/usr/bin/env python3
"""
MCOC Pad — Zero-dependency MacBook Companion Server for Marvel Contest of Champions.

Serves the Mobile Controller PWA and handles ultra-low-latency RFC 6455 WebSocket
connections on a single port (default 8765), injecting native macOS keyboard events
via CoreGraphics (Quartz) for BlueStacks Air / BlueStacks.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import json
import logging
import mimetypes
import os
import platform
import re
import signal
import socket
import struct
import subprocess
import sys
import time
import urllib.request
import webbrowser
from pathlib import Path
from typing import Any, Optional
from urllib.parse import parse_qs, urlparse

from keyboard_macos import (
    DEFAULT_KEYMAP,
    MACOS_KEYCODES,
    BaseKeyboardBackend,
    create_keyboard_backend,
)

APP_VERSION = "1.0.7"
IS_FROZEN = bool(getattr(sys, "frozen", False))
BASE_DIR = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))
WEB_DIR = BASE_DIR / "web"


def _resolve_keymap_path() -> Path:
    if not IS_FROZEN:
        return Path(__file__).resolve().parent / "keymap.json"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "MCOC Pad" / "keymap.json"
    if sys.platform == "win32":
        appdata = os.environ.get("APPDATA")
        if appdata:
            return Path(appdata) / "MCOC Pad" / "keymap.json"
    return Path.home() / ".mcoc_pad" / "keymap.json"


KEYMAP_PATH = _resolve_keymap_path()

WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

MIME_OVERRIDES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
}

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%H:%M:%S",
)
logger = logging.getLogger("mcoc_pad.server")


def get_lan_ip() -> str:
    """Detect the primary LAN IPv4 address of this machine without sending traffic."""
    candidates = [("8.8.8.8", 80), ("10.255.255.255", 1)]
    for host, port in candidates:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.connect((host, port))
            ip = sock.getsockname()[0]
            if ip and not ip.startswith("127."):
                return ip
        except OSError:
            continue
        finally:
            sock.close()
    return "127.0.0.1"


_IPV4_RE = re.compile(r"\b(\d{1,3}(?:\.\d{1,3}){3})\b")
_USB_PHONE_HINTS = (
    "iphone",
    "ipad",
    "apple mobile device",
    "remote ndis",
    "rndis",
    "android",
    "tether",
)
_USB_ETHERNET_EXCLUDE = (
    "10/100",
    "gigabit",
    "realtek",
    "asix",
    "ax88",
    "dock",
    "thunderbolt",
)
_WIFI_HINTS = ("wi-fi", "wifi", "wireless", "wlan", "802.11", "airport")
_WIN_VIRTUAL_EXCLUDE = (
    "vethernet",
    "wsl",
    "virtualbox",
    "vmware",
    "hyper-v",
    "loopback",
    "zerotier",
    "tailscale",
    "wireguard",
    "tap-windows",
    "bluetooth",
)


def _is_valid_ipv4(ip: str) -> bool:
    parts = ip.split(".")
    if len(parts) != 4:
        return False
    try:
        nums = [int(p) for p in parts]
    except ValueError:
        return False
    if any(n < 0 or n > 255 for n in nums):
        return False
    if nums[0] in (0, 127, 255):
        return False
    if nums[0] == 169 and nums[1] == 254:
        return False
    return True


def _classify_interface(device: str, label: str, ip: str) -> str:
    combined = f"{device} {label}".lower()
    if ip.startswith("172.20.10.") or ip.startswith("192.168.42."):
        return "usb"
    if any(hint in combined for hint in _USB_PHONE_HINTS):
        return "usb"
    if "usb" in combined and not any(ex in combined for ex in _USB_ETHERNET_EXCLUDE):
        return "usb"
    if any(hint in combined for hint in _WIFI_HINTS):
        return "wifi"
    return "lan"


def _parse_macos_interfaces(
    hardware_ports_out: str, ifconfig_out: str
) -> list[dict[str, str]]:
    hw_ports: dict[str, str] = {}
    current_port = ""
    for raw_line in hardware_ports_out.splitlines():
        line = raw_line.strip()
        if line.startswith("Hardware Port:"):
            current_port = line.split(":", 1)[1].strip()
        elif line.startswith("Device:") and current_port:
            dev = line.split(":", 1)[1].strip()
            if dev:
                hw_ports[dev] = current_port

    usb_devices = {
        dev
        for dev, port_name in hw_ports.items()
        if _classify_interface(dev, port_name, "0.0.0.0") == "usb"
    }

    skip_prefixes = (
        "lo",
        "utun",
        "awdl",
        "llw",
        "gif",
        "stf",
        "anpi",
        "ap",
        "vmnet",
        "vmenet",
        "docker",
    )

    blocks: list[tuple[str, list[str]]] = []
    cur_dev = ""
    cur_lines: list[str] = []
    for line in ifconfig_out.splitlines():
        if line and not line[0].isspace() and ":" in line:
            if cur_dev:
                blocks.append((cur_dev, cur_lines))
            cur_dev = line.split(":", 1)[0].strip()
            cur_lines = [line]
        elif cur_dev:
            cur_lines.append(line)
    if cur_dev:
        blocks.append((cur_dev, cur_lines))

    results: list[dict[str, str]] = []
    seen_ips: set[str] = set()

    for dev, lines in blocks:
        if any(dev.startswith(prefix) for prefix in skip_prefixes):
            continue

        ips: list[str] = []
        members: list[str] = []
        for line in lines[1:]:
            stripped = line.strip()
            if stripped.startswith("inet "):
                parts = stripped.split()
                if len(parts) >= 2 and _is_valid_ipv4(parts[1]):
                    ips.append(parts[1])
            elif stripped.startswith("member:"):
                parts = stripped.split()
                if len(parts) >= 2:
                    members.append(parts[1])

        if not ips:
            continue

        for ip in ips:
            if ip in seen_ips:
                continue

            if dev.startswith("bridge"):
                is_usb_bridge = any(m in usb_devices for m in members) or (
                    dev == "bridge100" and ip.startswith("192.168.2.")
                )
                if not is_usb_bridge:
                    continue
                kind = "usb"
                label = "USB 網路共享"
            else:
                label = hw_ports.get(dev, dev)
                kind = _classify_interface(dev, label, ip)
                if kind == "usb" and label == dev:
                    label = "iPhone USB" if ip.startswith("172.20.10.") else "USB 連線"

            seen_ips.add(ip)
            results.append({"kind": kind, "label": label, "device": dev, "ip": ip})

    return results


def _parse_windows_interfaces(ipconfig_out: str) -> list[dict[str, str]]:
    sections: list[tuple[str, list[str]]] = []
    cur_header = ""
    cur_lines: list[str] = []
    for raw_line in ipconfig_out.splitlines():
        line = raw_line.rstrip()
        if line and not line[0].isspace() and line.endswith(":"):
            if cur_header:
                sections.append((cur_header, cur_lines))
            cur_header = line[:-1].strip()
            cur_lines = []
        elif cur_header and line.strip():
            cur_lines.append(line.strip())
    if cur_header:
        sections.append((cur_header, cur_lines))

    results: list[dict[str, str]] = []
    seen_ips: set[str] = set()

    for header, lines in sections:
        desc_text = header
        ips: list[str] = []
        for line in lines:
            lower = line.lower()
            if "ipv4" in lower:
                match = _IPV4_RE.search(line)
                if match and _is_valid_ipv4(match.group(1)):
                    ips.append(match.group(1))
            elif ":" in line:
                key_part, val_part = line.split(":", 1)
                key_l = key_part.lower()
                if "description" in key_l or "描述" in key_part:
                    desc_text = f"{header} {val_part.strip()}"

        if not ips:
            continue

        desc_lower = desc_text.lower()
        for ip in ips:
            if ip in seen_ips:
                continue
            is_known_usb_ip = ip.startswith("172.20.10.") or ip.startswith("192.168.42.")
            if not is_known_usb_ip and any(v in desc_lower for v in _WIN_VIRTUAL_EXCLUDE):
                continue

            kind = _classify_interface(header, desc_text, ip)
            if kind == "usb":
                if "apple" in desc_lower or "iphone" in desc_lower or ip.startswith("172.20.10."):
                    label = "iPhone USB"
                elif "rndis" in desc_lower or "android" in desc_lower or ip.startswith("192.168.42."):
                    label = "Android USB"
                else:
                    label = "USB 連線"
            elif kind == "wifi":
                label = "Wi-Fi"
            else:
                label = header

            seen_ips.add(ip)
            results.append({"kind": kind, "label": label, "device": header, "ip": ip})

    return results


def detect_network_interfaces() -> list[dict[str, str]]:
    """Discover active USB tethering, Wi-Fi, and LAN IPv4 interfaces (zero dependencies)."""
    try:
        if sys.platform == "darwin":
            hw_res = subprocess.run(
                ["networksetup", "-listallhardwareports"],
                capture_output=True,
                text=True,
                errors="replace",
                timeout=1.5,
            )
            if_res = subprocess.run(
                ["ifconfig"],
                capture_output=True,
                text=True,
                errors="replace",
                timeout=1.5,
            )
            return _parse_macos_interfaces(hw_res.stdout, if_res.stdout)

        if sys.platform == "win32":
            kwargs: dict[str, Any] = {
                "capture_output": True,
                "text": True,
                "errors": "replace",
                "timeout": 1.5,
            }
            no_window = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            if no_window:
                kwargs["creationflags"] = no_window
            res = subprocess.run(["ipconfig", "/all"], **kwargs)
            return _parse_windows_interfaces(res.stdout)

        # Linux / other POSIX fallback
        res = subprocess.run(
            ["ip", "-4", "-o", "addr", "show"],
            capture_output=True,
            text=True,
            errors="replace",
            timeout=1.5,
        )
        items: list[dict[str, str]] = []
        seen: set[str] = set()
        for line in res.stdout.splitlines():
            parts = line.split()
            if len(parts) < 4:
                continue
            dev = parts[1]
            ip = parts[3].split("/", 1)[0]
            if not _is_valid_ipv4(ip) or ip in seen:
                continue
            if dev.startswith(("lo", "docker", "br-", "veth", "virbr")):
                continue
            seen.add(ip)
            kind = _classify_interface(dev, dev, ip)
            label = "USB 連線" if kind == "usb" else ("Wi-Fi" if kind == "wifi" else dev)
            items.append({"kind": kind, "label": label, "device": dev, "ip": ip})
        return items
    except Exception:
        return []


def load_keymap() -> dict[str, str]:
    keymap = dict(DEFAULT_KEYMAP)
    if KEYMAP_PATH.exists():
        try:
            saved = json.loads(KEYMAP_PATH.read_text(encoding="utf-8"))
            if isinstance(saved, dict):
                for action, key in saved.items():
                    if action in DEFAULT_KEYMAP and isinstance(key, str):
                        norm = key.strip().lower()
                        if norm in MACOS_KEYCODES:
                            keymap[action] = norm
        except Exception as exc:
            logger.warning("Failed reading %s (%s); using defaults.", KEYMAP_PATH.name, exc)
    return keymap


def save_keymap(keymap: dict[str, str]) -> None:
    try:
        KEYMAP_PATH.parent.mkdir(parents=True, exist_ok=True)
        KEYMAP_PATH.write_text(
            json.dumps(keymap, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
    except Exception as exc:
        logger.warning("Could not persist keymap.json: %s", exc)


class WebSocketConnection:
    """Minimal, spec-compliant RFC 6455 WebSocket wrapper over asyncio streams."""

    def __init__(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
        role: str,
        peer: str,
    ) -> None:
        self.reader = reader
        self.writer = writer
        self.role = role
        self.peer = peer
        self.closed = False
        self._transport_closed = False
        self._send_lock = asyncio.Lock()

    async def send_text(self, text: str) -> None:
        if self.closed:
            return
        await self._send_frame(0x1, text.encode("utf-8"))

    async def send_json(self, payload: dict[str, Any]) -> None:
        await self.send_text(json.dumps(payload, separators=(",", ":")))

    async def send_pong(self, payload: bytes) -> None:
        if self.closed:
            return
        await self._send_frame(0xA, payload)

    async def _send_frame(self, opcode: int, payload: bytes) -> None:
        header = bytearray()
        header.append(0x80 | (opcode & 0x0F))
        length = len(payload)
        if length < 126:
            header.append(length)
        elif length < 65536:
            header.append(126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(127)
            header.extend(struct.pack("!Q", length))

        async with self._send_lock:
            if self.closed:
                return
            try:
                self.writer.write(bytes(header) + payload)
                await self.writer.drain()
            except (ConnectionError, OSError):
                self.closed = True

    async def recv_text(self) -> Optional[str]:
        """Reads the next complete text message, answering pings automatically."""
        fragments: list[bytes] = []
        while not self.closed:
            try:
                first_two = await self.reader.readexactly(2)
            except (asyncio.IncompleteReadError, ConnectionError, OSError):
                self.closed = True
                return None

            b1, b2 = first_two[0], first_two[1]
            fin = bool(b1 & 0x80)
            opcode = b1 & 0x0F
            masked = bool(b2 & 0x80)
            length = b2 & 0x7F

            try:
                if length == 126:
                    length = struct.unpack("!H", await self.reader.readexactly(2))[0]
                elif length == 127:
                    length = struct.unpack("!Q", await self.reader.readexactly(8))[0]

                if length > 1_048_576:  # 1 MiB safety cap
                    await self.close()
                    return None

                mask_key = await self.reader.readexactly(4) if masked else b""
                data = await self.reader.readexactly(length) if length else b""
            except (asyncio.IncompleteReadError, ConnectionError, OSError):
                self.closed = True
                return None

            if masked and data:
                data = bytes(b ^ mask_key[i & 3] for i, b in enumerate(data))

            if opcode == 0x8:  # Close
                await self.close()
                return None
            if opcode == 0x9:  # Ping
                await self.send_pong(data)
                continue
            if opcode == 0xA:  # Pong
                continue

            if opcode in (0x1, 0x0):  # Text or Continuation
                fragments.append(data)
                if fin:
                    try:
                        return b"".join(fragments).decode("utf-8")
                    except UnicodeDecodeError:
                        return None
            else:
                # Ignore unsupported binary frames cleanly
                continue
        return None

    async def close(self) -> None:
        was_closed = self.closed
        self.closed = True
        if not was_closed:
            try:
                self.writer.write(b"\x88\x00")
                await self.writer.drain()
            except Exception:
                pass
        if not self._transport_closed:
            self._transport_closed = True
            try:
                self.writer.close()
                await self.writer.wait_closed()
            except Exception:
                pass


class MCOCPadServer:
    """HTTP + WebSocket server bridging mobile MCOC controller to macOS Quartz."""

    def __init__(self, host: str, port: int, dry_run: bool = False) -> None:
        self.host = host
        self.port = port
        self.keymap: dict[str, str] = load_keymap()
        self.controllers: set[WebSocketConnection] = set()
        self.monitors: set[WebSocketConnection] = set()
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._stop_event: Optional[asyncio.Event] = None
        self.keyboard: BaseKeyboardBackend = create_keyboard_backend(
            dry_run=dry_run,
            on_event=self._on_keyboard_event,
        )

    def _on_keyboard_event(self, kind: str, action: str, key: str) -> None:
        if not self.monitors or self._loop is None:
            return
        payload = {
            "t": "event",
            "kind": kind,
            "action": action,
            "key": key,
            "ts": int(time.time() * 1000),
        }
        self._loop.create_task(self._broadcast(self.monitors, payload))

    async def _broadcast(
        self, clients: set[WebSocketConnection], payload: dict[str, Any]
    ) -> None:
        if not clients:
            return
        dead: list[WebSocketConnection] = []
        for ws in list(clients):
            try:
                await ws.send_json(payload)
            except Exception:
                dead.append(ws)
        for ws in dead:
            clients.discard(ws)

    def get_server_info(
        self, interfaces: Optional[list[dict[str, str]]] = None
    ) -> dict[str, Any]:
        if interfaces is None:
            interfaces = detect_network_interfaces()

        enriched: list[dict[str, str]] = [
            {**item, "url": f"http://{item['ip']}:{self.port}"}
            for item in interfaces
        ]
        usb_if = next((i for i in enriched if i["kind"] == "usb"), None)
        wifi_if = next((i for i in enriched if i["kind"] == "wifi"), None)
        lan_if = wifi_if or next((i for i in enriched if i["kind"] != "usb"), None)

        primary_ip = get_lan_ip()
        lan_ip = lan_if["ip"] if lan_if else primary_ip
        if lan_ip == "127.0.0.1" and usb_if:
            lan_ip = usb_if["ip"]

        return {
            "version": APP_VERSION,
            "ip": lan_ip,
            "port": self.port,
            "url": f"http://{lan_ip}:{self.port}",
            "usb_ip": usb_if["ip"] if usb_if else None,
            "usb_url": usb_if["url"] if usb_if else None,
            "usb_label": usb_if["label"] if usb_if else None,
            "interfaces": enriched,
            "pair_url": f"http://localhost:{self.port}/pair",
            "platform": platform.system(),
            "backend": self.keyboard.backend_name,
            "accessibility_trusted": self.keyboard.is_accessibility_trusted(),
            "controllers": len(self.controllers),
            "keymap": dict(self.keymap),
            "available_keys": sorted(MACOS_KEYCODES.keys()),
        }

    async def handle_client(
        self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        sock = writer.get_extra_info("socket")
        if sock is not None:
            try:
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except OSError:
                pass

        peer_info = writer.get_extra_info("peername")
        peer = f"{peer_info[0]}:{peer_info[1]}" if peer_info else "unknown"

        try:
            request_line_raw = await asyncio.wait_for(reader.readline(), timeout=10.0)
        except (asyncio.TimeoutError, ConnectionError, OSError):
            writer.close()
            return

        if not request_line_raw:
            writer.close()
            return

        try:
            request_line = request_line_raw.decode("iso-8859-1").strip()
            parts = request_line.split(" ")
            if len(parts) < 2:
                await self._send_http_error(writer, 400, "Bad Request")
                return
            method, raw_target = parts[0], parts[1]
        except Exception:
            await self._send_http_error(writer, 400, "Bad Request")
            return

        headers: dict[str, str] = {}
        while True:
            try:
                line = await asyncio.wait_for(reader.readline(), timeout=5.0)
            except (asyncio.TimeoutError, ConnectionError, OSError):
                writer.close()
                return
            if not line or line in (b"\r\n", b"\n"):
                break
            decoded = line.decode("iso-8859-1").strip()
            if ":" in decoded:
                k, v = decoded.split(":", 1)
                headers[k.strip().lower()] = v.strip()

        parsed = urlparse(raw_target)
        path = parsed.path

        # WebSocket upgrade check
        if (
            path == "/ws"
            and headers.get("upgrade", "").lower() == "websocket"
            and "sec-websocket-key" in headers
        ):
            qs = parse_qs(parsed.query)
            role = qs.get("role", ["controller"])[0]
            await self._handle_websocket(reader, writer, headers, role, peer)
            return

        if method == "POST" and path == "/api/shutdown":
            peer_ip = peer.split(":")[0] if peer else ""
            if peer_ip not in ("127.0.0.1", "::1", "[::1]"):
                await self._send_http_error(writer, 403, "Forbidden")
                return
            body = b'{"ok":true}'
            await self._send_http_response(
                writer, 200, "OK", "application/json; charset=utf-8", body
            )
            if self._stop_event is not None:
                self._stop_event.set()
            return

        if method != "GET":
            await self._send_http_error(writer, 405, "Method Not Allowed")
            return

        if path == "/api/info":
            interfaces = await asyncio.to_thread(detect_network_interfaces)
            info = self.get_server_info(interfaces=interfaces)
            body = json.dumps(info, ensure_ascii=False).encode("utf-8")
            await self._send_http_response(
                writer, 200, "OK", "application/json; charset=utf-8", body
            )
            return

        await self._serve_static(writer, path)

    async def _handle_websocket(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
        headers: dict[str, str],
        role: str,
        peer: str,
    ) -> None:
        ws_key = headers["sec-websocket-key"]
        accept = base64.b64encode(
            hashlib.sha1((ws_key + WS_MAGIC_GUID).encode("ascii")).digest()
        ).decode("ascii")

        handshake = (
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Accept: {accept}\r\n"
            "\r\n"
        )
        writer.write(handshake.encode("ascii"))
        await writer.drain()

        ws = WebSocketConnection(reader, writer, role=role, peer=peer)
        is_monitor = role == "monitor"
        group = self.monitors if is_monitor else self.controllers
        group.add(ws)

        logger.info("%s connected from %s (controllers=%d)", role.capitalize(), peer, len(self.controllers))

        try:
            # Send initial handshake state
            await ws.send_json(
                {
                    "t": "hello",
                    "keymap": dict(self.keymap),
                    "backend": self.keyboard.backend_name,
                    "accessibility_trusted": self.keyboard.is_accessibility_trusted(),
                    "controllers": len(self.controllers),
                }
            )
            await self._broadcast_status()

            while True:
                msg_text = await ws.recv_text()
                if msg_text is None:
                    break
                try:
                    msg = json.loads(msg_text)
                except json.JSONDecodeError:
                    continue
                if isinstance(msg, dict):
                    await self._dispatch_ws_message(ws, msg)
        finally:
            group.discard(ws)
            await ws.close()
            if not is_monitor:
                # Safety: never leave a key stuck down if the phone disconnects
                self.keyboard.release_all()
            logger.info("%s disconnected (%s)", role.capitalize(), peer)
            await self._broadcast_status()

    async def _broadcast_status(self) -> None:
        payload = {
            "t": "status",
            "controllers": len(self.controllers),
            "accessibility_trusted": self.keyboard.is_accessibility_trusted(),
            "keymap": dict(self.keymap),
        }
        await self._broadcast(self.monitors, payload)

    async def _dispatch_ws_message(
        self, ws: WebSocketConnection, msg: dict[str, Any]
    ) -> None:
        msg_type = msg.get("t")

        if msg_type == "k":
            await ws.send_text('{"t":"k"}')
            return

        if msg_type == "ping":
            await ws.send_json({"t": "pong", "ts": msg.get("ts", 0)})
            return

        if msg_type == "release_all":
            self.keyboard.release_all()
            return

        if msg_type == "keymap":
            new_map = msg.get("map")
            if isinstance(new_map, dict):
                updated = False
                for action, key in new_map.items():
                    if action in DEFAULT_KEYMAP and isinstance(key, str):
                        norm = self.keyboard.normalize_key(key)
                        if norm:
                            self.keymap[action] = norm
                            updated = True
                if updated:
                    save_keymap(self.keymap)
                    sync_payload = {"t": "keymap_sync", "keymap": dict(self.keymap)}
                    await self._broadcast(self.controllers, sync_payload)
                    await self._broadcast(self.monitors, sync_payload)
                    logger.info("Updated keymap: %s", self.keymap)
            return

        if msg_type == "reset_keymap":
            self.keymap = dict(DEFAULT_KEYMAP)
            save_keymap(self.keymap)
            sync_payload = {"t": "keymap_sync", "keymap": dict(self.keymap)}
            await self._broadcast(self.controllers, sync_payload)
            await self._broadcast(self.monitors, sync_payload)
            logger.info("Reset keymap to MCOC defaults.")
            return

        action = msg.get("a")
        if not isinstance(action, str):
            return

        key = self.keymap.get(action)
        if not key:
            return

        rel_action = msg.get("rel")
        rel_key = self.keymap.get(rel_action) if isinstance(rel_action, str) else None
        if rel_key and rel_key != key:
            self.keyboard.key_up(rel_key, action=rel_action)
            # 18ms (~1 full frame at 60fps) so BlueStacks cleanly finishes releasing Block before starting Swipe
            await asyncio.sleep(0.018)

        if msg_type == "down":
            self.keyboard.key_down(key, action=action)
        elif msg_type == "up":
            self.keyboard.key_up(key, action=action)
        elif msg_type == "tap":
            duration = int(msg.get("ms", 36))
            self.keyboard.key_tap(key, action=action, duration_ms=duration)

    async def _serve_static(self, writer: asyncio.StreamWriter, path: str) -> None:
        if path in ("/", "/index.html"):
            rel = "index.html"
        elif path in ("/pair", "/pair/"):
            rel = "pair.html"
        else:
            rel = path.lstrip("/")

        target = (WEB_DIR / rel).resolve()
        try:
            target.relative_to(WEB_DIR.resolve())
        except ValueError:
            await self._send_http_error(writer, 403, "Forbidden")
            return

        if not target.is_file():
            await self._send_http_error(writer, 404, "Not Found")
            return

        content_type = MIME_OVERRIDES.get(target.suffix.lower())
        if not content_type:
            guessed, _ = mimetypes.guess_type(target.name)
            content_type = guessed or "application/octet-stream"

        body = target.read_bytes()
        await self._send_http_response(writer, 200, "OK", content_type, body)

    async def _send_http_response(
        self,
        writer: asyncio.StreamWriter,
        status: int,
        reason: str,
        content_type: str,
        body: bytes,
    ) -> None:
        header = (
            f"HTTP/1.1 {status} {reason}\r\n"
            f"Content-Type: {content_type}\r\n"
            f"Content-Length: {len(body)}\r\n"
            "Cache-Control: no-store, no-cache, must-revalidate, max-age=0\r\n"
            "Pragma: no-cache\r\n"
            "Connection: close\r\n"
            "\r\n"
        )
        try:
            writer.write(header.encode("ascii") + body)
            await writer.drain()
        except (ConnectionError, OSError):
            pass
        finally:
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass

    async def _send_http_error(
        self, writer: asyncio.StreamWriter, status: int, reason: str
    ) -> None:
        body = f"{status} {reason}\n".encode("utf-8")
        await self._send_http_response(
            writer, status, reason, "text/plain; charset=utf-8", body
        )

    async def run(self, open_pair_page: bool = False) -> None:
        self._loop = asyncio.get_running_loop()
        pair_url = f"http://localhost:{self.port}/pair"
        try:
            server = await asyncio.start_server(self.handle_client, self.host, self.port)
        except OSError:
            # Check if an older version is occupying this port; if so, gracefully stop it and take over
            replaced = await self._try_replace_older_instance()
            if replaced:
                server = await asyncio.start_server(self.handle_client, self.host, self.port)
            else:
                logger.info("Same version already running on port %d; opening pairing page.", self.port)
                if open_pair_page or IS_FROZEN:
                    self._open_browser(pair_url)
                return

        info = self.get_server_info()
        lan_url = info["url"]

        print("\n" + "=" * 62)
        print(f"  MCOC PAD v{APP_VERSION} — Marvel Contest of Champions 手機手掣伺服器")
        print("=" * 62)
        print(f"  手機連線網址 (Wi-Fi)        :  {lan_url}")
        if info.get("usb_url"):
            print(f"  手機連線網址 (USB 直連)     :  {info['usb_url']} ({info.get('usb_label') or 'USB'})")
        print(f"  電腦配對 / QR Code 頁面    :  {pair_url}")
        print(f"  系統 / 鍵盤引擎            :  {info['platform']} / {info['backend']}")

        trusted = info["accessibility_trusted"]
        if trusted is True:
            print("  macOS 輔助使用權限          :  已開啟 (可以操作 BlueStacks)")
        elif trusted is False:
            target_app = "MCOC Pad" if IS_FROZEN else "終端機 (Terminal)"
            print("  macOS 輔助使用權限          :  [未開啟!] 請到 系統設定 -> 隱私權與安全性 -> 輔助使用")
            print(f"                                 勾選「{target_app}」後重新啟動本程式。")
            if IS_FROZEN and sys.platform == "darwin":
                try:
                    subprocess.Popen(
                        ["open", "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"]
                    )
                except Exception:
                    pass

        print("=" * 62)
        print("  按 Ctrl+C 或喺配對頁面按「結束程式」停止伺服器\n")

        if open_pair_page or IS_FROZEN:
            self._open_browser(pair_url)

        stop_event = asyncio.Event()
        self._stop_event = stop_event
        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                self._loop.add_signal_handler(sig, stop_event.set)
            except NotImplementedError:
                pass

        async with server:
            await stop_event.wait()
            for ws in list(self.controllers | self.monitors):
                await ws.close()

        self.keyboard.release_all()
        logger.info("Server stopped cleanly.")

    async def _try_replace_older_instance(self) -> bool:
        def _probe_and_shutdown() -> bool:
            base = f"http://127.0.0.1:{self.port}"
            try:
                with urllib.request.urlopen(f"{base}/api/info", timeout=1.0) as resp:
                    data = json.loads(resp.read().decode("utf-8"))
                if data.get("version") == APP_VERSION:
                    return False
                req = urllib.request.Request(f"{base}/api/shutdown", method="POST", data=b"")
                with urllib.request.urlopen(req, timeout=1.0):
                    pass
                return True
            except Exception:
                return False

        stopped = await asyncio.to_thread(_probe_and_shutdown)
        if not stopped:
            return False
        await asyncio.sleep(0.35)
        return True

    @staticmethod
    def _open_browser(url: str) -> None:
        try:
            if sys.platform == "darwin":
                subprocess.Popen(["open", url])
            elif sys.platform == "win32":
                os.startfile(url)  # type: ignore[attr-defined]
            else:
                webbrowser.open(url)
        except Exception:
            try:
                webbrowser.open(url)
            except Exception:
                pass


def main() -> None:
    parser = argparse.ArgumentParser(
        description="MCOC Pad — Phone Controller Server for BlueStacks on Windows & macOS"
    )
    parser.add_argument("--host", default="0.0.0.0", help="Bind address (default: 0.0.0.0)")
    parser.add_argument("--port", type=int, default=8765, help="Port (default: 8765)")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Log key events without sending OS keystrokes",
    )
    parser.add_argument(
        "--open-pair",
        action="store_true",
        help="Automatically open the QR pairing & BlueStacks guide page",
    )
    parser.add_argument(
        "--no-browser",
        action="store_true",
        help="Do not automatically open the browser even in packaged app mode",
    )
    args = parser.parse_args()

    open_pair = (args.open_pair or IS_FROZEN) and not args.no_browser
    app = MCOCPadServer(host=args.host, port=args.port, dry_run=args.dry_run)
    try:
        asyncio.run(app.run(open_pair_page=open_pair))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
