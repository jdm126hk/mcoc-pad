"""
Cross-platform native keyboard injector using Python's built-in ctypes.

- macOS (Apple Silicon & Intel): CoreGraphics CGEventCreateKeyboardEvent + CGEventPost
- Windows (10 / 11): user32.dll SendInput with hardware Scan Codes (KEYEVENTF_SCANCODE)
  for full compatibility with BlueStacks 5 & DirectInput games.
- Linux / --dry-run: logging test backend.

Zero external Python dependencies required!
"""

from __future__ import annotations

import asyncio
import ctypes
import logging
import sys
from typing import Callable, Optional

logger = logging.getLogger("mcoc_pad.keyboard")

# macOS virtual keycodes from <HIToolbox/Events.h> (ANSI layout)
MACOS_KEYCODES: dict[str, int] = {
    "a": 0x00,
    "s": 0x01,
    "d": 0x02,
    "f": 0x03,
    "h": 0x04,
    "g": 0x05,
    "z": 0x06,
    "x": 0x07,
    "c": 0x08,
    "v": 0x09,
    "b": 0x0B,
    "q": 0x0C,
    "w": 0x0D,
    "e": 0x0E,
    "r": 0x0F,
    "y": 0x10,
    "t": 0x11,
    "1": 0x12,
    "2": 0x13,
    "3": 0x14,
    "4": 0x15,
    "6": 0x16,
    "5": 0x17,
    "equal": 0x18,
    "9": 0x19,
    "7": 0x1A,
    "minus": 0x1B,
    "8": 0x1C,
    "0": 0x1D,
    "rightbracket": 0x1E,
    "o": 0x1F,
    "u": 0x20,
    "leftbracket": 0x21,
    "i": 0x22,
    "p": 0x23,
    "return": 0x24,
    "enter": 0x24,
    "l": 0x25,
    "j": 0x26,
    "quote": 0x27,
    "k": 0x28,
    "semicolon": 0x29,
    "backslash": 0x2A,
    "comma": 0x2B,
    "slash": 0x2C,
    "n": 0x2D,
    "m": 0x2E,
    "period": 0x2F,
    "tab": 0x30,
    "space": 0x31,
    "grave": 0x32,
    "backspace": 0x33,
    "delete": 0x33,
    "escape": 0x35,
    "esc": 0x35,
    "shift": 0x38,
    "left": 0x7B,
    "right": 0x7C,
    "down": 0x7D,
    "up": 0x7E,
}

# Windows Virtual-Key (VK_*) codes matching every supported key
WINDOWS_VK_CODES: dict[str, int] = {
    **{ch: ord(ch.upper()) for ch in "abcdefghijklmnopqrstuvwxyz0123456789"},
    "equal": 0xBB,
    "minus": 0xBD,
    "rightbracket": 0xDD,
    "leftbracket": 0xDB,
    "return": 0x0D,
    "enter": 0x0D,
    "quote": 0xDE,
    "semicolon": 0xBA,
    "backslash": 0xDC,
    "comma": 0xBC,
    "slash": 0xBF,
    "period": 0xBE,
    "tab": 0x09,
    "space": 0x20,
    "grave": 0xC0,
    "backspace": 0x08,
    "delete": 0x08,
    "escape": 0x1B,
    "esc": 0x1B,
    "shift": 0x10,
    "left": 0x25,
    "up": 0x26,
    "right": 0x27,
    "down": 0x28,
}

WINDOWS_EXTENDED_KEYS: set[str] = {"left", "up", "right", "down"}

# Default BlueStacks keybindings tailored for Marvel Contest of Champions
DEFAULT_KEYMAP: dict[str, str] = {
    "block": "a",     # Hold left screen -> Block / Parry
    "dex": "s",       # Swipe left -> Dash Back / Dexterity
    "light": "j",     # Tap right screen -> Light Attack
    "heavy": "k",     # Hold right screen -> Heavy Attack
    "medium": "l",    # Swipe right -> Medium Attack / Dash Forward
    "sp": "space",    # Tap Special Attack bar -> SP1 / SP2 / SP3
    "relic": "r",     # Tap Relic / Striker button
    "pause": "p",     # Tap Pause button
}

