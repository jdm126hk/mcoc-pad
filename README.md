# MCOC Pad — 手機變身 MacBook BlueStacks《Marvel Contest of Champions》專屬觸控手掣

專為喺 **MacBook（Apple Silicon / Intel）+ BlueStacks** 玩 **Marvel Contest of Champions (MCOC)** 設計，解決 MacBook 冇 Touch Screen、做唔到手機 **Swipe（後撤閃避 / 衝刺中擊）** 同 **即時格擋招架（Parry）** 嘅問題。

- **零依賴安裝**：MacBook 端用純 Python 3 內置函式庫 + macOS 原生 `CoreGraphics (Quartz)`，**唔使 `pip install`、唔使 Xcode、唔使裝任何虛擬手掣驅動**。
- **超低延遲**：同一個 Wi-Fi 下以 WebSocket + `TCP_NODELAY` 直連，延遲一般只有數毫秒。
- **手機免裝 App Store**：打開瀏覽器掃 QR Code 即玩，支援「加入主畫面」變全螢幕橫向 PWA App（iPhone / Android 通用）。
- **雙操作模式一鍵切換**：
  1. **觸控滑動模式（Touch & Swipe）**：完全還原手機左右屏手感——左屏按住格擋／向左掃後撤（Dex），右屏輕點輕擊（L）／向右掃中擊衝刺（M）／長按蓄力重擊（H），左下角浮動 SP 必殺與聖物掣。
  2. **實體按鍵模式（Arcade 按鍵）**：獨立大按鍵，0ms 觸發無手勢誤判。

---

## 快速開始（3 步完成）

### 第 1 步：在 MacBook 啟動伺服器
將整個 `mcoc-pad` 資料夾放到 MacBook，然後二選一：
- **方法 A（最簡單）**：直接雙擊 `Start_MCOC_Pad.command`（如果 macOS 提示未識別開發者，右鍵 →「打開」即可）
- **方法 B（終端機）**：
  ```bash
  cd mcoc-pad
  python3 server.py --open-pair
  ```
啟動後會自動打開 MacBook 配對頁面 `http://localhost:8765/pair`，顯示 **QR Code** 同即時訊號測試畫面。

### 第 2 步：開啟 macOS 輔助使用權限（只需做一次）
1. 打開 MacBook **系統設定 → 隱私權與安全性 → 輔助使用（Accessibility）**。
2. 勾選 **終端機（Terminal）**（如果你用 iTerm2 等就勾選對應程式）。
3. 重新啟動 `server.py`，配對頁右上角顯示綠色 **「macOS 輔助使用權限已開啟」** 就代表成功！

### 第 3 步：設定 BlueStacks 遊戲操控（Controls Editor，只需做一次）
在 BlueStacks 打開 MCOC，點右側工具欄 **遊戲操控 → 操控編輯器（Controls Editor）**，對應以下預設鍵位（所有鍵位都可隨時喺手機右上角齒輪自訂）：

| MCOC 動作 | BlueStacks 控制項類型 | 放置位置 | 預設按鍵 |
| :--- | :--- | :--- | :---: |
| **格擋 / 招架 (Parry)** | Tap 點擊（按住有效） | 畫面左半邊 | `A` |
| **後撤閃避 (Dex)** | Swipe 向左滑動 (`←`) | 畫面左半邊 | `S` |
| **輕擊 (Light)** | Tap 點擊 | 畫面右半邊 | `J` |
| **重擊蓄力 (Heavy)** | Tap 點擊（按住蓄力、放手出招） | 畫面右半邊 | `K` |
| **衝刺 / 中擊 (Medium)** | Swipe 向右滑動 (`→`) | 畫面右半邊 | `L` |
| **SP 必殺技** | Tap 點擊 | 左下角必殺槽按鈕 | `SPACE` |
| **聖物 / 援護 (Relic)** | Tap 點擊 | 必殺槽旁聖物按鈕 | `R` |
| **暫停 (Pause)** | Tap 點擊 | 畫面頂部暫停掣 | `P` |

按 **儲存** 後，用手機掃 MacBook 畫面上嘅 QR Code（確保同一個 Wi-Fi），即刻開打！

---

## iPhone / Android 全螢幕使用貼士
- **iPhone (Safari)**：掃 QR Code 開啟後，點底部 **分享按鈕 → 加入主畫面（Add to Home Screen）**，由桌面打開就會自動全螢幕隱藏網址列！
- **Android (Chrome)**：點右上角選單 → **加到主畫面 / 安裝應用程式**，亦支援震動回饋。

## 常見問題
- **手機連唔到 MacBook？** 確認兩部機連住同一個 Wi-Fi，並檢查 macOS「系統設定 → 網路 → 防火牆」冇封鎖 Python 傳入連線。
- **Swipe 覺得太易觸發或者太難觸發？** 點手機右上角 **設定齒輪 → 手感靈敏度**，可自由微調 Swipe 觸發距離（px）、重擊長按時間（ms）及即時招架模式。
