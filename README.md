# 香港按揭供款追蹤系統（HK H-Plan Mortgage Tracker）

免費、免伺服器、全自動更新 **香港金管局（HKMA）官方 1 個月 HIBOR** 及 **香港公眾假期** 的個人供樓追蹤平台，採用 **AES-256-GCM 客戶端真加密**，可安全託管於免費 GitHub Pages。

## 核心功能
- **官方 1M HIBOR 自動更新**：GitHub Actions 每個工作日香港時間 12:30 自動向 HKMA Open API 拉取最新 5 位小數 HKAB 1-Month HIBOR Fixing，並自動對位每月定息日（6 號遇週末／香港公眾假期自動順延）。
- **固定計息期 + 真實日數**：計息期固定為每月 6 號至下月 5 號（`EDATE(start, 1) - 1`），按實際曆月日數（28/29/30/31 日）÷ 365 計息；實際供款日自動按 1823 香港公眾假期表順延至下一個工作日。
- **中途加息／改 CAP／提前還款即時試算**：揀選任意期數即時模擬新 HIBOR、新封頂息（例如 `3.375%`）或部分還款對新月供及日息的影響。
- **AES-256-GCM 密碼保護**：所有個人貸款金額、實錄息率及結欠均存於 GitHub Repository Secrets，由 GitHub Actions 加密後才部署至 GitHub Pages，公開 Repo 內**零明文個人財務資料**。
- **一鍵匯出 Excel（UTF-8 CSV）**：隨時匯出全期 360 期最新還款表。

## 3 分鐘 GitHub 部署步驟

1. **設定兩個 GitHub Repository Secrets**（`Settings → Secrets and variables → Actions → New repository secret`）：
   - `SITE_PASSWORD`：你自訂的網頁登入密碼（建議 10 位以上）
   - `MORTGAGE_CONFIG_JSON`：你的個人按揭設定 JSON（格式參考 `config.example.json`）
2. **開啟 GitHub Pages**：
   - 進入 `Settings → Pages`，於 **Build and deployment → Source** 選擇 **`GitHub Actions`**。
3. **執行首次更新**：
   - 進入 `Actions → Update HKMA HIBOR & Deploy Encrypted Pages → Run workflow`，約 30 秒後即可打開你的專屬網址輸入密碼使用！

## 本機開發預覽
```bash
# 1. 複製並修改 config.local.json（已加入 .gitignore，不會被 commit）
# 2. 生成加密資料檔
SITE_PASSWORD="your-dev-password" node scripts/build-encrypted-data.mjs
# 3. 啟動本機靜態伺服器預覽 docs/
python3 -m http.server 8080 --directory docs
```