K_CG_HID_EVENT_TAP = 0
K_CG_EVENT_SOURCE_STATE_HID_SYSTEM = 1


class BaseKeyboardBackend:
    """Abstract keyboard backend with synchronous keyDown tap and stuck-key protection."""

    def __init__(self, on_event: Optional[Callable[[str, str, str], None]] = None) -> None:
        self._held_keys: set[str] = set()
        self._tap_tasks: dict[str, asyncio.Task[None]] = {}
        self._on_event = on_event

    @property
    def backend_name(self) -> str:
        return "dry-run"

    def is_accessibility_trusted(self) -> Optional[bool]:
        """Returns True/False on macOS, or None on other platforms."""
        return None

    def normalize_key(self, key: str) -> Optional[str]:
        normalized = key.strip().lower()
        return normalized if normalized in MACOS_KEYCODES else None

    def _emit_raw(self, key: str, is_down: bool) -> None:
        raise NotImplementedError

    def key_down(self, key: str, action: str = "") -> bool:
        norm = self.normalize_key(key)
        if norm is None:
            logger.warning("Ignoring unknown key: %r", key)
            return False

        # Cancel any pending tap release on the same key
        existing = self._tap_tasks.pop(norm, None)
        if existing and not existing.done():
            existing.cancel()

        self._emit_raw(norm, True)
        self._held_keys.add(norm)
        if self._on_event:
            self._on_event("down", action, norm)
        return True

    def key_up(self, key: str, action: str = "") -> bool:
        norm = self.normalize_key(key)
        if norm is None:
            return False

        existing = self._tap_tasks.pop(norm, None)
        if existing and not existing.done():
            existing.cancel()

        self._emit_raw(norm, False)
        self._held_keys.discard(norm)
        if self._on_event:
            self._on_event("up", action, norm)
        return True

    def key_tap(self, key: str, action: str = "", duration_ms: int = 38) -> bool:
        norm = self.normalize_key(key)
        if norm is None:
            logger.warning("Ignoring unknown key: %r", key)
            return False

        clamped_ms = max(20, min(200, int(duration_ms)))

        # Cancel any pending release timer on this key
        existing = self._tap_tasks.pop(norm, None)
        if existing and not existing.done():
            existing.cancel()

        if norm not in self._held_keys:
            # Emit keyDown immediately and synchronously (zero event-loop scheduling delay)
            self._emit_raw(norm, True)
            self._held_keys.add(norm)
            if self._on_event:
                self._on_event("tap", action, norm)

            async def _release_later() -> None:
                try:
                    await asyncio.sleep(clamped_ms / 1000.0)
                except asyncio.CancelledError:
                    return
                finally:
                    if norm in self._held_keys:
                        self._emit_raw(norm, False)
                        self._held_keys.discard(norm)

            self._tap_tasks[norm] = asyncio.create_task(_release_later())
            return True

        # Key is still held from a rapid previous tap: release immediately, short 6ms gap so BlueStacks separates the taps
        self._emit_raw(norm, False)
        self._held_keys.discard(norm)

        async def _repress_and_release() -> None:
            try:
                await asyncio.sleep(0.006)
                self._emit_raw(norm, True)
                self._held_keys.add(norm)
                if self._on_event:
                    self._on_event("tap", action, norm)
                await asyncio.sleep(clamped_ms / 1000.0)
            except asyncio.CancelledError:
                return
            finally:
                if norm in self._held_keys:
                    self._emit_raw(norm, False)
                    self._held_keys.discard(norm)

        self._tap_tasks[norm] = asyncio.create_task(_repress_and_release())
        return True

    def release_all(self) -> None:
        for task in list(self._tap_tasks.values()):
            if not task.done():
                task.cancel()
        self._tap_tasks.clear()

        for key in list(self._held_keys):
            try:
                self._emit_raw(key, False)
            except Exception:
                logger.exception("Failed releasing key %s", key)
        self._held_keys.clear()


