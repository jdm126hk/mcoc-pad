"""
macOS Quartz CoreGraphics keyboard injector using Python's built-in ctypes.

Zero external dependencies required — calls CoreGraphics, CoreFoundation, and
ApplicationServices directly on both Apple Silicon (arm64) and Intel (x86_64) Macs.
Falls back to a logging dry-run backend on non-macOS platforms or when --dry-run is set.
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

# Default BlueStacks keybindings tailored for Marvel Contest of Champions
DEFAULT_KEYMAP: dict[str, str] = {
    "block": "a",     # Hold left screen -> Block / Parry
    "dex": "s",       # Swipe left on left screen -> Dash Back / Dexterity
    "light": "j",     # Tap right screen -> Light Attack
    "heavy": "k",     # Hold right screen -> Heavy Attack
    "medium": "l",    # Swipe right on right screen -> Medium Attack / Dash Forward
    "sp": "space",    # Tap Special Attack bar -> SP1 / SP2 / SP3
    "relic": "r",     # Tap Relic / Striker button
    "pause": "p",     # Tap Pause button
}

K_CG_HID_EVENT_TAP = 0
K_CG_EVENT_SOURCE_STATE_HID_SYSTEM = 1


class BaseKeyboardBackend:
    """Abstract keyboard backend with async tap and stuck-key protection."""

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


def create_keyboard_backend(
    dry_run: bool = False,
    on_event: Optional[Callable[[str, str, str], None]] = None,
) -> BaseKeyboardBackend:
    if dry_run or sys.platform != "darwin":
        return DryRunKeyboardBackend(on_event=on_event)
    try:
        return MacOSQuartzKeyboardBackend(on_event=on_event)
    except Exception as exc:
        logger.warning("Could not initialize macOS Quartz backend (%s); using dry-run.", exc)
        return DryRunKeyboardBackend(on_event=on_event)
