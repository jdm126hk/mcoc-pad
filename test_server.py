"""Automated end-to-end tests for MCOC Pad HTTP + WebSocket server & keyboard backend."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import struct
import unittest
from pathlib import Path

from keyboard_macos import DEFAULT_KEYMAP, BaseKeyboardBackend
from server import (
    KEYMAP_PATH,
    MCOCPadServer,
    WS_MAGIC_GUID,
    _parse_macos_interfaces,
    _parse_windows_interfaces,
)


class RecordingKeyboardBackend(BaseKeyboardBackend):
    def __init__(self, on_event=None):
        super().__init__(on_event=on_event)
        self.raw_events: list[tuple[str, bool]] = []

    @property
    def backend_name(self) -> str:
        return "test-recorder"

    def _emit_raw(self, key: str, is_down: bool) -> None:
        self.raw_events.append((key, is_down))


async def http_get(host: str, port: int, path: str) -> tuple[int, dict[str, str], bytes]:
    reader, writer = await asyncio.open_connection(host, port)
    writer.write(f"GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\n\r\n".encode("ascii"))
    await writer.drain()
    raw = await reader.read()
    writer.close()
    await writer.wait_closed()

    head, _, body = raw.partition(b"\r\n\r\n")
    lines = head.decode("iso-8859-1").split("\r\n")
    status = int(lines[0].split(" ")[1])
    headers = {}
    for line in lines[1:]:
        if ":" in line:
            k, v = line.split(":", 1)
            headers[k.strip().lower()] = v.strip()
    return status, headers, body


class SimpleWSClient:
    """Minimal masked RFC 6455 client for testing server.py."""

    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        self.reader = reader
        self.writer = writer

    @classmethod
    async def connect(cls, host: str, port: int, path: str) -> "SimpleWSClient":
        reader, writer = await asyncio.open_connection(host, port)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        req = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        )
        writer.write(req.encode("ascii"))
        await writer.drain()

        header_bytes = await reader.readuntil(b"\r\n\r\n")
        header_text = header_bytes.decode("iso-8859-1")
        assert "101 Switching Protocols" in header_text, header_text
        expected = base64.b64encode(
            hashlib.sha1((key + WS_MAGIC_GUID).encode("ascii")).digest()
        ).decode("ascii")
        assert expected in header_text, "Invalid Sec-WebSocket-Accept"
        return cls(reader, writer)

    async def send_json(self, payload: dict) -> None:
        data = json.dumps(payload).encode("utf-8")
        mask = os.urandom(4)
        header = bytearray([0x81])
        length = len(data)
        if length < 126:
            header.append(0x80 | length)
        else:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(data))
        self.writer.write(bytes(header) + mask + masked)
        await self.writer.drain()

    async def recv_json(self, timeout: float = 2.0) -> dict:
        b1, b2 = await asyncio.wait_for(self.reader.readexactly(2), timeout=timeout)
        assert (b1 & 0x0F) == 0x1, f"Unexpected opcode {b1 & 0x0F}"
        length = b2 & 0x7F
        if length == 126:
            length = struct.unpack("!H", await self.reader.readexactly(2))[0]
        elif length == 127:
            length = struct.unpack("!Q", await self.reader.readexactly(8))[0]
        data = await asyncio.wait_for(self.reader.readexactly(length), timeout=timeout)
        return json.loads(data.decode("utf-8"))

    async def close(self) -> None:
        self.writer.close()
        await self.writer.wait_closed()


class TestMCOCPadServer(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        if KEYMAP_PATH.exists():
            KEYMAP_PATH.unlink()
        self.app = MCOCPadServer(host="127.0.0.1", port=0, dry_run=True)
        self.recorder = RecordingKeyboardBackend(on_event=self.app._on_keyboard_event)
        self.app.keyboard = self.recorder
        self.app._loop = asyncio.get_running_loop()
        self.server = await asyncio.start_server(self.app.handle_client, "127.0.0.1", 0)
        self.port = self.server.sockets[0].getsockname()[1]
        self.app.port = self.port

    async def asyncTearDown(self) -> None:
        self.app.keyboard.release_all()
        self.server.close()
        await self.server.wait_closed()
        if KEYMAP_PATH.exists():
            KEYMAP_PATH.unlink()

    async def test_static_assets_and_api_info(self) -> None:
        for route in ["/", "/pair", "/styles.css", "/app.js", "/qr.js", "/manifest.json", "/icon.svg"]:
            status, _, body = await http_get("127.0.0.1", self.port, route)
            self.assertEqual(status, 200, f"Failed route {route}")
            self.assertGreater(len(body), 20)

        status, _, body = await http_get("127.0.0.1", self.port, "/api/info")
        self.assertEqual(status, 200)
        info = json.loads(body.decode("utf-8"))
        self.assertEqual(info["keymap"], DEFAULT_KEYMAP)
        self.assertIn("url", info)

        # Path traversal must be blocked
        status, _, _ = await http_get("127.0.0.1", self.port, "/../server.py")
        self.assertIn(status, (403, 404))

    async def test_ws_gameplay_monitor_keymap_and_disconnect_safety(self) -> None:
        monitor = await SimpleWSClient.connect("127.0.0.1", self.port, "/ws?role=monitor")
        mon_hello = await monitor.recv_json()
        self.assertEqual(mon_hello["t"], "hello")
        # Initial status broadcast after monitor joins
        _ = await monitor.recv_json()

        ctrl = await SimpleWSClient.connect("127.0.0.1", self.port, "/ws?role=controller")
        ctrl_hello = await ctrl.recv_json()
        self.assertEqual(ctrl_hello["t"], "hello")
        mon_status = await monitor.recv_json()
        self.assertEqual(mon_status["controllers"], 1)

        # Ping/Pong RTT
        await ctrl.send_json({"t": "ping", "ts": 12345})
        pong = await ctrl.recv_json()
        self.assertEqual(pong, {"t": "pong", "ts": 12345})

        # Hold Block -> keyDown 'a', then release -> keyUp 'a'
        await ctrl.send_json({"t": "down", "a": "block"})
        ev_down = await monitor.recv_json()
        self.assertEqual(ev_down["action"], "block")
        self.assertEqual(ev_down["kind"], "down")

        await ctrl.send_json({"t": "up", "a": "block"})
        ev_up = await monitor.recv_json()
        self.assertEqual(ev_up["action"], "block")
        self.assertEqual(ev_up["kind"], "up")

        # Rapid Light taps (L-L)
        await ctrl.send_json({"t": "tap", "a": "light", "ms": 30})
        ev_tap1 = await monitor.recv_json()
        self.assertEqual(ev_tap1["action"], "light")
        await asyncio.sleep(0.05)

        # Update keymap and verify sync + persistence
        await ctrl.send_json({"t": "keymap", "map": {"dex": "q"}})
        sync_ctrl = await ctrl.recv_json()
        sync_mon = await monitor.recv_json()
        self.assertEqual(sync_ctrl["keymap"]["dex"], "q")
        self.assertEqual(sync_mon["keymap"]["dex"], "q")
        self.assertTrue(KEYMAP_PATH.exists())

        # Hold Heavy then abruptly disconnect -> server must auto-release 'k'
        await ctrl.send_json({"t": "down", "a": "heavy"})
        _ = await monitor.recv_json()
        self.assertIn("k", self.recorder._held_keys)
        await ctrl.close()
        await asyncio.sleep(0.05)
        self.assertNotIn("k", self.recorder._held_keys)
        self.assertEqual(self.recorder.raw_events[-1], ("k", False))

        await monitor.close()


class TestNetworkInterfaceDetection(unittest.TestCase):
    def test_macos_iphone_usb_and_wifi(self) -> None:
        hw_ports = """
