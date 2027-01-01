# MCOC Pad — 手機變身 Windows / Mac BlueStacks《Marvel Contest of Champions》專屬觸控手掣

專為喺 **Windows / MacBook + BlueStacks** 玩 **Marvel Contest of Champions (MCOC)** 設計，還原真手機 **Swipe（後撤閃避 / 衝刺中擊）**、**格擋中直接取消閃避／衝刺**、**0ms 極速招架（Parry）** 同 **蓄力重擊（Heavy）**，區域網絡實測延遲僅 **6–11 ms**！

---

## 免裝 Python 懶人下載版（最推薦！Windows & Mac 通用）

直接去本專案右側 **[Releases 下載頁](https://github.com/jdm126hk/mcoc-pad/releases)** 下載獨立打包版，**完全唔使裝 Python、唔使開終端機**：

- **Windows 10 / 11**：下載 **`MCOC-Pad-Windows.zip`** ➔ 解壓後雙擊 **`MCOC_Pad.exe`**
  - 如彈出 Windows Defender SmartScreen 提示：點 **「其他資訊 → 仍要執行」**。
  - 如彈出防火牆提示：勾選 **「私人網路」→ 允許存取**。
  - 如果你用「系統管理員身分」開 BlueStacks，請亦右鍵「以系統管理員身分執行」`MCOC_Pad.exe`。
- **MacBook（M1 / M2 / M3 / M4 晶片）**：下載 **`MCOC-Pad-macOS-AppleSilicon.zip`** ➔ 解壓後雙擊 **`MCOC Pad.app`**
- **MacBook（舊款 Intel 晶片）**：下載 **`MCOC-Pad-macOS-Intel.zip`** ➔ 解壓後雙擊 **`MCOC Pad.app`**
  - 第一次雙擊如提示「無法驗證開發者」：去 **系統設定 → 隱私權與安全性 → 按「仍要打開」** 一次即永久解鎖。
  - 記住喺 **系統設定 → 隱私權與安全性 → 輔助使用** 勾選 **`MCOC Pad`**，之後重開即可控制 BlueStacks。

啟動後電腦會自動打開 **QR Code 配對頁面**；玩完直接喺網頁右上角按 **「結束程式」** 即可關閉！

---

## 手機端用法（iPhone / Android 均免裝 App）
1. 確保 **手機同電腦連住同一個 Wi-Fi**（建議 5GHz Wi-Fi，或插 USB 線開個人熱點共享網絡可達 1–2 ms）。
2. 用手機原生相機 **掃描電腦畫面上嘅 QR Code** 即開即玩！
3. **隱藏網址列變全螢幕獨立 App**：
   - **iPhone (Safari)**：點底部 **分享掣 →「加入主畫面」**，之後由桌面打開即完全隱藏網址列。
   - **Android (Chrome)**：點右上角 **`⋮` →「加到主畫面 / 安裝應用程式」**。

---

## BlueStacks 遊戲操控（Controls Editor）鍵位對照（只需設定一次）

喺 BlueStacks 打開 MCOC，點側邊欄 **遊戲操控（鍵盤圖示）→ 操控編輯器（Controls Editor）**，放好以下控制項並按 **儲存**（所有鍵位亦可隨時喺手機右上角 ⚙️ 齒輪自訂對齊你原本嘅 BlueStacks 鍵位）：

| MCOC 動作 | BlueStacks 控制項類型 | 放置位置 | 預設按鍵 |
| :--- | :--- | :--- | :---: |
| **格擋 / 招架 (Parry)** | Tap 點擊（按住有效） | 畫面左半邊 | `S` |
| **後撤閃避 (Dex)** | Swipe 向左滑動 (`←`) | 畫面左半邊 | `A` |
| **輕擊 (Light)** | Tap 點擊（極速模式長按亦可直接重擊） | 畫面右半邊 | `J` |
| **重擊蓄力 (Heavy)** | Tap 點擊（按住蓄力、放手出招） | 畫面右半邊中間空位 | `K` |
| **衝刺 / 中擊 (Medium)** | Swipe 向右滑動 (`→`) | 畫面右半邊 | `D` |
| **SP 必殺技** | Tap 點擊 | 左下角必殺槽按鈕 | `SPACE` |
| **聖物 / 援護 (Relic)** | Tap 點擊 | 必殺槽旁聖物按鈕 | `R` |
| **暫停 (Pause)** | Tap 點擊 | 畫面頂部暫停掣 | `P` |

---

## 進階：從原始碼直接執行（免打包，支援 Python 3.9+）
- **macOS 一鍵安裝腳本**：
  ```bash
  curl -sSL https://raw.githubusercontent.com/jdm126hk/mcoc-pad/main/install_and_run.sh | bash
  ```
- **Windows / macOS 手動執行**：
  ```bash
  python3 server.py --open-pair
  ```
