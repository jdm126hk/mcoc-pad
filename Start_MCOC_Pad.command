#!/bin/bash
# Double-click this file in macOS Finder to launch MCOC Pad!
cd "$(dirname "$0")" || exit 1
echo "正在啟動 MCOC Pad 伺服器..."
python3 server.py --open-pair
echo ""
read -rp "伺服器已停止，按 Enter 關閉視窗..."