Hardware Port: Wi-Fi
Device: en0
Ethernet Address: aa:bb:cc:dd:ee:00

Hardware Port: USB 10/100/1000 LAN
Device: en5
Ethernet Address: aa:bb:cc:dd:ee:05

Hardware Port: iPhone USB
Device: en7
Ethernet Address: aa:bb:cc:dd:ee:07
"""
        ifconfig = """
lo0: flags=8049<UP,LOOPBACK,RUNNING,MULTICAST> mtu 16384
\tinet 127.0.0.1 netmask 0xff000000
en0: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500
\tinet 192.168.1.50 netmask 0xffffff00 broadcast 192.168.1.255
en5: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500
\tinet 192.168.1.60 netmask 0xffffff00 broadcast 192.168.1.255
en7: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500
\tinet 172.20.10.2 netmask 0xfffffff0 broadcast 172.20.10.15
utun0: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1380
\tinet 10.0.0.5 --> 10.0.0.5 netmask 0xffffffff
"""
        items = _parse_macos_interfaces(hw_ports, ifconfig)
        by_dev = {i["device"]: i for i in items}
        self.assertEqual(by_dev["en0"]["kind"], "wifi")
        self.assertEqual(by_dev["en5"]["kind"], "lan")
        self.assertEqual(by_dev["en7"]["kind"], "usb")
        self.assertEqual(by_dev["en7"]["ip"], "172.20.10.2")
        self.assertEqual(by_dev["en7"]["label"], "iPhone USB")
        self.assertNotIn("utun0", by_dev)

        srv = MCOCPadServer(host="127.0.0.1", port=8765, dry_run=True)
        info = srv.get_server_info(interfaces=items)
        self.assertEqual(info["url"], "http://192.168.1.50:8765")
        self.assertEqual(info["usb_url"], "http://172.20.10.2:8765")
        self.assertEqual(info["usb_label"], "iPhone USB")

    def test_macos_internet_sharing_bridge(self) -> None:
        hw_ports = """
