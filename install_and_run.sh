#!/bin/bash
set -e

INSTALL_DIR="$HOME/MCOC_Pad"
DESKTOP_LAUNCHER="$HOME/Desktop/啟動 MCOC Pad.command"
ZIP_URL="https://github.com/jdm126hk/mcoc-pad/archive/refs/heads/main.zip"
TMP_ZIP="/tmp/mcoc-pad-main.zip"
TMP_EXTRACT="/tmp/mcoc-pad-extract"

echo ""
echo "=========================================="
echo "  正在安裝並啟動 MCOC Pad..."
echo "=========================================="

# Find working python3 (prefer Homebrew / existing install before Apple stub)
PYTHON_BIN=""
for candidate in /opt/homebrew/bin/python3 /usr/local/bin/python3 /usr/bin/python3; do
  if [ -x "$candidate" ]; then
    if "$candidate" -c "import sys; assert sys.version_info >= (3, 9)" >/dev/null 2>&1; then
      PYTHON_BIN="$candidate"
      break
    fi
  fi
done

if [ -z "$PYTHON_BIN" ]; then
  if command -v python3 >/dev/null 2>&1; then
    PYTHON_BIN="$(command -v python3)"
  fi
fi

# Download and unpack latest version into ~/MCOC_Pad (preserving keymap.json if present)
rm -rf "$TMP_ZIP" "$TMP_EXTRACT"
echo "1/3 正在下載最新版本..."
curl -sSL "$ZIP_URL" -o "$TMP_ZIP"
unzip -q -o "$TMP_ZIP" -d "$TMP_EXTRACT"

mkdir -p "$INSTALL_DIR"
if [ -f "$INSTALL_DIR/keymap.json" ]; then
  cp "$INSTALL_DIR/keymap.json" /tmp/mcoc-pad-keymap.bak
fi

cp -R "$TMP_EXTRACT/mcoc-pad-main/"* "$INSTALL_DIR/"

if [ -f /tmp/mcoc-pad-keymap.bak ]; then
  mv /tmp/mcoc-pad-keymap.bak "$INSTALL_DIR/keymap.json"
fi

rm -rf "$TMP_ZIP" "$TMP_EXTRACT"
chmod +x "$INSTALL_DIR/server.py" "$INSTALL_DIR/Start_MCOC_Pad.command"

# Create a double-clickable Desktop launcher (no Gatekeeper quarantine!)
echo "2/3 正在喺桌面建立捷徑「啟動 MCOC Pad.command」..."
cat > "$DESKTOP_LAUNCHER" <<'EOF'
#!/bin/bash
cd "$HOME/MCOC_Pad" || exit 1
PYTHON_BIN="python3"
for candidate in /opt/homebrew/bin/python3 /usr/local/bin/python3 /usr/bin/python3; do
  if [ -x "$candidate" ] && "$candidate" -c "import sys" >/dev/null 2>&1; then
    PYTHON_BIN="$candidate"
    break
  fi
done
"$PYTHON_BIN" server.py --open-pair
echo ""
read -rp "伺服器已停止，按 Enter 關閉視窗..."
EOF
chmod +x "$DESKTOP_LAUNCHER"

# Verify python3 actually runs (if Apple CLT is missing, macOS will pop up the installer)
if [ -z "$PYTHON_BIN" ] || ! "$PYTHON_BIN" -c "import asyncio" >/dev/null 2>&1; then
  echo ""
  echo "MacBook 需要先安裝系統 Python 工具。"
  echo "如果畫面彈出「指令列開發者工具」安裝視窗，請按「安裝」，"
  echo "裝完之後直接雙擊桌面嘅「啟動 MCOC Pad.command」就玩得！"
  xcode-select --install >/dev/null 2>&1 || true
  exit 0
fi

# Check macOS Accessibility permission and open Settings pane automatically if missing
if [ "$(uname -s)" = "Darwin" ]; then
  TRUSTED=$("$PYTHON_BIN" -c "
import ctypes
lib = ctypes.CDLL('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices')
lib.AXIsProcessTrusted.restype = ctypes.c_bool
print('1' if lib.AXIsProcessTrusted() else '0')
" 2>/dev/null || echo "1")

  if [ "$TRUSTED" = "0" ]; then
    echo ""
    echo "============================================================"
    echo "  提示：即將自動幫你打開「輔助使用」設定頁！"
    echo "  請將「終端機 (Terminal)」開關打開，然後雙擊桌面捷徑重開。"
    echo "============================================================"
    open "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility" >/dev/null 2>&1 || true
  fi
fi

echo "3/3 啟動完成！以後想玩直接雙擊桌面「啟動 MCOC Pad.command」即可！"
cd "$INSTALL_DIR"
exec "$PYTHON_BIN" server.py --open-pair
