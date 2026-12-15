# claude-work-ui-portable

Windows 用的 Claude Code 啟動器＋本機聊天介面，可同時使用**公司**與**個人**兩個 Claude 帳號，綠色免安裝、不寫 C 槽。

同事使用方式請看 [使用說明.md](使用說明.md)。

## 結構

| 檔案 | 用途 |
|---|---|
| `Launcher.bat` / `launcher.ps1` | 啟動器視窗（登入、開聊天介面、下載／更新 Claude Code、停止） |
| `server.js` | 本機聊天伺服器，只綁 127.0.0.1，呼叫官方 Claude Code CLI |
| `public/index.html` | 聊天畫面（專案、釘選、帳號切換、5 小時／每週用量） |
| `config.json` | 帳號、工作資料夾、登入資料位置（相對路徑以本資料夾為準） |
| `Start-Chat.bat` | 除錯用：在看得到的視窗啟動伺服器 |
| `runtime/node/` | 放可攜版 `node.exe`（不進版本庫） |
| `runtime/claude/` | 啟動器下載的 `claude.exe`（不進版本庫） |
| `data/` | 登入憑證、對話、紀錄檔（不進版本庫，**不可外流**） |

## 打包給同事

1. 到 https://nodejs.org/dist/ 下載 LTS 的 `node-vXX-win-x64.zip`，核對 `SHASUMS256.txt`，把 `node.exe` 和 `LICENSE` 放進 `runtime/node/`。
2. 確認沒有 `data/` 資料夾（或是空的）。
3. 整個資料夾壓成 zip。zip 裡不能有 `data/`。

## 安全重點

- 伺服器只聽 127.0.0.1，檢查 Host 標頭，API 需每次啟動產生的隨機 token。
- 使用者訊息走 stdin，不進命令列。
- 用量查詢會讀該帳號的 `.credentials.json` 權杖，只送往 `api.anthropic.com/api/oauth/usage`（非正式公開接口，可能失效）。
- 連接埠被 Windows 保留（EACCES）或被占用時自動換埠，實際埠寫在 `data/port.txt`。