Hardware Port: Wi-Fi
Device: en0
Ethernet Address: aa:bb:cc:dd:ee:00

Hardware Port: iPhone USB
Device: en7
Ethernet Address: aa:bb:cc:dd:ee:07
"""
        ifconfig = """
en0: flags=8863<UP,BROADCAST,RUNNING> mtu 1500
\tinet 192.168.1.50 netmask 0xffffff00
en7: flags=8863<UP,BROADCAST,RUNNING> mtu 1500
\tinet 169.254.12.34 netmask 0xffff0000
bridge100: flags=8863<UP,BROADCAST,RUNNING> mtu 1500
\tinet 192.168.2.1 netmask 0xffffff00
\tmember: en7 flags=3<LEARNING,DISCOVER>
"""
        items = _parse_macos_interfaces(hw_ports, ifconfig)
        by_dev = {i["device"]: i for i in items}
        self.assertNotIn("en7", by_dev)  # link-local 169.254.* ignored
        self.assertEqual(by_dev["bridge100"]["kind"], "usb")
        self.assertEqual(by_dev["bridge100"]["ip"], "192.168.2.1")

    def test_windows_zh_and_en_ipconfig(self) -> None:
        ipconfig_out = """
無線區域網路介面卡 Wi-Fi:
   描述 . . . . . . . . . . . . . . . : Intel(R) Wi-Fi 6 AX201 160MHz
   IPv4 位址 . . . . . . . . . . . . : 192.168.50.10(偏好選項)

乙太網路卡 乙太網路 3:
   描述 . . . . . . . . . . . . . . . : Apple Mobile Device Ethernet
   IPv4 位址 . . . . . . . . . . . . : 172.20.10.3(偏好選項)

Ethernet adapter vEthernet (WSL):
   Description . . . . . . . . . . . : Hyper-V Virtual Ethernet Adapter
   IPv4 Address. . . . . . . . . . . : 172.25.0.1(Preferred)
"""
        items = _parse_windows_interfaces(ipconfig_out)
        self.assertEqual(len(items), 2)
        kinds = {i["kind"]: i for i in items}
        self.assertEqual(kinds["wifi"]["ip"], "192.168.50.10")
        self.assertEqual(kinds["usb"]["ip"], "172.20.10.3")
        self.assertEqual(kinds["usb"]["label"], "iPhone USB")


if __name__ == "__main__":
    unittest.main()