class DryRunKeyboardBackend(BaseKeyboardBackend):
    """Logs keyboard events without touching the OS — used for Linux tests & preview."""

    @property
    def backend_name(self) -> str:
        return "dry-run"

    def _emit_raw(self, key: str, is_down: bool) -> None:
        state = "DOWN" if is_down else "UP"
        logger.debug("[DRY-RUN] key=%s (%s)", key, state)


class MacOSQuartzKeyboardBackend(BaseKeyboardBackend):
    """Native macOS CoreGraphics CGEvent keyboard injector via ctypes."""

    def __init__(self, on_event: Optional[Callable[[str, str, str], None]] = None) -> None:
        super().__init__(on_event=on_event)

        self._cg = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
        self._cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
        self._app_services = ctypes.CDLL(
            "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices"
        )

        # Configure C signatures explicitly (critical for 64-bit pointers on arm64/x86_64)
        self._cg.CGEventSourceCreate.argtypes = [ctypes.c_int32]
        self._cg.CGEventSourceCreate.restype = ctypes.c_void_p

        self._cg.CGEventCreateKeyboardEvent.argtypes = [
            ctypes.c_void_p,
            ctypes.c_uint16,
            ctypes.c_bool,
        ]
        self._cg.CGEventCreateKeyboardEvent.restype = ctypes.c_void_p

        self._cg.CGEventSetFlags.argtypes = [ctypes.c_void_p, ctypes.c_uint64]
        self._cg.CGEventSetFlags.restype = None

        self._cg.CGEventPost.argtypes = [ctypes.c_uint32, ctypes.c_void_p]
        self._cg.CGEventPost.restype = None

        self._cf.CFRelease.argtypes = [ctypes.c_void_p]
        self._cf.CFRelease.restype = None

        self._app_services.AXIsProcessTrusted.argtypes = []
        self._app_services.AXIsProcessTrusted.restype = ctypes.c_bool

        self._event_source = self._cg.CGEventSourceCreate(K_CG_EVENT_SOURCE_STATE_HID_SYSTEM)

    @property
    def backend_name(self) -> str:
        return "macos-quartz"

    def is_accessibility_trusted(self) -> Optional[bool]:
        try:
            return bool(self._app_services.AXIsProcessTrusted())
        except Exception:
            return None

    def _emit_raw(self, key: str, is_down: bool) -> None:
        keycode = MACOS_KEYCODES[key]
        event = self._cg.CGEventCreateKeyboardEvent(self._event_source, keycode, is_down)
        if not event:
            logger.error("CGEventCreateKeyboardEvent returned NULL for key=%s", key)
            return
        try:
            # Clear modifier flags so Shift/Cmd on the MacBook don't corrupt BlueStacks keybindings
            self._cg.CGEventSetFlags(event, 0)
            self._cg.CGEventPost(K_CG_HID_EVENT_TAP, event)
        finally:
            self._cf.CFRelease(event)


