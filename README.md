# Token Pet 🍡

一隻會在 Mac 桌面上亂走的桌面寵物（角色用你自己的圖），會幫你盯著 **Claude** 和 **Codex** 的剩餘額度，agent 做完事或在問你意見時也會跳出來提醒。

也可以直接叫牠做事：連按兩下 ⌥，打一句話，牠就會叫 Claude Code 在你選的專案裡開工，做完再回來跟你說。

## 安裝

需要 Node.js 18 以上（`brew install node`）。

```bash
cd token-pet
npm install
npm start
```

想打包成 `.app`：`npm run build`，打包好的檔案在 `dist/mac-*/Token Pet.app`，拖進「應用程式」資料夾就能用。

> 第一次讀 Claude 額度時，macOS 會跳出 Keychain 授權視窗，問你要不要讓 Token Pet 讀取「Claude Code-credentials」。按 **永遠允許** 就不會再問。

## 操作

| 動作 | 效果 |
|---|---|
| 單擊寵物 | 顯示 Claude / Codex 剩餘額度和重置倒數；有未讀提醒（頭上紅點）時改顯示提醒 |
| 雙擊寵物 | 顯示 Agent 動態（最近的 session 與狀態） |
| 點 Agent 卡片 | 全部標為已讀並關閉 |
| 拖曳 | 把牠抓到別的地方，牠會在那邊發呆一下再繼續走 |
| 連按兩下 ⌥ | 打開指令視窗，叫 Claude Code 做事（見[下指令](#下指令叫-claude-code-幫你做事)） |
| 左鍵點選單列 | 打開深色面板：Claude / Codex 額度、Agent 動態、切換角色、常用操作 |
| 右鍵點選單列、右鍵寵物 | 原生選單：下指令、角色、Claude 核准提醒 hook、打開／重新載入設定檔、開機自動啟動 |

選單列會一直顯示 `C 72% · X 55%`（Claude / Codex 5 小時視窗的剩餘 %），有任務在跑時多一個 `⚡1`，有未讀提醒時多一個 `🔔2`。

**寵物的狀態跟著額度走**（每家取 5 小時與每週裡較緊的那個，再取兩家中較寬裕的）：

- < 20%：站著時播「沒力」動作，走路變慢
- ≤ 2%：直接睡著不動 💤
- 額度重置回來、或 agent 有新通知時，牠會播「開心」動作

## 額度從哪裡來

**Claude（Pro / Max 訂閱）**
從 macOS Keychain 讀 Claude Code 登入後存的 OAuth token，再呼叫 Claude Code `/usage` 畫面用的同一支 API（`api.anthropic.com/api/oauth/usage`），拿到 5 小時、每週（以及 Opus / Sonnet 個別週額度，如果有的話）的使用率。
- 這支 API 沒有正式文件，Anthropic 之後改掉的話這部分可能會壞。
- token 過期時，打開 Claude Code 隨便問一句，它會自動刷新 token。
- 只適用訂閱帳號；如果你用的是 API key 計費，就沒有這種額度可以讀。

**Codex（ChatGPT 方案）**
讀 `~/.codex/sessions/` 裡最新的 session 紀錄，裡面每次回應都會附 `rate_limits`（5 小時和每週的使用 %）。
- 只有你用 Codex CLI / IDE 外掛時才會更新，所以卡片會顯示「最後一次 Codex 回報」的時間。
- 如果紀錄裡的重置時間已經過了，會自動當成已重置（剩 100%）。

## Agent 提醒

寵物會讀取 agent 的 session 紀錄（只讀、不改），自動找出最近 3 小時有在跑的專案：

| 來源 | 讀哪裡 | 怎麼判斷 |
|---|---|---|
| Claude Code（CLI / VS Code / 桌面版） | `~/.claude/projects/*/*.jsonl` | 回合以 `end_turn` 結束 → 完成；呼叫 `AskUserQuestion` / `ExitPlanMode` → 在問你 |
| Codex（CLI / IDE / App） | `~/.codex/sessions/` 今天和昨天的 rollout | `task_complete` → 完成；帶 `error`（例如額度用完）→ 出錯 |

- 最後一句以「？」結尾的回覆，會歸類成「在等你回覆」。
- 提醒會出現在寵物上方的卡片，同時發 macOS 系統通知（第一次可能要到「系統設定 → 通知」允許 Token Pet / Electron）。
- 檔案停止寫入 2.5 秒後才提醒，避免 agent 還在接著跑就誤報。
- App 啟動前就結束的回合不會補發。
- `claude -p`、`codex exec` 這類非互動執行（通常是腳本或其他 agent 派出去的任務）預設會列在 Agent 動態並標成「背景任務」，但不發通知，免得一次派出好幾個時被洗版。想改的話調 `agents.headless`：`"notify"` 也發通知、`"hide"` 完全不顯示。
- 子代理（subagent）結束不算主 session 完成。

**Claude 的工具核准請求**（「要不要讓我跑這個指令？」）不會寫進 transcript，要另外開：選單勾選「Claude 跳出核准請求時也提醒」。這會在 `~/.claude/settings.json` 加一個 Notification hook，把事件附加到 `~/.token-pet/claude-events.jsonl`；修改前會備份成 `settings.json.token-pet.bak`，取消勾選就會移除。已經開著的 Claude Code session 可能要重開才會套用。

Codex 的核准請求不會寫進 rollout，目前沒辦法偵測。

閒聊泡泡裡的幹話（「先 /compact 一下 🥺」之類）寫在 `renderer/pet.js` 的 `LINES`，可以自己加。

## 下指令（叫 Claude Code 幫你做事）

**連按兩下 ⌥**（Option 鍵，空白鍵左右兩邊都可以）叫出指令視窗，選一個專案資料夾、打一句話按 Enter，寵物就會在那個資料夾裡跑 `claude -p` 幫你做。也可以從選單列面板或右鍵選單的「下指令…」打開。

- 進度即時顯示在視窗和 Agent 動態裡（「讀 README.md」「修改 main.js」…）。
- 做完或出錯時寵物會跳出來、發系統通知；點通知會打開指令視窗並展開那個任務。
- 點任務可以展開完整結果，按「追問」會接續同一個對話（`--resume`）。
- 專案選單會列出設定檔 `commander.projects`、最近跑過任務的資料夾、Agent 動態裡出現過的專案；也可以按「選資料夾…」。
- 任務紀錄存在 `~/.token-pet/tasks.json`（最近 30 筆）。

**開啟連按兩下 ⌥**：macOS 要給「輔助使用」權限，app 才聽得到其他 app 裡的按鍵。

1. 右鍵寵物 →「開啟『連按兩下 ⌥ 叫出指令視窗』（需要輔助使用權限）…」
2. 到「系統設定 → 隱私權與安全性 → 輔助使用」把 Token Pet 打開
3. 寵物說「好了！」就能用，不用重開

- 只有「單獨按 ⌥ 再放開、0.4 秒內兩次」才算；⌥ 加其他鍵打符號、按著 ⌥ 點滑鼠都不會誤觸。
- 想改成 ⌘：`commander.doubleTap` 改成 `"Command"`；不想用就改成 `""`。
- 用 `npm start` 從終端機開時，macOS 會把權限算在終端機（VS Code、iTerm…）身上，要打開的是那個 app；打包成 `.app` 後才是 Token Pet 自己。

**權限**：非互動執行沒辦法中途問你要不要核准，所以先用 `commander.permissionMode` 決定給多少權限：

| 值 | 能做什麼 |
|---|---|
| `acceptEdits`（預設） | 讀、改這個專案裡的檔案；其他動作照你 Claude Code 的權限設定（`~/.claude/settings.json`、專案的 `.claude/settings.json`） |
| `default` | 只能做已經允許的事，其他會被擋下 |
| `plan` | 只規劃、不動手 |
| `bypassPermissions` | 什麼都能做，危險，只建議用在可以隨便弄壞的資料夾 |

被擋下的動作會列在任務結果下面；想放行的話，把它加進該專案 `.claude/settings.json` 的 `permissions.allow`。

找不到 `claude` 時（例如裝在奇怪的位置），在 `commander.claudePath` 指定完整路徑。預設會找 PATH、`~/.local/bin`、Homebrew、nvm 和 VS Code 擴充內建的那一份。

## 角色

角色全部來自 `~/.token-pet/characters/` 這個資料夾：把 sprite sheet（`.png`）直接丟進去，**檔名就是角色名稱**，例如 `手套魚.png`。

- 選角色：右鍵寵物 → 角色，或選單列面板的「切換角色」。選擇會記在設定檔的 `character`。
- 打開資料夾：右鍵 → 角色 → 「打開角色圖資料夾…」，或選單列面板的「角色圖資料夾」。
- 資料夾是空的時候，寵物會顯示「＋ 放角色圖」的佔位框。

格式：

- 透明背景 PNG（要有真正的 alpha 通道，不是畫出來的棋盤格）
- 6 列或 7 列 × N 欄，格子是正方形，格子大小 = 圖片高度 ÷ 列數。例如 6 列的 1024×1536 是每列 4 格、每格 256px；7 列的 2048×1792 是每列 8 格、每格 256px
- 7 列就是在走路下面多一列「跑步」。程式依尺寸自動判斷；兩種都切得通時當成 6 列，可以在同名 `.json` 加 `"列數": 7` 指定
- 角色面向右邊、在格子裡置中，腳底踩在同一條水平線上，不要畫地面陰影（程式會自己畫）

| 列 | 狀態 | 什麼時候播 | 速度 |
|---|---|---|---|
| 1 | 待機 | 站著不動 | 4 fps |
| 2 | 走路 | 散步中 | 8 fps |
| （3） | 跑步（只有 7 列的圖有） | 要去比較遠的地方時，40% 機率用跑的，速度約 2.2 倍；額度低時不跑 | 12 fps |
| 3 | 被抓起來 | 拖曳中 | 10 fps |
| 4 | 睡覺 | 額度快歸零時 | 3 fps |
| 5 | 開心 | 額度重置、agent 通知跳一下時 | 10 fps |
| 6 | 沒力 | 額度低、站著不動時 | 4 fps |

列號是 6 列的排法；7 列時跑步排在第 3 列，後面各往下一列。沒有跑步列的角色一律用走的。

放好之後按右鍵 → 角色 → 「重新載入並檢查角色圖…」，會列出檢查結果：

- **載入不了**的情況：尺寸不對、格子不是正方形、背景不透明。這時會先退回內建角色。
- **可以用但會提醒**的情況：空白格、角色碰到格子邊緣、腳底沒對齊、大小不一致。

**自動對齊**（預設開啟）：AI 產的圖每格位置常常會飄，播放時看起來會抖。載入時會自動修正，不會改動你的圖檔：
- 左右：所有格子的角色重心對齊到同一條線。
- 上下：待機、走路、睡覺、沒力這幾列的腳底對齊到同一條線；被抓起來、開心本來就離地，上下不動。
- 每格最多修正格子大小的 30%。檢查報告會列出這次修正了多少。

如果角色本來就有刻意的左右移動（例如往旁邊跳），可以在設定檔把 `spriteAutoAlign` 設成 `false` 關掉。

**逐格節奏**（選用）：在圖片旁邊放一個**同名的 `.json`**（例如 `手套魚.json`），就能調整每個動作怎麼播：

```json
{
  "待機": { "fps": 4, "frames": [1, 1, 1, 2, 3, 2], "hold": { "3": 100 } },
  "走路": { "fps": 10 },
  "開心": { "hold": { "3": 300 } }
}
```

| 欄位 | 意思 |
|---|---|
| `fps` | 這個動作的基本速度，每秒幾格（1～30） |
| `frames` | 播放順序，格數從 1 開始，可以重複或跳過 |
| `hold` | 某一格停留幾毫秒（30～5000），例如眨眼那格快速帶過、跳到最高點停久一點 |

- 動作名稱用中文（待機、走路、跑步、被抓起來、睡覺、開心、沒力），或英文 `idle`、`walk`、`run`、`held`、`sleep`、`happy`、`tired`。
- 沒寫到的動作用上面表格的預設速度。
- 寫錯的地方會在檢查報告列出來，並改用預設值，不會讓角色壞掉。
- 改完按「重新載入並檢查角色圖…」就會生效。
- 節奏精準度大約是 ±33ms。

## 設定檔 `~/.token-pet/config.json`

第一次啟動時會自動建立。改完之後從選單按「重新載入設定」就會生效。

```jsonc
{
  "refreshMinutes": 3,        // 多久更新一次額度
  "wander": true,             // 要不要自己散步
  "speed": 2.5,               // 走路速度
  "petScale": 1,              // 大小
  "chatterSeconds": 45,       // 多久講一次幹話
  "claude": { "enabled": true, "oauthToken": "" },
  "codex":  { "enabled": true, "home": "" },
  "agents": {
    "enabled": true,            // agent 完成／提問提醒
    "claude": true,
    "codex": true,
    "systemNotification": true, // 同時發 macOS 通知
    "sound": true,
    "headless": "list"          // claude -p / codex exec：list 只列出、notify 也通知、hide 不顯示
  },
  "commander": {
    "enabled": true,            // 指令視窗
    "doubleTap": "Option",      // 連按兩下哪個鍵叫出："Option"、"Command"，或 "" 不用
    "permissionMode": "acceptEdits",        // 見「下指令」的權限表
    "model": "",                // 空白 = Claude Code 預設；例如 "sonnet"
    "claudePath": "",           // 空白 = 自動找
    "projects": []              // 固定出現在專案選單的資料夾
  },
  "character": "手套魚",      // 角色資料夾裡的檔名；空白就用第一個
  "spriteAutoAlign": true     // 自動修正 sprite 每格的位置飄移
}
```

## 檔案結構

```
main.js              視窗、散步、拖曳、選單列、定時更新、指令視窗
preload.js           renderer ↔ main 的橋接
src/usage/claude.js  Claude 額度
src/usage/codex.js   Codex 額度
src/agents/          讀 Claude / Codex session，偵測完成與提問
src/commander/       指令視窗：找 claude、跑 claude -p 並解析進度、連按兩下 ⌥ 的判斷
renderer/index.html  寵物視窗（外觀、動畫、泡泡、卡片）
renderer/panel.*     選單列面板
renderer/command.*   指令視窗
renderer/views.js    面板與寵物卡片共用的額度／agent 元件
renderer/theme.css   共用深色樣式
test/run.js          離線測試：額度、agent 解析、角色圖、指令視窗（npm test）
```
