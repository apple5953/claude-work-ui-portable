# 給 AI 的開發規則（claude-work-ui-portable）

這是 Windows 綠色免安裝的 Claude 雙帳號啟動器＋本機聊天介面。同事靠啟動器的「檢查／更新本程式」從本儲存庫 main 分支更新。

## 一定要遵守
- 只在「開發用的複本」修改，**不要改正在使用中的那一份**（那份的 data\ 裡有登入憑證）。
- 絕不讀取、複製、提交 `data/`、`.credentials.json`、對話紀錄；不提交 `runtime/` 的 exe。
- 不寫 C 槽、不寫死路徑；新資料一律放 `data\` 底下，路徑相對本資料夾。
- 背景程式一律隱藏視窗，不可跳黑色視窗。
- 伺服器只能綁 127.0.0.1，保留 Host 檢查與 token。
- 使用者在聊天介面用「調整這個介面」做的修改，只存在他自己電腦（ui-dev 與 data\\ui-backup），之後官方更新若改到同一檔案會蓋掉；要長期保留的改動請合併進本儲存庫。
- 只會被更新的檔案：Launcher.bat、Start-Chat.bat、launcher.ps1、server.js、public/index.html、使用說明.md。新增要被更新的檔案時，要同時加進 tools/make_version.ps1 與 tools/make_version.py 的清單。
- `使用說明.md` 是給同事的，只寫操作步驟，不寫內部架構。
- launcher.ps1 要存成 UTF-8（含 BOM），.bat 只用英文並用 CRLF。

## 帳號設定（config.json，更新不會覆蓋）
- `restricted: true`：該帳號用 Claude Code 的 --restricted（不能跑指令、不能上網抓頁、檔案只限工作資料夾、不能完全權限）。
- `mcpConfig: "<檔案>"`：該帳號只載入這個檔案裡的 MCP 連接（--strict-mcp-config），聊天模式會自動允許這些 MCP 工具。
- `exchange: {from, to, folder}`（可省略，預設 work→personal、「收件匣」）：收件匣在 from 帳號工作資料夾裡；只有 from 能存入、to 只能讀／刪，資料只能單向流動，不可加反向寫入的功能。
- 帳號 `webSearch: true`：聊天模式預先允許網路搜尋（只開 WebSearch，不開 WebFetch）。
- `router: {enabled, model, blocklistFile, maxTaskChars}`（可省略，有收件匣就啟用；預設 haiku、data\router-blocklist.txt、600 字）：個人帳號勾「自動分派」時，先過本機黑名單（另外任何磁碟路徑、個人工作資料夾路徑都視同命中），再由個人帳號用小模型判斷並改寫成不帶背景的題目，改寫後再過一次黑名單；只有公開資訊類才交給公司帳號，結果自動存收件匣並回到個人對話。黑名單讀不到、判斷失敗、拿不準一律留在個人。不可改成由公司帳號判斷，也不可讓公司帳號看到原始訊息。
- 這個儲存庫是公開的：任何特定系統的網址、連接碼、路徑只能放在使用者自己的 config.json / mcp.json，不可寫進程式。

## 發版流程
1. 改完先自我檢查：`node --check server.js`；PowerShell 語法用 `[System.Management.Automation.Language.Parser]::ParseFile` 檢查 launcher.ps1。
2. 跑 `powershell -ExecutionPolicy Bypass -File tools\make_version.ps1 <新版號> "<這版改了什麼>"`（版號只能變大，例如 1.1.0 → 1.2.0）。
3. `git add -A`、`git commit`、`git push origin main`。
4. push 前先給負責人看改了什麼，同意後才 push（push 後同事就會收到更新）。