class WindowsSendInputKeyboardBackend(BaseKeyboardBackend):
    """Native Windows user32 SendInput keyboard injector with hardware scan codes."""

    INPUT_KEYBOARD = 1
    KEYEVENTF_EXTENDEDKEY = 0x0001
    KEYEVENTF_KEYUP = 0x0002
    KEYEVENTF_SCANCODE = 0x0008
    MAPVK_VK_TO_VSC = 0

    def __init__(self, on_event: Optional[Callable[[str, str, str], None]] = None) -> None:
        super().__init__(on_event=on_event)

        ULONG_PTR = ctypes.c_uint64 if ctypes.sizeof(ctypes.c_void_p) == 8 else ctypes.c_uint32

        class MOUSEINPUT(ctypes.Structure):
            _fields_ = [
                ("dx", ctypes.c_long),
                ("dy", ctypes.c_long),
                ("mouseData", ctypes.c_uint32),
                ("dwFlags", ctypes.c_uint32),
                ("time", ctypes.c_uint32),
                ("dwExtraInfo", ULONG_PTR),
            ]

        class KEYBDINPUT(ctypes.Structure):
            _fields_ = [
                ("wVk", ctypes.c_uint16),
                ("wScan", ctypes.c_uint16),
                ("dwFlags", ctypes.c_uint32),
                ("time", ctypes.c_uint32),
                ("dwExtraInfo", ULONG_PTR),
            ]

        class HARDWAREINPUT(ctypes.Structure):
            _fields_ = [
                ("uMsg", ctypes.c_uint32),
                ("wParamL", ctypes.c_uint16),
                ("wParamH", ctypes.c_uint16),
            ]

        class _INPUT_UNION(ctypes.Union):
            _fields_ = [
                ("mi", MOUSEINPUT),
                ("ki", KEYBDINPUT),
                ("hi", HARDWAREINPUT),
            ]

        class INPUT(ctypes.Structure):
            _anonymous_ = ("_union",)
            _fields_ = [
                ("type", ctypes.c_uint32),
                ("_union", _INPUT_UNION),
            ]

        self._INPUT = INPUT
        self._KEYBDINPUT = KEYBDINPUT
        self._user32 = ctypes.WinDLL("user32", use_last_error=True)
        self._user32.SendInput.argtypes = [
            ctypes.c_uint,
            ctypes.POINTER(INPUT),
            ctypes.c_int,
        ]
        self._user32.SendInput.restype = ctypes.c_uint
        self._user32.MapVirtualKeyW.argtypes = [ctypes.c_uint, ctypes.c_uint]
        self._user32.MapVirtualKeyW.restype = ctypes.c_uint

    @property
    def backend_name(self) -> str:
        return "windows-sendinput"

    def _emit_raw(self, key: str, is_down: bool) -> None:
        vk = WINDOWS_VK_CODES.get(key)
        if vk is None:
            return
        scan = self._user32.MapVirtualKeyW(vk, self.MAPVK_VK_TO_VSC)
        flags = 0
        w_vk = vk
        if scan:
            flags |= self.KEYEVENTF_SCANCODE
            w_vk = 0  # Using pure hardware scan code for maximum game/BlueStacks compatibility
        if key in WINDOWS_EXTENDED_KEYS:
            flags |= self.KEYEVENTF_EXTENDEDKEY
        if not is_down:
            flags |= self.KEYEVENTF_KEYUP

        inp = self._INPUT(
            type=self.INPUT_KEYBOARD,
            ki=self._KEYBDINPUT(wVk=w_vk, wScan=scan, dwFlags=flags, time=0, dwExtraInfo=0),
        )
        self._user32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(self._INPUT))


def create_keyboard_backend(
    dry_run: bool = False,
    on_event: Optional[Callable[[str, str, str], None]] = None,
) -> BaseKeyboardBackend:
    if dry_run:
        return DryRunKeyboardBackend(on_event=on_event)

    if sys.platform == "darwin":
        try:
            return MacOSQuartzKeyboardBackend(on_event=on_event)
        except Exception as exc:
            logger.warning("Could not initialize macOS Quartz backend (%s); using dry-run.", exc)
            return DryRunKeyboardBackend(on_event=on_event)

    if sys.platform == "win32":
        try:
            return WindowsSendInputKeyboardBackend(on_event=on_event)
        except Exception as exc:
            logger.warning("Could not initialize Windows SendInput backend (%s); using dry-run.", exc)
            return DryRunKeyboardBackend(on_event=on_event)

    return DryRunKeyboardBackend(on_event=on_event)
